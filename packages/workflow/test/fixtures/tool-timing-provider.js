import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { pluginTool } from "../../src/plugin-api.js"

export default async function toolTimingFixture(input, options) {
  const tool = await pluginTool(input)
  const events = []
  const messages = new Map()
  const failures = []
  const snapshots = []
  process.on("unhandledRejection", (error) => failures.push(String(error)))
  const turns = { 0: 0, 1: 0 }
  const record = (value) => events.push({ at: performance.now(), ...value })
  const respond = (delta) => new Response(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  return {
    tool: {
      workflow_timing_probe: tool({
        description: "Isolated elapsed-time fixture", args: { mode: tool.schema.enum(["success", "error", "permission", "abort"]) },
        async execute(args, context) {
          if (args.mode === "abort") await setTimeout(10000, undefined, { signal: context.abort })
          if (args.mode === "permission") await context.ask({ permission: "timing_fixture", patterns: ["fixture"], always: ["fixture"], metadata: {} })
          await setTimeout(65, undefined, { signal: context.abort })
          await context.metadata({ title: "Fixture progress", metadata: { fixture: true } })
          await setTimeout(65, undefined, { signal: context.abort })
          if (args.mode === "error") throw new Error("Fixture tool failure: private detail must not be persisted")
          return "Fixture output: private detail must not be persisted"
        },
      }),
    },
    "tool.execute.before": async (call, output) => {
      record({ type: "before", ...call, latestMessage: messages.get(call.sessionID)?.id })
      if (call.tool === "workflow_timing_probe" && output.args.mode === "abort") void setTimeout(40)
        .then(() => input.client.session.abort({ path: { id: call.sessionID }, query: { directory: input.directory } }))
        .catch((error) => failures.push(String(error)))
    },
    "tool.execute.after": async (call) => record({ type: "after", ...call }),
    event: ({ event }) => {
      if (["session.status", "session.idle", "session.deleted"].includes(event.type)) record({ type: event.type, properties: event.properties })
      if (event.type === "message.updated") {
        const info = event.properties.info
        if (info.role === "assistant") messages.set(info.sessionID, info)
        record({ type: event.type, info })
      }
      if (event.type === "message.part.updated" && event.properties.part.type === "tool") record({ type: event.type, part: event.properties.part })
      if (event.type === "permission.asked") {
        record({ type: event.type, request: event.properties })
        void setTimeout(80).then(() => input.client._client.post({ url: "/permission/{requestID}/reply", path: { requestID: event.properties.id }, query: { directory: input.directory }, body: { reply: "once" }, headers: { "Content-Type": "application/json" } }))
          .then((response) => { if (response.error) failures.push(JSON.stringify(response.error)) }).catch((error) => failures.push(String(error)))
      }
      if (event.type === "permission.replied") record({ type: event.type, reply: event.properties })
    },
    config: async (config) => {
      config.permission ??= {}
      config.permission.timing_fixture = "ask"
      for (const agent of ["code-review", "timing-check"]) {
        config.agent[agent].permission.workflow_timing_probe = "allow"
        config.agent[agent].permission.timing_fixture = "ask"
      }
      config.provider.lan.options.fetch = async (_url, init) => {
        const body = JSON.parse(init.body)
        if (!body.tools) return respond({ content: "Timing fixture" })
        const turn = turns[body.id_slot]++
        const call = (name, args) => respond({ tool_calls: [{ index: 0, id: "call_reused", type: "function", function: { name, arguments: JSON.stringify(args) } }] })
        if (body.id_slot === 1) return body.messages.some((message) => message.role === "tool") ? respond({ content: "Child timing review complete." })
          : call("workflow_timing_probe", { mode: JSON.stringify(body.messages).includes("Abort timing fixture") ? "abort" : "permission" })
        if ([4, 5, 7].includes(turn)) {
          const last = events.findLast((event) => event.part?.tool === "workflow_timing_probe" && ["completed", "error"].includes(event.part.state.status)).part
          let snapshot
          for (let attempt = 0; attempt < 50; attempt++) {
            snapshot = await readFile(path.join(input.directory, `.nurel/timings/${turn === 5 ? "timing-check" : "code-review"}.tools.json`), "utf8").then(JSON.parse).catch(() => undefined)
            if (snapshot?.sessionID === last.sessionID && snapshot.calls.some((call) => call.partID === last.id)) break
            await setTimeout(10)
          }
          snapshots.push({ phase: turn, snapshot })
        }
        const mode = ["success", "error"][turn]
        if (mode) return respond({ tool_calls: [{ index: 0, id: "call_reused", type: "function", function: { name: "workflow_timing_probe", arguments: JSON.stringify({ mode }) } }] })
        if (turn === 2) return call("workflow_agent_start", { agent: "code-review", prompt: "Exercise the isolated permission timing probe." })
        if (turn === 3 || turn === 6) return call("workflow_agent_result", { task_id: [...JSON.stringify(body.messages).matchAll(/ses_[a-zA-Z0-9]+/g)].at(-1)?.[0] })
        if (turn === 4) return call("task", { subagent_type: "timing-check", description: "Foreground timing", prompt: "Exercise the foreground permission timing fixture." })
        if (turn === 5) return call("workflow_agent_start", { agent: "code-review", prompt: "Abort timing fixture." })
        await setTimeout(30)
        await writeFile(options.trace, JSON.stringify({ events, failures, snapshots }))
        return respond({ content: "Timing fixture complete." })
      }
    },
  }
}
