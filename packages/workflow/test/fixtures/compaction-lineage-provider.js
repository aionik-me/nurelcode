import { createHash } from "node:crypto"
import { appendFile } from "node:fs/promises"
import { transcript } from "../../src/engine/index.js"

const MARKER = "FROZEN-CODER-SYSTEM"

// Drives native auto-compaction and records, per provider request, which hooks ran and
// whether the frozen system reached the wire. The frozen system ends the agent's prompt, as a
// coder's and a reviewer's frozen system is their agent's whole prompt. scenario "single"
// compacts once; "repeated" compacts twice under one admission, with a step between; "overflow" makes the provider
// refuse a turn as too long, which replays the admitted user instead.
export default async function compactionLineage(input, options) {
  const log = (entry) => appendFile(options.trace, `${JSON.stringify({ at: Date.now(), ...entry })}\n`)
  const answer = async (response) => {
    if (options.inferenceOff) await log({ hook: "response", status: response.status,
      inferenceHeaders: { thinking: response.headers.get("x-nurel-thinking"), tokens: response.headers.get("x-nurel-tokens") } })
    return response
  }
  let requests = 0
  let turns = 0
  const state = { compacted: false }
  const scenario = options.scenario ?? "single"
  return {
    config: async (config) => {
      config.agent.nurel.prompt = `${config.agent.nurel.prompt}\n${MARKER}`
      config.provider.lan.options.fetch = async (_url, init) => {
        const body = JSON.parse(init.body)
        const index = requests++
        const system = body.messages.filter((message) => message.role === "system").map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content)).join("\n")
        const last = body.messages.at(-1)
        const summary = new Headers(init.headers).get("x-nurel-fixture-agent") === transcript.summaryAgent
        if (summary) state.compacted = true
        const turn = summary ? null : turns++
        await log({ hook: "fetch", index, summary, turn, systemHash: createHash("sha256").update(system).digest("hex").slice(0, 16), marker: system.includes(MARKER), markerCount: system.split(MARKER).length - 1, lastRole: last.role, lastText: JSON.stringify(last.content).slice(0, 160), tools: body.tools?.length ?? 0,
          ...(options.inferenceOff ? { inferenceHeaders: { thinking: new Headers(init.headers).get("x-nurel-thinking"), tokens: new Headers(init.headers).get("x-nurel-tokens") } } : {}),
          reasoning: body.messages.reduce((sum, message) => sum + (message.reasoning_content?.length ?? 0), 0),
          ...(scenario === "emergency" ? { shape: body.messages.map((message) => ({ role: message.role, keys: Object.keys(message), content: JSON.stringify(message.content).length, reasoning: message.reasoning_content?.length ?? 0 })) } : {}) })
        // This scenario exceeds the input context: dropping an output cap cannot
        // make the same history fit. Refuse any budget retry until Native sends
        // its real summary, rather than accidentally accepting the second fetch.
        if (scenario === "overflow" && !state.compacted && turn >= 1)
          return answer(new Response(JSON.stringify({ error: { code: 400, message: "the request exceeds the available context size, try increasing it", type: "exceed_context_size_error" } }), { status: 400, headers: { "content-type": "application/json" } }))
        // "repeated" works one small step after its first summary before the step that fills the context
        // again: a compaction on the first step after a summary stops the turn (src/cut-off.js repeatedCompaction).
        const tools = scenario !== "warmup" && (turn === 0 || (scenario === "repeated" && (turn === 1 || turn === 2)))
        const delta = summary ? { content: "SUMMARY: read the file; continue with the task." }
          : tools ? { ...(scenario === "emergency" ? { reasoning_content: "x".repeat(100000) } : {}), tool_calls: [{ index: 0, id: `call_read_${turn}`, type: "function", function: { name: "read", arguments: JSON.stringify({ filePath: options.file }) } }] } : { content: "Done." }
        const huge = tools && scenario !== "overflow" && !(scenario === "repeated" && turn === 1)
        const usage = huge ? { prompt_tokens: scenario === "emergency" ? 46000 : 60000, completion_tokens: 50, total_tokens: scenario === "emergency" ? 46050 : 60050 } : { prompt_tokens: 900, completion_tokens: 20, total_tokens: 920 }
        return answer(new Response(`data: ${JSON.stringify({ id: `fixture-${index}`, choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } }))
      }
    },
    "chat.headers": async (hook, output) => {
      output.headers["x-nurel-fixture-agent"] = hook.agent
    },
    "chat.message": async (hook, output) => log({ hook: "chat.message", agent: hook.agent, messageID: output.message.id }),
    "experimental.chat.system.transform": async (hook) => {
      const response = await input.client.session.messages({ path: { id: hook.sessionID }, query: { directory: input.directory, limit: 1 } })
      const assistant = response.data?.[0]?.info
      const parent = assistant?.role === "assistant" ? (await input.client.session.message({ path: { id: hook.sessionID, messageID: assistant.parentID }, query: { directory: input.directory } })).data : undefined
      await log({ hook: "system.transform", assistantAgent: assistant?.agent, assistantMode: assistant?.mode, summary: assistant?.summary ?? false, parentSystem: Boolean(parent?.info.system), parentParts: parent?.parts.map((part) => [part.type, part.synthetic ?? false]) })
    },
    "chat.params": async (hook) => log({ hook: "chat.params", agent: hook.agent, messageID: hook.message?.id, userSystem: Boolean(hook.message?.system) }),
    "experimental.chat.messages.transform": async (_hook, output) => {
      if (scenario === "emergency") await log({ hook: "messages.transform", messages: output.messages.map((message) => ({ role: message.info.role, id: message.info.id,
        parts: message.parts.map((part) => ({ type: part.type, size: part.text?.length ?? 0 })) })) })
    },
  }
}
