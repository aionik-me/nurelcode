import { appendFile } from "node:fs/promises"

// A reviewer limited to two steps reads a file, then answers OpenCode's step-limit
// notice. Like llama.cpp, the fixture returns a trailing assistant message as a
// prefill continuation, so an unconverted notice comes back as the reply.
export default async function stepLimitFixture(_input, options) {
  const turns = { 0: 0, 1: 0 }
  const call = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
  const respond = (delta) => new Response(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  return { config: async (config) => {
    config.provider.lan.options.fetch = async (_url, init) => {
      const body = JSON.parse(init.body)
      const slot = body.id_slot
      const turn = turns[slot]++
      const tail = body.messages.at(-1)
      await appendFile(options.trace, `${JSON.stringify({ slot, turn, tail: { role: tail.role, content: typeof tail.content === "string" ? tail.content.slice(0, 40) : tail.content } })}\n`)
      if (slot === 1) {
        if (turn === 0) return respond(call("read", { filePath: options.file }))
        if (tail.role === "assistant") return respond({ content: typeof tail.content === "string" ? tail.content : "" })
        return respond({ content: "Verdict: auth.js:1 SQL injection; use a parameterized query." })
      }
      const task = JSON.stringify(body.messages).match(/ses_[a-zA-Z0-9]+/)?.[0]
      return respond(turn === 0 ? call("workflow_agent_start", { agent: "code-review", prompt: "Review auth.js. Do not edit files." })
        : turn === 1 ? call("workflow_agent_result", { task_id: task, wait: true }) : { content: "Collected the review." })
    }
  } }
}
