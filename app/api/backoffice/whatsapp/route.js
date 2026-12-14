import { randomBytes } from 'node:crypto'
import { allowed, withSession } from '../../../../lib/whatsapp/session.mjs'
import { link } from '../../../../lib/whatsapp/link.mjs'
import { page } from '../../../../lib/whatsapp/page.mjs'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 90
const headers = { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY' }
const deny = () => new Response(null, { status: 403, headers })

export function GET(request) {
  if (!allowed(request)) return deny()
  const nonce = randomBytes(18).toString('base64')
  return new Response(page(nonce), { headers: {
    ...headers, 'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`
  } })
}

export async function POST(request) {
  if (!allowed(request)) return deny()
  const action = request.headers.get('x-doorly-action')
  if (!['pair', 'groups', 'forget'].includes(action)) return deny()
  const cancel = new AbortController()
  const signal = AbortSignal.any([cancel.signal, request.signal, AbortSignal.timeout(65000)])
  const stream = new ReadableStream({
    cancel() { cancel.abort() },
    async start(controller) {
      const send = data => {
        if (!cancel.signal.aborted) controller.enqueue(new TextEncoder().encode(JSON.stringify(data) + '\n'))
      }
      try {
        send({ status: 'connecting' })
        const api = action === 'forget' ? null : await import('baileys')
        await withSession((store, stop) => link(action, store, send, stop, api), signal)
      } catch (error) {
        send({ status: error.message === 'busy' ? 'busy' : 'failed' })
      } finally {
        if (!cancel.signal.aborted) controller.close()
      }
    }
  })
  return new Response(stream, { headers: { ...headers, 'Content-Type': 'application/x-ndjson' } })
}
