import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { slotPhase, phaseLabel } from "../src/progress.js"
import { workflowRoster } from "../src/status.js"
import { configureSlots } from "../src/slots.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
const slot = (values) => ({ id: 0, is_processing: true, id_task: 7, n_prompt_tokens: 0, n_prompt_tokens_processed: 0, n_prompt_tokens_cache: 0, next_token: [{ has_next_token: true, n_decoded: 0 }], ...values })

test("prompt reading shows freshly read and cached tokens and speed, from live llama.cpp samples", () => {
  // Sampled from the live server: while a prompt is read, next_token still holds the previous
  // request's counters (has_next_token false) and n_prompt_tokens grows batch by batch, so the
  // prompt's total size is not known before generation starts.
  const reading = (processed, cache, task = 57728) => slot({ id_task: task, n_prompt_tokens: cache + processed, n_prompt_tokens_cache: cache, n_prompt_tokens_processed: processed, next_token: [{ has_next_token: false, n_decoded: 236 }] })
  const phase = slotPhase(reading(4096, 11121), reading(3072, 11121), 1000)
  assert.deepEqual(phase, { phase: "prompt", read: 4096, reused: 11121, rate: 1024 })
  assert.equal(phaseLabel(phase), "reading prompt · 4K new · 10.9K cached · 1024 tok/s")
  assert.equal(phaseLabel(slotPhase(reading(2048, 0), undefined, 0)), "reading prompt · 2K new")
  // The first sample of a new request, right after the previous one finished generating.
  const finished = slot({ id_task: 57477, is_processing: false, next_token: [{ has_next_token: false, n_decoded: 236 }] })
  assert.equal(phaseLabel(slotPhase(reading(2048, 11121), finished, 400)), "reading prompt · 2K new · 10.9K cached")
  // The first generated tokens follow a prompt sample whose counters belong to the previous request.
  const first = slot({ id_task: 57728, n_prompt_tokens: 15300, n_prompt_tokens_cache: 11121, n_prompt_tokens_processed: 4096, next_token: [{ has_next_token: true, n_decoded: 300 }] })
  assert.equal(phaseLabel(slotPhase(first, reading(4096, 11121), 1000)), "generating · 300 tokens")
})

test("slot samples without a task identity never share a measured rate", () => {
  [undefined, null].forEach((id_task) => {
    const reading = slot({ id_task, n_prompt_tokens_processed: 2048, next_token: { has_next_token: false } })
    const expected = { phase: "prompt", read: 2048, reused: 0, rate: undefined }
    assert.deepEqual(slotPhase(reading, undefined, 1000), expected)
    assert.deepEqual(slotPhase(reading, { ...reading, n_prompt_tokens_processed: 1024 }, 1000), expected)
    const generating = slot({ id_task, next_token: { has_next_token: true, n_decoded: 50 } })
    assert.equal(slotPhase(generating, { ...generating, next_token: { has_next_token: true, n_decoded: 30 } }, 1000).rate, undefined)
    assert.deepEqual(slotPhase(reading, generating, 1000), expected, "an unidentified previous request cannot make this prompt look finished")
  })
  const first = slot({ id_task: 0, n_prompt_tokens_processed: 2048, next_token: { has_next_token: false } })
  assert.equal(slotPhase(first, { ...first, n_prompt_tokens_processed: 1024 }, 1000).rate, 1024, "task zero is an identity")
})

test("generation reports decoded tokens and speed from live samples, and ignores finished or idle slots", () => {
  // Values sampled from a live llama.cpp server two seconds apart.
  const before = slot({ id_task: 6926, n_prompt_tokens: 260046, n_prompt_tokens_processed: 2167, n_prompt_tokens_cache: 257493, next_token: [{ has_next_token: true, n_remain: 32381, n_decoded: 387 }] })
  const after = slot({ id_task: 6926, n_prompt_tokens: 260111, n_prompt_tokens_processed: 2167, n_prompt_tokens_cache: 257493, next_token: [{ has_next_token: true, n_remain: 32316, n_decoded: 452 }] })
  assert.equal(phaseLabel(slotPhase(after, before, 2000)), "generating · 452 tokens · 33 tok/s")
  assert.equal(phaseLabel(slotPhase(after, slot({ id_task: 1 }), 2000)), "generating · 452 tokens", "a new task has no comparable rate")
  assert.equal(phaseLabel(slotPhase({ ...after, next_token: { has_next_token: true, n_decoded: 452 } }, undefined, 0)), "generating · 452 tokens")
  assert.equal(slotPhase({ ...after, next_token: [{ has_next_token: false, n_decoded: 247 }] }, before, 2000), undefined)
  assert.equal(slotPhase({ ...after, is_processing: false }, before, 2000), undefined)
  assert.equal(slotPhase(undefined, before, 2000), undefined)
  assert.equal(phaseLabel(undefined), undefined)
})

test("the roster exposes /slots for pinned llama.cpp models, naming a keyed server's variable", () => {
  const data = structuredClone(example)
  Object.assign(data.providers.lan.models.glm, { id: "/weights/glm.gguf", context: 524288, contextMode: "manual" })
  data.providers.ollama.models.review = { id: "local-qwen", tools: true }
  data.specialists["code-review"].model = "ollama/review"
  const roster = workflowRoster(configureSlots(data, "code-review"))
  assert.equal(roster.main.slotsURL, "http://192.168.231.21:8080/slots")
  assert.equal(roster.specialists.find((item) => item.id === "code-review").slotsURL, "http://192.168.231.21:8080/slots")
  assert.equal(workflowRoster(data).main.slotsURL, undefined)
  const keyed = configureSlots(data, "code-review")
  keyed.providers.lan.apiKeyEnv = "LAN_KEY"
  assert.equal(workflowRoster(keyed).main.slotsURL, "http://192.168.231.21:8080/slots")
  assert.equal(workflowRoster(keyed).main.slotsKeyEnv, "LAN_KEY")
  assert.equal(roster.main.slotsKeyEnv, undefined)
})

test("a session or background child waiting on a permission or question shows that it needs the user", async () => {
  const { workflowStatus } = await import("../src/status.js")
  const data = structuredClone(example)
  Object.assign(data.providers.lan.models.glm, { id: "/weights/glm.gguf", context: 524288, contextMode: "manual" })
  const roster = workflowRoster(configureSlots(data, "code-review"))
  const started = { type: "tool", tool: "workflow_agent_start", state: { status: "completed", input: { agent: "code-review" }, metadata: { sessionId: "child-1", background: true, agent: "code-review" } } }
  const busy = { sessionID: "parent-1", sessionStatus: "busy", parts: [started], childStatuses: { "child-1": "busy" } }
  const quiet = workflowStatus(roster, busy)
  assert.deepEqual([quiet.main.status, quiet.specialists.find((item) => item.id === "code-review").status], ["running", "running"])
  const asking = workflowStatus(roster, { ...busy, awaiting: new Set(["parent-1", "child-1"]) })
  assert.deepEqual([asking.main.status, asking.specialists.find((item) => item.id === "code-review").status], ["waiting for you", "waiting for you"])
})

test("an idle session whose last reply was cut off says which limit ended it, from that reply's own usage", async () => {
  const { workflowStatus, agentStatusLabel } = await import("../src/status.js")
  const roster = workflowRoster(structuredClone(example))
  const cut = { id: "msg_cut", role: "assistant", finish: "length" }
  const usage = (used, output, messageID = "msg_cut") => ({ reported: true, messageID, context: 524288, used, output, percent: Math.round(used / 524288 * 100) })
  const main = (state) => workflowStatus(roster, { sessionStatus: "idle", lastMessage: cut, main: { output: 32768 }, ...state }).main
  // The live incident: 2,135 input + 520,784 cached + 1,369 output filled the 524,288-token slot.
  const full = main({ mainUsage: usage(524288, 1369) })
  assert.equal(agentStatusLabel(full), "cut off (context full: compacting, then continuing)")
  assert.match(full.detail, /context is full \(524,288 of 524,288 tokens\)\. With automatic compaction on .*NurelCode continues it once on the compacted session; otherwise run \/compact, then type continue/)
  const capped = main({ mainUsage: usage(518000, 32768) })
  assert.equal(agentStatusLabel(capped), "cut off (output limit: type continue)", "99% used with the output cap reached is the output limit, not a full context")
  assert.match(capped.detail, /32,768-token output limit/)
  const unknown = "cut off (length limit: continue, or /compact if nearly full)"
  assert.equal(agentStatusLabel(main({ mainUsage: { context: 524288, reported: false } })), unknown, "no usage cannot say which limit")
  assert.equal(agentStatusLabel(main({ mainUsage: usage(524288, 900, "msg_earlier") })), unknown, "an earlier reply's usage says nothing about this cut")
  assert.equal(agentStatusLabel(main({ mainUsage: usage(300000, 9000) })), unknown, "below both limits the cause is not shown by usage")
  assert.equal(main({ mainUsage: usage(524288, 1369), sessionStatus: "busy" }).status, "running", "a compacting or continuing session is not cut off")
  assert.equal(main({ mainUsage: usage(524288, 1369), lastMessage: { id: "msg_next", role: "user" } }).status, "idle")
  assert.equal(main({ mainUsage: usage(524288, 1369), lastMessage: { ...cut, finish: "stop" } }).status, "idle")
  assert.equal(main({ mainUsage: usage(524288, 1369), lastMessage: { ...cut, summary: true } }).status, "idle", "a failed summary is reported by compaction, not as a cut reply")
  assert.equal(main({ mainUsage: usage(524288, 1369), awaiting: new Set(["s"]), sessionID: "s" }).status, "waiting for you")
})
