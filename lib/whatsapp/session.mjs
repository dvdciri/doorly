import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto'
import pg from 'pg'

const valid = value => /^[0-9a-f]{64}$/i.test(value || '')
const origin = 'https://www.doorlyproperties.com'

export function allowed(request, env = process.env) {
  if (env.VERCEL_ENV !== 'production' || new URL(request.url).origin !== origin ||
      request.headers.get('host') !== new URL(origin).host ||
      !env.ANALYSIS_COOKIE_SECRET ||
      request.cookies.get('backoffice-auth')?.value !== env.ANALYSIS_COOKIE_SECRET ||
      !env.WHATSAPP_DATABASE_URL || !valid(env.WHATSAPP_ENCRYPTION_KEY) ||
      !valid(env.WHATSAPP_SETUP_SECRET) ||
      env.WHATSAPP_SETUP_SECRET.toLowerCase() === env.WHATSAPP_ENCRYPTION_KEY.toLowerCase()) return false
  if (request.method === 'GET') return true
  const secret = request.headers.get('x-doorly-owner')
  return request.method === 'POST' && request.headers.get('origin') === origin &&
    valid(secret) && timingSafeEqual(Buffer.from(secret), Buffer.from(env.WHATSAPP_SETUP_SECRET))
}

export function seal(data, key) {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  const encrypted = Buffer.concat([cipher.update(data), cipher.final()])
  return Buffer.concat([nonce, cipher.getAuthTag(), encrypted])
}

export function unseal(data, key) {
  const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12))
  cipher.setAuthTag(data.subarray(12, 28))
  return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString()
}

// A direct connection owns the lock until disconnect, including during pairing restarts.
export async function withSession(run, signal) {
  const url = new URL(process.env.WHATSAPP_DATABASE_URL)
  if (url.hostname.includes('-pooler.') || !['require', 'verify-full'].includes(url.searchParams.get('sslmode'))) {
    throw new Error('direct TLS connection required')
  }
  const key = Buffer.from(process.env.WHATSAPP_ENCRYPTION_KEY, 'hex')
  const db = new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 5000, query_timeout: 5000 })
  const lost = new AbortController()
  db.on('error', () => lost.abort())
  await db.connect()
  try {
    const lock = await db.query('SELECT pg_try_advisory_lock(74081233) AS acquired')
    if (!lock.rows[0].acquired) throw new Error('busy')
    const { rows } = await db.query('SELECT sealed FROM public.doorly_whatsapp WHERE singleton')
    if (rows.length !== 1) throw new Error('missing migration')
    return await run({
      read: () => rows[0].sealed && unseal(rows[0].sealed, key),
      async write(data) {
        const result = await db.query('UPDATE public.doorly_whatsapp SET sealed = $1 WHERE singleton',
          [data === null ? null : seal(data, key)])
        if (result.rowCount !== 1) throw new Error('missing session')
      }
    }, AbortSignal.any([signal, lost.signal]))
  } finally {
    await db.end()
  }
}
