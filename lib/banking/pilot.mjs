import { createHash, sign, randomUUID, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import pg from "pg";

const guid = z.guid();
const reference = "DOORLY TEST";
const digest = (data) => createHash("sha512").update(data).digest("base64");

export function pilotMode(e) {
  if (e.BANK_ENABLED !== "true" || e.BANK_PAYMENT_PILOT !== "true") return;
  if (e.BANK_MODE === "sandbox" && ["preview", "development"].includes(e.VERCEL_ENV)) return "sandbox";
  if (e.BANK_MODE === "live" && e.VERCEL_ENV === "production" &&
      e.BANK_PAT_CONSENT_CONFIRMED === "true") return "live";
}

// One durable slot per preview. An uncertain result consumes it too.
async function ledger(url) {
  const db = new pg.Client({ connectionString: url, connectionTimeoutMillis: 4000, query_timeout: 5000 });
  await db.connect();
  return {
    close: () => db.end(),
    async reserve(id, recipient) {
      return (await db.query(
        "INSERT INTO doorly_payment_pilot (id,recipient) VALUES ($1,$2) ON CONFLICT DO NOTHING",
        [id, recipient])).rowCount === 1;
    },
    async save(id, order) {
      await db.query("UPDATE doorly_payment_pilot SET order_uid=$2 WHERE id=$1 AND order_uid IS NULL", [id, order]);
    },
    async read(id) {
      return (await db.query("SELECT recipient,order_uid FROM doorly_payment_pilot WHERE id=$1", [id])).rows[0];
    },
  };
}

export async function pilot(e, request, action, open = ledger, args = {}) {
  const mode = pilotMode(e);
  if (!mode) throw Error();
  const root = mode === "live" ? "https://api.starlingbank.com" : "https://api-sandbox.starlingbank.com";
  const source = guid.parse(e.STARLING_ACCOUNT_UID).toLowerCase();
  const recipient = guid.parse(e.BANK_PILOT_PAYEE_ACCOUNT_UID).toLowerCase();
  const token = e.STARLING_PAYMENT_TOKEN;
  if (!token || token === e.STARLING_TOKEN || !e.BANK_PILOT_DATABASE_URL) throw Error();
  const amountPence = args.amountPence ?? 100;
  if (!Number.isInteger(amountPence) || amountPence < 1 || amountPence > 100) throw Error();
  const legacy = action === "status" && args.requestId === undefined;
  if (action === "status" && legacy !== (args.amountPence === undefined)) throw Error();
  const requestId = action === "preview" ? randomUUID() : args.requestId;
  if (!legacy) z.uuidv4().parse(requestId);
  const id = createHash("sha256").update(legacy ? "pilot-v1/" + mode + "/" + source :
    ["pilot-v2", mode, source, requestId].join("/")).digest("hex").slice(0,32);
  const proof = expires => createHmac("sha256", token)
    .update(JSON.stringify([id, recipient, reference, "GBP", amountPence, expires])).digest();
  if (action === "submit") {
    const expires = args.expiresAt;
    if (!Number.isSafeInteger(expires) || expires <= Date.now() || args.amountPence !== amountPence ||
        args.payeeAccountUid !== recipient || args.environment !== mode || args.reference !== reference ||
        !timingSafeEqual(proof(expires), Buffer.from(args.previewProof, "hex"))) throw Error();
  }
  const headers = { Authorization: "Bearer " + token, Accept: "application/json", "User-Agent": "Doorly/1.0" };
  async function api(path, options = {}) {
    const r = await request(root + path, { method: "GET", headers, ...options,
      redirect: "error", cache: "no-store", signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw Error();
    return r.json();
  }
  const db = await open(e.BANK_PILOT_DATABASE_URL);
  const unknown = { status: "UNVERIFIED_DO_NOT_RETRY", environment: mode };
  try {
    const row = await db.read(id);
    if (row) {
      if (row.recipient !== recipient || !row.order_uid) return unknown;
      const order = guid.parse(row.order_uid);
      const path = "/api/v2/payments/local/payment-order/" + order;
      const detail = await api(path);
      const same = x => x.payeeAccountUid === recipient && x.reference === reference &&
        x.amount?.currency === "GBP" && x.amount.minorUnits === amountPence;
      if (detail.paymentOrderUid !== order || !same(detail)) return unknown;
      const { payments } = await api(path + "/payments");
      if (!Array.isArray(payments) || payments.length > 1) return unknown;
      if (!payments.length) return { environment: mode, status: "AWAITING_STATUS" };
      const [p] = payments;
      if (!same(p) || (p.paymentOrderUid && p.paymentOrderUid !== order)) return unknown;
      const completed = p.paymentStatusDetails?.paymentStatus === "ACCEPTED" &&
        Number.isFinite(Date.parse(p.completedAt)) && p.rejectedAt === null;
      return { environment: mode, status: completed ? "BANK_REPORTED_COMPLETED" :
        p.rejectedAt && !p.completedAt ? "REJECTED" : "AWAITING_STATUS" };
    }
    if (action === "status") return { environment: mode, status: "NO_ATTEMPT" };
    const { payees } = await api("/api/v2/payees");
    const matches = payees.flatMap(p => p.accounts.filter(a => a.payeeAccountUid === recipient)
      .map(a => ({ ...a, name: p.payeeName })));
    const [target] = matches;
    if (matches.length !== 1 || target.countryCode !== "GB" || target.payeeChannelType !== "BANK_ACCOUNT" ||
        !/^\d{8}$/.test(target.accountIdentifier) || !target.name) throw Error();
    const preview = { environment: mode, payee: target.name, lastFour: target.accountIdentifier.slice(-4),
      requestId, amountPence, currency: "GBP", reference, payeeAccountUid: recipient };
    if (action === "preview") {
      const expiresAt = Date.now() + 300000;
      return { ...preview, expiresAt, previewProof: proof(expiresAt).toString("hex"), status: "PREVIEW_ONLY" };
    }
    if (action !== "submit" || e.BANK_PILOT_SUBMIT !== "true") throw Error();
    const { accounts } = await api("/api/v2/accounts");
    const account = accounts.find(a => a.accountUid === source && a.currency === "GBP" && a.accountType === "PRIMARY");
    const path = "/api/v2/payments/local/account/" + source + "/category/" + guid.parse(account?.defaultCategory);
    const keyId = guid.parse(e.STARLING_PAYMENT_KEY_UID);
    const body = JSON.stringify({ externalIdentifier: id, destinationPayeeAccountUid: recipient,
      reference, amount: { currency: "GBP", minorUnits: amountPence } });
    const Digest = digest(body);
    const date = new Date().toISOString();
    const message = '(request-target): put ' + path + '\nDate: ' + date + '\nDigest: ' + Digest;
    const signature = sign("RSA-SHA256", Buffer.from(message),
      Buffer.from(e.STARLING_PAYMENT_KEY_BASE64, "base64")).toString("base64");
    const Authorization = headers.Authorization + ';Signature keyid="' + keyId +
      '",algorithm="rsa-sha256",headers="(request-target) Date Digest",signature="' + signature + '"';
    if (Date.now() >= args.expiresAt) throw Error();
    if (!await db.reserve(id, recipient)) return unknown;
    const result = await api(path, { method: "PUT", body,
      headers: { ...headers, Authorization, Date: date, Digest, "Content-Type": "application/json" } });
    if (result.success === false) return unknown;
    await db.save(id, guid.parse(result.paymentOrderUid));
    return { ...preview, status: "SUBMITTED_CHECK_STARLING" };
  } finally {
    await db.close();
  }
}
