import teamPlugin from "../../src/team-plugin.js"

// A native plugin receives Instance hooks and SDK events on separate channels.
// Join the controlled stream delivery as well as the actual hook callback.
export async function teamEventPlugin(input, options) {
  const events = sessionEvents(input.directory)
  const pending = new Set()
  const operations = []
  const hooks = await teamPlugin({ ...input, client: { ...events.client, ...input.client }, onReconcile(operation) {
    pending.add(operation)
    operations.push(operation)
    void operation.finally(() => pending.delete(operation)).catch(() => undefined)
    input.onReconcile?.(operation)
  } }, options)
  if (!hooks.event) return hooks
  const dispatch = value => {
    const active = [...pending]
    const start = operations.length
    const delivered = (async () => {
      await hooks.event(value)
      if (events.active && value.event?.type) await events.emit(value.event.type, value.event.properties)
    })()
    const settled = delivered.then(() => Promise.all([...new Set([...active, ...operations.slice(start)])]))
    void settled.catch(() => undefined)
    return { delivered, settled }
  }
  return { ...hooks, dispatch, event: value => dispatch(value).settled }
}

// A controlled SDK global stream with real Web Streams. emit resolves after the
// consumer finishes the event, including asynchronous session selection.
export function sessionEvents(directory = "/private/session-events") {
  const state = { controller: undefined, closed: false, active: false, pending: new Set() }
  const readable = new ReadableStream({ start(controller) { state.controller = controller } })
  const close = () => {
    if (state.closed) return
    state.closed = true
    state.active = false
    state.controller.close()
    for (const pending of state.pending) pending.resolve()
    state.pending.clear()
  }
  return {
    client: { global: { event: async ({ signal }) => {
      state.active = true
      signal.addEventListener("abort", close, { once: true })
      if (signal.aborted) close()
      return { stream: (async function* () {
        try {
          for await (const entry of readable) {
            try { yield entry.value }
            finally { state.pending.delete(entry.finished); entry.finished.resolve() }
          }
        } finally { signal.removeEventListener("abort", close) }
      })() }
    } } },
    emit(type, properties = {}, eventDirectory = directory) {
      if (state.closed) return Promise.resolve()
      const finished = Promise.withResolvers()
      state.pending.add(finished)
      state.controller.enqueue({ value: { directory: eventDirectory, payload: { type, properties } }, finished })
      return finished.promise
    },
    get active() { return state.active },
  }
}
