import { appendFile } from "node:fs/promises"

// Exercise the installed OpenRouter SDK with a Fetch-compatible wire endpoint.
// No sockets, package installation, real credentials or external inference.
export default async function catalogProvider(_input, options) {
  let turns = 0
  const transport = async (url, init) => {
    const body = JSON.parse(init.body)
    await appendFile(options.trace, `${JSON.stringify({ url, model: body.model, max_tokens: body.max_tokens,
      reasoning: body.reasoning, provider: body.provider, models: body.models, tools: body.tools?.map((item) => item.function.name),
      attribution: Object.fromEntries(["http-referer", "x-title", "x-source"].flatMap((name) => new Headers(init.headers).has(name) ? [[name, new Headers(init.headers).get(name)]] : [])),
      authorized: new Headers(init.headers).has("authorization") })}\n`)
    // refuse: OpenRouter's answer to an account without the credit a request reserves.
    if (options.refuse && body.tools?.length) return Response.json({ error: { message: "This request requires more credits, or fewer max_tokens. You requested up to 8192 tokens, but can only afford 100.", code: 402 } }, { status: 402 })
    const delta = !body.tools?.length ? { content: "Fixture title" }
      : body.model === options.remote ? { content: "Cloud model checked the fixture successfully." }
      : turns++ === 0 ? { tool_calls: [{ index: 0, id: "call_review", type: "function", function: {
        name: "task", arguments: JSON.stringify({ description: "Cloud review", prompt: "Check the fixture", subagent_type: "code-review" }),
      } }] } : { content: "Cloud reviewer completed successfully." }
    return new Response(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", model: body.model,
      choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  }
  return { config: async (config) => { for (const provider of Object.values(config.provider)) provider.options.fetch = transport } }
}
