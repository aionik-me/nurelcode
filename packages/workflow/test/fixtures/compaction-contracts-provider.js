import { appendFile } from "node:fs/promises"
import path from "node:path"
import { transcript } from "../../src/engine/index.js"

// A scripted provider for test/compaction-contracts-runtime.test.js (ported from
// reports/fixtures/compaction-provider.mjs, written for runtime 1.4.3). All model traffic stays in this
// injected fetch. The first step reads options.project's evidence.txt and reports options.usage, a
// server's count near or past the trigger, not a tokenizer's; the summary answers by options.mode:
// "length" (cut off), "reasoning" (reasoning alone), "empty", "error" (a stream that breaks), or a
// complete summary. With options.overflow the second normal request is refused as too long. Each
// request, response and the runtime's events are traced, one JSON line each.
export default async function compactionContractsProvider(input, options) {
  const state = { turn: 0 }
  const record = (entry) => appendFile(options.trace, `${JSON.stringify(entry)}\n`)
  return {
    config: async (config) => {
      config.provider.lan.options.fetch = async (url, init) => {
        if (String(url) !== "http://fixture.invalid/v1/chat/completions") throw new Error(`Unexpected fixture URL ${url}`)
        const body = JSON.parse(init.body)
        const index = state.turn++
        const summary = new Headers(init.headers).get("x-nurel-fixture-agent") === transcript.summaryAgent
        await record({ type: "request", stage: options.stage ?? "initial", index, summary, body })
        if (index > 5) throw new Error("Fixture exceeded its finite scripted turns")
        if (options.overflow && index === 1 && !summary && options.stage !== "resume") {
          await record({ type: "overflow", index })
          return Response.json({ error: { code: "context_length_exceeded", message: "maximum context length is 8192 tokens" } }, { status: 400 })
        }
        const delta = options.stage === "resume" ? { content: "RESUMED_DONE" } : index === 0
          ? { tool_calls: [{ index: 0, id: "call_near_limit", type: "function", function: { name: "read", arguments: JSON.stringify({ filePath: path.join(options.project, "evidence.txt") }) } }] }
          : summary
            ? options.mode === "reasoning" ? { reasoning_content: "PRIVATE_REASONING_WITHOUT_SUMMARY" }
              : options.mode === "empty" ? { content: "" }
                : { content: options.mode === "length" ? "CLIPPED_SUMMARY" : "COMPLETE_SUMMARY: keep USER_GOAL and evidence.txt." }
            : { content: "POST_COMPACTION_DONE" }
        const finish = index === 0 ? "tool_calls" : summary && options.mode === "length" ? "length" : "stop"
        const usage = index === 0 && options.stage !== "resume" ? options.usage : { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
        await record({ type: "response", index, summary, finish, usage })
        if (summary && options.mode === "error") {
          const sent = { done: false }
          return new Response(new ReadableStream({ pull(controller) {
            if (sent.done) return controller.error(new Error("fixture summary stream disconnected"))
            sent.done = true
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ id: "error_fixture", choices: [{ index: 0, delta: { content: "INCOMPLETE_BEFORE_DISCONNECT" }, finish_reason: null }] })}\n\n`))
          } }), { headers: { "content-type": "text/event-stream" } })
        }
        return new Response(`data: ${JSON.stringify({ id: `fixture_${index}`, model: "fixture", choices: [{ index: 0, delta, finish_reason: finish }], usage })}\n\ndata: [DONE]\n\n`,
          { headers: { "content-type": "text/event-stream" } })
      }
    },
    "chat.headers": async (hook, output) => {
      output.headers["x-nurel-fixture-agent"] = hook.agent
    },
    event: async ({ event }) => {
      if (["session.compacted", "session.error"].includes(event.type)) await record({ type: "runtime-event", event: { type: event.type } })
    },
  }
}
