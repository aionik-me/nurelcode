import { appendFile } from "node:fs/promises"

// A main model whose first answer streams slowly (it stops when aborted), and that answers later
// requests at once, saying whether they carry the queued message.
export default async function queuedProbeProvider(_input, options) {
  const trace = (row) => appendFile(options.trace, `${JSON.stringify(row)}\n`)
  const chunk = (delta, last) => `data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: last ? "stop" : null }], ...last ? { usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } } : {} })}\n\n`
  let turn = 0 // replies after the slow one, counted from 1
  return {
    config: async (config) => {
      config.provider.lan.options.fetch = async (_url, init) => {
        const body = JSON.parse(init.body)
        if (!body.tools) return new Response(`${chunk({ content: "Title" }, true)}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
        const text = JSON.stringify(body.messages)
        const lastUser = JSON.stringify(body.messages.findLast((message) => message.role === "user") ?? "")
        // Only a turn whose latest user message carries the slow marker streams slowly.
        const slow = lastUser.includes(options.slow ?? "FIRST_MESSAGE")
        const mine = slow ? 0 : ++turn
        await trace({ type: "main", turn: mine, second: text.includes("SECOND_MESSAGE"), cancelled: text.includes("CANCEL_ME"), edited: text.includes("EDIT_ME") })
        if (!slow) return new Response(`${chunk({ content: `ANSWER ${mine}` }, true)}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
        const encoder = new TextEncoder()
        const stream = new ReadableStream({
          async start(controller) {
            controller.enqueue(encoder.encode(chunk({ content: "working" }, false)))
            for (let i = 0; i < (options.ticks ?? 100); i++) {
              if (init.signal?.aborted) { await trace({ type: "aborted" }); controller.error(new DOMException("aborted", "AbortError")); return }
              await new Promise((resolve) => setTimeout(resolve, 100))
              controller.enqueue(encoder.encode(chunk({ content: "." }, false)))
            }
            controller.enqueue(encoder.encode(chunk({ content: " done" }, true)))
            controller.enqueue(encoder.encode("data: [DONE]\n\n"))
            controller.close()
          },
        })
        return new Response(stream, { headers: { "content-type": "text/event-stream" } })
      }
    },
  }
}
