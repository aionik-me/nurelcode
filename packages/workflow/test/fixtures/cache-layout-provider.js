import { appendFile } from "node:fs/promises"
import path from "node:path"

export default async function cacheLayoutProvider(input, options) {
  let turn = 0
  return { config: async (config) => {
    config.provider.lan.options.fetch = async (url, init) => {
      if (String(url) !== "http://fixture.invalid/v1/chat/completions") throw new Error("Unexpected fixture request")
      const body = JSON.parse(init.body)
      const current = turn++
      await appendFile(options.trace, `${JSON.stringify(body)}\n`)
      if (current === 0 && options.queued) {
        const sessionID = new Headers(init.headers).get("x-session-affinity")
        const queued = await input.client.session.promptAsync({ path: { id: sessionID }, query: { directory: input.directory },
          body: { agent: "nurel", parts: [{ type: "text", text: options.queued }] } })
        await appendFile(`${options.trace}.queue`, `${JSON.stringify({ error: queued.error, data: queued.data, status: queued.response?.status })}\n`)
        if (queued.error || !queued.response?.ok) throw new Error(`Cannot queue native message: ${JSON.stringify(queued.error ?? queued.response?.status)}`)
        // prompt_async acknowledges before durable admission. Wait for that
        // exact text to be stored while the first provider turn is still open.
        const until = Date.now() + 3000
        let admitted = false
        while (!admitted && Date.now() < until) {
          const response = await input.client.session.messages({ path: { id: sessionID }, query: { directory: input.directory } })
          admitted = response.data?.some((message) => message.info.role === "user" && message.parts.some((part) => part.text === options.queued))
          if (!admitted) await new Promise((resolve) => setTimeout(resolve, 10))
        }
        if (!admitted) throw new Error("Queued native user was not durably admitted")
      }
      const reasoning = current === 0 ? options.reasoningChunks ?? [] : []
      const tool = options.queued && current < 2 || reasoning.length > 0
      const delta = tool ? { tool_calls: [{ index: 0, id: `cache_read_${current}`, type: "function", function: {
        name: "read", arguments: JSON.stringify({ filePath: path.join(input.directory, "fixture.txt") }),
      } }] } : { content: "Queued instruction addressed; fixture finished." }
      const frame = (delta, finish_reason = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }],
        ...(finish_reason ? { usage: { prompt_tokens: 100, completion_tokens: 20 } } : {}) })}\n\n`
      const separate = options.reasoningWithTool ? reasoning.slice(0, -1) : reasoning
      if (options.reasoningWithTool && reasoning.length) delta.reasoning_content = reasoning.at(-1)
      const wire = separate.map((text) => frame({ reasoning_content: text })).join("") + frame(delta, tool ? "tool_calls" : "stop") + "data: [DONE]\n\n"
      const bytes = new TextEncoder().encode(wire)
      let offset = 0
      return new Response(new ReadableStream({ pull(controller) {
        if (offset >= bytes.length) { controller.close(); return }
        controller.enqueue(bytes.slice(offset, offset += 7))
      } }), { headers: { "content-type": "text/event-stream" } })
    }
  } }
}
