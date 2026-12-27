import path from "node:path"
import { createTeamLogReader } from "./team-log.js"
import { fromLog, fromParts, mergeEvents } from "./comms.js"

// One lifetime reader, independent of route mounts. Context changes prune the
// selected session immediately; streaming part updates normalize on the 2s poll.
// The bounded log rows it holds are also offered as they are (onRows), for the
// Workflow view's pipeline, threads and timeline: the same reads, never more.
export function createCommsFeed({ workspace, read = createTeamLogReader, schedule = setInterval, cancel = clearInterval }) {
  const listeners = new Set()
  const rowListeners = new Set()
  const state = { visible: false, disposed: false, busy: false, reader: undefined, timer: undefined,
    context: {}, scope: "", raw: [], logged: undefined, stream: [], published: "", error: undefined }
  const publish = () => {
    if (!state.visible || state.disposed) return
    const signature = JSON.stringify([state.stream, state.error, state.reader?.oversized ?? 0])
    if (signature === state.published) return
    state.published = signature
    for (const listener of listeners) listener(state.stream.slice())
  }
  const refresh = () => {
    const retained = state.stream.filter(event => event.source.startsWith("log:")
      ? state.context.taskIDs?.has(event.task) : state.context.sessionIDs?.has(event.sessionID))
    // Empty polls still refresh live tool parts. Retained log rows and their bounded strings only
    // need normalizing again when rows arrive or the ownership/actor scope changes.
    state.logged ??= state.raw.map(entry => fromLog(entry, state.context)).filter(Boolean)
    state.stream = mergeEvents(retained, [
      ...state.logged,
      ...fromParts(state.context.parts ?? [], state.context),
    ])
    publish()
  }
  const poll = async () => {
    if (!state.visible || state.disposed || state.busy || !workspace) return
    state.busy = true
    try {
      if (!state.reader) {
        const since = new Date()
        since.setDate(since.getDate() - 1)
        since.setHours(0, 0, 0, 0)
        state.reader = read(path.join(workspace, ".nurel/team"), { since, tailBytes: 262144, maxBytes: 262144, maxRows: 500 })
      }
      const rows = await state.reader.read()
      if (state.disposed) return
      const cached = rows.slice(0, 500).filter(row => row && typeof row === "object").map(row => ({
        ...Object.fromEntries(["source", "type", "at", "id", "task", "from", "to", "agent", "review", "reviewer", "approved", "intent", "revision", "transition",
          "re", "urgent", "phase", "waitedMs", "timeoutMs", "event"].map(key => [key, row[key]])),
        tasks: Array.isArray(row.tasks) ? row.tasks.slice(0, 40) : undefined,
        body: typeof row.body === "string" ? row.body.slice(0, 2000) : undefined,
        findings: typeof row.findings === "string" ? row.findings.slice(0, 2000) : undefined,
        detail: typeof row.detail === "string" ? row.detail.slice(0, 2000) : undefined,
        target: typeof row.target === "string" ? row.target.slice(0, 200) : undefined,
        consultation: typeof row.consultation === "string" ? row.consultation.slice(0, 80) : undefined,
      }))
      state.error = undefined
      if (cached.length) {
        state.raw = [...state.raw, ...cached].slice(-500)
        state.logged = undefined
        for (const listener of rowListeners) listener(state.raw.slice())
      }
      refresh()
    } catch (error) {
      if (state.disposed) return
      state.error = error.message
      publish()
    } finally { state.busy = false }
  }
  return {
    setVisible(value) {
      if (state.disposed || state.visible === Boolean(value)) return
      state.visible = Boolean(value)
      if (!state.visible) {
        if (state.timer !== undefined) cancel(state.timer)
        state.timer = undefined
        return
      }
      publish()
      void poll()
      state.timer = schedule(() => { void poll() }, 2000)
    },
    setContext(context) {
      if (state.disposed) return
      state.context = { ...context, taskIDs: new Set(context?.taskIDs ?? []), tasks: new Map(context?.tasks ?? []),
        sessionIDs: new Set(context?.sessionIDs ?? []) }
      const signature = JSON.stringify([context?.coordinator, context?.sessionID, [...state.context.taskIDs], [...state.context.sessionIDs],
        [...state.context.tasks].map(([id, task]) => [id, task.agent, task.review])])
      if (signature === state.scope) return
      state.scope = signature
      state.logged = undefined
      refresh()
    },
    events() { return state.stream.slice() },
    onChange(listener) {
      if (state.disposed) return () => {}
      listeners.add(listener)
      listener(state.stream.slice())
      return () => listeners.delete(listener)
    },
    // Every row read so far (at most 500), unscoped: the listener scopes them itself.
    onRows(listener) {
      if (state.disposed) return () => {}
      rowListeners.add(listener)
      listener(state.raw.slice())
      return () => rowListeners.delete(listener)
    },
    get error() { return state.error },
    get oversized() { return state.reader?.oversized ?? 0 },
    dispose() {
      state.disposed = true
      if (state.timer !== undefined) cancel(state.timer)
      state.timer = undefined
      listeners.clear()
      rowListeners.clear()
      state.raw = []
      state.logged = undefined
      state.stream = []
    },
  }
}
