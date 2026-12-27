import { appendFile } from "node:fs/promises"
import { pluginTool } from "../../src/plugin-api.js"
import { transcript } from "../../src/engine/index.js"

// The only model is this private scripted provider. The large result is admitted
// and stored by Native's real tool lifecycle, not seeded into its database.
export default async function compactionFitProvider(input, options) {
  const tool = await pluginTool(input)
  const state = { normal: 0 }
  const log = (entry) => appendFile(options.trace, `${JSON.stringify({ phase: options.phase, ...entry })}\n`)
  return {
    tool: {
      workflow_fixture_evidence: tool({ description: "Return private large evidence for the automatic compaction regression", args: {},
        async execute() {
          const output = `RECENT-LARGE-TOOL-EVIDENCE\n${"x".repeat(options.refuseFirstSummary ? 30000 : 1000000)}\nEND-OF-RECENT-EVIDENCE`
          await log({ hook: "tool", chars: output.length })
          return output
        } }),
    },
    config: async (config) => {
      config.agent.nurel.permission.workflow_fixture_evidence = "allow"
      // The first cycle admits the full megabyte; the second uses Native's ordinary default limit.
      if (options.phase !== "second") config.tool_output = { max_bytes: 2000000, max_lines: 2000 }
      await log({ hook: "configuration", toolOutput: config.tool_output ?? null })
      config.provider.lan.options.fetch = async (url, init) => {
        if (String(url) !== "http://fixture.invalid/v1/chat/completions") throw new Error("Unexpected private fixture request")
        const body = JSON.parse(init.body)
        const headers = new Headers(init.headers)
        const summary = headers.get("x-nurel-fit-fixture-agent") === transcript.summaryAgent
        const first = !summary && ["initial", "second"].includes(options.phase) && state.normal++ === 0
        await log({ hook: "provider", summary, body, promptTokens: first ? 212600 : 100,
          inferenceHeaders: { thinking: headers.get("x-nurel-thinking"), tokens: headers.get("x-nurel-tokens") } })
        const findings = [...new Set(JSON.stringify(body.messages).match(/OLDEST-VERIFIED-FINDING-126|RECENT-USER-(?:FIRST|SECOND)-CYCLE|WARM-TURN-\d+-VERIFIED/g) ?? [])]
        const delta = first ? { tool_calls: [{ index: 0, id: `call_large_evidence_${options.phase}`, type: "function",
          function: { name: "workflow_fixture_evidence", arguments: "{}" } }] }
          : { content: summary ? `Keep ${findings.join(", ")} and the recent tool evidence. Continue the original task.` : options.phase === "warm" ? "Oldest verified finding recorded." : "Done after automatic compaction." }
        const response = summary && options.refuseFirstSummary && options.phase === "initial"
          ? Response.json({ error: { message: "Private first automatic summary refusal", type: "invalid_request_error" } }, { status: 400 })
          : new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: first ? "tool_calls" : "stop" }],
            usage: { prompt_tokens: first ? 212600 : 100, completion_tokens: 20, total_tokens: first ? 212620 : 120 } })}\n\ndata: [DONE]\n\n`,
          { headers: { "content-type": "text/event-stream" } })
        await log({ hook: "response", summary, status: response.status,
          inferenceHeaders: { thinking: response.headers.get("x-nurel-thinking"), tokens: response.headers.get("x-nurel-tokens") } })
        return response
      }
    },
    "chat.headers": async (hook, output) => { output.headers["x-nurel-fit-fixture-agent"] = hook.agent },
    "experimental.session.compacting": async (hook) => {
      const response = await input.client.session.messages({ path: { id: hook.sessionID }, query: { directory: input.directory, limit: 10000 } })
      await log({ hook: "compacting", messages: response.data })
    },
  }
}
