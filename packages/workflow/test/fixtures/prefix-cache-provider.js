import { appendFile } from "node:fs/promises"
import { providerToolSchemas } from "./provider-tool-schemas.js"

// Records every request body the runtime sends and answers each like a reasoning model: the
// first turn reasons, then answers.
export default async function prefixCacheProvider(_input, options) {
  return { config: async (config) => {
    config.provider.lan.options.fetch = async (url, init) => {
      if (String(url) !== "http://fixture.invalid/v1/chat/completions") throw new Error("Unexpected fixture request")
      const body = JSON.parse(init.body)
      await appendFile(options.trace, `${JSON.stringify(body)}\n`)
      await appendFile(`${options.trace}.wire.jsonl`, `${JSON.stringify({ bodySource: "sdk-fetch-init.body", ...providerToolSchemas(body, init.body) })}\n`, { mode: 0o600 })
      const frame = (delta, finish_reason = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }],
        ...(finish_reason ? { usage: { prompt_tokens: 100, completion_tokens: 20 } } : {}) })}\n\n`
      return new Response(frame({ reasoning_content: `Reasoning for turn ${body.messages.filter((message) => message.role === "user").length}.` })
        + frame({ content: "Visible answer." }, "stop") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
    }
  } }
}
