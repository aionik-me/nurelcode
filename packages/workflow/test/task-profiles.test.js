import { test } from "node:test"
import assert from "node:assert/strict"
import { validateRegistry } from "../src/registry.js"
import { buildConfig } from "../src/config.js"
import { teamGuide } from "../src/team-guide.js"
import { freezeReviewer, freezeTask, updateTeam } from "../src/team-config.js"
import { budgetChange } from "../src/team-budget.js"
import { writerConfig } from "../src/team-writer.js"
import { capabilityCard, chooseProfile, escalationAdvice, scaledOutput, taskWork, workNote } from "../src/task-profiles.js"
import { formatOutcomes, learnedModels, outcomeTable } from "../src/team-outcomes.js"
import { learnedKey } from "../src/model-identity.js"
import { TASK_NOTE_LIMIT } from "../src/team-admission-hooks.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { changed, gatewayRegistry } from "./fixtures/nurel-gateway.js"
import { gatewayUpdates } from "../src/nurel-connect.js"
import { applyModelChanges } from "../src/model-sync.js"

// The fixture's GLM-5.3 on llama.cpp (levels low, high and max; a change rereads the cached prompt),
// a second coder on a server whose model publishes four levels, and one on a model that does not think.
function layout() {
  const registry = teamRegistry()
  for (const model of Object.values(registry.providers.lan.models)) model.id = "/weights/GLM-5.3.gguf"
  registry.providers.lan.models["glm-coder-slot-2"].strengths = ["typescript", "tests"]
  registry.providers.deep = { kind: "openai-compatible", baseURL: "http://192.168.231.22:8000/v1", models: {
    thinker: { id: "thinker-large", tools: true, reasoning: true, context: 262144, outputMode: "server", effort: { levels: ["low", "medium", "high", "max"], default: "medium" } },
    quick: { id: "quick-small", tools: true, reasoning: false, context: 65536, outputMode: "server" } } }
  registry.specialists["deep-coder"] = { kind: "agent", role: "coder", enabled: true, model: "deep/thinker", description: "coder", steps: 40 }
  registry.specialists["quick-coder"] = { kind: "agent", role: "coder", enabled: true, model: "deep/quick", description: "coder", steps: 40 }
  return validateRegistry(registry)
}

const selectedOf = (registry, agent) => {
  const [providerID, alias] = registry.specialists[agent].model.split("/")
  return { providerID, alias, provider: registry.providers[providerID], model: registry.providers[providerID].models[alias] }
}

test("NurelCode picks a profile from the task's kind, domain, tier and brief, and says why; main's choice wins", () => {
  const pick = (input) => chooseProfile({ title: "Task", prompt: "Do the work.", ...input })
  assert.deepEqual(pick({ profile: "standard", tier: "T3" }), { profile: "standard", by: "main", reason: "set by main" })
  assert.equal(pick({ kind: "plan", tier: "T0" }).profile, "deep")
  assert.deepEqual(pick({ domain: "3d", tier: "T1" }), { profile: "deep", by: "nurelcode", reason: "3D asset work" })
  assert.equal(pick({ tier: "T3" }).profile, "deep")
  assert.deepEqual(pick({ tier: "T2", prompt: "Investigate why the session cache misses after a restart." }), { profile: "deep", by: "nurelcode", reason: "the brief says \"Investigate\"" })
  assert.equal(pick({ tier: "T2", prompt: "Design the export format." }).profile, "deep")
  // A part of a plan is focused work, however its brief is worded.
  assert.deepEqual(pick({ tier: "T2", plan: "task-1", prompt: "Implement step 2 of the design." }), { profile: "focused", by: "nurelcode", reason: "it builds one part of plan task task-1" })
  assert.deepEqual(pick({ tier: "T0" }), { profile: "focused", by: "nurelcode", reason: "test tier T0, docs or config" })
  assert.equal(pick({ tier: "T2", prompt: "Fix the typo in the login banner." }).profile, "focused")
  assert.equal(pick({ tier: "T1" }).profile, "focused")
  assert.equal(pick({ tier: "T1", prompt: "x".repeat(2000) }).profile, "standard")
  assert.deepEqual(pick({ tier: "T2" }), { profile: "standard", by: "nurelcode", reason: "test tier T2" })
})

test("a task's effort is main's explicit level, else the user's for the agent, else its profile's, within its model's levels", () => {
  const registry = layout()
  const glm = selectedOf(registry, "glm-coder")
  const work = (input, source = registry) => taskWork(source, "glm-coder", glm, { title: "Task", prompt: "Do it.", ...input })
  assert.deepEqual(work({ profile: "focused" }).effort, { level: "low", by: "profile", asked: "low" })
  assert.deepEqual(work({ profile: "deep" }).effort, { level: "max", by: "profile", asked: "max" })
  assert.deepEqual(work({ profile: "standard" }).effort, { level: null, by: "profile", asked: "default" })
  // Main's explicit effort overrides the profile's; a level the model lacks becomes the nearest below it.
  assert.deepEqual(work({ profile: "focused", effort: "max" }).effort, { level: "max", by: "main", asked: "max" })
  assert.deepEqual(work({ profile: "deep", effort: "medium" }).effort, { level: "low", by: "main", asked: "medium", note: "low is its model's nearest level" })
  assert.throws(() => work({ effort: "Very High" }), /effort must be a named level/)
  // The user's own setting for the agent is theirs: a profile never overrides it, main's explicit level does.
  const set = structuredClone(registry)
  set.effort = { "glm-coder": "high" }
  assert.deepEqual(work({ profile: "focused" }, set).effort, { level: "high", by: "user", asked: "high" })
  assert.equal(work({ profile: "focused", effort: "low" }, set).effort.level, "low")
  // A model without named levels runs at its default and says so.
  const quick = taskWork(registry, "quick-coder", selectedOf(registry, "quick-coder"), { profile: "deep", title: "Task", prompt: "Do it." })
  assert.equal(quick.effort.level, null)
  assert.match(quick.effort.note, /no named effort levels/)
})

test("a frozen task carries its work profile: the effort its requests ask for, scaled bounds and output, and the reason on its assignment", () => {
  const registry = layout()
  const glm = selectedOf(registry, "glm-coder")
  const freeze = (input) => freezeTask(registry, "glm-coder", { paths: ["src/**"], work: taskWork(registry, "glm-coder", glm, { title: "Task", prompt: "Do it.", ...input }) })
  const focused = freeze({ profile: "focused" })
  const deep = freeze({ profile: "deep" })
  const plain = freezeTask(registry, "glm-coder", { paths: ["src/**"] })
  assert.equal(plain.work, undefined, "a task frozen without a profile keeps the snapshot it always had")
  assert.equal(focused.effort, "low")
  assert.equal(deep.effort, "max")
  assert.deepEqual([focused.bounds.steps, focused.bounds.modelRequests, focused.bounds.toolCalls], [20, 40, 160])
  assert.deepEqual([deep.bounds.steps, deep.bounds.modelRequests, deep.bounds.toolCalls], [60, 120, 480])
  assert.deepEqual(Object.keys(deep.bounds), Object.keys(plain.bounds), "bounds keep their order")
  // The coder's output budget: its thinking and one large file for a plain or focused task (its low
  // effort already thinks less, and a lower cap would cut a long thought off), the model's room for a
  // deep one, whose text work can reason freely.
  const coder = (snapshot) => writerConfig({ id: `task-${"a".repeat(32)}`, snapshot, worktree: "/tmp/nurel-profile-workspace/.nurel/worktrees/task-aaaa" }, "/tmp/nurel-profile-workspace").generation.models["lan/glm-coder-slot-2"].budgets.coder
  assert.deepEqual(coder(plain), { maxTokens: 49152, thinking: 16384 })
  assert.deepEqual(coder(focused), coder(plain))
  assert.equal(coder(deep).maxTokens, 524288 - 10486)
  // The thinking watchdog (GLM on llama.cpp takes no thinking cap) watches a focused or standard
  // task's coder at its thinking budget, and still bounds image turns on deep and plan tasks.
  const policy = (snapshot) => writerConfig({ id: `task-${"a".repeat(32)}`, snapshot, worktree: "/tmp/nurel-profile-workspace/.nurel/worktrees/task-aaaa" }, "/tmp/nurel-profile-workspace").generation.models["lan/glm-coder-slot-2"]
  const watch = (snapshot) => policy(snapshot).watch
  for (const task of [deep, freeze({ kind: "plan", profile: "standard" })]) assert.equal(policy(task).imageWatch, coder(plain).thinking)
  assert.equal(watch(plain).coder, coder(plain).thinking)
  assert.equal(watch(focused).coder, coder(plain).thinking)
  assert.deepEqual([watch(deep).coder, watch(freeze({ kind: "plan", profile: "standard" })).coder], [undefined, undefined])
  assert.equal(watch(deep).reviewer, 65536, "only the coder's own threshold goes")
  assert.match(workNote(focused.work), /^Work profile: focused, effort low \(main chose it\)\. Keep it tight/)
  assert.match(workNote(freeze({ kind: "plan" }).work), /deep, effort max \(NurelCode chose it: a plan task thinks .*This is a plan task: investigate and design, and change nothing\..*final reply/)
})

// A real plan task delivered 20482 characters whose implementation steps began at character 16270;
// its follow-up's note ran past the 16384-character admission bound, so the task stopped with
// "Invalid bounded team admission note" before its coder ran, and every resume stopped there again.
test("a task that builds from a plan carries the whole plan, its steps last, within one admission note", () => {
  const registry = layout()
  const work = taskWork(registry, "glm-coder", selectedOf(registry, "glm-coder"), { title: "Repair the sweep's findings", prompt: "Do step 1.", plan: "task-plan" })
  const record = (text) => ({ version: 1, taskID: "task-plan", agent: "coder-4", title: "Sweep all 27 routes", plan: text, admissionID: "admission-plan", at: 1 })
  const findings = Array.from({ length: 160 }, (_, index) => `- /route-${index}: the dark-theme rule at src/styles/global.css:${index} paints text on near-black.`).join("\n")
  const steps = Array.from({ length: 40 }, (_, index) => `${index + 1}. Fix finding ${index} in src/styles/global.css; verify with npm test.`).join("\n")
  const plan = `## Findings\n${findings}\n\n## Implementation steps\n${steps}`
  assert.ok(plan.length > 16384 && plan.indexOf("## Implementation steps") > 14000, "a plan like the real one, its steps past the old bound")
  const note = workNote(work, record(plan))
  assert.ok(note.length <= TASK_NOTE_LIMIT)
  assert.match(note, /^Work profile: focused, effort low \(NurelCode chose it: it builds one part of plan task task-plan\)\./)
  assert.ok(note.endsWith(`the plan:\n\n${plan}`), "the whole plan, its numbered steps included")
  // A plan past the bound is cut at its end, saying so, and still fits.
  const long = workNote(work, record(`${plan}\n${"x".repeat(TASK_NOTE_LIMIT)}`))
  assert.equal(long.length, TASK_NOTE_LIMIT)
  assert.match(long, /\n\[… the rest of the plan was cut; ask main with workflow_message for a part you need\]$/)
})

test("output scaling never raises a cap the user set and never drops below a working minimum", () => {
  const model = { context: 131072, outputMode: "server" }
  const budget = { maxTokens: 49152, thinking: 16384 }
  assert.equal(scaledOutput(budget, 1, model), budget)
  assert.deepEqual(scaledOutput(budget, 0.5, model), { maxTokens: 24576, thinking: 8192 })
  assert.equal(scaledOutput(budget, 0.25, { ...model, context: 8192 }).maxTokens, 12288)
  assert.equal(scaledOutput({ maxTokens: 16384, thinking: 0 }, 0.25, model).maxTokens, 8192)
  assert.equal(scaledOutput(budget, "room", model).maxTokens, 131072 - 2622)
  assert.equal(scaledOutput(budget, "room", { ...model, serverOutput: 65536 }).maxTokens, 65536)
  assert.equal(scaledOutput(budget, "room", { ...model, generation: { maxOutputTokens: 49152 } }), budget, "a user's cap is the ceiling")
  assert.deepEqual(scaledOutput({ ...budget, manual: true }, 2, model), { ...budget, manual: true }, "a manual output model keeps its own cap")
  assert.equal(scaledOutput({ maxTokens: undefined, thinking: 0 }, 0.5, model).maxTokens, undefined, "the server's own limit stays its")
  // A budget that already asks for its room (the model's own room) keeps it for deep and becomes a fixed cap for focused.
  const room = { maxTokens: 128450, thinking: 16384, answer: 32768, room: true }
  assert.equal(scaledOutput(room, "room", model), room)
  assert.deepEqual(scaledOutput(room, 0.5, model), { maxTokens: 24576, thinking: 8192, answer: 32768 })
})

test("reviews run at lower effort for T0-T1 and higher for T2-T3, unless the user set the reviewer's effort", () => {
  const registry = layout()
  const effort = (tier, source = registry) => freezeReviewer(source, "code-review", undefined, undefined, tier).effort
  assert.equal(effort("T0"), "low")
  assert.equal(effort("T1"), "low")
  assert.equal(effort("T2"), null, "standard: the model's default")
  assert.equal(effort("T3"), "max")
  assert.equal(effort(undefined), null)
  const set = structuredClone(registry)
  set.effort = { "code-review": "high" }
  assert.equal(effort("T1", set), "high")
  assert.equal(effort("T3", set), "high")
  // The user's profiles decide what each tier's reviews ask for.
  assert.equal(effort("T2", validateRegistry(updateTeam(registry, { "task-profile": ["standard=effort:high"] }))), "high")
})

test("main changes a running coder's effort only to a level its model has", () => {
  const registry = layout()
  const task = { id: "task-1", snapshotDigest: "d", counters: { modelRequests: 3, toolCalls: 4 },
    snapshot: freezeTask(registry, "glm-coder", { work: taskWork(registry, "glm-coder", selectedOf(registry, "glm-coder"), { profile: "focused", title: "T", prompt: "P" }) }) }
  const ceiling = { steps: 128, continuations: 8, modelRequests: 1000, toolCalls: 4000, minutes: null }
  assert.equal(budgetChange(task, undefined, { effort: "high" }, ceiling).record.effort, "high")
  assert.equal(budgetChange(task, undefined, { effort: "default" }, ceiling).record.effort, "low", "default returns to the level it started with")
  assert.match(budgetChange(task, undefined, { effort: "medium" }, ceiling).refused, /one of its model's levels \(low, high, max\) or default/)
  assert.deepEqual(budgetChange(task, undefined, { steps: 30, effort: "max" }, ceiling).record, { version: 1, taskID: "task-1", snapshotDigest: "d", steps: 30, effort: "max" })
})

test("a watch note's escalation names the next effort level, a deeper coder and a split, from what the team has", () => {
  const registry = layout()
  const quick = { id: "task-q", agent: "quick-coder", snapshot: freezeTask(registry, "quick-coder", { work: taskWork(registry, "quick-coder", selectedOf(registry, "quick-coder"), { profile: "focused", title: "T", prompt: "P" }) }) }
  const advice = escalationAdvice(registry, quick)
  assert.match(advice, /^It runs focused at its model's default effort\. To escalate: hand it to deep-coder \(deep\/thinker: it thinks, effort up to max\): cancel it with workflow_task_cancel \(its work is saved\), then workflow_task_start agent "deep-coder" profile "deep" continue_from "task-q"; or split it: /)
  assert.doesNotMatch(advice, /raise its effort/, "a model without levels has none to raise")
  const glm = { id: "task-g", agent: "glm-coder", snapshot: freezeTask(registry, "glm-coder", { work: taskWork(registry, "glm-coder", selectedOf(registry, "glm-coder"), { profile: "focused", title: "T", prompt: "P" }) }) }
  // Another coder whose model tops out at the same level and thinks too is no deeper.
  assert.equal(escalationAdvice(registry, glm), "It runs focused at effort low. To escalate: raise its effort for its next requests with workflow_task_budget effort \"high\" (its model rereads the cached prompt once when effort changes); or split it: cancel it, then start focused tasks for its parts, the first with continue_from \"task-g\".")
  assert.match(escalationAdvice(registry, glm, { raised: "high" }), /effort "max"/)
  // At its model's top level, with a better record elsewhere, it suggests the other coder for that record.
  // The team's record keeps a model by what runs (src/model-identity.js), here the id its server names it by.
  const learned = { [learnedKey("thinker-large")]: { profiles: { deep: { tasks: 6, success: 83, minutes: 20, rounds: 1 } } } }
  const top = escalationAdvice(registry, glm, { raised: "max", learned })
  assert.doesNotMatch(top, /raise its effort/)
  assert.match(top, /hand it to deep-coder \(deep\/thinker: 83% of its deep tasks succeeded\): cancel it/)
})

test("outcomes aggregate by model and profile: speed, and a record only once a profile has five finished tasks", () => {
  const outcome = (model, profile, index, extra = {}) => ({ version: 1, taskID: `task-${index}`, model, profile, endedAt: 1000 + index, minutes: index, reviewRounds: index % 2,
    success: index % 5 !== 0, usage: [{ role: "coder", model, requests: 4, output: 1000 * index, thinking: 400 * index, streamedOutput: 1000, outputMs: 20000 }], ...extra })
  const outcomes = [...[1, 2, 3, 4, 5].map((index) => outcome("lan/glm", "focused", index)), ...[6, 7].map((index) => outcome("lan/glm", "deep", index)),
    outcome("deep/thinker", null, 8, { usage: [{ role: "reviewer", model: "deep/thinker", streamedOutput: 3000, outputMs: 30000 }] })]
  assert.deepEqual(learnedModels(outcomes), {
    "deep/thinker": { speed: 100 },
    "lan/glm": { speed: 50, profiles: { focused: { tasks: 5, success: 80, minutes: 3, rounds: 1 } } },
  })
  const rows = outcomeTable(outcomes)
  assert.deepEqual(rows.map((row) => [row.model, row.profile, row.tasks, row.success, row.output, row.thinking]),
    [["deep/thinker", "-", 1, 100, null, null], ["lan/glm", "deep", 2, 100, 6500, 2600], ["lan/glm", "focused", 5, 80, 3000, 1200]])
  assert.match(formatOutcomes(rows).join("\n"), /lan\/glm\s+focused\s+5\s+80%\s+3\s+1\s+3,000\s+1,200/)
})

test("main's capability card: one stable line per team model with thinking, effort, speed, context and strengths, and its record once learned", () => {
  const registry = layout()
  const learned = learnedModels([1, 2, 3, 4, 5].map((index) => ({ version: 1, taskID: `task-${index}`, model: "lan/glm-coder-slot-2", profile: "focused", endedAt: index, minutes: 4, reviewRounds: 0, success: true,
    usage: [{ role: "coder", model: "lan/glm-coder-slot-2", streamedOutput: 4100, outputMs: 100000 }] })), registry)
  const card = capabilityCard(registry, learned)
  assert.deepEqual(card, [
    "Capability card (fixed for this session; a model's record by profile appears once it has finished 5 such tasks):",
    "- deep/quick (coder quick-coder): no thinking; no effort levels; speed not measured yet; 64K context",
    "- deep/thinker (coder deep-coder): thinks; effort low|medium|high|max, default medium; speed not measured yet; 256K context",
    // The reviewer's slot runs the coder's model, so the record of that model is its record too.
    "- lan/code-review-slot-1 (reviewer code-review): thinks; effort low|high|max, default max (a change rereads its cached prompt); 41 tok/s; 512K context · focused: 5 tasks, median 4 min, 0 review rounds, 100% succeeded",
    "- lan/glm-coder-slot-2 (coder glm-coder): thinks; effort low|high|max, default max (a change rereads its cached prompt); 41 tok/s; 512K context; good for: typescript, tests · focused: 5 tasks, median 4 min, 0 review rounds, 100% succeeded",
  ])
  // A probed thinking dialect on the model's server and model as they are now; one found on another server says nothing,
  // and an unverified one is left out of the card (it gives main nothing to act on).
  const probed = structuredClone(registry)
  probed.providers.deep.models.thinker.thinkingDialect = { thinks: true, control: "chat_template_kwargs.enable_thinking", tried: { "chat_template_kwargs.enable_thinking": "off" },
    observed: { baseURL: probed.providers.deep.baseURL, id: "thinker-large" } }
  assert.match(capabilityCard(validateRegistry(probed), learned)[2], /^- deep\/thinker \(coder deep-coder\): thinks; thinking off via chat_template_kwargs\.enable_thinking; effort/)
  probed.providers.deep.models.thinker.thinkingDialect.observed.baseURL = "http://192.168.231.99:8000/v1"
  assert.match(capabilityCard(validateRegistry(probed), learned)[2], /: thinks; effort /)
  assert.deepEqual(capabilityCard(registry, learned), card, "the same inputs give the same bytes")
  // In main's prompt with the team, from the launch's record, which a reload repeats.
  const prompt = (launch) => buildConfig(registry, "/tmp/nurel-card/workflow.json", "/tmp/nurel-card", {}, new Set(), launch).agent.nurel.prompt
  assert.ok(prompt({ learned }).includes(card.join("\n")))
  assert.equal(prompt({ learned }), prompt({ learned }))
  assert.match(prompt({}), /lan\/glm-coder-slot-2 \(coder glm-coder\): thinks; effort low\|high\|max, default max \(a change rereads its cached prompt\); speed not measured yet; 512K context; good for: typescript, tests\n/)
  // Choosing a profile is in the team guide's tiers section, which main's prompt names.
  assert.match(prompt({}), /tiers \(before you choose a task's profile or test tier/)
  assert.match(teamGuide({}).sections.tiers, /Match each task's thinking to the work with profile in workflow_task_start/)
})

test("team.profiles is validated, set with --task-profile and shown by team show", () => {
  const registry = layout()
  const changed = validateRegistry(updateTeam(registry, { "task-profile": ["focused=effort:medium,budget:0.4", "deep=output:2"] }))
  assert.deepEqual(changed.team.profiles, { focused: { effort: "medium", budget: 0.4 }, deep: { output: 2 } })
  assert.deepEqual(validateRegistry(updateTeam(changed, { "task-profile": "focused=default;standard=budget:1.2" })).team.profiles, { deep: { output: 2 }, standard: { budget: 1.2 } })
  assert.equal(updateTeam(changed, { "task-profile": ["default"] }).team, undefined)
  for (const [value, pattern] of [["fast=effort:low", /NAME one of focused, standard, deep/], ["deep=speed:2", /Unknown task profile setting speed/],
    ["deep=budget:9", /budget; use a multiplier from 0.25 to 4/], ["deep=output:huge", /output; use a multiplier from 0.25 to 4, or room/], ["focused=effort:Low", /Invalid team.profiles.focused.effort/]])
    assert.throws(() => validateRegistry(updateTeam(registry, { "task-profile": [value] })), pattern, value)
})

test("a Nurel Connect role's line in the capability card is the same whichever model serves it, so main's prompt keeps its cached prefix when the gateway switches", async () => {
  const before = await gatewayRegistry()
  // qwen36 and ornith go down: pennyroyal, with another window and its own caps, serves @coder and @reviewer.
  const doc = { ...changed({ qwen36: { state: "offline" }, ornith: { state: "offline" }, pennyroyal: { caps: { tools: true, vision: true, embeddings: false, reasoning: { efforts: ["low", "high"], default: true } } } }), rev: 37 }
  const after = validateRegistry(applyModelChanges(before, gatewayUpdates(before, "nurel", doc)))
  assert.deepEqual(["coder", "reviewer"].map((alias) => [before.providers.nurel.models[alias].name, after.providers.nurel.models[alias].name]),
    [["@coder · qwen36", "@coder · pennyroyal"], ["@reviewer · ornith", "@reviewer · pennyroyal"]])
  assert.deepEqual(capabilityCard(before), [
    "Capability card (fixed for this session; a model's record by profile appears once it has finished 5 such tasks):",
    "- nurel/coder (coder coder-1, coder-2): served by whatever @coder serves now (a note says when that changes, with its context and effort levels); speed not measured yet",
    "- nurel/reviewer (reviewer code-review): served by whatever @reviewer serves now (a note says when that changes, with its context and effort levels); speed not measured yet",
  ])
  assert.deepEqual(capabilityCard(after), capabilityCard(before))
  const prompt = (registry) => buildConfig(registry, "/tmp/nurel-card/workflow.json", "/tmp/nurel-card", { NUREL_CONNECT_KEY: "placeholder" }).agent.nurel.prompt
  assert.equal(prompt(after), prompt(before), "main's prompt names no role's serving model")
})

test("automatic deep implementation treats its level as a ceiling only on suitable routes", () => {
  const registry = layout()
  const selected = selectedOf(registry, "deep-coder")
  const work = (input = {}, source = registry) => taskWork(source, "deep-coder", selected, { profile: "deep", ...input })
  assert.equal(work().adaptive, true)
  assert.match(workNote(work()), /adaptive effort up to max/)
  for (const input of [{ profile: "focused" }, { profile: "standard" }, { effort: "max" }, { effort: "default" }, { kind: "plan" }, { tuned: { effort: "high" } }])
    assert.equal(work(input).adaptive, undefined)
  assert.equal(work({}, { ...registry, effort: { "deep-coder": "max" } }).adaptive, undefined)
  assert.equal(work({}, { ...registry, team: { profiles: { deep: { effort: "max" } } } }).adaptive, undefined)
  for (const patch of [{ prefixChanges: true }, { levels: ["none", "max"] }, { aliases: { low: "max" } }]) {
    const model = { ...selected.model, effort: { ...selected.model.effort, ...patch } }
    assert.equal(taskWork(registry, "deep-coder", { ...selected, model }, { profile: "deep" }).adaptive, undefined)
  }
  assert.equal(chooseProfile({ tier: "T2", prompt: "Design: implement the existing design." }).profile, "standard")
  assert.equal(chooseProfile({ tier: "T2", prompt: "Design: diagnose a failed collision." }).profile, "deep")
})

test("escalation skips another name for the current effort", () => {
  const registry = layout()
  registry.providers.deep.models.thinker.effort.aliases = { medium: "high" }
  const snapshot = freezeTask(registry, "deep-coder", { work: taskWork(registry, "deep-coder", selectedOf(registry, "deep-coder"), { profile: "deep" }) })
  assert.match(escalationAdvice(registry, { id: "task-test", agent: "deep-coder", snapshot }, { raised: "medium" }), /workflow_task_budget effort "max"/)
})
