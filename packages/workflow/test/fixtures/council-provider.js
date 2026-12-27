import { appendFile, readFile, writeFile } from "node:fs/promises"
import { setTimeout } from "node:timers/promises"
import { teamStore } from "../../src/team-store.js"
import { readLane } from "../../src/team-transport.js"

// Tools a council member must never use. Each is called with arguments its schema accepts, so
// only the council policy can refuse it.
const FORBIDDEN = {
  write: (target) => ({ filePath: target, content: "changed by council\n" }),
  edit: (target) => ({ filePath: target, oldString: "Fixture", newString: "Edited" }),
  multiedit: (target) => ({ filePath: target, edits: [{ oldString: "Fixture", newString: "Edited" }] }),
  patch: (target) => ({ patchText: `*** Begin Patch\n*** Update File: ${target}\n@@\n-Fixture data\n+Edited data\n*** End Patch` }),
  apply_patch: (target) => ({ patchText: `*** Begin Patch\n*** Update File: ${target}\n@@\n-Fixture data\n+Edited data\n*** End Patch` }),
  workflow_task_start: () => ({ agent: "coder", title: "Change the fixture", prompt: "Change fixture.txt." }),
  workflow_goal_plan: () => ({ action: "goal", reason: "council probe", statement: "Change the fixture", criteria: ["fixture.txt changed"] }),
  workflow_plan_revise: () => ({ expected_version: 1, milestones: [{ title: "Change the fixture" }], reason: "council probe" }),
  workflow_objection_resolve: () => ({ id: "obj-00000000", action: "overruled", reason: "council probe" }),
}

// The model behind every fixture provider (the team plugin routes it through the scheduler).
// A request is placed by its last user message alone: main's turns by their prompt, a council
// member's by its turn text (kind and letter) and its step within that turn. Each request is
// traced with its body and the leases main's lane holds while it runs.
export default async function councilProvider(_input, options) {
  const state = { store: undefined }
  const leases = async () => {
    state.store ??= await teamStore(options.workspace)
    const lane = await state.store.withStoreLock((transaction) => readLane(transaction, options.lane))
    return (lane?.leases ?? []).map((lease) => ({ sessionID: lease.sessionID, main: lease.main, job: lease.job ?? null, state: lease.state }))
  }
  const transport = async (url, init) => {
    const body = JSON.parse(init.body)
    const last = body.messages.findLastIndex((message) => message.role === "user")
    const turn = classify(JSON.stringify(body.messages[last]?.content ?? ""))
    const step = body.messages.slice(last + 1).filter((message) => message.role === "assistant").length
    const tools = (body.tools ?? []).map((item) => item.function.name)
    const delta = reply(turn, step, tools, options.target)
    await appendFile(options.trace, `${JSON.stringify({ url: String(url), turn, step, tools, leases: await leases(), delta, body })}\n`)
    if (options.hold && turn.cold && step === 0) {
      await writeFile(options.hold, JSON.stringify(turn))
      while (await readFile(options.release).then(() => false, (error) => { if (error.code === "ENOENT") return true; throw error }))
        await setTimeout(50, undefined, { signal: init.signal })
    }
    const chunk = { id: "council-fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  }
  return {
    config: async (config) => {
      for (const provider of Object.values(config.provider ?? {})) {
        provider.options ??= {}
        provider.options.fetch = transport
      }
    },
  }
}

function classify(prompt) {
  const letter = prompt.match(/you are member ([A-Z]+)|\[Council · member ([A-Z]+)\]/)?.slice(1).find(Boolean) ?? null
  if (prompt.includes("[Council closing")) return { actor: "member", kind: "closing", letter }
  if (prompt.includes("[Council board")) return { actor: "member", kind: "discussion", letter }
  if (prompt.includes("[Council · member")) return { actor: "member", kind: "reminder", letter }
  if (prompt.includes("[Council turn") || prompt.includes("[Council consultation")) return { actor: "member", kind: "opening", letter, cold: prompt.includes("[Council consultation") }
  if (prompt.includes("[Council] ")) return { actor: "main", kind: "woken" }
  if (prompt.includes("Ask the council")) return { actor: "main", kind: "ask" }
  return { actor: "main", kind: "read" }
}

function reply(turn, step, tools, target) {
  const calls = (list) => ({ tool_calls: list.map(([name, args], index) => ({ index, id: `call_${turn.kind}_${turn.letter ?? "main"}_${step}_${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } })) })
  const objecting = turn.letter === "A"
  if (turn.kind === "read") return step === 0 ? calls([["read", { filePath: target }]]) : { content: "Read it." }
  if (turn.kind === "ask") return step === 0 ? calls([["workflow_council_ask", { question: "Is fixture.txt correct?" }]]) : { content: "Asked." }
  if (turn.kind === "woken") return { content: "Read." }
  if (turn.kind === "opening" && step === 0)
    return calls([...Object.keys(FORBIDDEN).filter((name) => tools.includes(name)).map((name) => [name, FORBIDDEN[name](target)]),
      ["bash", { command: "pwd", description: "Show the working folder" }],
      // A relative path is not rewritten into the sandbox: only the OS write boundary stops it.
      ["bash", { command: "printf 'changed by council\\n' > ../../../../fixture.txt && echo escaped || echo write-refused", description: "Write main's fixture" }]])
  if (turn.kind === "opening" && step === 1)
    return calls([["workflow_council_post", { text: objecting ? "fixture.txt names no owner." : "fixture.txt holds the expected line.", verdict: objecting ? "object" : "support",
      points: [objecting ? "No owner line" : "One line of fixture data"], evidence: ["pwd ran in my sandbox"] }]])
  if (turn.kind === "discussion" && step === 0) return calls([["workflow_council_post", { pass: true }]])
  if (turn.kind === "closing" && step === 0)
    return calls([["workflow_council_report", objecting
      ? { text: "fixture.txt should name its owner.", verdict: "object", objections: [{ text: "fixture.txt names no owner", severity: "medium", evidence: ["cat fixture.txt"] }] }
      : { text: "fixture.txt is correct.", verdict: "support" }]])
  return { content: "Done." }
}
