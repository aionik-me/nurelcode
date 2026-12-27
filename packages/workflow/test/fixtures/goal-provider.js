import { appendFile } from "node:fs/promises"

// Scripted coordinator for the goal-ledger runtime test. Records what each agent
// request carried so the test can compare user messages byte for byte.
export default async function goalFixture(_input, options) {
  let turn = 0
  const respond = (delta) => new Response(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  const call = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${options.mode}_${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
  return { config: async (config) => {
    config.provider.lan.options.fetch = async (_url, init) => {
      const body = JSON.parse(init.body)
      if (!body.tools) return respond({ content: "Goal session" })
      await appendFile(options.trace, `${JSON.stringify({ mode: options.mode, turn, tools: body.tools.map((tool) => tool.function.name), messages: body.messages })}\n`)
      if (options.mode === "hang") return new Promise(() => {})
      const step = turn++
      if (step > 0) return respond({ content: "Done." })
      return respond(options.mode === "first"
        ? call("workflow_goal_record", { type: "checkpoint", summary: "Parameterized the login query", next: "Run auth tests" })
        : call("workflow_goal_status", {}))
    }
  } }
}
