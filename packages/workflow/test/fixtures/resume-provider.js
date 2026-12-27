import { appendFile } from "node:fs/promises"

// The first process starts a review that reads a file and is still generating when the
// process exits; the second (a restarted harness) collects it, which resumes the same child.
export default async function resumeFixture(input, options) {
  const turns = { 0: 0, 1: 0 }
  const reviewing = Promise.withResolvers()
  const call = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${options.mode}_${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
  const respond = (delta) => new Response(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  if (options.reminder) {
    const messages = input.client.session.messages.bind(input.client.session)
    let began
    let pages = 0
    input.client.session.messages = async (request) => {
      if (request.query?.limit !== 50) return messages(request)
      began ??= performance.now()
      pages++
      const response = await messages(request)
      if (!response.response?.headers.get("x-next-cursor")) {
        await appendFile(`${options.trace}.admission`, `${JSON.stringify({ mode: options.mode, pages, elapsedMs: performance.now() - began })}\n`)
        began = undefined
        pages = 0
      }
      return response
    }
  }
  return { config: async (config) => {
    config.provider.lan.options.fetch = async (_url, init) => {
      const body = JSON.parse(init.body)
      const slot = body.id_slot
      const turn = turns[slot]++
      await appendFile(options.trace, `${JSON.stringify({ mode: options.mode, slot, turn, messages: body.messages })}\n`)
      if (slot === 1 && options.mode === "first") {
        if (turn === 0) return respond(call("read", { filePath: options.file }))
        reviewing.resolve()
        // Still generating when the first process exits.
        return new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(init.signal.reason)))
      }
      if (slot === 1) return respond({ content: "auth.js:1 SQL injection; use a parameterized query." })
      if (options.mode === "after-collection") return respond({ content: "Continuing without duplicating the review." })
      const task = JSON.stringify(body.messages).match(/ses_[a-zA-Z0-9]+/)?.[0]
      if (options.mode === "first") {
        if (turn === 0) return respond(call("workflow_agent_start", { agent: "code-review", prompt: "Review auth.js. Do not edit files." }))
        await reviewing.promise
        return respond({ content: "Started the review." })
      }
      const admitted = [...body.messages].reverse().find((message) => message.role === "user")
      if (options.reminder && !JSON.stringify(admitted).includes(`[Background reviews not collected`)) return respond({ content: "No reminder received; the review was forgotten." })
      return respond(turn === 0 ? call("workflow_agent_result", { task_id: task }) : { content: "Resumed the earlier review." })
    }
  } }
}
