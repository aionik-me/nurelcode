import { appendFile } from "node:fs/promises"

// Keep the one real user turn going until its opening is older than a recent transcript page.
export default async function goalTurnProvider(input, options) {
  let turn = 0
  let sessionID
  let openingID
  const respond = (delta) => new Response("data: " + JSON.stringify({
    id: "goal-turn-fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
  }) + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
  return {
    "chat.message": async (message, output) => {
      if (message.agent !== "nurel") return
      sessionID = message.sessionID
      openingID = output.message.id
    },
    config: async (config) => {
      config.provider.lan.options.fetch = async (url, init) => {
        if (String(url) !== "http://goal-turn-fixture.invalid/v1/chat/completions") throw new Error("Unexpected fixture request: " + url)
        if (!JSON.parse(init.body).tools?.length) return respond({ content: "Goal turn fixture" })
        const page = turn === options.warmup ? (await input.client.session.messages({ path: { id: sessionID }, query: { directory: input.directory, limit: 50 } })).data : undefined
        await appendFile(options.trace, JSON.stringify({ turn, bunVersion: process.versions.bun,
          ...page ? { recentPage: { count: page.length, users: page.filter((item) => item.info.role === "user").length,
            containsOpening: page.some((item) => item.info.id === openingID) } } : {},
        }) + "\n")
        if (turn++ > options.warmup) return respond({ content: "The criterion is recorded for the user's turn." })
        const plan = turn > options.warmup
        return respond({ tool_calls: [{ index: 0, id: `call_goal_turn_${turn}`, type: "function", function: {
          name: plan ? "workflow_goal_plan" : "workflow_goal_status",
          arguments: JSON.stringify(plan ? { action: "add", text: options.wording, reason: "The user's requested plan" } : { detail: false }),
        } }] })
      }
    },
  }
}
