import { appendFile } from "node:fs/promises"
import { setTimeout } from "node:timers/promises"

// Two processes share one session: the first starts and collects a background review,
// the second (a restarted harness) collects the same task_id again from the stored child.
export default async function recoveryFixture(input, options) {
  const turns = { 0: 0, 1: 0 }
  const call = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${options.mode}_${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
  const respond = (delta) => new Response(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  return { config: async (config) => {
    config.provider.lan.options.fetch = async (_url, init) => {
      const body = JSON.parse(init.body)
      const slot = body.id_slot
      const turn = turns[slot]++
      await appendFile(options.trace, `${JSON.stringify({ mode: options.mode, slot, turn, ...(options.large ? { messages: body.messages } : {}) })}\n`)
      if (slot === 1) return respond({ content: options.large ? Array.from({ length: 2000 }, (_, index) => `auth.js:${index + 1} SQL injection; use a parameterized query. Evidence ${index}.`).join("\n") : "auth.js:1 SQL injection; use a parameterized query." })
      const task = JSON.stringify(body.messages).match(/ses_[a-zA-Z0-9]+/)?.[0]
      if (options.mode === "after-collection") return respond({ content: "Continuing after the collected review." })
      if (options.large && options.mode === "first" && turn === 1) {
        // Wait for the stored final answer without collecting it into parent history.
        for (let attempt = 0; attempt < 200; attempt++) {
          const stored = await input.client.session.messages({ path: { id: task }, query: { directory: input.directory, limit: 1 } })
          if (stored.data?.at(-1)?.info.finish === "stop") return respond({ content: "Started the review; findings await collection." })
          await setTimeout(10)
        }
        throw new Error("The isolated child did not finish")
      }
      if (options.mode === "first")
        return respond(turn === 0 ? call("workflow_agent_start", { agent: "code-review", prompt: "Review auth.js. Do not edit files." })
          : turn === 1 ? call("workflow_agent_result", { task_id: task, wait: true }) : { content: "Collected the review." })
      return respond(turn === 0 ? call("workflow_agent_result", { task_id: task }) : { content: "Recovered the earlier review." })
    }
  } }
}
