import { handle } from "../../../../lib/whatsapp/mcp.mjs";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;
export function POST(request) {
  return handle(request);
}
export const GET = POST;
