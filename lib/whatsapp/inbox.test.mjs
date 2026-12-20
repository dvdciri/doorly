import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { generateKeyPair, SignJWT } from "jose";
import * as api from "baileys";
import { inbox, attachment } from "./inbox.mjs";
import { link } from "./link.mjs";
import { handle } from "./mcp.mjs";

const chatId = "123@g.us",
  who = "456@s.whatsapp.net";
const group = { id: chatId, subject: "Refurb Team" };
const message = (id, content, remoteJid = chatId) => ({
  key: { id, remoteJid },
  messageTimestamp: Math.floor(Date.now() / 1000),
  message: content,
  pushName: "Darren",
});
test("history, partial name search, direct chats, deduplication, deletion and retention", () => {
  const box = inbox(),
    ev = new EventEmitter();
  box.listen(ev);
  const msg = message("a", { conversation: "Invoice 123" });
  ev.emit("messaging-history.set", {
    messages: [msg],
    chats: [{ id: chatId, name: group.subject }],
  });
  ev.emit("messages.upsert", {
    messages: [
      msg,
      message("b", { conversation: "test" }, who),
      message("c", { viewOnceMessage: {} }),
      { ...msg, key: { ...msg.key, id: "d" }, messageTimestamp: 1 },
    ],
  });
  assert.equal(box.find({ query: "REFUR" }).chats.length, 1);
  assert.equal(box.find({ query: "dar" }).chats[0].id, who);
  assert.equal(box.search({}).messages.length, 2);
  assert.equal(box.search({ query: "invoice" }).messages[0].chatId, chatId);
  ev.emit("messages.delete", { keys: [msg.key] });
  assert.equal(box.search({ chatId }).messages.length, 0);
  assert.throws(() => box.draft({ chatId: "000@g.us", text: "Hello" }));
});
test("only selected attachment exposed, binary hash verified and secrets excluded", async () => {
  const box = inbox(),
    bytes = Buffer.from("%PDF-test");
  box.collect([
    message("a", {
      documentMessage: {
        fileName: "invoice.pdf",
        fileLength: bytes.length,
        mimetype: "application/pdf",
        directPath: "/doc",
        mediaKey: Buffer.alloc(32),
        fileSha256: createHash("sha256").update(bytes).digest(),
      },
    }),
  ]);
  const [m] = box.search({ filesOnly: true }).messages;
  assert.ok(m.attachment.available);
  assert.ok(!JSON.stringify(m).includes("mediaKey"));
  const opts = { downloadContentFromMessage: async () => [bytes] };
  assert.equal(
    (await attachment(box, m.id, opts, new AbortController().signal)).base64,
    bytes.toString("base64"),
  );
  bytes[0]++;
  await assert.rejects(
    attachment(box, m.id, opts, new AbortController().signal),
  );
});
test("draft preview never sends, approval consumes before submission, replay and ambiguous retry fail", async () => {
  for (const failure of [false, true]) {
    const box = inbox();
    box.groups([group]);
    let raw = JSON.stringify({
        creds: { me: { id: who } },
        keys: {},
        inbox: box.data,
      }),
      calls = 0;
    const store = {
      read: () => raw,
      write: async (s) => {
        raw = s;
      },
    };
    const mock = {
      ...api,
      default: () => {
        const ev = new EventEmitter();
        setImmediate(() =>
          ev.emit("connection.update", { connection: "open" }),
        );
        return {
          ev,
          end: async () => {},
          groupFetchAllParticipating: async () => ({ [chatId]: group }),
          sendMessage: async (jid, payload) => {
            calls++;
            assert.equal(JSON.parse(raw).inbox.drafts[0].status, "unknown");
            assert.equal(jid, chatId);
            assert.deepEqual(payload, { text: "hello" });
            if (failure) throw Error("connection lost");
            return { key: { id: "sent" } };
          },
        };
      },
    };
    async function invoke(action, input) {
      let res;
      await link(
        action,
        store,
        (e) => {
          res = e;
        },
        new AbortController().signal,
        mock,
        input,
      );
      return res;
    }
    const d = await invoke("draft", { chatId, text: "hello" });
    const ref = { id: d.draft.id };
    assert.equal((await invoke("review", ref)).draft.text, "hello");
    assert.equal(calls, 0);
    if (failure) await assert.rejects(invoke("approve", ref));
    else assert.equal((await invoke("approve", ref)).status, "submitted");
    await assert.rejects(invoke("approve", ref));
    assert.equal(calls, 1);
  }
});
test("expired and renamed drafts cannot be claimed", async () => {
  const box = inbox();
  box.groups([group]);
  const d = box.draft({ chatId, text: "Hello" });
  box.groups([{ ...group, subject: "Other" }]);
  await assert.rejects(box.claim(d.id, assert.fail));
  d.expires = 0;
  await assert.rejects(box.claim(d.id, assert.fail));
});
test("MCP requires owner, audience, app and scopes for sending saved drafts", async () => {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const env = {
    VERCEL_ENV: "production",
    AUTH0_DOMAIN: "test.auth0.com",
    OWNER_SUB: "owner",
    WHATSAPP_CLIENT_ID: "chat",
  };
  const url = "https://www.doorlyproperties.com/api/whatsapp/mcp";
  let calls = 0;
  async function invoke(overrides = {}, method = "tools/list", params = {}) {
    const token = await new SignJWT({
      sub: "owner",
      azp: "chat",
      scope: "whatsapp:read",
      aud: url,
      ...overrides,
    })
      .setIssuer("https://test.auth0.com/")
      .setProtectedHeader({ alg: "RS256" })
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(privateKey);
    const req = new Request(url, {
      method: "POST",
      headers: {
        host: new URL(url).host,
        authorization: "Bearer " + token,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return handle(req, env, publicKey, async (action) => {
      calls++;
      if (action === "qualify") return { status: "submitted" };
      if (action === "approve") return { status: "submitted" };
      assert.equal(action, "draft");
      return { draft: { id: "test" } };
    });
  }
  for (const other of [
    { sub: "other" },
    { azp: "bank" },
    { scope: "bank:read" },
    { aud: "other" },
  ])
    assert.ok([401, 403].includes((await invoke(other)).status));
  const tools = (await (await invoke()).json()).result.tools;
  assert.equal(tools.length, 7);
  assert.ok(tools.find(t => t.name === "send_whatsapp_message").annotations.destructiveHint);
  const args = {
    name: "draft_whatsapp_message",
    arguments: { chatId, text: "hello" },
  };
  assert.ok(
    (await (await invoke({}, "tools/call", args)).json()).result.isError,
  );
  assert.equal(calls, 0);
  const res = await (
    await invoke({ scope: "whatsapp:read whatsapp:draft" }, "tools/call", args)
  ).json();
  assert.equal(res.result.structuredContent.draft.id, "test");
  const send = async (scope, extra) => (await (await invoke({ scope }, "tools/call", {
    name: "send_whatsapp_message",
    arguments: { id: "00000000-0000-4000-8000-000000000001", ...extra },
  })).json()).result;
  const basic = "whatsapp:read whatsapp:draft";
  const full = basic + " whatsapp:send";
  assert.ok((await send(basic, { confirmed: true })).isError);
  assert.ok((await send(full, {})).isError);
  assert.ok((await send(full, { confirmed: true, text: "changed" })).isError);
  assert.equal(calls, 1);
  assert.equal((await send(full, { confirmed: true })).structuredContent.status, "submitted");
  const outreach = async (scope, extra) => (await (await invoke({ scope, }, "tools/call", {
    name: "qualify_whatsapp_lead", arguments: { phone: "07700900123", text: "Hi from Doorly", ...extra },
  })).json()).result;
  assert.ok((await outreach(full)).isError);
  const delegated = "whatsapp:read whatsapp:outreach";
  assert.ok((await outreach(delegated, { question: "location" })).isError);
  assert.equal(calls, 2);
  assert.equal((await outreach(delegated)).structuredContent.status, "submitted");
});

test("message search syncs before filtering and preserves last success on incomplete delivery", {timeout: 35000}, async () => {
  let raw = JSON.stringify({ creds: { me: { id: who } }, keys: {} });
  const store = { read: () => raw, write: async s => { raw = s; } };
  async function search(complete) {
    let result;
    const ev = new EventEmitter();
    ev.isBuffering = () => false;
    const socket = {
      ev, end: async () => {},
      groupFetchAllParticipating: async () => ({ [chatId]: group }),
    };
    await link("search", store, event => { result = event; }, AbortSignal.timeout(27000), {
      ...api, default: () => {
        setImmediate(() => {
          ev.emit("connection.update", { connection: "open" });
          if (complete) {
            ev.emit("connection.update", { receivedPendingNotifications: true });
            setTimeout(() => ev.emit("messages.upsert", { messages: [
              message("new", { conversation: "New invoice" }),
              message("other", { conversation: "Unrelated" }),
            ] }), 500);
          }
        });
        return socket;
      },
    }, { chatId, query: "invoice" });
    return result;
  }
  const fresh = await search(true);
  assert.equal(fresh.syncStatus, "synced");
  assert.ok(Date.parse(fresh.syncedAt));
  assert.equal(fresh.warning, null);
  assert.deepEqual(fresh.messages.map(m => m.text), ["New invoice"]);
  const partial = await search(false);
  assert.equal(partial.syncStatus, "partial");
  assert.equal(partial.syncedAt, fresh.syncedAt);
  assert.match(partial.warning, /missing/);
});

import { qualify, recentLead, mobile } from "./leads.mjs";

test("CRM matches a single recent mobile and rejects stale or duplicate records", async () => {
  const phone = mobile("07700 900123");
  assert.equal(phone, "+447700900123");
  assert.throws(() => mobile("123@g.us"));
  const row = { created_time: new Date().toISOString(), properties: {
    "Contact number": { rich_text: [{ plain_text: phone }] }
  } };
  const check = results => recentLead(phone, undefined, {
    NOTION_TOKEN: "mock", NOTION_DATABASE_ID: "a".repeat(32)
  }, async () => Response.json({ results }));
  assert.equal(await check([row]), true);
  assert.equal(await check([row, row]), false);
  assert.equal(await check([]), false);
  assert.equal(await check([{ ...row, created_time: "2020-01-01" }]), false);
});

test("unsaved mobile, multiple turns, stale replies, opt-out and uncertain delivery", async () => {
  const data = { messages: [] };
  const lid = "123@lid";
  let saved, count = 0;
  const phone = "07700900123";
  const socket = {
    onWhatsApp: async jid => [{ jid, exists: true }],
    signalRepository: { lidMapping: { getLIDForPN: async () => lid } },
    sendMessage: async (jid, { text }) => {
      assert.equal(jid, "447700900123@s.whatsapp.net");
      assert.ok(saved.leadTurns[mobile(phone)].pending);
      assert.ok(text);
      if (count === 1) assert.equal(text, 'Which pier are you near?');
      count++;
      return { key: { id: String(count) } };
    },
  };
  const call = (text, replyTo, allowed = true) => qualify({
    input: { phone, text, replyTo }, collect: () => {}, socket, data, active: () => true,
    signal: new AbortController().signal, verify: async () => allowed,
    save: async () => { saved = structuredClone(data); },
  });
  const inbound = (id, text) => {
    const time = Date.now() - 5000 + data.messages.length;
    data.leadTurns[mobile(phone)].time = time - 1;
    data.messages.unshift({ chatId: lid, id, text, fromMe: false, time });
  };
  assert.equal((await call("Thanks for the enquiry about your flat.", undefined, false)).status, "blocked");
  assert.equal((await call("Thanks for the enquiry about your flat.")).status, "submitted");
  assert.equal((await call("Thanks for the enquiry about your flat.")).status, "blocked");
  assert.equal((await call("location")).status, "blocked");
  inbound("1", "It’s near the pier, do you cover that area?");
  assert.equal((await call("Which pier are you near?", "1")).status, "submitted");
  assert.equal((await call("price", "1")).status, "blocked");
  inbound("2", "Blackpool");
  assert.equal((await call("condition", "1")).status, "blocked");
  assert.equal((await call("condition", "2")).status, "submitted");
  inbound("3", "STOP");
  assert.equal((await call("price", "3")).status, "blocked");
  assert.equal(count, 3);
  assert.ok(saved.leadTurns[mobile(phone)].closed);
  data.messages = [];
  data.leadTurns = {};
  socket.sendMessage = async () => { throw Error("network"); };
  await assert.rejects(call("Thanks for the enquiry about your flat."));
  assert.equal((await call("Thanks for the enquiry about your flat.")).status, "blocked");
});

test("leadPhone joins both identities after restart and excludes unrelated chats", () => {
  const box = inbox({ leadTurns: { "+447700900123": { lid: "123@lid" } } });
  box.collect([
    message("a", { conversation: "Opening" }, "447700900123@s.whatsapp.net"),
    message("b", { conversation: "Reply" }, "123@lid"),
    message("c", { conversation: "Private" }, who),
    message("d", { conversation: "Group" }),
  ]);
  const restored = inbox(structuredClone(box.data));
  const result = restored.search({ leadPhone: "07700 900123" });
  assert.equal(result.leadStatus, "active");
  assert.deepEqual(result.messages.map(m => m.text).sort(), ["Opening", "Reply"]);
  assert.equal(restored.search({ leadPhone: "07700900124" }).messages.length, 0);
  assert.throws(() => restored.search({ leadPhone: "07700900123", chatId }));
});
