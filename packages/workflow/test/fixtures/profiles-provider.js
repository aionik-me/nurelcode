import { appendFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { pluginTool } from "../../src/plugin-api.js"
import { createTeamBroker } from "../../src/team-broker.js"
import { readInbox } from "../../src/team-mail.js"
import { readOutcomes, recordOutcomes } from "../../src/team-outcomes.js"

// The plan the plan task's coder writes as its final reply; the follow-up task must receive it.
const PLAN_BODY = "PLAN-BODY-7731: 1. Add exportCsv to src/export.js. 2. Cover it with one test. Verify with npm test."

// Main runs one probe that starts a focused task, a deep task, a plan task and a focused task that
// builds from the plan, one after another on the one coder. The fake server records what each
// request asked for (effort and max_tokens) and answers by the task its messages name.
export default async function profilesProvider(input, options) {
  const tool = await pluginTool(input)
  let rootTurn = 0
  // Production config replaces the detached provider from its frozen snapshot; install the raw test
  // transport once, before production config wraps it.
  const transportKey = Symbol.for("nurel.test.profiles.transport")
  if (!globalThis[transportKey]) {
    globalThis[transportKey] = true
    globalThis.fetch = async (url, init) => {
      if (String(url) !== "http://fixture.invalid/v1/chat/completions") throw new Error(`Unexpected profiles fixture URL ${url}`)
      const request = JSON.parse(init.body)
      const text = JSON.stringify(request.messages)
      const task = ["MARK-FOCUSED", "MARK-DEEP", "MARK-PLAN", "MARK-FOLLOW"].find((marker) => text.includes(marker)) ?? null
      await appendFile(path.join(options.evidence, "profiles-requests.jsonl"), `${JSON.stringify({ slot: request.id_slot, task, effort: request.reasoning_effort ?? null,
        templateEffort: request.chat_template_kwargs?.reasoning_effort ?? null, maxTokens: request.max_tokens ?? null, plan: text.includes(PLAN_BODY), refused: text.includes("this is a plan task") })}\n`)
      const delta = request.id_slot === 0
        ? rootTurn++ === 0 ? { tool_calls: [{ index: 0, id: "call_profiles", type: "function", function: { name: "probe_profiles", arguments: "{}" } }] } : { content: "Profiles exercised." }
        : task === "MARK-DEEP" && !text.includes("call_inspect")
          ? { tool_calls: [{ index: 0, id: "call_inspect", type: "function", function: { name: "read", arguments: JSON.stringify({ filePath: "src/index.js" }) } }] }
        : task === "MARK-DEEP" && !text.includes("call_missing")
          ? { tool_calls: [{ index: 0, id: "call_missing", type: "function", function: { name: "read", arguments: JSON.stringify({ filePath: "src/missing.js" }) } }] }
        // The plan task's coder first tries an edit, which a plan task may not make, then replies with its plan.
        : task === "MARK-PLAN" && !text.includes("this is a plan task")
          ? { tool_calls: [{ index: 0, id: "call_write", type: "function", function: { name: "write", arguments: JSON.stringify({ filePath: "src/scratch.md", content: "draft" }) } }] }
          : { content: task === "MARK-PLAN" ? PLAN_BODY : `Done with ${task}.` }
      return new Response(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
    }
  }
  return {
    tool: { probe_profiles: tool({ description: "Exercise task profiles and a plan task", args: {}, async execute(args, context) {
      const broker = await createTeamBroker({ workspace: options.workspace })
      const coordinator = { sessionID: context.sessionID, directory: options.workspace }
      const run = async (input, end = true) => {
        const started = await broker.start(coordinator, { agent: "glm-coder", paths: ["src/**"], ...input })
        await broker.wait(started.id)
        if (end) await broker.cancel(coordinator, started.id)
        return broker.store.task(started.id)
      }
      const focused = await run({ title: "Focused fix", prompt: "MARK-FOCUSED Fix the typo in src/index.js.", profile: "focused" })
      const deep = await run({ title: "Deep fix", prompt: "MARK-DEEP Find why the value is wrong in src/index.js.", profile: "deep" })
      // A plan task ends by itself once it has delivered its plan.
      const plan = await run({ title: "Plan the export", prompt: "MARK-PLAN Plan a CSV export.", kind: "plan" }, false)
      const follow = await run({ title: "Export step 1", prompt: "MARK-FOLLOW Do step 1 of the plan.", continueFrom: plan.id })
      const store = broker.store
      await recordOutcomes(store)
      const report = { focused, deep, plan, follow, planRecord: await store.records("plans").read(`${plan.id}.json`), inbox: await readInbox(store, await store.actor(coordinator)),
        outcomes: await readOutcomes(store), salvage: await store.records("salvage").read(`${follow.id}.json`) }
      await writeFile(path.join(options.evidence, "profiles-report.json"), JSON.stringify(report))
      return "Profiles exercised"
    } }) },
  }
}
