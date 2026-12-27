import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { pluginTool } from "../../src/plugin-api.js"
import { createTeamBroker } from "../../src/team-broker.js"
import { teamStore } from "../../src/team-store.js"
import teamPlugin from "../../src/team-plugin.js"
import { bindTaskInput, taskForDirectory } from "../../src/team-native.js"
import { sendMail, readInbox } from "../../src/team-mail.js"

// Runs beside the launched team plugin, which routes every request through the team
// scheduler: the coordinator's raw provider, a crash after the coder's first binding,
// mail after its write, and the probe that starts, resumes and inspects its task. The
// coder's late destination is a real local server in the test process.
export default async function brokerProvider(input, options) {
  const tool = await pluginTool(input)
  const store = await teamStore(options.workspace)
  const task = await taskForDirectory(store, input.directory)
  // This fixture loads before the team plugin, which must own the broker's initialization.
  const broker = () => createTeamBroker({ workspace: options.workspace, registry: options.registry, client: input.client })
  let turn = 0
  const answer = (delta) => new Response(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  return {
    "chat.headers": async (hook, output) => {
      output.headers["x-nurel-fixture-agent"] = hook.agent
    },
    "chat.message": async (hook, output) => {
      if (!task) return
      const marker = path.join(options.evidence, "bound-once")
      if (await readFile(marker).then(() => true, () => false)) return
      await bindTaskInput({ store, runner: (await broker()).runner, directory: task.worktree }, hook, output)
      await writeFile(marker, output.message.id)
      throw new Error("Native fixture crash after binding before message save")
    },
    "tool.execute.after": async (call) => {
      if (!task || call.tool !== "write") return
      const coordinator = await store.actor(task.coordinator)
      await sendMail(store, coordinator, { to: task.id, body: "Second requirement after write" })
    },
    tool: task ? {} : {
      probe_broker: tool({ description: "Installed-runtime worktree broker probe", args: {}, async execute(_, context) {
        const identity = { sessionID: context.sessionID, directory: input.directory }
        const teamHooks = await teamPlugin(input, options.team)
        const registry = JSON.parse(await readFile(options.registry, "utf8"))
        // Add this destination AFTER the root Instance/provider catalog loaded.
        registry.providers.late = { kind: "openai-compatible", baseURL: options.lateURL, models: { writer: { id: "late-writer-fixture", tools: true, context: 524288, contextMode: "manual", output: 4096 } } }
        registry.specialists["glm-coder"].model = "late/writer"
        registry.specialists["glm-coder"].paths = ["src/**"]
        await writeFile(options.registry, JSON.stringify(registry))
        const createdView = JSON.parse(await teamHooks.tool.workflow_task_start.execute({ agent: "glm-coder", title: "Native writer task", prompt: "Write src/api/native.txt and exchange team messages", paths: ["src/api/**"] }, context))
        const created = await store.task(createdView.id)
        await sendMail(store, await store.actor(identity), { to: created.id, body: "First requirement before prompt" })
        const first = await (await broker()).wait(created.id)
        const interrupted = await store.task(created.id)
        registry.specialists["glm-coder"].profile = "Changed future profile must not replace this task"
        registry.specialists["glm-coder"].model = registry.main
        await writeFile(options.registry, JSON.stringify(registry))
        await teamHooks.tool.workflow_task_resume.execute({ task_id: created.id }, context)
        const resumed = await (await broker()).wait(created.id)
        const finished = await store.task(created.id)
        const messages = await input.client.session.messages({ path: { id: finished.sessionID }, query: { directory: finished.worktree } })
        const inbox = await readInbox(store, await store.actor(identity))
        const status = JSON.parse(await teamHooks.tool.workflow_task_status.execute({ task_id: created.id }, context))
        const unauthorized = await teamHooks.tool.workflow_task_status.execute({ task_id: created.id }, { ...context, sessionID: "ses_unregistered" }).then(() => false, () => true)
        const admissions = await store.records(`admissions/${finished.id}`).list({ namesOnly: true })
        const runner = await (await broker()).runner.inspect(finished.id)
        await writeFile(path.join(options.evidence, "native-broker-report.json"), JSON.stringify({ created, createdView, status, unauthorized, first, interrupted, resumed, finished, admissions, runner, messages: messages.data, inbox,
          rootFile: await readFile(path.join(options.workspace, "src/api/native.txt"), "utf8").catch(() => null),
          childFile: await readFile(path.join(finished.worktree, "src/api/native.txt"), "utf8") }))
        return "Native broker finished"
      } }),
    },
    async config(config) {
      if (task) return
      config.provider.lan.options.fetch = async (url, init) => {
        if (String(url) !== "http://fixture.invalid/v1/chat/completions") throw new Error(`Unexpected fixture destination ${url}`)
        if (!JSON.parse(init.body).tools?.length) return answer({ content: "Fixture title" })
        return answer(turn++ === 0 ? { tool_calls: [{ index: 0, id: "call_probe_broker", type: "function", function: { name: "probe_broker", arguments: "{}" } }] } : { content: "Native broker verified" })
      }
    },
  }
}
