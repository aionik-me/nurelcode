import { appendFile } from "node:fs/promises"
import path from "node:path"

export default async function generationFixture(_input, options) {
  let index = 0
  return { config: async (config) => {
    config.provider.lan.options.fetch = async (url, init) => {
      if (String(url) !== "http://fixture.invalid/v1/chat/completions") throw new Error("Unexpected fixture request")
      const body = JSON.parse(init.body)
      await appendFile(options.trace, `${JSON.stringify({ mode: options.mode, body, headers: Object.fromEntries(new Headers(init.headers)) })}\n`)
      const turn = index++
      const delta = options.mode === "history" ? { reasoning_content: "OLD_REASONING_MARKER", content: "Earlier task completed." }
        : options.mode === "loop" ? { reasoning_content: "Let me run.\nLet me do it.\nLet me proceed.\nLet me execute.\n".repeat(300) }
          : options.mode === "recover" ? { content: "Recovered without replaying stalled reasoning." }
            : turn === 0 ? { reasoning_content: "CURRENT_REASONING_MARKER", tool_calls: [{ index: 0, id: "generation_read", type: "function", function: { name: "read", arguments: JSON.stringify({ filePath: path.join(options.directory, "fixture.txt") }) } }] }
              : { content: "Current task verified." }
      const wire = options.mode === "loop"
        ? Array.from({ length: 300 }, (_, index) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: index % 2 ? "Let me run.\n" : "Let me do it.\n" } }] })}\n\n`).join("")
        : `data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}\n\ndata: [DONE]\n\n`
      const bytes = new TextEncoder().encode(wire)
      let offset = 0
      return new Response(new ReadableStream({ pull(controller) {
        if (offset >= bytes.length) { controller.close(); return }
        controller.enqueue(bytes.slice(offset, offset += 73))
      }, async cancel() { await appendFile(`${options.trace}.cancel`, "cancelled\n") } }), { headers: { "content-type": "text/event-stream" } })
    }
  } }
}
