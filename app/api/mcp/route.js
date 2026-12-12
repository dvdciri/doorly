import { handle } from '../../../lib/banking/mcp.mjs'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 60

export function POST(request) {
  return handle(request)
}

// Stateless Streamable HTTP does not offer a standalone SSE stream.
export const GET = POST
