import { appendFile } from "node:fs/promises"
import { pluginTool } from "../../src/plugin-api.js"

// The native SDK admits a user message with a chosen model, as the UI does.
// The real team plugin still proves native identity and schedules every request.
export default async function teamSwitchProvider(input, options) {
  const tool = await pluginTool(input)
  let turns = 0
  const transport = async (url, init) => {
    const body = JSON.parse(init.body)
    await appendFile(options.trace, `${JSON.stringify({ url, model: body.model, slot: body.id_slot,
      tools: body.tools?.map((item) => item.function.name),
      internalHeaders: [...new Headers(init.headers).keys()].filter((key) => key.startsWith("x-nurel-team")) })}\n`)
    const delta = !body.tools?.length ? { content: "Fixture title" }
      : turns++ < 2 ? { tool_calls: [{ index: 0, id: `call_switch_${turns}`, type: "function", function: {
        name: "fixture_choose_model", arguments: JSON.stringify({ providerID: turns === 1 ? "openrouter" : "lan", modelID: turns === 1 ? "cloud" : "glm" }),
      } }] } : { content: "Coordinator switched cloud and back; the coding team remains available." }
    return new Response(`data: ${JSON.stringify({ id: "switch-fixture", object: "chat.completion.chunk", model: body.model,
      choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  }
  return {
    config: async (config) => { for (const provider of Object.values(config.provider)) provider.options.fetch = transport },
    tool: { fixture_choose_model: tool({ description: "Exercise native user model selection in this isolated fixture",
      args: { providerID: tool.schema.string(), modelID: tool.schema.string() },
      async execute(model, context) {
        const response = await input.client.session.prompt({ path: { id: context.sessionID }, query: { directory: input.directory },
          body: { agent: "nurel", model, noReply: true, parts: [{ type: "text", text: "Continue with the selected model." }] } })
        if (response.error) throw new Error(JSON.stringify(response.error))
        return "A new native user message selected the requested model."
      } }) },
  }
}
