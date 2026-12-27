import { appendFile } from "node:fs/promises"

// Observe individual fetch invocations separately from the HTTP requests they
// produce, so a backend's internal resend cannot look like an SDK retry.
export default async function replayObserverPlugin(_input, options) {
  const state = { next: 0 }
  return { config(config) {
    Object.values(config.provider ?? {}).forEach((provider) => {
      const transport = provider.options?.fetch ?? fetch
      provider.options = { ...provider.options, fetch: async (url, init = {}) => {
        const call = ++state.next
        if (["keepalive", "both"].includes(options.pooling)) init = { ...init, keepalive: false }
        const headers = new Headers(init.headers ?? (url instanceof Request ? url.headers : undefined))
        headers.set("x-nurel-fixture-attempt", String(call))
        if (["close", "both"].includes(options.pooling)) headers.set("connection", "close")
        await appendFile(options.trace, JSON.stringify({ type: "start", call, bun: typeof Bun === "undefined" ? null : Bun.version, keepalive: init.keepalive,
          agent: headers.get("x-nurel-agent"), connection: headers.get("connection") }) + "\n")
        return Promise.resolve().then(() => transport(call === 1 && options.refusedURL ? options.refusedURL : url, { ...init, headers })).then(async (response) => {
          await appendFile(options.trace, JSON.stringify({ type: "response", call, status: response.status }) + "\n")
          return response
        }, async (error) => {
          await appendFile(options.trace, JSON.stringify({ type: "error", call, code: error.code ?? error.cause?.code, name: error.name }) + "\n")
          throw error
        })
      } }
    })
  } }
}
