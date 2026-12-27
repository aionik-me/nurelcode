import { appendFile, readdir } from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { runningExecutions } from "../../src/tool-executions.js"

// Scripts the coordinator: its first turn reads an existing and a missing file (script "read"), or
// calls workflow_git_init in a repository with no commit (script "git-init"); its next turn answers.
// Before answering it records how many tool claims are still held.
// For git-init it also records when the permission prompt opens, and, through the merge gate's own
// execution record (this file loads the same module as NurelCode's plugins), whether the
// claim was released by the tool's settled execute (src/tool-executions.js ownExecution, the only
// caller of execution.release) and before the runtime published the tool's error part.
export default async function gateProvider(_input, options) {
  const claims = path.join(options.workspace, ".nurel", "team", "integrations", "claims")
  const held = async () => (await readdir(claims).catch(() => [])).filter((name) => name.endsWith(".json")).length
  const record = async (entry) => appendFile(options.trace, `${JSON.stringify(entry)}\n`)
  return {
    config: async (config) => {
      let turn = 0
      config.provider.lan.options.fetch = async () => {
        const current = turn++
        for (let wait = 0; current > 0 && wait < 40 && await held() > 0; wait++) await delay(50)
        await record({ turn: current, claims: await held() })
        const call = (index, id, name, input) => ({ index, id, type: "function", function: { name, arguments: JSON.stringify(input) } })
        const first = options.script === "git-init" ? [call(0, "call_init", "workflow_git_init", { commit: true })]
          : [call(0, "call_ok", "read", { filePath: options.existing }), call(1, "call_missing", "read", { filePath: options.missing })]
        const delta = current === 0 ? { tool_calls: first } : { content: "Done." }
        return new Response(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
      }
    },
    // The gate claims after this plugin's before hook (plugins run in order), so the claim is watched
    // for until it appears, which is long before the tool reaches its prompt.
    "tool.execute.before": async (call) => {
      if (options.script !== "git-init" || call.tool !== "workflow_git_init") return
      void (async () => {
        const deadline = Date.now() + 5000
        while (Date.now() < deadline) {
          const execution = runningExecutions().find((candidate) => candidate.tool === "workflow_git_init" && candidate.callID === call.callID)
          if (execution) {
            const release = execution.release
            execution.release = async () => {
              await record({ event: "settled", claims: await held(), at: Date.now() })
              await release()
              await record({ event: "released", claims: await held(), at: Date.now() })
            }
            return
          }
          await new Promise((resolve) => setImmediate(resolve))
        }
      })()
    },
    event: async ({ event }) => {
      if (options.script !== "git-init") return
      if (event?.type === "permission.asked" && event.properties?.permission === "git_init") await record({ event: "asked", at: Date.now() })
      const part = event?.type === "message.part.updated" ? event.properties?.part : undefined
      if (part?.type === "tool" && part.tool === "workflow_git_init" && ["completed", "error"].includes(part.state?.status))
        await record({ event: "part", status: part.state.status, error: part.state.error, claims: await held(), at: Date.now() })
    },
  }
}
