import QRCode from 'qrcode'

const noop = () => {}
const silent = { level: 'silent', child: () => silent, trace: noop, debug: noop, info: noop,
  warn: noop, error: noop, fatal: noop }

export async function link(action, store, emit, signal, api) {
  signal.throwIfAborted()
  if (action === 'forget') {
    await store.write(null)
    return emit({ status: 'forgotten' })
  }
  const { default: connect, BufferJSON, initAuthCreds, proto, DisconnectReason } = api
  const saved = store.read()
  const state = saved ? JSON.parse(saved, BufferJSON.reviver) : { creds: initAuthCreds(), keys: {} }
  if (action === 'pair' && state.creds.me) return emit({ status: 'already' })
  if (action === 'groups' && !state.creds.me) return emit({ status: 'unlinked' })

  let pending = Promise.resolve()
  let finished = false
  const failed = new AbortController()
  const stop = AbortSignal.any([signal, failed.signal])
  function save() {
    if (finished || !state.creds.me) return Promise.resolve()
    pending = pending.then(() => store.write(JSON.stringify(state, BufferJSON.replacer)))
    pending.catch(() => failed.abort())
    return pending
  }
  const bucket = type => Object.hasOwn(state.keys, type) ? state.keys[type] : {}
  function value(type, id) {
    const data = bucket(type)
    if (!Object.hasOwn(data, id)) return null
    return type === 'app-state-sync-key' ? proto.Message.AppStateSyncKeyData.fromObject(data[id]) : data[id]
  }
  const keys = {
    async get(type, ids) { return Object.fromEntries(ids.map(id => [id, value(type, id)])) },
    async set(batch) {
      for (const [type, entries] of Object.entries(batch)) {
        const data = Object.assign(Object.create(null), bucket(type))
        for (const [id, item] of Object.entries(entries)) {
          if (item == null) delete data[id]
          else data[id] = item
        }
        state.keys[type] = data
      }
      await save()
    },
    async clear() { state.keys = {}; await save() },
    async *listIds(type) { yield* Object.keys(bucket(type)) },
    async *list(type) { for (const id of Object.keys(bucket(type))) yield [id, value(type, id)] }
  }

  async function attempt() {
    stop.throwIfAborted()
    const socket = connect({
      auth: { creds: state.creds, keys }, logger: silent, markOnlineOnConnect: false,
      syncFullHistory: false, shouldSyncHistoryMessage: () => false,
      connectTimeoutMs: 15000, defaultQueryTimeoutMs: 15000
    })
    let cancel
    let generation = 0
    let opened = false
    const update = patch => { Object.assign(state.creds, patch); save() }
    socket.ev.on('creds.update', update)
    try {
      return await new Promise((resolve, reject) => {
        cancel = () => reject(new Error('stopped'))
        stop.addEventListener('abort', cancel, { once: true })
        if (stop.aborted) return cancel()
        socket.ev.on('connection.update', event => {
          if (event.connection === 'close') {
            const code = event.lastDisconnect?.error?.output?.statusCode
            if (code === DisconnectReason.restartRequired) return resolve('restart')
            if (code === DisconnectReason.loggedOut) return resolve('expired')
            return reject(new Error('disconnected'))
          }
          if (event.qr && !opened) {
            if (action !== 'pair' || state.creds.me) return resolve('expired')
            const id = ++generation
            QRCode.toDataURL(event.qr, { width: 360 }).then(qr => {
              if (id === generation && !stop.aborted) emit({ status: 'scan', qr })
            }).catch(reject)
          }
          if (event.connection === 'open' && !opened) {
            opened = true
            generation++
            emit({ status: 'loading' })
            socket.groupFetchAllParticipating().then(groups =>
              resolve(Object.values(groups).map(g => g.subject || 'Unnamed group').sort())
            ).catch(reject)
          }
        })
      })
    } finally {
      generation++
      stop.removeEventListener('abort', cancel)
      socket.ev.off('creds.update', update)
      await socket.end(undefined)
      await pending
    }
  }

  try {
    let result = await attempt()
    if (result === 'restart') {
      emit({ status: 'reconnecting' })
      result = await attempt()
    }
    if (result === 'restart') throw new Error('restart loop')
    if (result === 'expired') return emit({ status: 'expired' })
    if (!state.creds.me) throw new Error('missing identity')
    await save()
    emit({ status: 'ready', groups: result })
  } finally {
    finished = true
    await pending
  }
}
