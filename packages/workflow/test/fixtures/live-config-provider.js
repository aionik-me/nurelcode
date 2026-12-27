import { access, appendFile } from "node:fs/promises"
import { setTimeout } from "node:timers/promises"
import { transcript } from "../../src/engine/index.js"

// Stands in for every provider, in process: records each request's model and whether it asks for a
// summary, and answers. A turn whose last user text says "Fill the window" reports options.fill as
// its usage; one that says "Hold this turn" is answered once options.release exists. No real inference.
export default async function liveConfigProvider(_input, options) {
  const transport = async (_url, init) => {
    const body = JSON.parse(init.body)
    const text = JSON.stringify(body.messages.findLast((message) => message.role === "user")?.content ?? "")
    const agent = new Headers(init.headers).get("x-nurel-live-config-agent")
    const summary = agent === transcript.summaryAgent
    await appendFile(options.trace, `${JSON.stringify({ event: "request", model: body.model, agent, tools: Boolean(body.tools?.length), summary, text: text.slice(0, 300), at: Date.now() })}\n`)
    while (text.includes("Hold this turn") && !summary && !await access(options.release).then(() => true, () => false)) await setTimeout(50)
    const usage = text.includes("Fill the window") && options.fill ? options.fill : { prompt_tokens: 10, completion_tokens: 5 }
    return new Response(`data: ${JSON.stringify({ id: "live-config", object: "chat.completion.chunk", model: body.model,
      choices: [{ index: 0, delta: { content: summary ? "Summary of the fixture conversation so far." : "Live config reply." }, finish_reason: "stop" }],
      usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  }
  return {
    config: async (config) => { for (const provider of Object.values(config.provider ?? {})) provider.options = { ...provider.options, fetch: transport } },
    "chat.headers": async (hook, output) => { output.headers["x-nurel-live-config-agent"] = hook.agent },
  }
}
