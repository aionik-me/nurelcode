import { appendFile } from "node:fs/promises"

// A llama.cpp server restarting: the first chat requests get its 503 "Loading model"
// answer, which carries headers but no retry hint.
export default async function loadingFixture(_input, options) {
  let count = 0
  const stream = (content) => new Response(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  return { config: async (config) => {
    config.provider.lan.options.fetch = async (_url, init) => {
      if (!JSON.parse(init.body).tools) return stream("Loading session")
      const response = count < options.failures
        ? new Response(JSON.stringify({ error: { message: "Loading model", type: "unavailable_error", code: 503 } }), { status: 503, headers: { "content-type": "application/json; charset=utf-8", server: "llama.cpp" } })
        : stream("Recovered after the server loaded its model.")
      await appendFile(options.trace, `${JSON.stringify({ at: Date.now(), count: count++, status: response.status,
        inferenceHeaders: { thinking: new Headers(init.headers).get("x-nurel-thinking"), tokens: new Headers(init.headers).get("x-nurel-tokens") },
        responseInferenceHeaders: { thinking: response.headers.get("x-nurel-thinking"), tokens: response.headers.get("x-nurel-tokens") } })}\n`)
      return response
    }
  } }
}
