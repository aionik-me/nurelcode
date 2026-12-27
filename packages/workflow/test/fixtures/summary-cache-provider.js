import { appendFile } from "node:fs/promises"
import { appendFileSync } from "node:fs"
import { transcript } from "../../src/engine/index.js"
import { pluginTool } from "../../src/plugin-api.js"

export default async function summaryCacheProvider(input, options) {
  let normalTurns = 0
  const state = { aborting: false }
  const tool = options.failure === "crash" ? await pluginTool(input) : undefined
  return {
    ...(tool ? { tool: { workflow_fixture_crash: tool({ description: "Private Native unfinished-tool fixture", args: {},
      async execute(_args, context) {
        appendFileSync(`${options.trace}.crash`, JSON.stringify({ sessionID: context.sessionID, messageID: context.messageID, callID: context.callID }))
        // This fixture owns the private runtime process. Exit only after Native
        // admits its real tool call, leaving its actual in-flight part on disk.
        process.exit(23)
      } }) } } : {}),
    config: async (config) => {
      if (tool) config.agent.nurel.permission.workflow_fixture_crash = "allow"
      config.provider[options.provider ?? "lan"].options.fetch = async (url, init) => {
        if (String(url) !== "http://fixture.invalid/v1/chat/completions") throw new Error("Unexpected fixture request")
        const body = JSON.parse(init.body)
        await appendFile(options.trace, `${JSON.stringify(body)}\n`)
        const agent = new Headers(init.headers).get("x-nurel-fixture-agent")
        await appendFile(`${options.trace}.agents`, `${JSON.stringify(agent)}\n`)
        const summary = agent === transcript.summaryAgent
        if (summary && options.failure === "summary") return Response.json({ error: { message: "Private fixture summary refusal", type: "invalid_request_error" } }, { status: 400 })
        if (!summary && options.failure === "api") return Response.json({ error: { message: "Private Native API refusal fixture", type: "invalid_request_error" } }, { status: 400 })
        if (!summary && options.failure === "abort") return new Response(new ReadableStream({ start(controller) {
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ index: 0,
            delta: { reasoning_content: "Partial native reasoning.", content: "Partial visible evidence before cancellation." }, finish_reason: null }] })}\n\n`))
          const abort = () => controller.error(init.signal.reason)
          init.signal.addEventListener("abort", abort, { once: true })
          if (init.signal.aborted) abort()
        } }), { headers: { "content-type": "text/event-stream" } })
        const content = options.compact || options.auto && summary ? "The review is in progress. Continue from the preserved findings."
          : options.auto && normalTurns++ > 0 ? "Visual history compacted once; review completed." : "Review in progress; ready for compaction."
        const inputTokens = options.auto ? summary ? 400000 : normalTurns === 1 ? 435000 : 100 : options.inputTokens ?? 100
        const delta = !summary && options.failure === "crash" ? { tool_calls: [{ index: 0, id: "call_private_crash", type: "function",
          function: { name: "workflow_fixture_crash", arguments: "{}" } }] }
          : options.auto && !summary && normalTurns === 1 ? { tool_calls: [{ index: 0, id: "call_context_check", type: "function",
          function: { name: "read", arguments: JSON.stringify({ filePath: options.autoFile }) } }] }
          : !summary && options.empty ? {} : { content, ...!summary && options.reasoning ? {
            [options.provider === "openrouter" ? "reasoning" : "reasoning_content"]: options.reasoning,
          } : {} }
        return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }],
          ...(options.timings ? { timings: options.auto ? { prompt_n: Math.min(inputTokens, 1000), cache_n: Math.max(0, inputTokens - 1000) } : options.timings } : {}),
          usage: { prompt_tokens: inputTokens, completion_tokens: 20, total_tokens: inputTokens + 20 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
      }
    },
    "chat.headers": async (input, output) => {
      output.headers["x-nurel-fixture-agent"] = input.agent
    },
    "experimental.session.compacting": async (_input, output) => {
      if (options.prompt !== undefined) output.prompt = options.prompt
    },
    event: async ({ event }) => {
      if (options.sessionTrace && ["session.updated", "session.error", "message.updated"].includes(event.type))
        await appendFile(options.sessionTrace, `${JSON.stringify(event)}\n`)
      const part = event.type === "message.part.updated" ? event.properties.part : undefined
      if (options.failure !== "abort" || part?.type !== "text" && event.type !== "message.part.delta") return
      await appendFile(`${options.trace}.abort-events`, `${JSON.stringify(event)}\n`)
      if (state.aborting || ![part?.text, event.properties.delta].some((text) => typeof text === "string" && text.includes("Partial visible evidence before cancellation."))) return
      state.aborting = true
      void input.client.session.abort({ path: { id: part?.sessionID ?? event.properties.sessionID }, query: { directory: input.directory } }).catch(() => {})
    },
    "chat.message": async (_hook, output) => {
      if (options.system !== undefined) output.message.system = options.system
      if (!options.compact) return
      // Admit the same native marker as /compact, while using the CLI's own
      // process/session lifecycle and the installed compaction implementation.
      output.parts.splice(0, output.parts.length, ...output.parts.map((part) => ({ id: part.id, sessionID: part.sessionID, messageID: part.messageID, type: "compaction", auto: false })))
    },
  }
}
