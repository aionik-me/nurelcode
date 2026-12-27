import { appendFile, writeFile } from "node:fs/promises"
import { setTimeout } from "node:timers/promises"
import { pluginTool } from "../../src/plugin-api.js"
import { teamStore } from "../../src/team-store.js"
import { createTeamBroker } from "../../src/team-broker.js"

// Keep an actual native coder request open while its coordinator switches to another
// OpenRouter model. All model I/O stays inside this private runtime's injected Fetch.
export default async function cloudSwitchProvider(input, options) {
  const tool = await pluginTool(input)
  const store = await teamStore(options.workspace)
  const key = Symbol.for("nurel.test.cloud-switch." + options.workspace)
  const state = globalThis[key] ??= { localTurns: 0, workerEntered: false, switched: false, overlap: null }
  const wait = async (check, label) => {
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      const result = await check()
      if (result) return result
      await setTimeout(10)
    }
    throw new Error("Cloud switch fixture timed out: " + label)
  }
  const call = (name, args) => ({ tool_calls: [{ index: 0, id: "call_cloud_switch_" + name + "_" + state.localTurns,
    type: "function", function: { name, arguments: JSON.stringify(args) } }] })
  const transport = async (url, init) => {
    if (!["http://fixture.invalid:8080/v1/chat/completions", "https://openrouter.ai/api/v1/chat/completions"].includes(String(url)))
      throw new Error("Unexpected fixture destination: " + url)
    const body = JSON.parse(init.body)
    const headers = new Headers(init.headers)
    await appendFile(options.trace, JSON.stringify({ url: String(url), model: body.model, slot: body.id_slot,
      tools: body.tools?.map((item) => item.function.name), authorized: headers.has("authorization"),
      internalHeaders: [...headers.keys()].filter((name) => name.startsWith("x-nurel-team")) }) + "\n")
    let delta
    if (!body.tools?.length) delta = { content: "Cloud switch fixture" }
    else if (body.model === options.writer) {
      const task = (await store.tasks()).find((item) => item.agent === "cloud-coder")
      if (!task?.sessionID) throw new Error("Cloud coder lost its native task identity")
      state.workerEntered = true
      await wait(() => state.switched, "the coordinator reaches the cloud gateway while its coder is generating")
      delta = { content: "The isolated cloud coder completed its observation." }
    } else if (body.model === options.remote) {
      const task = (await store.tasks()).find((item) => item.agent === "cloud-coder")
      const lane = (await Promise.all((await store.records("lanes").list()).map((name) => store.records("lanes").read(name))))
        .find((item) => item.key === "openrouter.ai:443")
      const status = await input.client.session.status({ query: { directory: task.worktree } })
      state.overlap = { taskID: task.id, workerSessionID: task.sessionID, workerStatus: status.data?.[task.sessionID]?.type,
        leases: lane.leases.map((entry) => ({ main: entry.main, sessionID: entry.sessionID, modelReference: entry.modelReference, state: entry.state })) }
      if (state.overlap.workerStatus !== "busy" || state.overlap.leases.filter((entry) => entry.state === "dispatching").length !== 2)
        throw new Error("The cloud coordinator and its native worker did not overlap: " + JSON.stringify(state.overlap))
      state.switched = true
      delta = call("fixture_choose_model", { providerID: "lan", modelID: "glm" })
    } else if (body.model === "local-main") {
      const turn = state.localTurns++
      delta = turn === 0 ? call("workflow_task_start", { agent: "cloud-coder", title: "Observe the isolated fixture", prompt: "Observe the fixture and report; do not edit any files." })
        : turn === 1 ? call("fixture_choose_model", { providerID: "openrouter", modelID: "cloud" })
          : { content: "Coordinator switched cloud and back while its native cloud worker was generating." }
    } else throw new Error("Unexpected fixture model: " + body.model)
    return new Response("data: " + JSON.stringify({ id: "cloud-switch", object: "chat.completion.chunk", model: body.model,
      choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } }) + "\n\ndata: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } })
  }
  // Frozen child providers replace model options. The global hook is confined to this
  // isolated native process so those real child SDK calls also stay offline.
  globalThis.fetch = transport
  return {
    config: async (config) => { for (const provider of Object.values(config.provider)) provider.options.fetch = transport },
    tool: { fixture_choose_model: tool({
      description: "Exercise native user model selection in the isolated cloud fixture",
      args: { providerID: tool.schema.string(), modelID: tool.schema.string() },
      async execute(model, context) {
        if (input.directory !== options.workspace) throw new Error("Only the fixture coordinator may select its model")
        if (model.providerID === "openrouter") await wait(() => state.workerEntered, "the native cloud worker starts")
        if (model.providerID === "lan") {
          const task = await wait(async () => {
            const current = (await store.tasks()).find((item) => item.agent === "cloud-coder")
            const owner = current && await store.records("runners").read(current.id + ".json")
            return owner?.status === "idle" && owner.activeAdmissionID === null ? current : undefined
          }, "the original cloud coder completes its native final")
          const broker = await createTeamBroker({ workspace: options.workspace, registry: options.registry })
          await broker.cancel({ sessionID: context.sessionID, directory: options.workspace }, task.id)
          await writeFile(options.report, JSON.stringify({ overlap: state.overlap, before: task, after: await store.task(task.id) }))
        }
        const result = await input.client.session.prompt({ path: { id: context.sessionID }, query: { directory: options.workspace },
          body: { agent: "nurel", model, noReply: true, parts: [{ type: "text", text: "Continue with the selected model." }] } })
        if (result.error) throw new Error(JSON.stringify(result.error))
        return "A native user message selected the requested model."
      },
    }) },
  }
}
