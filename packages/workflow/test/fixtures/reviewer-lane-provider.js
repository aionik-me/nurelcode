import { appendFile } from "node:fs/promises"

// The raw provider behind the launched team plugin, which routes it through the team
// scheduler. The coordinator delegates one foreground review; the reviewer answers.
export default async function reviewerLane(_input, options) {
  let coordinatorTurns = 0
  const transport = async (_url, init) => {
    const body = JSON.parse(init.body)
    await appendFile(options.trace, `${JSON.stringify({ slot: body.id_slot ?? null, model: body.model })}\n`)
    const reviewer = body.id_slot === 1
    const delta = reviewer ? { content: "No findings in src/app.js." }
      : coordinatorTurns++ === 0 ? { tool_calls: [{ index: 0, id: "call_review", type: "function", function: { name: "task", arguments: JSON.stringify({ description: "Review app", prompt: "Review src/app.js", subagent_type: "code-review" }) } }] }
      : { content: "Review complete." }
    return new Response(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  }
  return { config: async (config) => { config.provider.lan.options.fetch = transport } }
}
