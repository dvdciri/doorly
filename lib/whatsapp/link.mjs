import { qualify } from "./leads.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { inbox, attachment } from "./inbox.mjs";
import QRCode from "qrcode";

const noop = () => {};
const silent = {
  level: "silent",
  child: () => silent,
  trace: noop,
  debug: noop,
  info: noop,
  warn: noop,
  error: noop,
  fatal: noop,
};

export async function link(action, store, emit, signal, api, input = {}) {
  signal.throwIfAborted();
  if (action === "forget") {
    await store.write(null);
    return emit({ status: "forgotten" });
  }
  const {
    default: connect,
    BufferJSON,
    initAuthCreds,
    proto,
    DisconnectReason,
  } = api;
  const saved = store.read();
  const state = saved
    ? JSON.parse(saved, BufferJSON.reviver)
    : { creds: initAuthCreds(), keys: {} };
  if (action === "pair" && state.creds.me) return emit({ status: "already" });
  if (action !== "pair" && !state.creds.me) return emit({ status: "unlinked" });

  const box = inbox(state.inbox);
  state.inbox = box.data;
  let submitted = false;
  let approved;
  if (action === "approve")
    approved = await box.claim(input.id, () =>
      store.write(JSON.stringify(state, BufferJSON.replacer)),
    );
  if (action === "draft") {
    const draft = box.draft(input);
    await store.write(JSON.stringify(state, BufferJSON.replacer));
    return emit({ status: "draft", draft });
  }
  if (action === "review")
    return emit({ status: "review", draft: box.get(input.id) });
  if (action === "file")
    return emit({
      status: "file",
      file: await attachment(box, input.id, api, signal),
    });
  if (!["qualify", "search", "sync", "older", "groups", "pair", "approve"].includes(action))
    throw Error("invalid action");

  let pending = Promise.resolve();
  let finished = false;
  const failed = new AbortController();
  const stop = AbortSignal.any([signal, failed.signal]);
  function save() {
    if (finished || !state.creds.me) return Promise.resolve();
    pending = pending.then(() =>
      store.write(JSON.stringify(state, BufferJSON.replacer)),
    );
    pending.catch(() => failed.abort());
    return pending;
  }
  const bucket = (type) =>
    Object.hasOwn(state.keys, type) ? state.keys[type] : {};
  function value(type, id) {
    const data = bucket(type);
    if (!Object.hasOwn(data, id)) return null;
    return type === "app-state-sync-key"
      ? proto.Message.AppStateSyncKeyData.fromObject(data[id])
      : data[id];
  }
  const keys = {
    async get(type, ids) {
      return Object.fromEntries(ids.map((id) => [id, value(type, id)]));
    },
    async set(batch) {
      for (const [type, entries] of Object.entries(batch)) {
        const data = Object.assign(Object.create(null), bucket(type));
        for (const [id, item] of Object.entries(entries)) {
          if (item == null) delete data[id];
          else data[id] = item;
        }
        state.keys[type] = data;
      }
      await save();
    },
    async clear() {
      state.keys = {};
      await save();
    },
    async *listIds(type) {
      yield* Object.keys(bucket(type));
    },
    async *list(type) {
      for (const id of Object.keys(bucket(type))) yield [id, value(type, id)];
    },
  };

  async function attempt() {
    stop.throwIfAborted();
    const socket = connect({
      auth: { creds: state.creds, keys },
      logger: silent,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => true,
      connectTimeoutMs: 15000,
      defaultQueryTimeoutMs: 15000,
    });
    box.listen(socket.ev);
    let active = true;
    let caughtUp = false;
    let lastActivity = Date.now();
    const touch = () => { lastActivity = Date.now(); };
    const refreshing = action === "qualify" || action === "search" || action === "sync";
    if (refreshing) {
      for (const name of ["messages.upsert", "messaging-history.set", "messages.update", "messages.delete"])
        socket.ev.on(name, touch);
    }
    async function openedWork() {
      const groups = Object.values(await socket.groupFetchAllParticipating());
      if (!active) throw Error();
      box.groups(groups);
      if (approved) {
        if (
          approved.chat.group &&
          !groups.some(
            (g) =>
              g.id === approved.chat.id && g.subject === approved.chat.name,
          )
        )
          throw Error();
        if (
          box.data.chats.find((c) => c.id === approved.chat.id)?.name !==
          approved.chat.name
        )
          throw Error();
        if (approved.expires <= Date.now() || submitted) throw Error();
        stop.throwIfAborted();
        submitted = true;
        const sent = await socket.sendMessage(approved.chat.id, {
          text: approved.text,
        });
        if (!sent?.key?.id) throw Error();
        approved.status = "submitted";
        box.collect([sent]);
        return { status: "submitted", draft: approved };
      }
      if (action === "older") {
        const anchor = box.data.messages
          .filter((m) => m.chatId === input.chatId)
          .at(-1);
        if (!anchor) throw Error("no anchor");
        await socket.fetchMessageHistory(
          40,
          {
            remoteJid: input.chatId,
            id: anchor.id.split("|")[1],
            fromMe: anchor.fromMe,
          },
          anchor.time,
        );
      }
      if (refreshing) {
        // Allow initial delivery, then wait for offline notifications and a quiet inbox.
        const start = Date.now();
        let settled = false;
        while (active) {
          stop.throwIfAborted();
          const now = Date.now();
          if (socket.ev.isBuffering?.()) touch();
          else if (caughtUp && now - start >= 3500 && now - lastActivity >= 1000) {
            settled = true;
            break;
          }
          if (now - start >= 22000) break;
          await delay(250, undefined, { signal: stop });
        }
        if (!active) throw Error();
        if (settled) box.data.lastMessageSync = new Date().toISOString();
        if (action === "qualify") {
          if (!settled) return { status: "blocked", reason: "Incomplete sync. Review manually." };
          submitted = true; // Disable restart/replay during the outbound operation.
          return qualify({ socket, collect: rows => box.collect(rows), data: box.data, input, signal: stop, save,
            active: () => active && !socket.ev.isBuffering?.() });
        }
        const freshness = {
          syncedAt: box.data.lastMessageSync ?? null,
          syncStatus: settled ? "synced" : "partial",
          warning: settled ? null : "Sync incomplete. Recent messages may be missing. Check WhatsApp before acting.",
        };
        return action === "search"
          ? { status: "messages", ...box.search(input), ...freshness }
          : { status: freshness.syncStatus, ...box.find(input), cachedMessages: box.data.messages.length, ...freshness };
      }
      if (["older", "pair"].includes(action) && socket.ev.isBuffering)
        await delay(7000, undefined, {
          signal: stop,
        });
      // First sync can buffer events for 20 seconds on previously paired devices.
      for (let i = 0; active && socket.ev.isBuffering?.() && i < 38; i++)
        await delay(500, undefined, { signal: stop });
      if (!active) throw Error();
      if (action === "older")
        return { status: "messages", ...box.search(input) };
      return groups.map((g) => g.subject || "Unnamed group").sort();
    }
    let cancel;
    let generation = 0;
    let opened = false;
    const update = (patch) => {
      Object.assign(state.creds, patch);
      save();
    };
    socket.ev.on("creds.update", update);
    try {
      return await new Promise((resolve, reject) => {
        cancel = () => reject(new Error("stopped"));
        stop.addEventListener("abort", cancel, { once: true });
        if (stop.aborted) return cancel();
        socket.ev.on("connection.update", (event) => {
          if (event.receivedPendingNotifications) {
            caughtUp = true;
            touch();
          }
          if (event.connection === "close") {
            const code = event.lastDisconnect?.error?.output?.statusCode;
            if (code === DisconnectReason.restartRequired)
              return resolve("restart");
            if (code === DisconnectReason.loggedOut) return resolve("expired");
            return reject(new Error("disconnected"));
          }
          if (event.qr && !opened) {
            if (action !== "pair" || state.creds.me) return resolve("expired");
            const id = ++generation;
            QRCode.toDataURL(event.qr, { width: 360 })
              .then((qr) => {
                if (id === generation && !stop.aborted)
                  emit({ status: "scan", qr });
              })
              .catch(reject);
          }
          if (event.connection === "open" && !opened) {
            opened = true;
            generation++;
            emit({ status: "loading" });
            openedWork().then(resolve, reject);
          }
        });
      });
    } finally {
      active = false;
      generation++;
      stop.removeEventListener("abort", cancel);
      socket.ev.off("creds.update", update);
      await socket.end(undefined);
      await pending;
    }
  }

  try {
    let result = await attempt();
    if (result === "restart" && !submitted) {
      emit({ status: "reconnecting" });
      result = await attempt();
    }
    if (result === "restart") throw new Error("restart loop");
    if (result === "expired") return emit({ status: "expired" });
    if (!state.creds.me) throw new Error("missing identity");
    await save();
    emit(Array.isArray(result) ? { status: "ready", groups: result } : result);
  } finally {
    finished = true;
    await pending;
  }
}
