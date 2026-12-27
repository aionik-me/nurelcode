import { setTimeout } from "node:timers/promises"

// The runtime sandbox lives in src/runtime-sandbox.js, where `nurelcode runtime verify` uses it too.
export { seedRuntimePlugins, withRuntimeFixture } from "../../src/runtime-sandbox.js"
// The port a runtime server is told to serve on, as the product picks one (src/host.js, a checkout's
// serve command): a loopback port the system just gave out. `serve --port 0` is no such port: the
// runtime takes its own default, 4096, whenever that is free, a port the user's own tools may use.
export { freePort } from "../../src/serve-checkout.js"

// A listener can accept an early connection without ever answering it. A readiness
// probe must retry that connection within the original overall startup budget.
export async function runtimeReady(url, exited, { timeout = 60000, attempt = 2000, interval = 250 } = {}) {
  const ended = exited.then(() => new Error("the server exited before it answered"), (error) => error)
  const deadline = AbortSignal.timeout(timeout)
  while (!deadline.aborted) {
    const probe = new AbortController()
    const outcome = await Promise.race([ended,
      fetch(url, { signal: AbortSignal.any([deadline, AbortSignal.timeout(attempt), probe.signal]) })
        .then((response) => response.ok ? null : "wait", () => "wait"),
    ]).finally(() => probe.abort())
    if (outcome !== "wait") return outcome
    const next = await Promise.race([ended, setTimeout(interval, "wait", { signal: deadline }).catch(() => "wait")])
    if (next !== "wait") return next
  }
  return new Error(`the server did not answer within ${timeout / 1000} s`)
}
