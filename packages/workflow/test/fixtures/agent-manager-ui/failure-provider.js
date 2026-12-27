import { appendFile, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { pluginTool } from "../../../src/plugin-api.js"
import { teamStore } from "../../../src/team-store.js"
import { createTeamBroker } from "../../../src/team-broker.js"
import { readInbox } from "../../../src/team-mail.js"
import { readTeamLog } from "../../../src/team-log.js"

// Script inference only. Task tools, setup, native coder admission, the coder's assignment, team
// mail and cancellation all use the production implementation. A setup that runs and fails starts
// its coder with the output on its assignment (src/team-setup.js). This coder cannot fix it, so it
// tells main with workflow_message, as the assignment says, and ends its turn. Main's task call
// holds until then (tool.execute.after below), so the busy main hears of both messages in that
// call's result, reads them, and cancels the task and starts it again in the same turn.
export default async function failureProvider(input, options) {
  const tool = await pluginTool(input)
  const store = await teamStore(options.workspace)
  const state = globalThis[Symbol.for("nurel.test.setup-failure")] ??= {}
  const record = (item) => appendFile(options.trace, `${JSON.stringify(item)}\n`)
  const broker = () => createTeamBroker({ workspace: options.workspace, registry: options.registry, client: input.client })
  const readRecords = async (folder) => Promise.all((await store.records(folder).list({ namesOnly: true })).map((name) => store.records(folder).read(name)))
  const assignment = { agent: "fixture-coder", title: "Greenfield fixture task", prompt: "Inspect the fixture and report completion without submitting a candidate.", paths: ["live-window.txt"] }
  const call = (name, args) => ({ tool_calls: [{ index: 0, id: `failure-${state.sequence++}-${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
  state.sequence ??= 0
  const transport = async (url, init) => {
    if (String(url) !== "http://fixture.invalid/v1/chat/completions") throw new Error(`Unexpected failure fixture URL ${url}`)
    const body = JSON.parse(init.body)
    const lastUser = body.messages.findLastIndex((message) => message.role === "user")
    const user = JSON.stringify(body.messages[lastUser]?.content)
    const results = body.messages.slice(lastUser + 1).filter((message) => message.role === "tool")
    await record({ event: "request", model: body.model, slot: body.id_slot, user, results })
    let delta
    if (body.id_slot === 2) delta = !user.includes("Checkout setup failed before you started") ? { content: "The replacement coder reached its native final response." }
      : results.length ? { content: "FAILURE-CODER-BLOCKED: main has the setup's problem." }
        : call("workflow_message", { to: "coordinator", intent: "request", urgent: true,
          body: "FAILURE-SETUP-NEEDS: the checkout setup failed (npm ci requires a package-lock.json) and this task may not write one. Fix the setup, then start this task again." })
    else if (user.includes("SETUP-FAILURE")) {
      const turn = [call("workflow_task_start", assignment), call("workflow_inbox", {}), call("workflow_task_status", { task_id: state.oldID }),
        call("workflow_task_cancel", { task_id: state.oldID }), call("workflow_task_start", assignment), call("workflow_agent_result", { task_id: "failure-audit" })]
      delta = turn[results.length] ?? { content: state.audited ? "FAILURE-RECOVERY-DONE" : "FAILURE-RECOVERY-AUDIT-MISSING" }
    } else delta = { content: "PTY-STRESS-MARKER FAILURE-SEED" }
    return new Response(`data: ${JSON.stringify({ id: "failure-fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  }
  // Frozen coder configuration replaces provider options after config hooks;
  // its fallback Fetch must remain this same isolated scripted transport.
  globalThis.fetch = transport
  return {
    config: async (config) => { config.provider.lan.options.fetch = transport },
    "chat.message": async (hook, output) => record({ event: "chat", agent: hook.agent, sessionID: hook.sessionID,
      text: output.parts.filter((part) => part.type === "text").map((part) => part.text).join("\n") }),
    "tool.execute.after": async (hook) => {
      if (hook.tool !== "workflow_task_start" || input.directory !== options.workspace || state.oldID) return
      const task = (await store.tasks()).find((task) => task.coordinator.sessionID === hook.sessionID)
      if (!task) throw new Error("Failure fixture did not create its old task")
      state.oldID = task.id
      await (await broker()).wait(task.id)
      const before = { task: await store.task(task.id), setup: await store.records("setup").read(`${task.id}.json`),
        runner: (await (await broker()).runner.inspect(task.id)).record, wakes: await readRecords("root-wakes") }
      await writeFile(path.join(options.evidence, "failure-before.json"), JSON.stringify(before))
      const registry = JSON.parse(await readFile(options.registry, "utf8"))
      registry.team.worktreeSetup = "printf 'Replacement setup passed\\n'"
      await writeFile(options.registry, JSON.stringify(registry))
    },
    tool: input.directory !== options.workspace ? {} : {
      workflow_agent_result: tool({ description: "Collect the isolated setup-failure fixture", args: { task_id: tool.schema.string() }, async execute(args, context) {
        if (args.task_id !== "failure-audit") throw new Error("Foreign failure fixture collector")
        const replacement = (await store.tasks()).find((task) => task.id !== state.oldID)
        if (!replacement) throw new Error("Failure recovery did not create a replacement")
        await (await broker()).wait(replacement.id)
        const old = await store.task(state.oldID)
        const current = await store.task(replacement.id)
        const report = { old, current, inbox: await readInbox(store, await store.actor({ sessionID: context.sessionID, directory: input.directory })),
          mail: (await readRecords(`mail/coordinator-${context.sessionID}`)).filter((record) => record.from && record.body && record.id),
          oldSetup: await store.records("setup").read(`${old.id}.json`), setup: await store.records("setup").read(`${current.id}.json`),
          runner: (await (await broker()).runner.inspect(current.id)).record, wakes: await readRecords("root-wakes"), log: await readTeamLog(store.directory),
          messages: (await input.client.session.messages({ path: { id: current.sessionID }, query: { directory: current.worktree } })).data }
        await writeFile(path.join(options.evidence, "failure-report.json"), JSON.stringify(report))
        state.audited = true
        return "Verified the failed setup started its coder, its mail, cancellation and a new native coder using the corrected setup."
      } }),
    },
  }
}
