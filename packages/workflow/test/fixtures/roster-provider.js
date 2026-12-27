import { appendFile } from "node:fs/promises"

// Records each coordinator request's messages; answers with plain text.
export default async function rosterFixture(_input, options) {
  return { config: async (config) => {
    config.provider.lan.options.fetch = async (_url, init) => {
      const body = JSON.parse(init.body)
      await appendFile(options.trace, `${JSON.stringify({ mode: options.mode, messages: body.messages })}\n`)
      return new Response(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: { content: `Answered ${options.mode}.` }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
    }
  } }
}
