import { config } from '../../../lib/banking/auth.mjs'

export const dynamic = 'force-dynamic'

export function GET() {
  const headers = { 'Cache-Control': 'no-store' }
  try {
    if (process.env.BANK_ENABLED !== 'true') throw Error()
    const { issuer, resource } = config()
    return Response.json({
      resource,
      authorization_servers: [issuer],
      scopes_supported: process.env.BANK_PAYMENT_PILOT === 'true'
        ? ['bank:read', 'bank:payments'] : ['bank:read'],
      bearer_methods_supported: ['header'],
    }, { headers })
  } catch {
    return new Response(null, { status: 503, headers })
  }
}
