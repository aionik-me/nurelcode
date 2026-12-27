import { appendFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { pluginTool } from "../../src/plugin-api.js"
import { createTeamBroker } from "../../src/team-broker.js"
import { readInbox } from "../../src/team-mail.js"

export default async function unsubmittedProvider(input, options) {
  const tool = await pluginTool(input)
  let turn = 0
  // Production config replaces the detached provider from its frozen snapshot.
  // Install the raw test transport once, before production config wraps it;
  // provider-option injection would be lost in that legitimate replacement.
  const transportKey = Symbol.for("nurel.test.unsubmitted.transport")
  if (!globalThis[transportKey]) {
    globalThis[transportKey] = true
    globalThis.fetch = async (url, init) => {
      if (!["http://fixture.invalid/v1/chat/completions", "https://openrouter.ai/api/v1/chat/completions"].includes(String(url))) throw new Error(`Unexpected native notice fixture URL ${url}`)
      const request = JSON.parse(init.body)
      const headers = new Headers(init.headers)
      await appendFile(path.join(options.evidence, "unsubmitted-requests.jsonl"), JSON.stringify({ url: String(url), model: request.model,
        authorized: headers.has("authorization"), attribution: Object.fromEntries(["http-referer", "x-title", "x-source"].flatMap((name) => headers.has(name) ? [[name, headers.get(name)]] : [])),
        internalHeaders: [...headers.keys()].filter((name) => name.startsWith("x-nurel-team")) }) + "\n")
      const root = request.id_slot === 0
      const delta = root && turn++ === 0
        ? { tool_calls: [{ index: 0, id: "call_notice", type: "function", function: { name: "probe_unsubmitted", arguments: "{}" } }] }
        : { content: root ? "Coordinator received the unfinished-turn notice." : "I need clarification before implementing. No candidate has been submitted." }
      return new Response(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
    }
  }
  return {
    tool: { probe_unsubmitted: tool({ description: "Exercise an isolated coder final without submission", args: {}, async execute(args, context) {
      const broker = await createTeamBroker({ workspace: options.workspace })
      const coordinator = { sessionID: context.sessionID, directory: options.workspace }
      const task = await broker.start(coordinator, { agent: "glm-coder", title: "Clarification needed", prompt: "Ask one clarification question and end this turn without making or submitting changes.", paths: ["src/**"] })
      const result = await broker.wait(task.id)
      const status = await broker.status(coordinator, task.id)
      await broker.status(coordinator, task.id)
      const actor = await broker.store.actor(coordinator)
      const inbox = await readInbox(broker.store, actor)
      const runner = await broker.runner.inspect(task.id)
      const completed = await broker.runner.latestCompletion(task.id)
      const latest = await input.client.session.messages({ path: { id: status.sessionID }, query: { directory: status.worktree, limit: 1 } })
      await writeFile(path.join(options.evidence, "unsubmitted-report.json"), JSON.stringify({ result, status, inbox, runner, completed, latest }))
      return JSON.stringify(inbox)
    } }) },
  }
}
