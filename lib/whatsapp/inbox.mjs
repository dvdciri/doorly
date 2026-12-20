import { mobile } from "./leads.mjs";
import { randomUUID, createHash, timingSafeEqual } from "node:crypto";

const day = 86400000;
const validChat = (id) =>
  typeof id === "string" &&
  /^([0-9]+(-[0-9]+)?@g\.us|[0-9]+@(s\.whatsapp\.net|lid))$/.test(id);
const clean = (text) =>
  String(text || "")
    .replace(/[\u202a-\u202e\u2066-\u2069\u200b-\u200f\x00-\x09\x0b-\x1f]/g, "")
    .trim();
const match = (value, query) =>
  value.toLowerCase().includes(query.trim().toLowerCase());
const types = {
  "application/pdf": "document",
  "image/jpeg": "image",
  "image/png": "image",
};
export const maxFile = 2 * 1024 * 1024;

// The inbox travels inside the encrypted session, isolated from Signal's key store.
export function inbox(data = {}) {
  data.chats ??= [];
  data.messages ??= [];
  data.drafts ??= [];
  const chats = new Map(data.chats.map((c) => [c.id, c]));
  const messages = new Map(data.messages.map((m) => [m.id, m]));
  function prune() {
    const cutoff = Date.now() - 30 * day;
    data.messages = [...messages.values()]
      .filter((m) => m.time >= cutoff)
      .sort((a, b) => b.time - a.time)
      .slice(0, 1000);
    messages.clear();
    for (const m of data.messages) messages.set(m.id, m);
    data.chats = [...chats.values()].slice(-2000);
    data.drafts = data.drafts.filter((d) => d.expires > Date.now());
  }
  prune();
  function contact(c) {
    if (!validChat(c.id)) return;
    const name = clean(c.subject || c.name || c.notify || c.verifiedName).slice(
      0,
      120,
    );
    const old = chats.get(c.id);
    if (!old || name)
      chats.set(c.id, {
        id: c.id,
        name: name || c.id,
        group: c.id.endsWith("@g.us"),
      });
  }
  function collect(list) {
    for (const m of list) {
      const id = m.key?.remoteJid,
        body = m.message;
      const time = Number(m.messageTimestamp) * 1000;
      if (
        !validChat(id) ||
        !m.key.id ||
        !body ||
        !Number.isSafeInteger(time) ||
        time < Date.now() - 30 * day ||
        time > Date.now() + 300000
      )
        continue;
      if (!chats.has(id))
        contact({
          id,
          notify: !m.key.fromMe && !id.endsWith("@g.us") ? m.pushName : "",
        });
      if (
        body.messageContextInfo?.expiration ||
        body.extendedTextMessage?.contextInfo?.expiration
      )
        continue;
      const doc =
        body.documentMessage ||
        body.documentWithCaptionMessage?.message?.documentMessage ||
        body.imageMessage;
      if (doc?.viewOnce || doc?.contextInfo?.expiration) continue;
      const text = String(
        body.conversation ||
          body.extendedTextMessage?.text ||
          doc?.caption ||
          "",
      ).slice(0, 4096);
      if (!text && !doc) continue;
      const item = {
        id: id + "|" + m.key.id,
        chatId: id,
        time,
        fromMe: !!m.key.fromMe,
        sender: m.key.fromMe
          ? "You"
          : clean(m.pushName || m.key.participant || id).slice(0, 120),
        text,
      };
      if (doc) {
        const size = Number(doc.fileLength);
        const available =
          Object.hasOwn(types, doc.mimetype) &&
          size > 0 &&
          size <= maxFile &&
          doc.mediaKey?.length === 32 &&
          doc.fileSha256?.length === 32 &&
          /^\/[^/]/.test(doc.directPath || "") &&
          doc.directPath.length < 4096;
        item.attachment = {
          name: clean(doc.fileName || "Image").slice(0, 180),
          type: String(doc.mimetype || "").slice(0, 80),
          size,
          available: !!available,
        };
        if (available)
          item.media = {
            directPath: doc.directPath,
            mediaKey: doc.mediaKey,
            hash: doc.fileSha256,
          };
      }
      messages.set(item.id, item);
      if (messages.size > 1500) prune();
    }
    prune();
  }
  function listen(ev) {
    ev.on("messaging-history.set", (event) => {
      for (const c of [...(event.chats || []), ...(event.contacts || [])])
        contact(c);
      collect(event.messages || []);
    });
    for (const name of [
      "chats.upsert",
      "chats.update",
      "contacts.upsert",
      "contacts.update",
      "groups.upsert",
      "groups.update",
    ])
      ev.on(name, (list) => {
        list.forEach(contact);
        prune();
      });
    ev.on("messages.upsert", (event) => collect(event.messages));
    ev.on("messages.delete", (event) => {
      for (const key of event.keys || [])
        messages.delete(key.remoteJid + "|" + key.id);
      if (event.all)
        for (const m of messages.values())
          if (m.chatId === event.jid) messages.delete(m.id);
      prune();
    });
    ev.on("messages.update", (events) => {
      for (const { key, update } of events)
        if (update.message === null)
          messages.delete(key.remoteJid + "|" + key.id);
      prune();
    });
  }
  function groups(list) {
    const current = new Set(list.map((g) => g.id));
    for (const c of chats.values())
      if (c.group && !current.has(c.id)) chats.delete(c.id);
    list.forEach(contact);
    prune();
  }
  function search({
    leadPhone,
    chatId,
    query = "",
    limit = 20,
    offset = 0,
    filesOnly = false,
  }) {
    prune();
    if (leadPhone !== undefined && chatId) throw Error("Choose one chat filter");
    const phone = leadPhone === undefined ? null : mobile(leadPhone);
    const turn = phone && data.leadTurns?.[phone];
    const ids = phone && new Set([phone.slice(1) + "@s.whatsapp.net", turn?.lid].filter(Boolean));
    const hits = data.messages.filter(

      (m) =>
        (!ids || ids.has(m.chatId)) &&
        (!chatId || chatId === m.chatId) &&
        (!filesOnly || m.attachment) &&
        match([m.text, m.sender, m.attachment?.name].join(" "), query),
    );
    return {
      syncedAt: data.lastMessageSync ?? null,
      ...(phone ? { leadStatus: !turn ? "untracked" : turn.pending ? "uncertain" : turn.closed ? "closed" : "active" } : {}),
      coverage:
        "Partial linked-device history, up to 1000 recent messages from 30 days.",
      nextOffset: offset + limit < hits.length ? offset + limit : null,
      messages: hits
        .slice(offset, offset + limit)
        .map(({ media, ...m }) => ({
          ...m,
          chat: chats.get(m.chatId)?.name,
          time: new Date(m.time).toISOString(),
        })),
    };
  }
  function find({ query = "", offset = 0, limit = 30 }) {
    const hits = data.chats
      .filter((c) => match(c.name + " " + c.id, query))
      .sort((a, b) => a.name.localeCompare(b.name));
    return {
      syncedAt: data.lastMessageSync ?? null,
      chats: hits.slice(offset, offset + limit),
      nextOffset: offset + limit < hits.length ? offset + limit : null,
    };
  }
  function draft({ chatId, text }) {
    prune();
    const chat = chats.get(chatId);
    if (
      !chat ||
      !text?.trim() ||
      text.length > 3000 ||
      text.trim() !== clean(text) ||
      data.drafts.length >= 10
    )
      throw Error("invalid draft");
    const existing = data.drafts.find(
      (d) => d.chat.id === chatId && d.text === text.trim(),
    );
    if (existing) return existing;
    const draft = {
      id: randomUUID(),
      chat: { ...chat },
      text: text.trim(),
      expires: Date.now() + 10 * 60000,
      status: "pending",
    };
    data.drafts.push(draft);
    return draft;
  }
  function get(id) {
    prune();
    const d = data.drafts.find((d) => d.id === id);
    if (!d) throw Error("expired");
    return d;
  }
  async function claim(id, persist) {
    const d = get(id);
    if (d.status !== "pending" || chats.get(d.chat.id)?.name !== d.chat.name)
      throw Error("invalid");
    // Durable before network I/O. Never retry an uncertain send.
    d.status = "unknown";
    await persist();
    return d;
  }
  return {
    data,
    listen,
    groups,
    find,
    search,
    draft,
    get,
    claim,
    collect,
    prune,
  };
}

export async function attachment(box, id, api, signal) {
  box.prune();
  const m = box.data.messages.find((m) => m.id === id);
  if (!m?.media) throw Error("unavailable");
  const stream = await api.downloadContentFromMessage(
    { directPath: m.media.directPath, mediaKey: m.media.mediaKey },
    types[m.attachment.type],
    { options: { signal, timeout: 12000 } },
  );
  let total = 0;
  const chunks = [];
  for await (const chunk of stream) {
    signal.throwIfAborted();
    total += chunk.length;
    if (total > maxFile) throw Error("too large");
    chunks.push(chunk);
  }
  const file = Buffer.concat(chunks);
  if (
    total !== m.attachment.size ||
    !timingSafeEqual(createHash("sha256").update(file).digest(), m.media.hash)
  )
    throw Error("integrity");
  return { type: m.attachment.type, base64: file.toString("base64") };
}
