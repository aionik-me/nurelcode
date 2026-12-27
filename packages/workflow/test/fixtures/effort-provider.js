import { appendFile } from "node:fs/promises"

// The installed SDK serializes the real request; only Fetch delivery is replaced.
// No listeners, external inference, dependency installation or real credentials.
export default async function effortProvider(_input, options) {
  const transport = async (url, init) => {
    const body = JSON.parse(init.body)
    await appendFile(options.trace, `${JSON.stringify({ level: options.level, url, body })}\n`)
    return new Response(`data: ${JSON.stringify({ id: "effort-wire", object: "chat.completion.chunk", model: body.model,
      choices: [{ index: 0, delta: { content: "Effort wire verified." }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } })
  }
  return { config: async (config) => { for (const provider of Object.values(config.provider)) provider.options.fetch = transport } }
}
