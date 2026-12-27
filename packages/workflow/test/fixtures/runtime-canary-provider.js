import { appendFile } from "node:fs/promises"
import { transcript } from "../../src/engine/index.js"

// A scripted provider for test/runtime-canary.test.js. The model reads options.file in its first step
// while reporting a nearly full context, so the runtime compacts automatically, and answers once the
// summary is done. Traced, one JSON line each: every request's last message text as it reached the
// server, after NurelCode's plugins, and the runtime's own system prompt before any plugin rewrote it
// (this plugin loads first), with the directory and worktree the environment block names.
export default async function runtimeCanaryProvider(input, options) {
  const state = { normal: 0 }
  const trace = (entry) => appendFile(options.trace, `${JSON.stringify(entry)}\n`)
  return {
    config: async (config) => {
      config.provider.lan.options.fetch = async (url, init) => {
        if (String(url) !== "http://fixture.invalid/v1/chat/completions") throw new Error("Unexpected fixture request")
        const body = JSON.parse(init.body)
        const summary = new Headers(init.headers).get("x-nurel-fixture-agent") === transcript.summaryAgent
        const step = summary ? undefined : ++state.normal
        const last = body.messages.at(-1)
        const text = typeof last.content === "string" ? last.content : last.content.filter((part) => part.type === "text").map((part) => part.text).join("\n")
        // The summary's cache-reuse form (the cached conversation, then the instruction alone) is refused,
        // so the runtime's own request, its history serialized in the instruction, follows it.
        const reused = summary && !transcript.conversationEntries(text)
        await trace({ kind: "request", summary, ...reused ? { reused } : {}, step, text })
        if (reused) return Response.json({ error: { message: "The canary refuses the cache-reuse form." } }, { status: 400 })
        const delta = summary ? { content: "The canary file was read; continue from here." }
          : step === 1 ? { tool_calls: [{ index: 0, id: "call_canary", type: "function", function: { name: "read", arguments: JSON.stringify({ filePath: options.file }) } }] }
            : { content: "Canary done." }
        const tokens = step === 1 ? 435000 : 100
        return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }],
          usage: { prompt_tokens: tokens, completion_tokens: 20, total_tokens: tokens + 20 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
      }
    },
    "chat.headers": async (hook, output) => {
      output.headers["x-nurel-fixture-agent"] = hook.agent
    },
    "experimental.chat.system.transform": async (_hook, output) => trace({ kind: "system", text: output.system[0], directory: input.directory, worktree: input.worktree }),
  }
}
