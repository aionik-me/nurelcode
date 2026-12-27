import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { pluginTool } from "../../src/plugin-api.js"
import { createTeamBroker } from "../../src/team-broker.js"
import { teamStore } from "../../src/team-store.js"
import teamPlugin from "../../src/team-plugin.js"
import { coderRequestEvidence } from "../../src/team-coder-lineage.js"
import generationPlugin from "../../src/generation-plugin.js"
import { writerConfig } from "../../src/team-writer.js"
import { taskForDirectory, nativeRequestEvidence } from "../../src/team-native.js"
import { createTeamScheduler, teamFetch } from "../../src/team-transport.js"
import { sendMail, readInbox } from "../../src/team-mail.js"
import { transcript } from "../../src/engine/index.js"

export default async function brokerProvider(input, options) {
  const tool = await pluginTool(input)
  const store = await teamStore(options.workspace)
  const teamHooks = await teamPlugin(input, options.team)
  const broker = await createTeamBroker({ workspace: options.workspace, registry: options.registry, client: input.client })
  const task = await taskForDirectory(store, input.directory)
  const generation = task && await generationPlugin(input, { ...writerConfig(task, store.workspace).generation, workspace: store.workspace })
  const scheduler = await createTeamScheduler({ workspace: store.workspace, configuredLanes: options.team.lanes })
  const requests = []
  const agents = []
  const state = { main: 0, child: 0 }
  const call = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${name}_${state.child}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
  const answer = (delta, promptTokens = 100) => new Response(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: promptTokens, completion_tokens: 10, total_tokens: promptTokens + 10 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  return {
    "chat.message": async (hook, output) => {
      await teamHooks["chat.message"](hook, output)
      if (!task) return
      const marker = path.join(options.evidence, "bound-once")
      if (!await readFile(marker).then(() => true, () => false)) {
        await writeFile(marker, output.message.id)
        throw new Error("Native fixture crash after binding before message save")
      }
    },
    "chat.headers": async (hook, output) => {
      await generation?.["chat.headers"](hook, output)
      output.headers["x-nurel-fixture-agent"] = hook.agent
      output.headers["x-nurel-team-session"] = hook.sessionID
      output.headers["x-nurel-team-model"] = `${hook.model.providerID}/${hook.model.id}`
      output.headers["x-nurel-team-user"] = hook.message.id
    },
    "chat.params": async (hook, output) => { await generation?.["chat.params"](hook, output) },
    "experimental.chat.messages.transform": async (hook, output) => { await generation?.["experimental.chat.messages.transform"](hook, output) },
    "experimental.chat.system.transform": async (hook, output) => { await teamHooks["experimental.chat.system.transform"]?.(hook, output) },
    "tool.execute.before": async (call, output) => {
      await teamHooks["tool.execute.before"]?.(call, output)
    },
    event: async (event) => { await teamHooks.event?.(event) },
    "tool.execute.after": async (call, output) => {
      if (!task) return
      await teamHooks["tool.execute.after"](call, output)
      if (call.tool !== "write") return
      const coordinator = await store.actor(task.coordinator)
      await sendMail(store, coordinator, { to: task.id, body: "Second requirement after write" })
    },
    tool: {
      ...teamHooks.tool,
      probe_broker: tool({ description: "Installed-runtime worktree broker probe", args: {}, async execute(_, context) {
        const identity = { sessionID: context.sessionID, directory: input.directory }
        const registry = JSON.parse(await readFile(options.registry, "utf8"))
        // Add this destination AFTER the root Instance/provider catalog loaded.
        registry.providers.late = { kind: "openai-compatible", baseURL: "http://writer.invalid/v1", models: { writer: { id: "late-writer-fixture", tools: true, context: 524288, contextMode: "manual", output: 4096,
          ...(options.cacheReasoning ? { reasoning: true, interleaved: { field: "reasoning_content" }, generation: { reasoningRetention: "current-turn" } } : {}) } } }
        registry.specialists["glm-coder"].model = "late/writer"
        registry.specialists["glm-coder"].paths = ["src/**"]
        await writeFile(options.registry, JSON.stringify(registry))
        const createdView = JSON.parse(await teamHooks.tool.workflow_task_start.execute({ agent: "glm-coder", title: "Native writer task", prompt: "Write src/api/native.txt and exchange team messages", paths: ["src/api/**"] }, context))
        const created = await store.task(createdView.id)
        await sendMail(store, await store.actor(identity), { to: created.id, body: "First requirement before prompt" })
        const first = await broker.wait(created.id)
        const interrupted = await store.task(created.id)
        registry.specialists["glm-coder"].profile = "Changed future profile must not replace this task"
        registry.specialists["glm-coder"].model = registry.main
        await writeFile(options.registry, JSON.stringify(registry))
        await teamHooks.tool.workflow_task_resume.execute({ task_id: created.id }, context)
        const resumed = await broker.wait(created.id)
        const finished = await store.task(created.id)
        const messages = await input.client.session.messages({ path: { id: finished.sessionID }, query: { directory: finished.worktree } })
        const inbox = await readInbox(store, await store.actor(identity))
        const status = JSON.parse(await teamHooks.tool.workflow_task_status.execute({ task_id: created.id }, context))
        const unauthorized = await teamHooks.tool.workflow_task_status.execute({ task_id: created.id }, { ...context, sessionID: "ses_unregistered" }).then(() => false, () => true)
        const admissions = await store.records(`admissions/${finished.id}`).list({ namesOnly: true })
        const runner = await broker.runner.inspect(finished.id)
        await writeFile(path.join(options.evidence, "native-broker-report.json"), JSON.stringify({ created, createdView, status, unauthorized, first, interrupted, resumed, finished, admissions, runner, messages: messages.data, inbox,
          rootFile: await readFile(path.join(options.workspace, "src/api/native.txt"), "utf8").catch(() => null),
          childFile: await readFile(path.join(finished.worktree, "src/api/native.txt"), "utf8") }))
        return "Native broker finished"
      } }),
    },
    async config(config) {
      await teamHooks.config?.(config)
      for (const provider of Object.values(config.provider)) provider.options.fetch = teamFetch(async (url, init) => {
        if (!["http://fixture.invalid/v1/chat/completions", "http://writer.invalid/v1/chat/completions"].includes(String(url))) throw new Error(`Unexpected fixture destination ${url}`)
        const body = JSON.parse(init.body)
        if (!task) {
          if (!body.tools?.length) return answer({ content: "Fixture title" })
          return answer(state.main++ === 0 ? call("probe_broker", {}) : { content: "Native broker verified" })
        }
        requests.push(body)
        agents.push(new Headers(init.headers).get("x-nurel-fixture-agent"))
        await writeFile(path.join(options.evidence, "native-writer-requests.json"), JSON.stringify(requests))
        await writeFile(path.join(options.evidence, "native-writer-agents.json"), JSON.stringify(agents))
        if (agents.at(-1) === transcript.summaryAgent)
          return answer({ content: "SUMMARY: Continue the assigned coder task. Preserve its requirements; use the commit and submission tools." })
        const script = [call("write", { filePath: "src/api/native.txt", content: "PRIVATE NATIVE CODER\n" }), call("workflow_inbox", {}), call("workflow_message", { to: "coordinator", body: "Native coder produced its private file and read both requirements" }), call("workflow_task_commit", { message: "feat: native private candidate" }), call("workflow_task_done", {})]
        const turn = state.child++
        return answer({ ...(options.cacheReasoning ? { reasoning_content: `CACHED CODER THINKING ${turn}` } : {}), ...(script[turn] ?? { content: "Native writer finished" }) },
          options.compact && (options.cacheReasoning ? turn === 1 : turn < 2) ? 524000 : 100)
      }, scheduler, { directory: input.directory, requireNativeIdentity: true, nativeRequest: (request) => (task ? coderRequestEvidence : nativeRequestEvidence)({ store, runner: broker.runner, client: input.client }, request) })
      await generation?.config(config)
    },
  }
}
