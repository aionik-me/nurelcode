import { mkdir } from "node:fs/promises"
import path from "node:path"
import timers from "node:timers/promises"
import { CAPABILITIES, EVENTS, watchSessions } from "../engine/index.js"

// A probe controller, never a registered plugin. Its SDK boundary is injectable;
// the session selector, event normalization and teardown are production code.
export function createSessionWatchProbe(input, record, options = {}) {
  const controller = new AbortController()
  const state = { ids: new Set(), target: undefined, started: false, closed: false, error: undefined, fail: undefined, idle: undefined }
  const failed = new Promise(resolve => { state.fail = resolve })
  const completed = new Promise(resolve => { state.idle = resolve })
  const scope = options.eventScope ?? CAPABILITIES.eventScope
  const watcher = watchSessions(input.client, state.ids, async current => {
    if (![EVENTS.idle, EVENTS.status].includes(current.kind)) return
    await record({ type: "watch-event", sessionID: current.sessionID, kind: current.kind,
      status: current.status?.type, eventDirectory: current.directory })
    if (current.sessionID === state.target?.sessionID && (current.kind === EVENTS.idle || current.status?.type === "idle")) state.idle()
  }, controller.signal, { eventScope: scope, onError: async error => {
    state.error = error.message ?? String(error)
    state.fail(error)
    state.idle(error)
    await record({ type: "watch-error", error: state.error })
  } })
  return {
    onEvent: watcher.event,
    async run({ agent, prompt, signal }) {
      if (state.started || state.closed) throw new Error("The watcher probe can run only once")
      state.started = true
      const deadline = new AbortController()
      const timeout = new AbortController()
      const expired = timers.setTimeout(options.timeoutMs ?? 10000, undefined, { signal: timeout.signal, ref: false })
        .then(() => deadline.abort(new Error("The watcher probe timed out")), () => undefined)
      const bounded = AbortSignal.any([controller.signal, deadline.signal, ...signal ? [signal] : []])
      try {
        const ready = await withinProbe(Promise.race([watcher.ready, failed]), bounded)
        if (ready !== true) throw ready instanceof Error ? ready : new Error("The watcher closed before receiving its stream")
        const directory = path.join(input.directory, "watch-probe")
        await mkdir(directory, { recursive: true })
        const response = await withinProbe(input.client.session.create({ query: { directory }, body: { title: "NurelCode watcher probe" }, signal: bounded }), bounded)
        if (response.error || !response.data?.id || response.data.directory !== directory)
          throw new Error("The watcher probe session did not bind its second directory")
        state.target = { sessionID: response.data.id, directory: response.data.directory }
        state.ids.add(response.data.id)
        await record({ type: "watch-target", target: state.target, scope })
        const result = await withinProbe(input.client.session.prompt({ path: { id: response.data.id }, query: { directory },
          body: { agent, parts: [{ type: "text", text: prompt }] }, signal: bounded }), bounded)
        if (result.error) throw new Error("The watcher probe prompt failed")
        const failure = await withinProbe(completed, bounded)
        if (failure) throw failure
      } finally { timeout.abort(); await expired }
    },
    async dispose() {
      if (state.closed) return
      state.closed = true
      controller.abort()
      await watcher.dispose()
      await record({ type: "watch-disposed", target: state.target, error: state.error ?? null })
    },
  }
}

function withinProbe(operation, signal) {
  return new Promise((resolve, reject) => {
    const aborted = () => { signal.removeEventListener("abort", aborted); reject(signal.reason) }
    if (signal.aborted) aborted()
    else signal.addEventListener("abort", aborted, { once: true })
    Promise.resolve(operation).then(value => { signal.removeEventListener("abort", aborted); resolve(value) },
      error => { signal.removeEventListener("abort", aborted); reject(error) })
  })
}
