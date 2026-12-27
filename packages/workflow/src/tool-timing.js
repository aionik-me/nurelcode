import { randomUUID } from "node:crypto"
import { mkdir, open, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"

const NAME = /^[\w.-]{1,120}$/
const LIMIT = 64 * 1024

// Native progress metadata can reset state.time.start. Keep our own monotonic
// before clock and reconcile terminal events, including calls with no after hook.
export function toolTimingObserver(options = {}) {
  const now = options.now ?? (() => performance.now())
  const wall = options.wall ?? Date.now
  const spans = new Map()
  const messages = new Map()
  const latest = new Map()
  const completed = new Map()
  const windows = new Map()
  const cleanup = new Map()
  const key = (value) => `${value.sessionID}\0${value.callID}`
  const bounded = (map, id, value, limit) => {
    map.set(id, value)
    if (map.size > limit) map.delete(map.keys().next().value)
  }
  const cancelCleanup = (id) => {
    clearTimeout(cleanup.get(id))
    cleanup.delete(id)
  }
  const discardSession = (id) => {
    cancelCleanup(id)
    for (const [key, span] of spans) if (span.sessionID === id) spans.delete(key)
    for (const [key, info] of messages) if (info.sessionID === id) messages.delete(key)
    for (const [key, session] of completed) if (session === id) completed.delete(key)
    latest.delete(id)
  }
  const idleSession = (id) => {
    if (!validID(id)) return
    if (![...spans.values()].some((span) => span.sessionID === id)) return discardSession(id)
    if (cleanup.has(id)) return
    // Native abort emits idle before its final interrupted tool part (~250 ms
    // later in 1.4.3). Allow that terminal event one bounded grace interval.
    const timer = setTimeout(() => discardSession(id), 5000)
    timer.unref?.()
    cleanup.set(id, timer)
    if (cleanup.size > 128) discardSession(cleanup.keys().next().value)
  }
  return {
    before(call) {
      if (!validID(call?.sessionID) || !validID(call.callID) || !validName(call.tool)) return
      cancelCleanup(call.sessionID)
      if (spans.get(key(call))?.messageID === latest.get(call.sessionID)?.id && spans.has(key(call))) return
      bounded(spans, key(call), { sessionID: call.sessionID, callID: call.callID, tool: call.tool,
        messageID: latest.get(call.sessionID)?.id, began: now(), startedAt: wall() }, 128)
    },
    after(call) {
      const span = call && spans.get(key(call))
      if (span && span.ended === undefined) span.ended = now()
    },
    event(input) {
      // Native dispatch does not await event handlers. This returns no promise;
      // every diagnostic callback failure is handled separately below.
      try {
        const event = input?.event
        const props = event?.properties
        if (event?.type === "session.idle" || (event?.type === "session.status" && props?.status?.type === "idle")) idleSession(props?.sessionID)
        if (event?.type === "session.status" && ["busy", "retry"].includes(props?.status?.type)) cancelCleanup(props?.sessionID)
        if (event?.type === "session.deleted") discardSession(props?.info?.id)
        if (event?.type === "message.updated") {
          const info = props?.info
          if (info?.role !== "assistant" || !validID(info.id) || !validID(info.sessionID)) return
          const identity = { id: info.id, sessionID: info.sessionID, agent: info.agent, providerID: info.providerID, modelID: info.modelID }
          bounded(messages, info.id, identity, 256)
          const previous = latest.get(info.sessionID)
          if (!previous || info.id >= previous.id) bounded(latest, info.sessionID, identity, 128)
          return
        }
        const part = event?.type === "message.part.updated" && props?.part
        if (!part || part.type !== "tool" || !validID(part.id) || !validID(part.messageID) || !validID(part.sessionID) || !validID(part.callID) || completed.has(part.id)) return
        const span = spans.get(key(part))
        if (!span || span.tool !== part.tool) return
        if (["pending", "running"].includes(part.state?.status)) {
          // A delayed message event can leave before unbound or holding an older
          // message. Only advance it to the session's known current assistant.
          if (!span.messageID || latest.get(part.sessionID)?.id === part.messageID) span.messageID = part.messageID
          return
        }
        if (!["completed", "error"].includes(part.state?.status)) return
        if (!span.messageID && latest.get(part.sessionID)?.id === part.messageID) span.messageID = part.messageID
        if (span.messageID !== part.messageID || (Number.isFinite(part.state.time?.end) && part.state.time.end < span.startedAt)) return
        spans.delete(key(part))
        bounded(completed, part.id, part.sessionID, 256)
        const info = messages.get(part.messageID)
        if (!info || info.sessionID !== part.sessionID || !validName(info.agent) || !validID(info.providerID) || !validID(info.modelID)) return
        const elapsedMs = (part.state.status === "completed" ? span.ended ?? now() : now()) - span.began
        if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return
        const reference = `${info.providerID}/${info.modelID}`
        const previous = windows.get(info.agent)
        const calls = previous?.sessionID === info.sessionID && previous.reference === reference ? previous.calls : []
        const record = { agent: info.agent, reference, sessionID: info.sessionID, calls: [...calls, {
          messageID: part.messageID, partID: part.id, callID: part.callID, tool: span.tool,
          startedAt: span.startedAt, elapsedMs,
          outcome: part.state.status === "completed" ? "completed" : part.state.metadata?.interrupted === true ? "interrupted" : "error",
        }].slice(-32) }
        bounded(windows, info.agent, record, 64)
        void Promise.resolve().then(() => options.onRecord?.(record)).catch(() => {})
      } catch { /* Diagnostics never interrupt native event processing. */ }
    },
  }
}

// Finalized snapshots only: one in-flight write and one newest pending snapshot
// per agent. Fast tools cannot build an unbounded disk-write queue.
export function toolTimingStore(workspace, options = {}) {
  const queues = new Map()
  const write = options.write ?? (async (record) => {
    const filename = timingPath(workspace, record.agent)
    if (!filename) return
    await mkdir(path.dirname(filename), { recursive: true })
    const temporary = `${filename}.${randomUUID()}.tmp`
    await writeFile(temporary, JSON.stringify(record), { mode: 0o600 })
      .then(() => rename(temporary, filename))
      .finally(() => rm(temporary, { force: true }).catch(() => {}))
  })
  const store = (record) => {
    if (!validName(record?.agent)) return Promise.resolve()
    const current = queues.get(record.agent)
    if (current) {
      current.pending = record
      return current.promise
    }
    if (queues.size >= 64) return Promise.resolve()
    const queue = { pending: undefined }
    queues.set(record.agent, queue)
    queue.promise = (async () => {
      let next = record
      while (next) {
        await Promise.resolve().then(() => write(next)).catch(() => {})
        next = queue.pending
        queue.pending = undefined
      }
      queues.delete(record.agent)
    })()
    return queue.promise
  }
  store.flush = () => Promise.all([...queues.values()].map((queue) => queue.promise))
  return store
}

export async function loadToolTiming(workspace, sessionID, agent, reference) {
  const filename = timingPath(workspace, agent)
  if (!filename || !sessionID || !reference) return
  const file = await open(filename, "r").catch(() => undefined)
  if (!file) return
  return (async () => {
    const buffer = Buffer.alloc(LIMIT + 1)
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
    if (bytesRead > LIMIT) return
    const record = JSON.parse(buffer.toString("utf8", 0, bytesRead))
    if (record?.sessionID !== sessionID || record.agent !== agent || record.reference !== reference || !Array.isArray(record.calls) || record.calls.length > 32) return
    if (!record.calls.every((call) => validName(call.tool) && Number.isFinite(call.elapsedMs) && call.elapsedMs >= 0 && ["completed", "error", "interrupted"].includes(call.outcome))) return
    return record
  })().catch(() => undefined).finally(() => file.close().catch(() => {}))
}

export function runningToolObserver(options = {}) {
  const now = options.now ?? (() => performance.now())
  const running = new Map()
  return {
    observe(parts) {
      const active = new Set()
      for (const part of parts.filter((part) => part?.type === "tool" && part.state?.status === "running").slice(-128)) {
        if (!validID(part.sessionID) || !validID(part.messageID) || !validID(part.id) || !validName(part.tool)) continue
        const key = `${part.sessionID}\0${part.messageID}\0${part.id}`
        active.add(key)
        if (!running.has(key)) running.set(key, { sessionID: part.sessionID, tool: part.tool, seen: now() })
      }
      for (const key of running.keys()) if (!active.has(key)) running.delete(key)
    },
    list(sessionID) {
      return [...running.values()].filter((item) => item.sessionID === sessionID).map((item) => ({ tool: item.tool, observedMs: Math.max(0, now() - item.seen) }))
    },
  }
}

export function toolTimingLabel(record, running = []) {
  const recent = record?.calls?.slice(-5).reverse().map((call) => `${call.tool} ${seconds(call.elapsedMs)}${call.outcome !== "completed" ? ` (${call.outcome})` : ""}`)
  const active = running.map((call) => `${call.tool}${Number.isFinite(call.observedMs) ? ` · observed running ≥${seconds(call.observedMs)}` : " · running"}`)
  return [recent?.length ? `Recent tools: ${recent.join(" · ")} (elapsed, includes waits)` : "", ...active].filter(Boolean).join("\n") || undefined
}

function seconds(ms) {
  return `${(ms / 1000).toFixed(1)} s`
}

function timingPath(workspace, agent) {
  return workspace && validName(agent) ? path.join(workspace, ".nurel", "timings", `${agent}.tools.json`) : undefined
}

function validName(value) {
  return typeof value === "string" && NAME.test(value)
}

function validID(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 256
}
