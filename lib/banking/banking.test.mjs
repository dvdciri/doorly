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
  BANK_MODE: "sandbox",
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
  assert.ok(u.startsWith("https://api-sandbox.starlingbank.com/api/v2/"));
  return Response.json(
    u.endsWith("balance")
      ? { effectiveBalance: amount(50), clearedBalance: amount(40) }
      : { feedItems: [a, a, row("OUT", 101, "Shop")] },
  );
};
const dates = { from: "2026-01-01", to: "2026-01-31" };
const call = (auth, method = "tools/list", params = {}, request = mock, env = e) =>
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
  const b = bank(e, async () =>
    Response.json({
      feedItems: [a, row("IN", 5, "Test"), row("OUT", 10, "Test")],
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

test("sandbox drafts only read saved accounts and cannot submit", async () => {
  const env = { ...e, BANK_SANDBOX_DRAFTS: "true" };
  const id = crypto.randomUUID();
  const auth = await token();
  const requests = [];
  const read = async (url, options) => {
    requests.push([url, options.method]);
    return Response.json({ payees: [{ payeeName: "Test", accounts: [
      { payeeAccountUid: id, accountNumber: "hidden" },
    ] }] });
  };
  const run = async (name, args) => (await (await call(auth, "tools/call",
    { name, arguments: args }, read, env)).json()).result;
  const list = await run("list_sandbox_payees", {});
  assert.deepEqual(list.structuredContent.items, [{ payeeName: "Test", payeeAccountUid: id }]);
  const args = { payeeAccountUid: id, amountPence: 123, reference: "TEST" };
  const preview = (patch) => run("preview_sandbox_payment", { ...args, ...patch });
  const draft = (await preview({})).structuredContent;
  assert.equal(draft.status, "DRAFT_ONLY_NOT_SUBMITTED");
  assert.equal(draft.amount.minorUnits, 123);
  for (const patch of [{ amountPence: 0 }, { amountPence: 1.2 }, { submit: true },
    { reference: " " }, { payeeAccountUid: crypto.randomUUID() }]) {
    assert.equal((await preview(patch)).isError, true);
  }
  assert.deepEqual(requests, Array(3).fill(["https://api-sandbox.starlingbank.com/api/v2/payees", "GET"]));
  for (const patch of [{ BANK_MODE: "live" }, { VERCEL_ENV: "production" }]) {
    const res = await call(auth, "tools/list", {}, read, { ...env, ...patch });
    assert.equal((await res.json()).result.tools.length, 7);
  }
});
