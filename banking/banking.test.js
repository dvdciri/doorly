import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPair, SignJWT } from "jose";
import { handle } from "./api/mcp.js";
import { bank } from "./bank.js";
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
const url = "https://bank.example.org/mcp";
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
  transactionTime: "2026-01-01T12:00:00Z",
  counterPartyName: name,
  secret: "omit",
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
const call = (auth, method = "tools/list", params = {}, request = mock) =>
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
    e,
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
    accountType: "BUSINESS",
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
