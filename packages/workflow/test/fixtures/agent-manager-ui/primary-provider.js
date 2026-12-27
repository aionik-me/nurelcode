import { appendFile } from "node:fs/promises"

// Actual native admissions, tools and scheduled Fetch requests are recorded. The
// scripted provider emits no claims about them: the Python parent checks evidence.
export default async function primaryProvider(_input, options) {
  const record = (item) => appendFile(options.trace, `${JSON.stringify(item)}\n`)
  const event = (delta, finish, model) => `data: ${JSON.stringify({ id: "primary-fixture", object: "chat.completion.chunk", model, choices: [{ index: 0, delta, finish_reason: finish }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`
  return {
    "chat.message": async (hook, output) => record({ event: "chat", agent: hook.agent, sessionID: hook.sessionID,
      text: output.parts.filter((part) => part.type === "text" && !part.synthetic).map((part) => part.text).join("\n") }),
    config: async (config) => {
      const transport = async (url, init) => {
        const body = JSON.parse(init.body)
        const lastUser = body.messages.findLastIndex((message) => message.role === "user")
        const marker = JSON.stringify(body.messages[lastUser]?.content).match(/PRIMARY-(FRESH|NUREL|THINKER|BACK)/)?.[0] ?? "PRIMARY-SEED"
        const results = body.messages.slice(lastUser + 1).filter((message) => message.role === "tool")
        const headers = new Headers(init.headers)
        await record({ event: "request", marker, url: String(url), model: body.model, slot: body.id_slot,
          authenticated: headers.get("authorization") === "Bearer fixture-not-a-real-key",
          internalHeaders: [...headers.keys()].filter((key) => key.startsWith("x-nurel-team")),
          tools: body.tools?.map((item) => item.function.name) ?? [], results })
        const name = ["workflow_task_status", "read", "workflow_goal_status"][results.length] ?? null
        // The goal status with detail, whose full shape (proposals included) the scenario checks; its compact default is covered elsewhere.
        const delta = name ? { tool_calls: [{ index: 0, id: `${marker}-${name}`, type: "function",
          function: { name, arguments: JSON.stringify(name === "read" ? { filePath: options.file } : name === "workflow_goal_status" ? { detail: true } : {}) } }] }
          : { content: `PTY-STRESS-MARKER ${marker}-DONE` }
        return new Response(event(delta, name ? "tool_calls" : "stop", body.model), { headers: { "content-type": "text/event-stream" } })
      }
      for (const provider of Object.values(config.provider)) provider.options.fetch = transport
    },
  }
}
