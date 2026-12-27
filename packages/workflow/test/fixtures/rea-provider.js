import { appendFile } from "node:fs/promises"

export default async function reaProvider(input, options) {
  const turns = new Map()
  const call = (name, args, index) => ({ tool_calls: [{ index: 0, id: `rea_${index}_${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
  return { config: async (config) => {
    config.provider.lan.options.fetch = async (url, init) => {
      if (String(url) !== "http://fixture.invalid/v1/chat/completions") throw new Error("Unexpected REA native fixture network request")
      const body = JSON.parse(init.body)
      const slot = body.id_slot ?? 0
      const index = turns.get(slot) ?? 0
      turns.set(slot, index + 1)
      await appendFile(options.trace, JSON.stringify({ slot, index, body }) + "\n")
      const taskIDs = [...new Set([...JSON.stringify(body.messages).matchAll(/ses_[a-zA-Z0-9]+/g)].map(([id]) => id))]
      const record = JSON.stringify(body.messages).match(/\\?"record\\?"\s*:\s*\\?"([a-f0-9]{32})/)?.[1]
      const delta = !options.enabled ? { content: "Baseline finished" }
        : options.reviewOnly ? slot === 1 ? { content: "Ordinary code review complete; no REA operation was needed." }
          : [call("workflow_agent_start", { agent: "code-review", prompt: "Do an ordinary code review using existing read tools." }, index),
            call("workflow_agent_result", { task_id: taskIDs[0], wait: true }, index), { content: "Ordinary review collected." }][index] ?? { content: "Root finished" }
        : slot === 1 ? [
          call("workflow_rea_catalog", { operation: "analyze_javascript_application" }, index),
          call("workflow_rea_call", { operation: "analyze_javascript_application", arguments: JSON.stringify({ input_path: input.directory + "/bundle.js" }) }, index),
          call("workflow_rea_evidence", { record: record ?? "missing", offset: 0 }, index),
          call("workflow_rea_finish", {}, index),
          { content: "Static evidence gathered; canonical bundle exported and owned container cleanup verified." },
        ][index] ?? { content: "REA child finished" }
        : slot === 2 ? { content: "Independent reviewer has ordinary read tools only." }
        : [
          call("workflow_agent_start", { agent: "code-review", prompt: "Investigate bundle.js statically using REA; finish and report the evidence receipt." }, index),
          call("workflow_agent_result", { task_id: taskIDs[0], wait: true }, index),
          call("workflow_agent_start", { agent: "project-check", prompt: "Confirm the scope of ordinary reviewer tools." }, index),
          call("workflow_agent_result", { task_id: taskIDs[1], wait: true }, index),
          { content: "Collected REA evidence and independent review. Existing harness workflow finished." },
        ][index] ?? { content: "Root finished" }
      return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
    }
  } }
}
