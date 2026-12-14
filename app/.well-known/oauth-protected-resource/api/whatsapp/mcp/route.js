import { metadata } from '../../../../../../lib/whatsapp/mcp.mjs'
export const dynamic = 'force-dynamic'
export function GET() {
  const headers = { 'Cache-Control': 'no-store' }
  try { return Response.json(metadata(process.env), { headers }) }
  catch { return new Response(null,{status:503,headers}) }
}
