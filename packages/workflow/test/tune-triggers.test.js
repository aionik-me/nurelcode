import { test } from "node:test"
import assert from "node:assert/strict"
import { appendFile, mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import modelSyncPlugin from "../src/model-sync-plugin.js"
import repeatCallsPlugin from "../src/repeat-calls-plugin.js"
import { saveRegistry } from "../src/registry.js"
import { appendTiming, formatTiming, readTiming, timingReport } from "../src/timing-log.js"
import { TUNE_THRESHOLDS, adoptionNotices, changeTriggers, checkConnectTriggers, endTune, outcomeModel, runningTune, startTune, clearSuggestion, connectTriggers, evaluateTriggers, idleTuneDue, markSuggestions, readTuneSettings, readTuneState,
  recordSuggestions, roughResults, suggestionNote, suggestionNotice, writeTuneSettings } from "../src/tune-triggers.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { GLM, sampleOverlay } from "./fixtures/tuning-overlay.js"
import { adoptOverlay } from "../src/tuning.js"
import { removeLast } from "./fixtures/remove-last.js"

// Writes a running mark as another process would have left it.
async function updateRunning(registryFile, running) {
  const { updateTuneState } = await import("../src/tune-triggers.js")
  await updateTuneState(registryFile, (state) => ({ state: { ...state, running }, result: undefined }))
}

async function folder(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-tune-triggers-"))
  removeLast(t, directory)
  return directory
}

// The team registry with a second coder on another model, on Ollama.
function withQwenCoder() {
  const registry = teamRegistry()
  registry.providers.ollama.models.qwen = { id: "qwen3.8:27b", tools: true }
  registry.specialists["qwen-coder"] = { kind: "agent", role: "coder", enabled: true, model: "ollama/qwen", description: "coder" }
  return registry
}

// A Nurel Connect gateway whose @coder role a coder uses, served by serves.
function gatewayRegistry(serves) {
  const registry = teamRegistry()
  registry.providers.gate = { kind: "nurel", baseURL: "http://gate.lan:8088/v1", apiKeyEnv: "NUREL_CONNECT_KEY",
    models: { coder: { id: "@coder", tools: true, outputMode: "server", gateway: { role: "coder", serves, state: "ready", streams: 1 } } } }
  registry.specialists["gate-coder"] = { kind: "agent", role: "coder", enabled: true, model: "gate/coder", description: "coder" }
  return registry
}

test("the first check learns what runs; later a model a role starts to use, or a gateway role's new model, is suggested once", () => {
  const first = connectTriggers(teamRegistry(), {})
  assert.deepEqual(first, { known: [GLM], references: ["lan/code-review-slot-1", "lan/glm", "lan/glm-coder-slot-2"], suggestions: [] })
  const added = connectTriggers(withQwenCoder(), first)
  assert.deepEqual(added.suggestions, [{ model: "qwen3.8:27b", roles: ["coder"], cause: "new-model", reasons: ["the team started using it (ollama/qwen)"] }])
  assert.deepEqual(connectTriggers(withQwenCoder(), added).suggestions, [])
  const before = connectTriggers(gatewayRegistry("glm-5.3"), first)
  assert.equal(before.suggestions[0].cause, "model-switch")
  const switched = connectTriggers(gatewayRegistry("deepseek-v4"), before)
  assert.deepEqual(switched.suggestions, [{ model: "deepseek-v4", roles: ["coder"], cause: "model-switch", reasons: ["it now serves gate/coder"] }])
  // A server's model whose identity model sync records for the first time, under a reference in use, is no new model.
  const recorded = teamRegistry()
  recorded.providers.lan.models.glm.served = { identity: "GLM-5.3-Q8_0.gguf" }
  assert.deepEqual(connectTriggers(recorded, first).suggestions.filter((item) => item.cause === "new-model"), [])
})

test("rough results cross each threshold with its numbers, never before there is enough to judge, and count from the model's last tune", () => {
  const registry = teamRegistry()
  const coder = registry.specialists["glm-coder"].model
  const outcomes = (count, succeeded, endedAt = 1000) => Array.from({ length: count }, (_, index) => ({ model: coder, success: index < succeeded, endedAt }))
  const requests = (count, extra = () => ({})) => Array.from({ length: count }, (_, index) => ({ kind: "model", at: 1000, agent: "glm-coder", session: "ses_c", reference: coder, ...extra(index) }))
  const reasons = (input) => roughResults(registry, input)[0].reasons
  assert.deepEqual(reasons({ outcomes: outcomes(TUNE_THRESHOLDS.minTasks - 1, 0) }), [], "too few tasks to judge")
  assert.deepEqual(reasons({ outcomes: outcomes(8, 3) }), ["3 of 8 coding tasks succeeded (below 60%)"])
  assert.deepEqual(reasons({ outcomes: outcomes(8, 6) }), [])
  const guards = [...Array.from({ length: 3 }, () => ({ kind: "guard", guard: "thinking", outcome: "reissued", reference: coder, at: 1000 })),
    ...Array.from({ length: 2 }, () => ({ kind: "guard", guard: "tool-call", outcome: "recovered", reference: coder, at: 1000 })),
    { kind: "guard", guard: "repeat", outcome: "reminded", reference: coder, at: 1000 }]
  assert.deepEqual(reasons({ entries: [...requests(100), ...guards] }), ["6 guard trips per 100 requests (above 5: thinking:reissued 3, tool-call:recovered 2, repeat:reminded 1)"])
  assert.deepEqual(reasons({ entries: [...requests(30), ...guards] }), [], "too few requests to judge")
  assert.deepEqual(reasons({ entries: requests(50, (index) => index < 2 ? { finish: "length" } : { finish: "stop" }) }), ["4 replies cut off at their output limit per 100 requests (above 3)"])
  // Tool calls name only their session; the session's requests name the model.
  const calls = Array.from({ length: 50 }, (_, index) => ({ kind: "tool", at: 1000, session: "ses_c", tool: "edit", outcome: index < 10 ? "error" : "completed" }))
  assert.deepEqual(reasons({ entries: [...requests(5), ...calls] }), ["20% of tool calls ended in an error (above 15%)"])
  assert.deepEqual(reasons({ outcomes: outcomes(8, 3, 1000), since: { [GLM]: 2000 } }), [], "results before its last tune are answered")
})

test("a suggestion is kept once per model with the newest reasons, marks survive, and a tune clears it", async (t) => {
  const registryFile = path.join(await folder(t), "workflow.json")
  const suggestion = { model: GLM, roles: ["coder"], cause: "rough-results", reasons: ["3 of 8 coding tasks succeeded (below 60%)"] }
  assert.deepEqual(await recordSuggestions(registryFile, { suggestions: [suggestion], now: 5 }), [{ at: 5, ...suggestion }])
  await markSuggestions(registryFile, [GLM], "told", 6)
  assert.deepEqual(await recordSuggestions(registryFile, { suggestions: [{ ...suggestion, reasons: ["2 of 8"] }], now: 7 }), [], "already suggested")
  assert.deepEqual((await readTuneState(registryFile)).suggestions[GLM], { at: 5, told: 6, model: GLM, cause: "rough-results", roles: ["coder"], reasons: ["2 of 8"] })
  await clearSuggestion(registryFile, GLM, 9)
  const state = await readTuneState(registryFile)
  assert.deepEqual([state.suggestions, state.since], [{}, { [GLM]: 9 }])
})

test("connect triggers checked against the registry record a new model once and say it in one note and one notice", async (t) => {
  const registryFile = path.join(await folder(t), "workflow.json")
  assert.deepEqual(await checkConnectTriggers(registryFile, teamRegistry()), [])
  const pending = await checkConnectTriggers(registryFile, withQwenCoder(), 42)
  assert.deepEqual(pending.map((item) => [item.model, item.cause, item.at]), [["qwen3.8:27b", "new-model", 42]])
  assert.equal(suggestionNote(pending), "[NurelCode] Tuning is suggested for qwen3.8:27b (the team started using it (ollama/qwen)). The user runs it with nurelcode tune; mention it if it bears on the work.")
  assert.match(suggestionNotice(pending[0], withQwenCoder()), /^Tuning suggested for qwen3\.8:27b: the team started using it \(ollama\/qwen\)\. Run nurelcode tune --model ollama\/qwen /)
  assert.equal(suggestionNote([]), "")
})

test("evaluating every trigger reads the workspace's timing log and suggests a model whose guards trip often", async (t) => {
  const directory = await folder(t)
  const registryFile = path.join(directory, "workflow.json")
  const registry = teamRegistry()
  const coder = registry.specialists["glm-coder"].model
  const now = Date.now()
  await checkConnectTriggers(registryFile, registry)
  for (let index = 0; index < 50; index++) await appendTiming(directory, { kind: "model", at: now - 1000, ms: 10, agent: "glm-coder", session: "ses_c", reference: coder, finish: "stop" })
  for (let index = 0; index < 4; index++) await appendTiming(directory, { kind: "guard", at: now - 1000, ms: 0, agent: "glm-coder", guard: "thinking", outcome: "reissued", reference: coder })
  const added = await evaluateTriggers({ registryFile, registry, workspace: directory, now })
  assert.deepEqual(added.map((item) => [item.model, item.cause, item.reasons]), [[GLM, "rough-results", ["8 guard trips per 100 requests (above 5: thinking:reissued 4)"]]])
  assert.deepEqual(await evaluateTriggers({ registryFile, registry, workspace: directory, now }), [], "suggested once")
})

test("the idle policy suggests only by default; with run it tunes the oldest suggestion not attempted, only while nothing runs", async (t) => {
  const registryFile = path.join(await folder(t), "workflow.json")
  assert.deepEqual(await readTuneSettings(registryFile), { idle: "suggest" })
  await assert.rejects(writeTuneSettings(registryFile, { idle: "always" }), /Use --idle suggest or run/)
  assert.deepEqual(await writeTuneSettings(registryFile, { idle: "run" }), { idle: "run" })
  const suggestions = [{ model: "b", at: 2 }, { model: "a", at: 1, attemptedAt: 3 }, { model: "c", at: 3 }]
  assert.equal(idleTuneDue({ idle: "suggest" }, suggestions, { working: false }), undefined)
  assert.equal(idleTuneDue({ idle: "run" }, suggestions, { working: true }), undefined)
  assert.equal(idleTuneDue({ idle: "run" }, suggestions, { working: false }).model, "b")
  assert.equal(idleTuneDue({ idle: "run" }, suggestions, { working: false, running: { pid: 1 } }), undefined, "never beside a tune that runs")
})

test("a repeat-call reminder is one guard line in the timing log, with the model that made the calls", async (t) => {
  const directory = await folder(t)
  const plugin = await repeatCallsPlugin({ directory, client: {} }, { coordinator: "nurel", workspace: directory })
  await plugin["chat.params"]({ sessionID: "ses_main", agent: "nurel", model: { providerID: "lan", id: "glm" }, provider: {}, message: { id: "msg_1" } }, {})
  for (let index = 0; index < 3; index++) {
    await plugin["tool.execute.before"]({ tool: "workflow_goal_status", sessionID: "ses_main", callID: `call_${index}` }, { args: {} })
    await plugin["tool.execute.after"]({ tool: "workflow_goal_status", sessionID: "ses_main", callID: `call_${index}`, args: {} }, { title: "", output: "result", metadata: {} })
  }
  const logged = await readTiming(directory, { keep: (entry) => entry.kind === "guard" })
  assert.deepEqual(logged.map((entry) => [entry.guard, entry.outcome, entry.reference, entry.agent, entry.tool, entry.count]), [["repeat", "reminded", "lan/glm", "nurel", "workflow_goal_status", 3]])
  assert.match(formatTiming(timingReport([...logged, { kind: "model", at: logged[0].at, ms: 5, agent: "nurel", reference: "lan/glm" }])), /lan\/glm: 1 reminder about the same call made again and again, in 1 request/)
})

test("main hears of a model a role started to use once, in a note on its next message, and the user sees one notice", async (t) => {
  const directory = await folder(t)
  const registryFile = path.join(directory, "workflow.json")
  await saveRegistry(registryFile, teamRegistry())
  const toasts = []
  const hooks = await modelSyncPlugin({ directory, client: { tui: { async showToast(request) { toasts.push(request.body.message) } } } }, { registry: registryFile, workspace: directory, coordinator: "nurel", chatAgents: [] })
  t.after(() => hooks.dispose())
  const say = async (id) => {
    const output = { message: { id, sessionID: "ses_main", role: "user", agent: "nurel" }, parts: [{ type: "text", text: "go on" }] }
    await hooks["chat.message"]({ sessionID: "ses_main", agent: "nurel", messageID: id }, output)
    return output.parts.slice(1).map((part) => part.text)
  }
  assert.deepEqual(await say("msg_1"), [], "what runs now is learned, not suggested")
  await saveRegistry(registryFile, withQwenCoder())
  assert.deepEqual(await say("msg_2"), ["[NurelCode] Tuning is suggested for qwen3.8:27b (the team started using it (ollama/qwen)). The user runs it with nurelcode tune; mention it if it bears on the work."])
  assert.deepEqual(await say("msg_3"), [], "said once")
  assert.equal(toasts.filter((message) => message.startsWith("Tuning suggested for qwen3.8:27b")).length, 1)
})

test("model sync's change records suggest a model that took over a role's name or changed type, never a rename, and its results count from the takeover", async (t) => {
  const directory = await folder(t)
  const registryFile = path.join(directory, "workflow.json")
  const changes = path.join(directory, "model-changes.jsonl")
  const record = (change) => appendFile(changes, `${JSON.stringify(change)}\n`)
  const before = teamRegistry()
  const coder = before.specialists["glm-coder"].model
  const [provider, alias] = coder.split("/")
  // What model sync recorded before tune mode first looked is read, not suggested.
  await record({ at: "2026-10-20T10:00:00.000Z", provider, alias, from: GLM, to: GLM, change: "replaced", identity: { from: "a.gguf", to: "b.gguf" } })
  assert.deepEqual(await checkConnectTriggers(registryFile, before), [])
  assert.equal((await readTuneState(registryFile)).changesRead, "2026-10-20T10:00:00.000Z")
  // Another model now runs under the coder's name; its identity is new.
  const after = teamRegistry()
  after.providers[provider].models[alias].served = { identity: "Qwen3.8-27B-Q8.gguf", replaced: GLM }
  await record({ at: "2026-10-22T09:00:00.000Z", provider, alias, from: GLM, to: GLM, change: "replaced", identity: { from: GLM, to: "Qwen3.8-27B-Q8.gguf" } })
  await record({ at: "2026-10-22T09:05:00.000Z", provider: "lan", alias: "glm", from: GLM, to: "/weights/glm-2.gguf", change: "renamed", renamed: "glm" })
  const pending = await checkConnectTriggers(registryFile, after)
  assert.deepEqual(pending.map((item) => [item.model, item.cause, item.reasons]), [["Qwen3.8-27B-Q8.gguf", "model-switch", [`another model now runs as ${coder} (Qwen3.8-27B-Q8.gguf, was /weights/glm.gguf)`]]])
  const state = await readTuneState(registryFile)
  assert.deepEqual([state.since["Qwen3.8-27B-Q8.gguf"], state.changesRead], [Date.parse("2026-10-22T09:00:00.000Z"), "2026-10-22T09:05:00.000Z"])
  assert.deepEqual(changeTriggers(after, [{ at: "2026-10-23T00:00:00.000Z", provider: "lan", alias: "glm", change: "retyped" }]).suggestions,
    [{ model: GLM, roles: ["main", "reviewer"], cause: "retyped", reasons: ["lan/glm thinks or reads images differently now, as its server says"] }])
  assert.deepEqual(changeTriggers(after, [{ provider: "lan", alias: "glm", change: "renamed" }, { provider: "ollama", alias: "unused", change: "replaced" }]).suggestions, [],
    "a rename keeps the model and its overlay; a model no role uses is not suggested")
  assert.deepEqual(changeTriggers(after, [{ at: "2026-10-23T00:00:00.000Z", provider, alias, change: "replaced" }], ["Qwen3.8-27B-Q8.gguf"]), { suggestions: [], since: {} },
    "a name switching back to a model the team ran before brings nothing new")
})

test("an outcome counts for the model its task froze, and one from before identities never for a model that took its name over", () => {
  const registry = teamRegistry()
  const coder = registry.specialists["glm-coder"].model
  const [provider, alias] = coder.split("/")
  assert.equal(outcomeModel(registry, { model: coder, identity: "Qwen3.8-27B-Q8.gguf" }), "Qwen3.8-27B-Q8.gguf")
  assert.equal(outcomeModel(registry, { model: coder }), GLM)
  registry.providers[provider].models[alias].served = { identity: "Qwen3.8-27B-Q8.gguf", replaced: GLM }
  assert.equal(outcomeModel(registry, { model: coder }), undefined)
  const failing = Array.from({ length: 6 }, () => ({ model: coder, identity: GLM, success: false, endedAt: 1 }))
  assert.deepEqual(roughResults(registry, { outcomes: failing }).map((item) => [item.model, item.metrics.tasks]).sort(), [[GLM, 6], ["Qwen3.8-27B-Q8.gguf", 0]])
})

test("one tune runs at a time, and a process that ended holds no tune", async (t) => {
  const registryFile = path.join(await folder(t), "workflow.json")
  assert.equal(await startTune(registryFile, GLM, 5), undefined)
  assert.deepEqual(await runningTune(registryFile), { pid: process.pid, host: (await readTuneState(registryFile)).running.host, model: GLM, at: 5 })
  assert.equal((await startTune(registryFile, "other")).model, GLM, "a second tune is refused while the first lives")
  await endTune(registryFile)
  assert.equal(await runningTune(registryFile), undefined)
  await updateRunning(registryFile, { pid: 2 ** 30, host: (await import("node:os")).hostname(), model: GLM, at: 1 })
  assert.equal(await runningTune(registryFile), undefined, "a tune whose process is gone runs no more")
  assert.equal(await startTune(registryFile, "other"), undefined)
})

test("an overlay adopted by a background tune is said once, with its undo; earlier ones are not", async (t) => {
  const registryFile = path.join(await folder(t), "workflow.json")
  await adoptOverlay(registryFile, GLM, { files: sampleOverlay(), roles: ["coder"], at: 1 })
  assert.deepEqual(await adoptionNotices(registryFile, { now: 10 }), [], "the first look only learns")
  await adoptOverlay(registryFile, GLM, { files: { ...sampleOverlay(), "tools.md": "Read less." }, roles: ["coder"], at: 20 })
  assert.deepEqual(await adoptionNotices(registryFile, { now: 30 }), [`Tuning v2 was adopted for ${GLM} (pending its probe; coder); it applies from the next session. Undo it with nurelcode tune undo --model ${GLM}.`])
  assert.deepEqual(await adoptionNotices(registryFile, { now: 40 }), [])
})

test("model sync's records read out of order never move the cursor back, so a replacement is suggested once, not on every launch", async (t) => {
  const directory = await folder(t)
  const registryFile = path.join(directory, "workflow.json")
  const changes = path.join(directory, "model-changes.jsonl")
  const record = (change) => appendFile(changes, `${JSON.stringify(change)}\n`)
  const before = teamRegistry()
  const [provider, alias] = before.specialists["glm-coder"].model.split("/")
  await checkConnectTriggers(registryFile, before)
  const after = teamRegistry()
  after.providers[provider].models[alias].served = { identity: "Qwen3.8-27B-Q8.gguf", replaced: GLM }
  // Two processes appended: the newer record first, then an older one.
  await record({ at: "2026-10-22T09:05:00.000Z", provider: "lan", alias: "glm", from: GLM, to: GLM, change: "renamed", renamed: "glm" })
  await record({ at: "2026-10-22T09:00:00.000Z", provider, alias, from: GLM, to: GLM, change: "replaced", identity: { from: GLM, to: "Qwen3.8-27B-Q8.gguf" } })
  assert.equal((await checkConnectTriggers(registryFile, after)).length, 1)
  assert.equal((await readTuneState(registryFile)).changesRead, "2026-10-22T09:05:00.000Z", "the newest record read")
  await clearSuggestion(registryFile, "Qwen3.8-27B-Q8.gguf")
  assert.deepEqual(await checkConnectTriggers(registryFile, after), [], "the replacement read once is not suggested again")
})

test("an overlay a background tune made waits, unapplied, until the user adopts it", async (t) => {
  const registryFile = path.join(await folder(t), "workflow.json")
  const { adoptHeld, heldOverlays, readOverlay } = await import("../src/tuning.js")
  await adoptionNotices(registryFile, { now: 0 })
  const made = await adoptOverlay(registryFile, GLM, { files: sampleOverlay(), roles: ["coder"], at: 20, held: true })
  assert.deepEqual([made.version, made.held], [1, true])
  assert.equal(await readOverlay(registryFile, GLM), undefined, "nothing is applied")
  assert.deepEqual(await heldOverlays(registryFile), [{ model: GLM, version: 1, at: 20 }])
  assert.deepEqual(await adoptionNotices(registryFile, { now: 30 }), [`Tuning v1 was made for ${GLM} while idle (coder) and is not applied: nothing has probed it. Adopt it with nurelcode tune adopt --model ${GLM}, or leave it.`])
  assert.deepEqual(await adoptHeld(registryFile, GLM), { version: 1, parent: 0 })
  assert.deepEqual([(await readOverlay(registryFile, GLM)).version, (await readOverlay(registryFile, GLM)).status], [1, "pending-probe"])
  assert.deepEqual(await heldOverlays(registryFile), [])
  assert.equal(await adoptHeld(registryFile, GLM), undefined, "nothing waits now")
  // One made over an overlay that is no longer in use is refused.
  await adoptOverlay(registryFile, GLM, { files: { ...sampleOverlay(), "tools.md": "Read less." }, roles: ["coder"], held: true })
  await adoptOverlay(registryFile, GLM, { files: { ...sampleOverlay(), "tools.md": "Read more." }, roles: ["coder"] })
  await assert.rejects(adoptHeld(registryFile, GLM), /v2 was made from v1, and v3 is in use now: run nurelcode tune again/)
})
