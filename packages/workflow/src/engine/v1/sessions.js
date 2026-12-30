import { EngineError } from "../errors.js"
import { withTimeout } from "../../timeout-signal.js"

// Server and TUI metadata share identity/error validation. Only this generation knows the two
// SDK request forms and the server's native lifecycle timestamps.
export function sessionInfo(client, sessionID, options) {
  return readInfo({ client }, sessionID, options?.directory, options?.signal, true)
}

// Compacts a session with the runtime's own summary, written by `model` ({ providerID, modelID }), as
// its /compact does. auto marks it the runtime's automatic compaction: its marker reads as one
// (transcript.isAutoCompaction), and the runtime asks its compactionContinue hook whether to continue
// the turn after it. Resolves once the summary is written (1.19.4 answers then); rejects when the
// runtime refuses it.
export async function summarizeSession(client, sessionID, { directory, model, auto }) {
  const reply = await client.session.summarize({ path: { id: sessionID }, query: { directory }, body: { providerID: model.providerID, modelID: model.modelID, auto } })
  if (reply?.error) throw new EngineError("The runtime refused to compact the session", { code: "request_failed", operation: "session.summarize", sessionID, cause: reply.error, status: reply.response?.status })
}

// Only a complete, validated status read establishes idle for an omitted session. The server's
// sparse status list and SDK envelope stay here; callers receive owned states for their IDs.
export async function sessionStates(client, sessionIDs, options) {
  const ids = Array.isArray(sessionIDs) ? [...new Set(sessionIDs)] : undefined
  if (!ids || ids.some((id) => typeof id !== "string" || !id || id.includes("\0")))
    throw statesFailure("invalid_input")
  const context = stateScope(options, "session.states")
  if (!ids.length) return Object.freeze({})
  const states = await readStates(client, context)
  return Object.freeze(Object.fromEntries(ids.map((id) => [id, Object.hasOwn(states, id) ? states[id] : "idle"])))
}

// A reload may proceed only after every session in the directory is known idle. Runtime list
// shape, including the omission of idle sessions, is never interpreted by the reload worker.
export async function instanceIdle(client, options) {
  return Object.values(await readStates(client, stateScope(options, "instance.idle"))).every((state) => state === "idle")
}

// Every session state the runtime reports for the directory: the busy and retrying ones (it omits
// idle sessions). NurelCode's host list counts the agents at work with it.
export async function directoryStates(client, options) {
  return readStates(client, stateScope(options, "directory.states"))
}

function stateScope(options, operation) {
  const directory = options?.directory
  const signal = options?.signal
  if (directory !== undefined && (typeof directory !== "string" || directory.includes("\0"))) throw statesFailure("invalid_input", operation)
  if (signal?.aborted) throw statesFailure("aborted", operation, signal.reason)
  return { directory, signal, operation }
}

async function readStates(client, context) {
  if (typeof client?.session?.status !== "function") throw statesFailure("unsupported_operation", context.operation)
  try {
    const reply = await client.session.status({ query: { directory: context.directory }, ...context.signal ? { signal: context.signal } : {} })
    if (context.signal?.aborted) throw statesFailure("aborted", context.operation, context.signal.reason)
    const status = reply?.response?.status
    if (reply?.error || status >= 400) throw statesFailure("request_failed", context.operation, reply?.error, status)
    if (!reply?.data || typeof reply.data !== "object" || Array.isArray(reply.data)
      || ![null, Object.prototype].includes(Object.getPrototypeOf(reply.data))) throw statesFailure("invalid_response", context.operation)
    const entries = Object.entries(reply.data)
    if (entries.some(([id, value]) => !id || id.includes("\0") || !stateType(value))) throw statesFailure("invalid_response", context.operation)
    return Object.freeze(Object.fromEntries(entries.map(([id, value]) => [id, stateType(value)])))
  } catch (error) {
    if (error instanceof EngineError && error.operation === context.operation) throw error
    throw statesFailure(context.signal?.aborted || error?.name === "AbortError" ? "aborted" : "request_failed", context.operation,
      context.signal?.aborted ? context.signal.reason : error, error?.status ?? error?.response?.status ?? error?.cause?.status)
  }
}

function statesFailure(code, operation = "session.states", cause, status) {
  return new EngineError({ invalid_input: "Invalid session state request", invalid_response: "The runtime returned invalid session states",
    aborted: "The session state read was cancelled", unsupported_operation: "This runtime does not support reading session states",
    request_failed: "Could not read session states" }[code], { code, operation, cause, status })
}

// The TUI's live state, flat client request and SDK envelope stay here. Only owned values leave it.
export function uiSessions(api, ready = () => true) {
  const pending = new Map()
  const live = liveStates(api, ready)
  return {
    ...live,
    // The user's messages no reply has read yet, as the TUI holds them (reactive): { ids } oldest first,
    // and stopped when the user's own stop left them so. While a turn runs, those after the reply in
    // progress (the runtime's QUEUED); none while no reply is in progress yet (the turn is starting
    // on them). Idle, those after the last reply.
    waiting(sessionID) {
      const messages = typeof sessionID === "string" ? api.state.session.messages(sessionID) : []
      const busy = ["busy", "retry"].includes(live.state(sessionID))
      const last = messages.findLastIndex((message) => message.role === "assistant")
      if (busy && (last < 0 || messages[last].time?.completed)) return { ids: [], stopped: false }
      const ids = messages.slice(last + 1).filter((message) => message.role === "user").map((message) => message.id)
      return { ids, stopped: !busy && ids.length > 0 && messages[last]?.error?.name === "MessageAbortedError" }
    },
    // Whether the TUI holds the session's record yet (reactive): its chat draws nothing until it does.
    loaded: (sessionID) => typeof sessionID === "string" && Boolean(api.state?.session?.get?.(sessionID)),
    // The session it was started from, for a child session (reactive); undefined for one of its own.
    parent: (sessionID) => typeof sessionID === "string" ? api.state?.session?.get?.(sessionID)?.parentID ?? undefined : undefined,
    // The session's last `count` messages as the TUI holds them, each { info, parts } (reactive).
    recent: (sessionID, count) => (typeof sessionID === "string" ? api.state.session.messages(sessionID) : []).slice(-count)
      .map((message) => ({ info: message, parts: api.state.part(message.id) })),
    info(sessionID, options) {
      const directory = options?.directory
      const signal = options?.signal
      if (typeof sessionID !== "string" || !sessionID || directory !== undefined && typeof directory !== "string")
        return Promise.reject(failed(sessionID, "invalid_input"))
      // Never share cancellation between callers. Entries live only until the read settles.
      if (signal) return readInfo(api, sessionID, directory, signal)
      const key = JSON.stringify([sessionID, directory])
      if (pending.has(key)) return pending.get(key)
      // A stalled host cannot grow the coalescing bookkeeping without bound.
      if (pending.size >= 64) return readInfo(api, sessionID, directory)
      const request = readInfo(api, sessionID, directory).finally(() => pending.delete(key))
      pending.set(key, request)
      return request
    },
  }
}

// The native public ready flag includes partial/fast startup. Missing local states need a completed
// status response, not that flag. An observer activates one-shot, coalesced sampling for newly seen
// sessions; no periodic poll runs. Positive native events always override these owned primitive values.
function liveStates(api, ready) {
  const listeners = new Set()
  const live = { context: undefined, unwatch: undefined, reads: new WeakMap(), repairs: new WeakMap() }
  const invalidate = () => {
    live.context?.controller.abort()
    live.context = undefined
    live.reads = new WeakMap()
    live.repairs = new WeakMap()
  }
  const current = (context) => listeners.size > 0 && live.context === context && !context.controller.signal.aborted
    && !api.lifecycle?.signal?.aborted && api.state === context.host && api.client === context.client
    && context.host.path?.directory === context.directory
  const sample = async (context) => {
    context.scheduled = false
    if (!current(context) || context.reading || !context.pending.size) return
    const ids = [...context.pending]
    context.pending.clear()
    context.reading = true
    const outcome = await withTimeout(4000, (signal) => stateRead(context.client, context.directory, signal), context.controller.signal, api.lifecycle?.signal)
      .then((states) => {
        return { states: ids.map(([id, loaded]) => [id, loaded, states[id] ?? "idle"]) }
      }).catch((error) => ({ error: error instanceof EngineError ? error : stateFailure("request_failed", error, error?.status ?? error?.response?.status ?? error?.cause?.status) }))
    context.reading = false
    if (!current(context)) return
    // Scope is checked again after IO: a session that moved or disappeared cannot inherit idle.
    for (const [id, loaded, value] of outcome.states ?? ids.map(([id, loaded]) => [id, loaded, "unknown"])) {
      const session = context.host.session.get(id)
      if (!context.cache.has(loaded)) continue
      if (session === loaded && session?.id === id && session.directory === context.directory) context.cache.set(loaded, value)
      else context.cache.delete(loaded)
    }
    for (const entry of listeners) entry.listener(outcome.error)
    if (context.pending.size) schedule(context)
  }
  const schedule = (context) => {
    if (context.scheduled || context.reading) return
    context.scheduled = true
    queueMicrotask(() => { void sample(context) })
  }
  return {
    // Refresh this turn only. A completed reply can outlive its final idle
    // event in the native store. Never restart an instance to repair a label.
    async refreshState(sessionID, signal) {
      const host = api.state
      const client = api.client
      const directory = host.path?.directory
      const loaded = host.session.get(sessionID)
      if (!directory || !sessionID || loaded?.id !== sessionID || loaded.directory !== directory || !listeners.size) return "unknown"
      const native = host.session.status(sessionID)
      const type = stateType(native)
      if (native !== undefined && !type) return "unknown"
      const last = host.session.messages(sessionID).at(-1)?.id
      const request = {}
      live.reads.set(loaded, request)
      const states = await withTimeout(4000, current => stateRead(client, directory, current), signal, api.lifecycle?.signal)
      if (signal?.aborted || api.lifecycle?.signal?.aborted || live.reads.get(loaded) !== request
        || host !== api.state || client !== api.client || host.path.directory !== directory || host.session.get(sessionID) !== loaded
        || loaded.directory !== directory || host.session.status(sessionID) !== native || stateType(native) !== type || host.session.messages(sessionID).at(-1)?.id !== last) return "unknown"
      const value = states[sessionID] ?? "idle"
      const before = live.repairs.get(loaded)?.value ?? type ?? live.context?.cache.get(loaded)
      live.repairs.set(loaded, { native, type, last, value, host, client, directory })
      live.context?.cache.delete(loaded)
      if (value !== before) for (const entry of listeners) entry.listener()
      return value
    },
    state(sessionID) {
      if (typeof sessionID !== "string" || !sessionID || api.lifecycle?.signal?.aborted) return "unknown"
      const host = api.state
      if (live.context && (live.context.host !== host || live.context.client !== api.client || live.context.directory !== host?.path?.directory)) {
        invalidate()
      }
      if (typeof host?.session?.status !== "function") return "unknown"
      const native = host.session.status(sessionID)
      const type = stateType(native)
      const loaded = host.session.get?.(sessionID)
      const repair = live.repairs.get(loaded)
      if (repair) {
        if (repair.native === native && repair.type === type && repair.host === host && repair.client === api.client && repair.directory === host.path.directory
          && repair.directory === loaded.directory && repair.last === host.session.messages(sessionID).at(-1)?.id) return repair.value
        live.repairs.delete(loaded)
      }
      if (type) {
        live.context?.cache.delete(loaded)
        return type
      }
      if (native !== undefined || !listeners.size || api.lifecycle?.signal?.aborted
        || typeof host.session.get !== "function" || typeof host.path?.directory !== "string" || !host.path.directory) return "unknown"
      if (loaded?.id !== sessionID || loaded.directory !== host.path.directory) {
        live.context?.cache.delete(loaded)
        return "unknown"
      }
      if (!live.context) {
        // The native lookup returns the loaded store object. Weak keys retain no session that the
        // runtime has released, and a large loaded view cannot evict itself into repeated requests.
        live.context = { host, client: api.client, directory: host.path.directory, controller: new AbortController(), cache: new WeakMap(), pending: new Map(), reading: false, scheduled: false }
      }
      const context = live.context
      if (context.cache.has(loaded)) return context.cache.get(loaded)
      if (!ready() || typeof context.client?.session?.status !== "function" || context.pending.size >= 64) return "unknown"
      context.cache.set(loaded, "unknown")
      context.pending.set(sessionID, loaded)
      schedule(context)
      return "unknown"
    },
    observe(listener) {
      if (typeof listener !== "function") throw new TypeError("A session state observer must be a function")
      const entry = { listener }
      if (!listeners.size && typeof api.event?.on === "function") {
        const reconnect = api.event.on("server.connected", () => {
          invalidate()
          for (const observer of listeners) observer.listener()
        })
        const status = api.event.on("session.status", event => {
          const session = api.state.session.get?.((event.properties ?? event).sessionID)
          live.reads.delete(session)
          const repaired = live.repairs.delete(session)
          const sampled = live.context?.cache.delete(session)
          if (repaired || sampled) for (const observer of listeners) observer.listener()
        })
        live.unwatch = () => { reconnect?.(); status?.() }
      }
      listeners.add(entry)
      return () => {
        listeners.delete(entry)
        if (listeners.size) return
        invalidate()
        live.unwatch?.()
        live.unwatch = undefined
      }
    },
  }
}

function stateType(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    && (value.type === "busy" || value.type === "retry" || value.type === "idle") ? value.type : undefined
}

// End the owned read at cancellation even if a replaced/broken client ignores its signal.
async function stateRead(client, directory, signal) {
  const stopped = Promise.withResolvers()
  const abort = () => stopped.reject(signal.reason)
  signal.addEventListener("abort", abort, { once: true })
  try {
    signal.throwIfAborted()
    const reply = await Promise.race([Promise.resolve().then(() => { signal.throwIfAborted(); return client.session.status({ directory }, { signal }) }), stopped.promise])
    const status = reply?.response?.status
    if (reply?.error || status >= 400) throw stateFailure("request_failed", reply?.error, status)
    if (!reply?.data || typeof reply.data !== "object" || Array.isArray(reply.data)
      || Object.values(reply.data).some(entry => !stateType(entry))) throw stateFailure("invalid_response")
    return Object.fromEntries(Object.entries(reply.data).map(([id, entry]) => [id, stateType(entry)]))
  } finally { signal.removeEventListener("abort", abort) }
}

function stateFailure(code, cause, status) {
  return new EngineError(code === "invalid_response" ? "The runtime returned invalid session states" : "Could not read session states",
    { code, operation: "session.state", cause, status })
}

async function readInfo(api, sessionID, directory, signal, server = false) {
  if (typeof sessionID !== "string" || !sessionID || sessionID.includes("\0")
    || directory !== undefined && (typeof directory !== "string" || directory.includes("\0"))) throw failed(sessionID, "invalid_input")
  if (signal?.aborted) throw failed(sessionID, "aborted", signal.reason)
  // Start immediately, while normalizing both synchronous SDK throws and rejected requests.
  try {
    const client = api.client
    if (typeof client?.session?.get !== "function") throw failed(sessionID, "unsupported_operation")
    const reply = await (server ? client.session.get({ path: { id: sessionID }, query: { directory }, ...signal ? { signal } : {} })
      : client.session.get({ sessionID, ...directory !== undefined ? { directory } : {} }, signal ? { signal } : undefined))
    if (signal?.aborted) throw failed(sessionID, "aborted", signal.reason)
    const status = reply?.response?.status
    if (reply?.error || status >= 400) throw failed(sessionID, status === 404 ? "not_found" : "request_failed", reply?.error, status)
    const info = infoOf(reply?.data, sessionID)
    if (!server) return info
    if ([reply.data.time?.created, reply.data.time?.compacting].some((value) => value !== undefined && (!Number.isFinite(value) || value < 0)))
      throw failed(sessionID, "invalid_response")
    return Object.freeze({ ...info, createdAt: reply.data.time?.created, compacting: Boolean(reply.data.time?.compacting) })
  } catch (error) {
    if (signal?.aborted) throw failed(sessionID, "aborted", signal.reason)
    if (error instanceof EngineError) {
      if (error.operation === "session.info" && error.sessionID === sessionID) throw error
      throw failed(sessionID, "request_failed", error)
    }
    const status = error?.status ?? error?.response?.status ?? error?.cause?.status
    throw failed(sessionID, error?.name === "AbortError" ? "aborted"
      : status === 404 ? "not_found" : "request_failed", error, status)
  }
}

function infoOf(info, sessionID) {
  if (!info || typeof info !== "object" || Array.isArray(info) || info.id !== sessionID
    || info.title !== undefined && typeof info.title !== "string"
    || info.parentID !== undefined && info.parentID !== null && typeof info.parentID !== "string"
    || info.directory !== undefined && (typeof info.directory !== "string" || info.directory.includes("\0"))
    || info.time !== undefined && (!info.time || typeof info.time !== "object" || Array.isArray(info.time))
    || info.time?.updated !== undefined && (!Number.isFinite(info.time.updated) || info.time.updated < 0))
    throw failed(sessionID, "invalid_response")
  return Object.freeze({ id: info.id, title: info.title, parentID: info.parentID ?? undefined, updatedAt: info.time?.updated,
    ...(info.directory !== undefined ? { directory: info.directory } : {}) })
}

function failed(sessionID, code, cause, status) {
  return new EngineError({ invalid_input: "Invalid session metadata request", invalid_response: "The runtime returned invalid session metadata",
    aborted: "The session metadata read was cancelled", not_found: "The session was not found", request_failed: "Could not read session metadata",
    unsupported_operation: "This runtime does not support reading session metadata" }[code],
  { code, operation: "session.info", sessionID, cause, status })
}
