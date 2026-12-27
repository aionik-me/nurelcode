import { appendFile } from "node:fs/promises"

// Exercise the coordinator's real goal tool with the argument shape from the live failure.
export default async function goalPlanProvider(_input, options) {
  let turn = 0
  const respond = (delta) => new Response("data: " + JSON.stringify({
    id: "goal-plan-fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
  }) + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
  return { config: async (config) => {
    config.provider.lan.options.fetch = async (url, init) => {
      if (String(url) !== "http://goal-plan-fixture.invalid/v1/chat/completions") throw new Error("Unexpected fixture request: " + url)
      const body = JSON.parse(init.body)
      if (!body.tools?.length) return respond({ content: "Goal plan fixture" })
      await appendFile(options.trace, JSON.stringify(body) + "\n")
      if (turn++ > 0) return respond({ content: "The criterion proposal awaits user confirmation." })
      return respond({ tool_calls: [{ index: 0, id: "call_goal_plan_add", type: "function", function: {
        name: "workflow_goal_plan", arguments: JSON.stringify({
          action: "add", reason: "Browser testing found gaps", criterion: options.wording,
        }),
      } }] })
    }
  } }
}
