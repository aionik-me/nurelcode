import { appendFile, readFile } from "node:fs/promises"

export default async function reasoningStabilityProvider(_input, options) {
  return { config: async (config) => {
    config.provider.lan.options.fetch = async (url, init) => {
      if (String(url) !== "http://fixture.invalid/v1/chat/completions") throw new Error("Unexpected fixture request")
      const body = JSON.parse(init.body)
      await appendFile(options.trace, `${JSON.stringify(body)}\n`)
      const frame = (delta, finish_reason = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }],
        ...(finish_reason ? { usage: { prompt_tokens: 100, completion_tokens: 20 } } : {}) })}\n\n`
      const first = !body.messages.some((message) => message.role === "assistant")
      const wire = (first ? frame({ reasoning_content: await readFile(options.reasoningFile, "utf8") }) : "") + frame({ content: "Complete visible answer." }, "stop") + "data: [DONE]\n\n"
      return new Response(wire, { headers: { "content-type": "text/event-stream" } })
    }
  } }
}
