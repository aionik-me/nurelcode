import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { pluginTool } from "../../src/plugin-api.js"

export default async function admissionProvider(input, options) {
  const tool = await pluginTool(input)
  const bindingFile = path.join(options.evidence, "binding.json")
  const probeFile = path.join(options.evidence, "admission-report.json")
  const state = { main: 0, child: 0, pending: null, observations: [] }
  const answer = (delta) => new Response(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  const invoke = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
  const transcript = (id, limit) => input.client.session.messages({ path: { id }, query: { directory: input.directory, ...(limit ? { limit } : {}) } }).then((result) => result.data ?? [])
  return {
    "chat.message": async (hook, output) => {
      if (hook.agent !== "writer") return
      const part = output.parts.find((part) => part.id === options.partID)
      if (!part) throw new Error("Native admission lost the supplied stable part id")
      const before = await transcript(hook.sessionID)
      const binding = { sessionID: hook.sessionID, messageID: output.message.id, partID: part.id, absentBeforeSave: !before.some((item) => item.info.id === output.message.id), system: output.message.system }
      await writeFile(bindingFile, JSON.stringify(binding))
      if (!hook.messageID) throw new Error("Fixture crash after durable binding before native user save")
      state.pending = binding
    },
    tool: {
      probe_admission: tool({ description: "Isolated native durable admission probe", args: {}, async execute(_, context) {
        const created = await input.client.session.create({ query: { directory: input.directory }, body: { parentID: context.sessionID, title: "Unique durable admission fixture" } })
        if (!created.data?.id) throw new Error(JSON.stringify(created))
        const sessionID = created.data.id
        const body = { agent: "writer", model: { providerID: "fixture", modelID: "writer" }, system: "Frozen coder profile", parts: [{ type: "text", id: options.partID, text: "Admission fixture task" }] }
        const first = await input.client.session.prompt({ path: { id: sessionID }, query: { directory: input.directory }, body }).catch((error) => ({ error: String(error) }))
        const captured = JSON.parse(await readFile(bindingFile, "utf8"))
        const afterFailure = await transcript(sessionID)
        const retried = await input.client.session.prompt({ path: { id: sessionID }, query: { directory: input.directory }, body: { ...body, messageID: captured.messageID } })
        const messages = await transcript(sessionID)
        await writeFile(probeFile, JSON.stringify({ firstError: first.error, captured, afterFailure, retriedError: retried.error, messages, observations: state.observations }))
        return "Admission recovery verified"
      } }),
      probe_step: tool({ description: "One harmless child tool boundary", args: {}, execute() { return "Step complete" } }),
    },
    config(config) {
      config.provider.fixture.options.fetch = async (url, init) => {
        if (String(url) !== "http://fixture.invalid/v1/chat/completions") throw new Error(`Unexpected native fixture URL ${url}`)
        const body = JSON.parse(init.body)
        if (!body.tools?.length) return answer({ content: "Fixture title" })
        if (body.model === "main") return answer(state.main++ === 0 ? invoke("probe_admission", {}) : { content: "Probe finished" })
        const latest = await transcript(state.pending.sessionID, 1)
        state.observations.push({ latest, admittedID: state.pending.messageID, system: body.messages.filter((item) => item.role === "system"), partID: options.partID })
        return answer(state.child++ === 0 ? invoke("probe_step", {}) : { content: "Coder finished" })
      }
    },
  }
}
