import { spaces, spaceSchemas } from "./spaces.mjs";
import {
  createHash,
  sign,
  randomUUID,
  createHmac,
  timingSafeEqual,
} from "node:crypto";
import { z } from "zod";
import pg from "pg";

const guid = z.guid();
const query = z.string().trim().min(2).max(100);
const details = {
  payeeAccountUid: guid,
  amountPence: z.number().int().min(1).max(500000),
  reference: z
    .string()
    .min(1)
    .max(18)
    .regex(/^[A-Za-z0-9 .-]+$/)
    .regex(/[A-Za-z0-9]/)
    .refine((s) => s === s.trim()),
};
export const schemas = {
  ...spaceSchemas,
  search_payees: z.strictObject({
    query,
    offset: z.number().int().nonnegative().default(0),
  }),
  preview_payment: z.strictObject(details),
  submit_payment: z.strictObject({
    ...details,
    environment: z.literal("live"),
    requestId: z.uuidv4(),
    expiresAt: z.number().int(),
    previewProof: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  payment_status: z.strictObject({ requestId: z.uuidv4() }),
};

function savedAccounts({ payees }) {
  return payees.flatMap((p) =>
    p.accounts
      .filter(
        (a) =>
          a.countryCode === "GB" &&
          a.payeeChannelType === "BANK_ACCOUNT" &&
          typeof a.accountIdentifier === "string" &&
          /^\d{8}$/.test(a.accountIdentifier) &&
          a.bankIdentifierType === "SORT_CODE" &&
          /^\d{6}$/.test(a.bankIdentifier) &&
          typeof p.payeeName === "string" &&
          p.payeeName.trim() &&
          guid.safeParse(a.payeeAccountUid).success,
      )
      .map((a) => ({
        payee: p.payeeName,
        lastFour: a.accountIdentifier.slice(-4),
        payeeAccountUid: a.payeeAccountUid,
        destination: [p.payeeUid, a.bankIdentifier, a.accountIdentifier],
      })),
  );
}
const normalize = (s) =>
  s.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, " ");

const digest = (data) => createHash("sha512").update(data).digest("base64");

export function paymentMode(e) {
  if (e.BANK_ENABLED !== "true" || e.BANK_PAYMENT_PILOT !== "true") return;
  if (
    e.BANK_MODE === "live" &&
    e.VERCEL_ENV === "production" &&
    e.BANK_PAT_CONSENT_CONFIRMED === "true"
  )
    return "live";
}

// One durable slot per preview. An uncertain result consumes it too.
export async function ledger(url) {
  const db = new pg.Client({
    connectionString: url,
    connectionTimeoutMillis: 4000,
    query_timeout: 5000,
  });
  await db.connect();
  return {
    close: () => db.end(),
    async reserveSpace(id, uid, direction, pence) {
      return (
        (
          await db.query(
            "INSERT INTO public.doorly_space_transfers(id,space_uid,direction,amount_pence) VALUES($1,$2,$3,$4) ON CONFLICT(id) DO NOTHING",
            [id, uid, direction, pence],
          )
        ).rowCount === 1
      );
    },
    async reserve(id, recipient, amount, reference) {
      return (
        (
          await db.query(
            "INSERT INTO public.doorly_payments (id,recipient,amount_pence,reference) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING",
            [id, recipient, amount, reference],
          )
        ).rowCount === 1
      );
    },
    async save(id, order) {
      await db.query(
        "UPDATE public.doorly_payments SET order_uid=$2 WHERE id=$1 AND order_uid IS NULL",
        [id, order],
      );
    },
    async read(id) {
      return (
        await db.query(
          "SELECT recipient,order_uid,amount_pence,reference FROM public.doorly_payments WHERE id=$1",
          [id],
        )
      ).rows[0];
    },
  };
}

export async function payment(e, request, action, input, open = ledger) {
  const mode = paymentMode(e);
  if (!mode || !Object.hasOwn(schemas, action)) throw Error();
  const args = schemas[action].parse(input);
  const root = "https://api.starlingbank.com";
  const source = guid.parse(e.STARLING_ACCOUNT_UID).toLowerCase();
  const token = e.STARLING_PAYMENT_TOKEN;
  const spaceAction = Object.hasOwn(spaceSchemas, action);
  const readToken = e.STARLING_TOKEN;
  if (spaceAction && !readToken) throw Error();
  if (token && token === readToken) throw Error();
  if (action !== "search_spaces" && (!token || !e.BANK_PILOT_DATABASE_URL))
    throw Error();
  if (action.startsWith("submit_") && e.BANK_PILOT_SUBMIT !== "true")
    throw Error();
  const headers = {
    Authorization: "Bearer " + token,
    Accept: "application/json",
    "User-Agent": "Doorly/1.0",
  };
  async function api(path, options = {}) {
    const r = await request(root + path, {
      method: "GET",
      headers,
      ...options,
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) throw Error();
    return r.json();
  }
  function signPut(path, body) {
    const keyId = guid.parse(e.STARLING_PAYMENT_KEY_UID);
    const Digest = digest(body);
    const date = new Date().toISOString();
    const message =
      "(request-target): put " +
      path +
      "\nDate: " +
      date +
      "\nDigest: " +
      Digest;
    const signature = sign(
      "RSA-SHA256",
      Buffer.from(message),
      Buffer.from(e.STARLING_PAYMENT_KEY_BASE64, "base64"),
    ).toString("base64");
    const Authorization =
      headers.Authorization +
      ';Signature keyid="' +
      keyId +
      '",algorithm="rsa-sha256",headers="(request-target) Date Digest",signature="' +
      signature +
      '"';
    return {
      method: "PUT",
      body,
      headers: {
        ...headers,
        Authorization,
        Date: date,
        Digest,
        "Content-Type": "application/json",
      },
    };
  }
  if (spaceAction)
    return spaces({
      // No fallback to payment credentials if the read token has insufficient scopes.
      get: (path) =>
        api(path, {
          headers: { ...headers, Authorization: "Bearer " + readToken },
        }),
      put: (path, options) => {
        if (options.method !== "PUT") throw Error();
        return api(path, options);
      },
      source,
      token,
      action,
      args,
      open: () => open(e.BANK_PILOT_DATABASE_URL),
      signPut,
    });
  if (action === "search_payees") {
    const matches = savedAccounts(await api("/api/v2/payees")).filter((a) =>
      normalize(a.payee).includes(normalize(args.query)),
    );
    const items = matches
      .slice(args.offset, args.offset + 20)
      .map(({ payee, lastFour, payeeAccountUid }) => ({
        payee,
        lastFour,
        payeeAccountUid,
      }));
    return {
      environment: mode,
      items,
      count: matches.length,
      nextOffset: args.offset + 20 < matches.length ? args.offset + 20 : null,
    };
  }
  const requestId =
    action === "preview_payment" ? randomUUID() : args.requestId;
  const id = createHash("sha256")
    .update(["payment-v3", mode, source, requestId].join("/"))
    .digest("hex")
    .slice(0, 32);
  const db = await open(e.BANK_PILOT_DATABASE_URL);
  const unknown = {
    requestId,
    status: "UNVERIFIED_DO_NOT_RETRY",
    environment: mode,
  };
  try {
    const row = await db.read(id);
    if (action === "payment_status") {
      if (!row) return { environment: mode, requestId, status: "NO_ATTEMPT" };
      if (!row.order_uid) return unknown;
      const { recipient, reference, amount_pence: amountPence } = row;
      const order = guid.parse(row.order_uid);
      const path = "/api/v2/payments/local/payment-order/" + order;
      const detail = await api(path);
      const same = (x) =>
        x.payeeAccountUid === recipient &&
        x.reference === reference &&
        x.amount?.currency === "GBP" &&
        x.amount.minorUnits === amountPence;
      if (detail.paymentOrderUid !== order || !same(detail)) return unknown;
      const { payments } = await api(path + "/payments");
      if (!Array.isArray(payments) || payments.length > 1) return unknown;
      if (!payments.length)
        return { environment: mode, status: "AWAITING_STATUS" };
      const [p] = payments;
      if (!same(p) || (p.paymentOrderUid && p.paymentOrderUid !== order))
        return unknown;
      const completed =
        p.paymentStatusDetails?.paymentStatus === "ACCEPTED" &&
        Number.isFinite(Date.parse(p.completedAt)) &&
        p.rejectedAt === null;
      return {
        environment: mode,
        status: completed
          ? "BANK_REPORTED_COMPLETED"
          : p.rejectedAt && !p.completedAt
            ? "REJECTED"
            : "AWAITING_STATUS",
      };
    }
    if (row) return unknown;
    const { payeeAccountUid: recipient, amountPence, reference } = args;
    const matches = savedAccounts(await api("/api/v2/payees")).filter(
      (a) => a.payeeAccountUid === recipient,
    );
    if (matches.length !== 1) throw Error();
    const [{ payee, lastFour, destination }] = matches;
    const preview = {
      environment: mode,
      payee,
      lastFour,
      requestId,
      amountPence,
      currency: "GBP",
      reference,
      payeeAccountUid: recipient,
    };
    // Re-fetch and bind even the undisplayed account details on every submit.
    const proof = (expires) =>
      createHmac("sha256", token)
        .update(JSON.stringify([id, preview, destination, expires]))
        .digest();
    if (action === "preview_payment") {
      const expiresAt = Date.now() + 300000;
      return {
        ...preview,
        expiresAt,
        previewProof: proof(expiresAt).toString("hex"),
        status: "PREVIEW_ONLY",
      };
    }
    if (
      action !== "submit_payment" ||
      args.expiresAt <= Date.now() ||
      !timingSafeEqual(
        proof(args.expiresAt),
        Buffer.from(args.previewProof, "hex"),
      )
    )
      throw Error();
    const { accounts } = await api("/api/v2/accounts");
    const account = accounts.find(
      (a) =>
        a.accountUid === source &&
        a.currency === "GBP" &&
        a.accountType === "PRIMARY",
    );
    const path =
      "/api/v2/payments/local/account/" +
      source +
      "/category/" +
      guid.parse(account?.defaultCategory);
    const body = JSON.stringify({
      externalIdentifier: id,
      destinationPayeeAccountUid: recipient,
      reference,
      amount: { currency: "GBP", minorUnits: amountPence },
    });
    const options = signPut(path, body);
    if (Date.now() >= args.expiresAt) throw Error();
    // The insert and the daily counter commit together before the bank request.
    try {
      if (!(await db.reserve(id, recipient, amountPence, reference)))
        return unknown;
    } catch (error) {
      if (error.code === "P5001")
        return {
          environment: mode,
          requestId,
          status: "DAILY_LIMIT_EXCEEDED_NOT_SUBMITTED",
        };
      throw error;
    }
    if (Date.now() >= args.expiresAt) return unknown;
    const result = await api(path, options);
    if (result.success === false) return unknown;
    await db.save(id, guid.parse(result.paymentOrderUid));
    return { ...preview, status: "SUBMITTED_CHECK_STARLING" };
  } catch {
    return unknown;
  } finally {
    await db.close();
  }
}
