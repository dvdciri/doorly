import { z } from "zod";
const money = z.object({
  currency: z.literal("GBP"),
  minorUnits: z.number().int(),
});
const balance = z.object({
  pendingTransactions: money.optional(),
  totalClearedBalance: money.optional(),
  totalEffectiveBalance: money.optional(),
  effectiveBalance: money,
  clearedBalance: money,
});
const item = z.object({
  feedItemUid: z.string(),
  amount: money,
  direction: z.enum(["IN", "OUT"]),
  status: z.literal("SETTLED"),
  transactionTime: z.iso.datetime({ offset: true }),
  settlementTime: z.iso.datetime({ offset: true }),
  source: z.string().optional(),
  counterPartyName: z.string().nullish(),
  reference: z.string().nullish(),
  spendingCategory: z.string().nullish(),
});
export const range = { from: z.iso.date(), to: z.iso.date() };
const day = 86400000;
const london = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London",
  hour: "2-digit",
  hourCycle: "h23",
});
// UK offset at UTC midnight for modern Starling dates is zero or one hour.
export function midnight(ms) {
  return new Date(ms - Number(london.format(ms)) * 3600000).toISOString();
}
export const filters = {
  ...range,
  search: z.string().trim().min(1).max(100).optional(),
  category: z.string().max(100).optional(),
  minPence: z.number().int().nonnegative().optional(),
  maxPence: z.number().int().nonnegative().optional(),
  direction: z.enum(["IN", "OUT"]).optional(),
};
export const paging = {
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(100).optional(),
};
function page(list, { offset = 0, limit = 50 }) {
  return {
    count: list.length,
    nextOffset: offset + limit < list.length ? offset + limit : null,
    items: list.slice(offset, offset + limit),
  };
}
function sum(list) {
  return list.reduce((s, x) => s + BigInt(x.amount.minorUnits), 0n);
}
export function draftsEnabled(e) {
  return e.BANK_MODE === "sandbox" && e.VERCEL_ENV !== "production" &&
    e.BANK_SANDBOX_DRAFTS === "true";
}
export function bank(e = process.env, request = fetch) {
  async function get(path) {
    const {
      STARLING_TOKEN: token,
      STARLING_ACCOUNT_UID: id,
      BANK_MODE: mode,
    } = e;
    if (
      e.BANK_ENABLED !== "true" ||
      !token ||
      !z.guid().safeParse(id).success ||
      !["sandbox", "live"].includes(mode) ||
      (mode === "live" && e.VERCEL_ENV !== "production")
    )
      throw Error();
    const root =
      mode === "live"
        ? "https://api.starlingbank.com"
        : "https://api-sandbox.starlingbank.com";
    const res = await request(root + "/api/v2/" + path.replace("{id}", id), {
      method: "GET",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(10000),
      headers: {
        Authorization: "Bearer " + token,
        Accept: "application/json",
        "User-Agent": "Doorly Banking/1.0",
      },
    });
    if (!res.ok) throw Error();
    return res.json();
  }
  async function sandboxPayees() {
    if (!draftsEnabled(e)) throw Error();
    const account = z.object({ payeeAccountUid: z.guid() });
    const payee = z.object({
      payeeName: z.string().min(1),
      accounts: z.array(account),
    });
    const { payees } = z.object({ payees: z.array(payee) }).parse(await get("payees"));
    return payees.flatMap(({ payeeName, accounts }) =>
      accounts.map(({ payeeAccountUid }) => ({ payeeName, payeeAccountUid })),
    );
  }
  async function rows(args) {
    const {
      from,
      to,
      minPence = 0,
      maxPence = Number.MAX_SAFE_INTEGER,
      search,
      category,
      direction,
    } = args;
    const first = Date.parse(from),
      end = Date.parse(to) + day;
    if (!(
      first >= Date.UTC(2014, 0, 1) &&
      end > first &&
      end - first <= 366 * day &&
      minPence <= maxPence
    ))
      throw Error();
    const unique = new Map();
    for (let start = first; start < end; start += 90 * day) {
      const stop = Math.min(end, start + 90 * day);
      const q = new URLSearchParams({
        minTransactionTimestamp: midnight(start),
        maxTransactionTimestamp: new Date(
          Date.parse(midnight(stop)) - 1,
        ).toISOString(),
      });
      const data = await get(
        "feed/account/{id}/settled-transactions-between?" + q,
      );
      if (data.links?.next || data.nextPage || data.nextCursor || data.hasMore)
        throw Error();
      for (const x of z.array(item).parse(data.feedItems))
        unique.set(x.feedItemUid, x);
    }
    return [...unique.values()]
      .filter(
        (x) =>
          (!direction || direction === x.direction) &&
          (!category || category === x.spendingCategory) &&
          x.amount.minorUnits >= minPence &&
          x.amount.minorUnits <= maxPence &&
          (!search ||
            [x.counterPartyName, x.reference].some((v) =>
              v?.toLowerCase().includes(search.toLowerCase()),
            )),
      )
      .sort(
        (a, b) =>
          Date.parse(b.settlementTime) - Date.parse(a.settlementTime) ||
          a.feedItemUid.localeCompare(b.feedItemUid),
      );
  }
  async function transactions(args) {
    return page(await rows(args), args);
  }
  function report(direction) {
    return async (args) => {
      const list = await rows({ ...args, direction });
      const groups = new Map();
      for (const x of list) {
        const key = x[args.groupBy || "counterPartyName"] || "Unspecified";
        groups.set(key, (groups.get(key) || 0n) + BigInt(x.amount.minorUnits));
      }
      const totals = [...groups]
        .map(([label, n]) => ({ label, pence: String(n) }))
        .sort(
          (a, b) =>
            a.pence.length - b.pence.length || a.pence.localeCompare(b.pence),
        )
        .reverse();
      return {
        currency: "GBP",
        direction,
        transactionCount: list.length,
        totalPence: String(sum(list)),
        groups: page(totals, args),
      };
    };
  }
  return {
    list_sandbox_payees: async () => ({ items: await sandboxPayees() }),
    preview_sandbox_payment: async ({ payeeAccountUid, amountPence, reference }) => {
      const matches = (await sandboxPayees()).filter(
        (item) => item.payeeAccountUid === payeeAccountUid,
      );
      if (matches.length !== 1) throw Error();
      return {
        status: "DRAFT_ONLY_NOT_SUBMITTED",
        recipient: matches[0],
        amount: { currency: "GBP", minorUnits: amountPence },
        reference,
      };
    },
    get_accounts: async () => {
      const schema = z.object({
        accountUid: z.string(),
        accountType: z.string(),
        currency: z.literal("GBP"),
        name: z.string().optional(),
      });
      const result = await get("accounts");
      const account = schema.parse(
        result.accounts.find((x) => x.accountUid === e.STARLING_ACCOUNT_UID),
      );
      return { accounts: [account] };
    },
    get_balance: async () => balance.parse(await get("accounts/{id}/balance")),
    get_transactions: transactions,
    search_transactions: transactions,
    get_income: report("IN"),
    get_expenses: report("OUT"),
    get_cashflow: async (args) => {
      const list = await rows(args);
      const incoming = sum(list.filter((x) => x.direction === "IN")),
        outgoing = sum(list.filter((x) => x.direction === "OUT"));
      return {
        from: args.from,
        to: args.to,
        count: list.length,
        currency: "GBP",
        incomingPence: String(incoming),
        outgoingPence: String(outgoing),
        netPence: String(incoming - outgoing),
      };
    },
  };
}
