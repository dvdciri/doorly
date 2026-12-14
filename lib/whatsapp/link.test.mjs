import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { randomBytes } from 'node:crypto'
import * as api from 'baileys'
import { link } from './link.mjs'
import { allowed, seal, unseal } from './session.mjs'
import { page } from './page.mjs'

test('owner, production, back office and same origin required', () => {
  const origin = 'https://www.doorlyproperties.com'
  const env = { VERCEL_ENV: 'production', ANALYSIS_COOKIE_SECRET: 'cookie',
    WHATSAPP_SETUP_SECRET: randomBytes(32).toString('hex'),
    WHATSAPP_ENCRYPTION_KEY: randomBytes(32).toString('hex'), WHATSAPP_DATABASE_URL: 'db' }
  const request = { method: 'POST', url: origin, cookies: { get: () => ({value:'cookie'}) },
    headers: new Headers({host: new URL(origin).host, origin, 'x-doorly-owner':env.WHATSAPP_SETUP_SECRET}) }
  assert.ok(allowed(request, env))
  assert.equal(allowed(request, {...env, VERCEL_ENV:'preview'}), false)
  assert.equal(allowed({...request, cookies:{get:()=>undefined}}, env), false)
  request.headers.set('origin','https://example.com')
  assert.equal(allowed(request, env), false)
  request.headers.set('origin',origin)
  request.headers.delete('x-doorly-owner')
  assert.equal(allowed(request, env), false)
  assert.ok(allowed({...request, method:'GET'}, env))
  assert.doesNotThrow(() => new Function(page('test').split('<script nonce="test">')[1].split('</script>')[0]))
})

test('pair, restart, reconnect with encrypted keys, list names only and forget', async () => {
  const key = randomBytes(32)
  let sealed
  const store = { read:()=>sealed && unseal(sealed,key), write:async data=>{sealed=data && seal(data,key)} }
  let closed = 0
  const events = []
  const scanned = Promise.withResolvers()
  const run = action => link(action, store, event=>{events.push(event); if (event.qr) scanned.resolve()}, new AbortController().signal,
    {...api, default:({ auth })=>{
      const ev = new EventEmitter()
      setImmediate(async () => {
        if (!auth.creds.me) {
          ev.emit('connection.update',{qr:'fake'})
          await scanned.promise
          ev.emit('creds.update',{me:{id:'test-device'}})
          await auth.keys.set({session:{example:Buffer.from('saved')}})
          ev.emit('connection.update',{connection:'close',lastDisconnect:{
            error:{output:{statusCode:api.DisconnectReason.restartRequired}}}})
        } else {
          assert.equal((await auth.keys.get('session',['example'])).example.toString(),'saved')
          ev.emit('connection.update',{connection:'open'})
        }
      })
      return { ev, end:async()=>{closed++},groupFetchAllParticipating:async()=>({
        first:{subject:'Works',participants:['private']},second:{subject:'Investors'}}) }
    }})
  await run('groups')
  assert.equal(events.at(-1).status,'unlinked')
  await run('pair')
  assert.ok(events.some(e=>e.qr?.startsWith('data:image/png')))
  assert.equal(sealed.includes('test-device'),false)
  await run('pair')
  assert.equal(events.at(-1).status,'already')
  await run('groups')
  assert.deepEqual(events.at(-1),{status:'ready',groups:['Investors','Works']})
  assert.equal(closed,3)
  sealed[31] ^= 1
  await assert.rejects(run('groups'))
  await run('forget')
  assert.equal(sealed,null)
})

test('abort closes socket and writes no unpaired state', async () => {
  const controller = new AbortController()
  let closed = false
  const result = link('pair',{read:()=>null,write:assert.fail},assert.fail,controller.signal,
    {...api,default:()=>({ev:new EventEmitter(),end:()=>{closed=true}})})
  controller.abort()
  await assert.rejects(result)
  assert.ok(closed)
})
