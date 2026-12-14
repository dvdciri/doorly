import { randomBytes } from "node:crypto";
import { allowed } from "../../../../lib/whatsapp/session.mjs";
import { run } from "../../../../lib/whatsapp/service.mjs";
import { z } from "zod";
import { page } from "../../../../lib/whatsapp/page.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 90;
const headers = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};
const deny = () => new Response(null, { status: 403, headers });

export function GET(request) {
  if (!allowed(request)) return deny();
  const nonce = randomBytes(18).toString("base64");
  return new Response(page(nonce), {
    headers: {
      ...headers,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    },
  });
}

export async function POST(request) {
  if (!allowed(request)) return deny();
  const action = request.headers.get("x-doorly-action");
  const chatId = z.string().min(1).max(100);
  const id = z.string().uuid();
  const query = z.string().max(120).optional();
  const offset = z.number().int().min(0).max(2000).optional();
  const schemas = new Map(
    Object.entries({
      pair: {},
      groups: {},
      forget: {},
      sync: { query, offset },
      search: { chatId: chatId.optional(), query, offset },
      older: { chatId },
      draft: { chatId, text: z.string().trim().min(1).max(3000) },
      review: { id },
      approve: { id },
      file: { id: z.string().min(1).max(250) },
    }),
  );
  if (!schemas.has(action)) return deny();
  const input = z
    .strictObject(schemas.get(action))
    .safeParse(await request.json().catch(() => ({})));
  if (!input.success) return new Response(null, { status: 400, headers });
  const cancel = new AbortController();
  const signal = AbortSignal.any([
    cancel.signal,
    request.signal,
    AbortSignal.timeout(65000),
  ]);
  const stream = new ReadableStream({
    cancel() {
      cancel.abort();
    },
    async start(controller) {
      const send = (data) => {
        if (!cancel.signal.aborted)
          controller.enqueue(
            new TextEncoder().encode(JSON.stringify(data) + "\n"),
          );
      };
      try {
        send({ status: "connecting" });
        await run(action, input.data, signal, send);
      } catch (error) {
        send({
          status:
            error.message === "busy"
              ? "busy"
              : action === "approve"
                ? "unknown"
                : action === "review"
                  ? "missing"
                  : "failed",
        });
      } finally {
        if (!cancel.signal.aborted) controller.close();
      }
    },
  });
  return new Response(stream, {
    headers: { ...headers, "Content-Type": "application/x-ndjson" },
  });
}
