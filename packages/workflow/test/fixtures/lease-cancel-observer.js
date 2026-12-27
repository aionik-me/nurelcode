import { appendFileSync } from "node:fs"

// Observe the actual provider promise independently of the SDK's cancellation reply.
export default async function leaseCancelObserver(_input, options) {
  const record = (phase) => appendFileSync(options.report, `${JSON.stringify({ phase, at: performance.now(), pid: process.pid })}\n`)
  return { config(config) {
    Object.values(config.provider ?? {}).forEach((provider) => {
      const transport = provider.options?.fetch ?? fetch
      provider.options = { ...provider.options, fetch: (input, init = {}) => {
        const request = input instanceof Request
        if (!/\/chat\/completions$/.test(new URL(request ? input.url : input).pathname)) return transport(input, init)
        const signal = init.signal ?? (request ? input.signal : undefined)
        const abort = () => record("abort")
        record("start")
        signal?.addEventListener("abort", abort, { once: true })
        if (signal?.aborted) abort()
        return Promise.resolve().then(() => transport(input, init)).finally(() => {
          signal?.removeEventListener("abort", abort)
          record("settled")
        })
      } }
    })
  } }
}
