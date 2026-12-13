import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPair, SignJWT } from "jose";
import { handle } from "./mcp.mjs";
import { bank } from "./bank.mjs";
const e = {
  BANK_ENABLED: "true",
  BANK_HOST: "bank.example.org",
  AUTH0_DOMAIN: "auth.example.org",
  OWNER_SUB: "owner",
  AUTH0_CLIENT_ID: "client",
  BANK_MODE: "live",
  VERCEL_ENV: "production",
  STARLING_ACCOUNT_UID: crypto.randomUUID(),
  STARLING_TOKEN: "fake",
};
const url = "https://bank.example.org/api/mcp";
const { publicKey, privateKey } = await generateKeyPair("RS256");
const token = (extra = {}) =>
  new SignJWT({
    azp: "client",
    scope: "bank:read",
    sub: "owner",
    aud: url,
    iss: "https://auth.example.org/",
    ...extra,
  })
    .setProtectedHeader({ alg: "RS256" })
    .setIssuedAt()
    .setExpirationTime("2m")
    .sign(privateKey);
const amount = (minorUnits) => ({ currency: "GBP", minorUnits });
const row = (direction, n, name) => ({
  feedItemUid: crypto.randomUUID(),
  amount: amount(n),
  direction,
  status: "SETTLED",
  settlementTime: "2026-01-02T12:00:00Z",
  transactionTime: "2026-01-01T12:00:00Z",
  counterPartyName: name,
  userNote: "omit",
});
const a = row("IN", 151, "Acom");
const mock = async (u, o) => {
  assert.equal(o.method, "GET");
  assert.ok(u.startsWith("https://api.starlingbank.com/api/v2/"));
  return Response.json(
    u.endsWith("balance")
      ? { effectiveBalance: amount(50), clearedBalance: amount(40) }
      : { feedItems: [a, a, row("OUT", 101, "Shop")] },
  );
};
const dates = { from: "2026-01-01", to: "2026-01-31" };
const call = (
  auth,
  method = "tools/list",
  params = {},
  request = mock,
  env = e,
) =>
  handle(
    new Request(url, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        authorization: "Bearer " + auth,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    env,
    request,
    publicKey,
  );
test("closed without config", async () =>
  assert.equal((await handle(new Request(url), {})).status, 503));
test("rejects unauthorised requests", async () => {
  for (const t of [
    "",
    "fake",
    ...(await Promise.all(
      [
        { sub: "other" },
        { scope: "other" },
        { azp: "other" },
        { aud: "other" },
        { iss: "other" },
      ].map(token),
    )),
  ])
    assert.equal((await call(t)).status, 401);
});
test("lists exactly seven read tools", async () => {
  const data = await (await call(await token())).json();
  assert.deepEqual(data.result.tools.map((t) => t.name).sort(), [
    "get_accounts",
    "get_balance",
    "get_cashflow",
    "get_expenses",
    "get_income",
    "get_transactions",
    "search_transactions",
  ]);
});
for (const [name, args, expected] of [
  ["get_balance", {}, "effectiveBalance"],
  ["get_cashflow", dates, '"netPence":"50"'],
  ["get_transactions", { ...dates, search: "acom" }, '"count":1'],
]) {
  test(name, async () => {
    const r = await call(await token(), "tools/call", {
      name,
      arguments: args,
    });
    const data = (await r.json()).result;
    assert.ok(data.content[0].text.includes(expected), JSON.stringify(data));
    assert.ok(!data.content[0].text.includes("omit"));
    assert.match(r.headers.get("cache-control"), /no-store/);
  });
}
test("blocks preview live access and oversized windows", async () => {
  let count = 0;
  const b = bank(
    { ...e, BANK_MODE: "live", VERCEL_ENV: "preview" },
    () => count++,
  );
  await assert.rejects(b.get_balance());
  await assert.rejects(
    bank(e, () => count++).get_cashflow({ ...dates, to: "2027-02-01" }),
  );
  assert.equal(count, 0);
});
test("hides upstream errors", async () => {
  const r = await call(
    await token(),
    "tools/call",
    { name: "get_balance", arguments: {} },
    () => {
      throw Error("private upstream error");
    },
  );
  const data = await r.json();
  assert.ok(data.result.isError);
  assert.ok(!JSON.stringify(data).includes("private upstream"));
});
test("restrict account discovery to configured account and fields", async () => {
  const account = {
    accountUid: e.STARLING_ACCOUNT_UID,
    currency: "GBP",
    accountType: "PRIMARY",
  };
  const b = bank(e, async () =>
    Response.json({
      accounts: [
        { ...account, accountUid: "unrelated" },
        { ...account, extra: "sensitive" },
      ],
    }),
  );
  assert.deepEqual(await b.get_accounts(), { accounts: [account] });
});
test("income, expenditure and filtered search through MCP", async () => {
  for (const [name, args, expected] of [
    ["get_income", {}, "151"],
    ["get_expenses", {}, "101"],
    ["search_transactions", { search: "CoM", minPence: 152 }, 0],
  ]) {
    const r = await call(await token(), "tools/call", {
      name,
      arguments: { ...dates, ...args },
    });
    const data = (await r.json()).result.structuredContent;
    assert.equal(data.totalPence ?? data.count, expected);
  }
});
test("London day includes 23 hours when clocks advance", async () => {
  const b = bank(e, async (u) => {
    const query = new URL(u).searchParams;
    assert.equal(
      query.get("minTransactionTimestamp"),
      "2026-03-29T00:00:00.000Z",
    );
    assert.equal(
      query.get("maxTransactionTimestamp"),
      "2026-03-29T22:59:59.999Z",
    );
    return Response.json({ feedItems: [] });
  });
  await b.get_transactions({ from: "2026-03-29", to: "2026-03-29" });
});
test("multi-window reads deduplicate and never silently return partial totals", async () => {
  let n = 0;
  const b = bank(e, async () =>
    Response.json({ feedItems: [a], hasMore: ++n === 4 }),
  );
  const range = { ...dates, to: "2026-05-01" };
  assert.equal((await b.get_cashflow(range)).netPence, "151");
  await assert.rejects(b.get_cashflow(range));
});
test("pagination and category filters", async () => {
  const feedItems = [a, row("IN", 5, "Test"), row("OUT", 10, "Test")];
  const b = bank(e, async () =>
    Response.json({
      feedItems,
    }),
  );
  const first = await b.get_transactions({
    ...dates,
    limit: 1,
    direction: "IN",
  });
  const next = await b.get_transactions({
    ...dates,
    limit: 1,
    direction: "IN",
    offset: first.nextOffset,
  });
  assert.equal(first.count, 2);
  assert.equal(next.nextOffset, null);
  assert.notEqual(first.items[0].feedItemUid, next.items[0].feedItemUid);
  assert.equal(
    (await b.get_transactions({ ...dates, category: "OTHER" })).count,
    0,
  );
});
test("kill switch denies even a configured deployment", async () => {
  assert.equal(
    (await handle(new Request(url), { ...e, BANK_ENABLED: "false" })).status,
    503,
  );
});
test("MCP initialises and rejects account overrides and write tools", async () => {
  const t = await token();
  const init = await call(t, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  });
  assert.equal((await init.json()).result.serverInfo.name, "doorly-banking");
  let requests = 0;
  for (const name of ["get_balance", "transfer"]) {
    const r = await call(
      t,
      "tools/call",
      { name, arguments: { accountUid: "other" } },
      () => requests++,
    );
    const data = await r.json();
    assert.ok(data.error || data.result.isError);
  }
  assert.equal(requests, 0);
});
test("Starling paths, account scope, total balances and settlement ordering", async () => {
  const id = "bbccbbcc-bbcc-bbcc-bbcc-bbccbbccbbcc";
  const calls = [];
  const client = bank({ ...e, STARLING_ACCOUNT_UID: id }, async (url, opts) => {
    const u = new URL(url);
    assert.equal(opts.headers.Authorization, "Bearer " + e.STARLING_TOKEN);
    assert.equal(opts.method, "GET");
    calls.push(u.pathname);
    if (u.pathname.endsWith("/accounts"))
      return Response.json({
        accounts: [{ accountUid: id, currency: "GBP", accountType: "PRIMARY" }],
      });
    if (u.pathname.endsWith("/balance"))
      return Response.json({
        effectiveBalance: amount(80),
        clearedBalance: amount(90),
        totalEffectiveBalance: amount(115),
        totalClearedBalance: amount(125),
      });
    assert.equal(
      u.searchParams.get("minTransactionTimestamp"),
      "2026-01-01T00:00:00.000Z",
    );
    assert.equal(
      u.searchParams.get("maxTransactionTimestamp"),
      "2026-01-31T23:59:59.999Z",
    );
    return Response.json({
      feedItems: [
        a,
        {
          ...row("OUT", 42, "Delayed"),
          transactionTime: "2025-12-30T12:00:00Z",
          settlementTime: "2026-01-03T12:00:00Z",
        },
      ],
    });
  });
  await client.get_accounts();
  const balance = await client.get_balance();
  assert.equal(balance.totalEffectiveBalance.minorUnits, 115);
  assert.equal(balance.effectiveBalance.minorUnits, 80);
  assert.equal(
    (await client.get_transactions(dates)).items[0].counterPartyName,
    "Delayed",
  );
  assert.deepEqual(calls, [
    "/api/v2/accounts",
    "/api/v2/accounts/" + id + "/balance",
    "/api/v2/feed/account/" + id + "/settled-transactions-between",
  ]);
});
test("rejects incomplete settled reports and unexpected currencies", async () => {
  for (const data of [
    { feedItems: [a], links: { next: "more" } },
    { feedItems: [{ ...a, status: "PENDING" }] },
    { feedItems: [{ ...a, amount: { currency: "EUR", minorUnits: 1 } }] },
  ]) {
    await assert.rejects(
      bank(e, async () => Response.json(data)).get_cashflow(dates),
    );
  }
});

import { payment, paymentMode } from "./payments.mjs";
import {
  generateKeyPairSync,
  verify as verifySignature,
  createHash,
} from "node:crypto";
const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = {
  ...e,
  BANK_PAYMENT_PILOT: "true",
  BANK_PAT_CONSENT_CONFIRMED: "true",
  BANK_PILOT_SUBMIT: "true",
  STARLING_PAYMENT_TOKEN: "fake-separate",
  BANK_PILOT_DATABASE_URL: "mock",
  STARLING_PAYMENT_KEY_UID: crypto.randomUUID(),
  STARLING_PAYMENT_KEY_BASE64: Buffer.from(
    pair.privateKey.export({ type: "pkcs8", format: "pem" }),
  ).toString("base64"),
};
const uid = crypto.randomUUID(),
  other = crypto.randomUUID();
const details = {
  amountPence: 500000,
  reference: "INV 123-A",
  payeeAccountUid: uid,
};
function fixture() {
  const rows = new Map(),
    order = crypto.randomUUID(),
    calls = [];
  const account = {
    payeeAccountUid: uid,
    accountIdentifier: "00000001",
    bankIdentifier: "000000",
    bankIdentifierType: "SORT_CODE",
    countryCode: "GB",
    payeeChannelType: "BANK_ACCOUNT",
  };
  const state = { account, calls, rows };
  const open = async () => ({
    close: async () => {},
    read: async (id) => rows.get(id),
    reserve: async (id, recipient, amount_pence, reference) => {
      if (state.full) throw Object.assign(Error(), { code: "P5001" });
      if (rows.has(id)) return false;
      rows.set(id, { recipient, amount_pence, reference });
      return true;
    },
    save: async (id, order_uid) => Object.assign(rows.get(id), { order_uid }),
  });
  const request = async (url, options) => {
    assert.equal(new URL(url).host, "api.starlingbank.com");
    assert.equal(options.redirect, "error");
    if (url.endsWith("/payees"))
      return Response.json({
        payees: [
          {
            payeeName: "Sample Supplier",
            accounts: [
              account,
              {
                ...account,
                payeeAccountUid: other,
                accountIdentifier: "00000002",
              },
              { ...account, countryCode: "US" },
            ],
          },
        ],
      });
    if (url.endsWith("/accounts"))
      return Response.json({
        accounts: [
          {
            accountUid: e.STARLING_ACCOUNT_UID,
            currency: "GBP",
            accountType: "PRIMARY",
            defaultCategory: crypto.randomUUID(),
          },
        ],
      });
    if (options.method === "PUT") {
      calls.push({ ...options, url });
      if (state.timeout) throw Error();
      return Response.json({ paymentOrderUid: order });
    }
    const detail = {
      payeeAccountUid: uid,
      amount: amount(details.amountPence),
      reference: state.mismatch ? "Other" : details.reference,
      paymentOrderUid: order,
    };
    return Response.json(
      url.endsWith("/payments")
        ? {
            payments: [
              {
                ...detail,
                paymentStatusDetails: { paymentStatus: "ACCEPTED" },
                completedAt: new Date().toISOString(),
                rejectedAt: null,
              },
            ],
          }
        : detail,
    );
  };
  state.run = (action, args) => payment(env, request, action, args, open);
  state.preview = async () => {
    const { expiresAt, requestId, previewProof, status } = await state.run(
      "preview_payment",
      details,
    );
    assert.equal(status, "PREVIEW_ONLY");
    return {
      ...details,
      environment: "live",
      expiresAt,
      requestId,
      previewProof,
    };
  };
  return state;
}
test("payment consent and deployment gates", async () => {
  assert.equal(paymentMode({ ...env, VERCEL_ENV: "preview" }), undefined);
  assert.equal(
    paymentMode({ ...env, BANK_PAT_CONSENT_CONFIRMED: "false" }),
    undefined,
  );
  for (const scope of ["bank:read", "bank:read bank:payments"]) {
    const auth = await token({ scope });
    const list = (await (await call(auth, "tools/list", {}, mock, env)).json())
      .result.tools;
    assert.equal(
      list.some((t) => t.name === "submit_space_transfer"),
      scope.includes("payments"),
    );
    assert.equal(
      list.some((t) => t.name === "submit_payment"),
      scope.includes("payments"),
    );
    assert.ok(
      list
        .find((t) => t.name === "search_payees")
        ._meta.securitySchemes[0].scopes.includes("bank:payments"),
    );
    if (scope === "bank:read") {
      const r = await call(
        auth,
        "tools/call",
        { name: "preview_payment", arguments: details },
        mock,
        env,
      );
      assert.match(
        (await r.json()).result._meta["mcp/www_authenticate"][0],
        /insufficient_scope/,
      );
    }
  }
});
test("partial name search returns masked choices and filters non-UK accounts", async () => {
  const f = fixture(),
    r = await f.run("search_payees", { query: "pLe SuP" });
  assert.equal(r.count, 2);
  assert.deepEqual(
    r.items.map((x) => x.lastFour),
    ["0001", "0002"],
  );
  assert.ok(!JSON.stringify(r).includes("00000001"));
  assert.equal((await f.run("search_payees", { query: "absent" })).count, 0);
  assert.equal(
    (
      await f.run("preview_payment", {
        ...details,
        payeeAccountUid: other,
        amountPence: 1,
      })
    ).lastFour,
    "0002",
  );
  assert.equal(f.calls.length, 0);
});
test("enforce limits and exact invoice references", async () => {
  const f = fixture();
  for (const amountPence of [0, 0.1, -1, "10", 500001])
    await assert.rejects(f.run("preview_payment", { ...details, amountPence }));
  for (const reference of ["", "   ", "a".repeat(19), " INV", "a\nb", "<>"])
    await assert.rejects(f.run("preview_payment", { ...details, reference }));
  assert.equal(
    (await f.run("preview_payment", { ...details, reference: "A".repeat(18) }))
      .status,
    "PREVIEW_ONLY",
  );
});
test("changed details, expired proofs and changed destination fail closed", async () => {
  const f = fixture(),
    a = await f.preview();
  for (const patch of [
    { payeeAccountUid: other },
    { amountPence: 20 },
    { reference: "Other" },
    { requestId: crypto.randomUUID() },
    { expiresAt: 1 },
  ]) {
    assert.equal(
      (await f.run("submit_payment", { ...a, ...patch })).status,
      "UNVERIFIED_DO_NOT_RETRY",
    );
  }
  f.account.accountIdentifier = "10000001";
  assert.equal(
    (await f.run("submit_payment", a)).status,
    "UNVERIFIED_DO_NOT_RETRY",
  );
  assert.equal(f.calls.length, 0);
  assert.equal(f.rows.size, 0);
});
test("one signed request across races, status verified against original details", async () => {
  const f = fixture(),
    a = await f.preview();
  await Promise.all([f.run("submit_payment", a), f.run("submit_payment", a)]);
  assert.equal(f.calls.length, 1);
  const { headers: h, body } = f.calls[0];
  const msg =
    "(request-target): put " +
    new URL(f.calls[0].url).pathname +
    "\nDate: " +
    h.Date +
    "\nDigest: " +
    h.Digest;
  assert.ok(
    verifySignature(
      "RSA-SHA256",
      Buffer.from(msg),
      pair.publicKey,
      Buffer.from(
        h.Authorization.split('signature="')[1].slice(0, -1),
        "base64",
      ),
    ),
  );
  assert.equal(h.Digest, createHash("sha512").update(body).digest("base64"));
  assert.equal(JSON.parse(body).reference, details.reference);
  assert.equal(JSON.parse(body).amount.minorUnits, 500000);
  const status = () => f.run("payment_status", { requestId: a.requestId });
  assert.equal((await status()).status, "BANK_REPORTED_COMPLETED");
  f.mismatch = true;
  assert.equal((await status()).status, "UNVERIFIED_DO_NOT_RETRY");
});
test("daily refusal never sends and timeouts consume the reservation", async () => {
  const f = fixture(),
    a = await f.preview();
  f.full = true;
  assert.equal(
    (await f.run("submit_payment", a)).status,
    "DAILY_LIMIT_EXCEEDED_NOT_SUBMITTED",
  );
  assert.equal(f.calls.length, 0);
  f.full = false;
  f.timeout = true;
  for (let i = 0; i < 2; i++)
    assert.equal(
      (await f.run("submit_payment", a)).status,
      "UNVERIFIED_DO_NOT_RETRY",
    );
  assert.equal(f.calls.length, 1);
});

function spaceFixture(settings = env) {
  const state = {
    main: 800000,
    saved: 700000,
    writes: [],
    name: "Refinance",
    uncertain: false,
  };
  const used = new Set();
  const open = async () => ({
    close: async () => {},
    reserveSpace: async (id) => {
      if (used.has(id)) return false;
      used.add(id);
      return true;
    },
  });
  const request = async (url, o) => {
    if (o.method === "GET")
      assert.equal(o.headers.Authorization, "Bearer " + env.STARLING_TOKEN);
    else
      assert.ok(
        o.headers.Authorization.startsWith(
          "Bearer " + env.STARLING_PAYMENT_TOKEN + ";Signature",
        ),
      );
    const base =
      "https://api.starlingbank.com/api/v2/account/" +
      e.STARLING_ACCOUNT_UID +
      "/savings-goals";
    if (url === base)
      return Response.json({
        savingsGoalList: [
          {
            savingsGoalUid: uid,
            name: state.name,
            totalSaved: amount(state.saved),
            target: state.target,
            savedPercentage: state.percentage,
          },
          { savingsGoalUid: other, name: "Refinance 2", totalSaved: amount(0) },
        ],
      });
    if (
      url ===
      "https://api.starlingbank.com/api/v2/accounts/" +
        e.STARLING_ACCOUNT_UID +
        "/balance"
    )
      return Response.json({ effectiveBalance: amount(state.main) });
    state.writes.push(url);
    assert.equal(o.method, "PUT");
    assert.ok(o.headers.Authorization.includes(";Signature"));
    if (state.uncertain) throw Error();
    const n =
      JSON.parse(o.body).amount.minorUnits *
      (url.includes("/withdraw-money/") ? 1 : -1);
    state.main += n;
    state.saved -= n;
    return Response.json({ success: true });
  };
  state.run = (action, args) => payment(settings, request, action, args, open);
  state.preview = async (direction = "to_main", amountPence = 600000) => {
    const args = { spaceUid: uid, direction, amountPence };
    const { requestId, expiresAt, previewProof } = await state.run(
      "preview_space_transfer",
      args,
    );
    return { ...args, requestId, expiresAt, previewProof };
  };
  state.send = (args) => state.run("submit_space_transfer", args);
  return state;
}
test("Spaces list, case insensitive partial and ambiguous search", async () => {
  const s = spaceFixture();
  assert.equal((await s.run("search_spaces", {})).count, 2);
  assert.equal(
    (await s.run("search_spaces", { query: "FiNa" })).items[0].balancePence,
    700000,
  );
  assert.equal((await s.run("search_spaces", { query: "other" })).count, 0);
  assert.equal(s.writes.length, 0);
});
test("both directions, no external cap and replay protection", async () => {
  for (const direction of ["to_main", "to_space"]) {
    const s = spaceFixture(),
      args = await s.preview(direction);
    assert.equal(s.writes.length, 0);
    const results = await Promise.all([s.send(args), s.send(args)]);
    assert.equal(
      results.filter((r) => r.status === "TRANSFER_VERIFIED").length,
      1,
    );
    assert.equal(s.writes.length, 1);
    assert.ok(
      s.writes[0].endsWith(
        "/" +
          uid +
          "/" +
          (direction === "to_main" ? "withdraw-money" : "add-money") +
          "/" +
          args.requestId,
      ),
    );
    assert.equal(s.main, direction === "to_main" ? 1400000 : 200000);
  }
});
test("insufficient funds, altered and stale previews fail closed", async () => {
  const s = spaceFixture(),
    a = await s.preview();
  for (const patch of [
    { amountPence: 2 },
    { direction: "to_space" },
    { expiresAt: 0 },
    { requestId: crypto.randomUUID() },
  ])
    assert.equal(
      (await s.send({ ...a, ...patch })).status,
      "STALE_PREVIEW_STOP",
    );
  s.main++;
  assert.equal((await s.send(a)).status, "STALE_PREVIEW_STOP");
  s.saved = 0;
  assert.equal((await s.send(a)).status, "INSUFFICIENT_FUNDS_NO_TRANSFER");
  await assert.rejects(s.preview("to_space", 0));
  assert.equal(s.writes.length, 0);
});
test("uncertain transfer cannot be repeated", async () => {
  const s = spaceFixture(),
    args = await s.preview();
  s.uncertain = true;
  for (let i = 0; i < 2; i++)
    assert.equal((await s.send(args)).status, "UNVERIFIED_DO_NOT_RETRY");
  assert.equal(s.writes.length, 1);
});

test("Space search works without payment credentials, transfers stay disabled", async () => {
  const s = spaceFixture({
    ...env,
    STARLING_PAYMENT_TOKEN: undefined,
    BANK_PILOT_DATABASE_URL: undefined,
  });
  assert.equal((await s.run("search_spaces", {})).count, 2);
  await assert.rejects(s.preview());
  for (const STARLING_TOKEN of [undefined, env.STARLING_PAYMENT_TOKEN]) {
    const invalid = spaceFixture({ ...env, STARLING_TOKEN });
    await assert.rejects(invalid.run("search_spaces", {}));
    await assert.rejects(invalid.preview());
  }
});
test("failed Space read never retries with payment token", async () => {
  const calls = [];
  await assert.rejects(
    payment(
      env,
      async (_, o) => {
        calls.push(o.headers.Authorization);
        return new Response(null, { status: 403 });
      },
      "search_spaces",
      {},
    ),
  );
  assert.deepEqual(calls, ["Bearer " + env.STARLING_TOKEN]);
});

test("Space search reports exact top-ups and distinguishes omitted targets", async () => {
  const s = spaceFixture();
  s.target = amount(900000);
  s.percentage = 77;
  const { items } = await s.run("search_spaces", { query: "refin" });
  assert.equal(items[0].targetPence, 900000);
  assert.equal(items[0].remainingToTargetPence, 200000);
  assert.equal(items[0].savedPercentage, 77);
  assert.equal(items[1].targetPence, null);
  assert.equal(items[1].remainingToTargetPence, null);
  assert.equal(items[1].savedPercentage, null);
  assert.equal(s.writes.length, 0);
});
test("Space funding handles absent percentages, exact, excess and zero targets", async () => {
  const s = spaceFixture();
  const first = async () => (await s.run("search_spaces", {})).items[0];
  s.target = amount(900000);
  assert.equal((await first()).savedPercentage, 77.78);
  for (const n of [700000, 600000, 0]) {
    s.target = amount(n);
    assert.equal((await first()).remainingToTargetPence, 0);
  }
  assert.equal((await first()).savedPercentage, null);
  s.target = null;
  assert.equal((await first()).remainingToTargetPence, null);
  s.target = { currency: "EUR", minorUnits: 700000 };
  await assert.rejects(first());
  const preview = await s.preview();
  assert.equal((await s.send(preview)).status, "TRANSFER_VERIFIED");
});
