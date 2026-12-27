import { appendFile } from "node:fs/promises"

const steps = ["Add the login form", "Wire the login API", "Write login API tests"]
const todos = (active) => steps.map((content, index) => ({ content, priority: "high", status: index < active ? "completed" : index === active ? "in_progress" : "pending" }))

// Scripts the coordinator per run: plan (step 1 active), then try to start step 2, then
// (after the user's reply) start step 2 again. Records each request's last user text.
export default async function pauseProvider(_input, options) {
  return { config: async (config) => {
    let turn = 0
    config.provider.lan.options.fetch = async (_url, init) => {
      const body = JSON.parse(init.body)
      const current = turn++
      await appendFile(options.trace, `${JSON.stringify({ phase: options.phase, turn: current, last: JSON.stringify(body.messages.at(-1).content).slice(-400) })}\n`)
      const start = (active) => ({ tool_calls: [{ index: 0, id: `call_todo_${options.phase}`, type: "function", function: { name: "todowrite", arguments: JSON.stringify({ todos: todos(active) }) } }] })
      const delta = current > 0 ? { content: `${options.phase} turn done.` } : options.phase === "plan" ? start(0) : start(1)
      return new Response(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
    }
  } }
}
