import { appendFile } from "node:fs/promises"

// Records the installed SDK's image/description wire format, without sockets.
export default async function visionFixture(_input, options) {
  return { config: async (config) => {
    config.provider[options.provider ?? "lan"].options.fetch = async (_url, init) => {
      const body = JSON.parse(init.body)
      await appendFile(options.trace, `${JSON.stringify({ tools: Boolean(body.tools), messages: body.messages })}\n`)
      const event = { id: "fixture", choices: [{ index: 0, delta: { content: "Read the attached image description." }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }
      return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
    }
  } }
}
