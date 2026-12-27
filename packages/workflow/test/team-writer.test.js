import { test } from "node:test"
import assert from "node:assert/strict"
import { snapshot } from "./fixtures/team-snapshot.js"
import { writerConfig, writerPermissions, writerSystem, writerParams, writerStep, writerTaskPaths } from "../src/team-writer.js"
import { reviewerParams } from "../src/team-review-config.js"
import { configureTaskInstance } from "../src/team-native.js"
import { withKeys } from "../src/config.js"
import { NICE_RULES } from "../src/machine-pool.js"

const task = () => ({ id: "task-" + "1".repeat(32), agent: "backend", worktree: "/project/.nurel/worktrees/task-" + "1".repeat(32), snapshot: snapshot() })

test("generic writer uses the frozen model, normal context conversion and task permissions without native asks", () => {
  const created = task()
  const config = writerConfig(created, "/project", { FIXTURE_KEY: "fixture" })
  assert.equal(config.default_agent, "nurel-writer")
  assert.equal(config.model, "lan/writer")
  assert.equal(config.provider.lan.models.writer.limit.context, 524288)
  assert.equal(config.provider.lan.models.writer.options.id_slot, 1)
  // Its scratch folder (taskScratch) is the one place outside its worktree it reads and writes.
  assert.deepEqual(config.agent["nurel-writer"].permission.edit, { "*": "deny", "src/**": "allow", [`../../scratch/${created.id}/*`]: "allow" })
  assert.deepEqual(config.agent["nurel-writer"].permission.external_directory, { "*": "deny", [`/project/.nurel/scratch/${created.id}`]: "allow", [`/project/.nurel/scratch/${created.id}/*`]: "allow" })
  assert.deepEqual(config.agent["nurel-writer"].permission.bash, { "*": "deny", pwd: "allow", ...Object.fromEntries(NICE_RULES.map((rule) => [rule, "allow"])) },
    "a restricted policy also allows the priority prefix coder commands run with")
  const rules = writerPermissions(created)
  assert.ok(rules.every((rule) => ["allow", "deny"].includes(rule.action)))
  assert.deepEqual(rules.filter((rule) => rule.permission === "task"), [], "native task is denied by the default rule")
  assert.ok(rules.some((rule) => rule.permission === "workflow_message" && rule.action === "allow"))
  assert.ok(rules.some((rule) => rule.permission === "workflow_review_request" && rule.action === "allow"))
  assert.ok(rules.some((rule) => rule.permission === "workflow_task_test" && rule.action === "allow"))
  assert.ok(rules.some((rule) => rule.permission === "workflow_image_check" && rule.action === "allow"), "a coder has its visual work checked outside its conversation")
  assert.match(writerSystem(created), /Frozen backend specialty/)
  assert.match(writerSystem(created), /Team mail: message another agent/)
  assert.match(writerSystem(created), /your own task worktree: the Working directory in your <env> details, <main checkout>\/\.nurel\/worktrees\/<task id>\. It is a private copy of the main checkout, so a path the task names under the main checkout means the same path under your worktree\./)
  assert.match(writerSystem(created), /Run builds, tests and typecheck inside this worktree; the main checkout is off-limits\./)
  assert.equal(writerSystem(created), writerSystem({ ...created, worktree: "/project/.nurel/worktrees/task-" + "2".repeat(32) }), "a coder's system stays byte-identical across its tasks")
  assert.match(writerSystem({ ...created, snapshot: { ...created.snapshot, team: { ...created.snapshot.team, test: "npm test" } } }),
    /run only the tests for the files you change\. .*commit it, then call workflow_task_test once, alone in its step: it runs the team test command \(`npm test`\) .*the gate reuses a pass.*Do not run the full suite repeatedly\./)
  const withoutGate = writerSystem({ ...created, snapshot: { ...created.snapshot, team: { ...created.snapshot.team, test: null } } })
  assert.doesNotMatch(withoutGate, /team test command|call workflow_task_test once/)
  assert.match(withoutGate, /workflow_task_test with preview on a runnable commit when available/)
  const limited = { ...created, snapshot: { ...created.snapshot, permission: { ...created.snapshot.permission, maximumPaths: ["src/**"], taskPaths: ["src/math.js"] } } }
  assert.match(writerSystem(limited), /You may edit only files that match src\/\*\*\. If the work needs a file outside that.*urgent workflow_message/)
  assert.doesNotMatch(writerSystem(limited), /src\/math\.js/, "a task's own paths stay out of the system prompt")
  assert.equal(writerSystem(limited), writerSystem({ ...limited, snapshot: { ...limited.snapshot, permission: { ...limited.snapshot.permission, taskPaths: ["docs/"] } } }),
    "tasks with different paths share the coder's system prompt")
  assert.match(writerTaskPaths(limited), /This task may edit only files that match src\/math\.js \(a folder named here includes everything under it\)\. .*urgent workflow_message/)
  assert.match(writerTaskPaths({ ...limited, snapshot: { ...limited.snapshot, permission: { ...limited.snapshot.permission, taskPaths: ["src/**", "test/**"] } } }), /match src\/\*\* or test\/\*\* /)
  assert.equal(writerTaskPaths({ ...created, snapshot: { ...created.snapshot, permission: { ...created.snapshot.permission, taskPaths: null } } }), undefined)
})

test("an auto local context becomes a compaction budget only with fresh discovery provenance", () => {
  const created = task()
  created.snapshot.model.provider.models.writer.contextMode = "auto"
  assert.equal(writerConfig(created, "/project", { FIXTURE_KEY: "fixture" }).provider.lan.models.writer.limit.context, 0)
  created.snapshot.model.contextEvidence = { context: 524288, source: "llama.cpp /slots (per slot)", verifiedAt: Date.now() }
  assert.equal(writerConfig(created, "/project", { FIXTURE_KEY: "fixture" }).provider.lan.models.writer.limit.context, 524288)
})

test("writer sampling and output caps stay frozen and use the shared effort transport", () => {
  const created = task()
  const model = created.snapshot.model.provider.models.writer
  model.id = "deepseek-v4.1-flash"
  model.effort = { levels: ["low", "high", "max"], transport: "llama.cpp" }
  model.outputMode = "server"
  model.generation = { maxOutputTokens: 8192, sampling: { temperature: 1, topP: 0.95, topK: 0, minP: 0 } }
  created.snapshot.effort = "high"
  const output = { maxOutputTokens: 4096, options: {} }
  writerParams(created, output)
  assert.equal(output.maxOutputTokens, 8192)
  assert.equal(output.temperature, 1)
  assert.equal(output.topP, 0.95)
  assert.equal(output.topK, 0)
  assert.equal(output.options.reasoningEffort, "high")
  delete model.generation.maxOutputTokens
  writerParams(created, output)
  assert.equal(output.maxOutputTokens, undefined)
})

for (const role of ["coder", "reviewer"]) for (const level of ["off", "high", "max", "default"])
  test(`frozen ${role} maps DeepSeek ${level} without a contradictory SDK effort`, async () => {
    const { freezeTask, freezeReviewer } = await import("../src/team-config.js")
    const { teamRegistry } = await import("./fixtures/team-registry.js")
    const registry = teamRegistry()
    for (const model of Object.values(registry.providers.lan.models)) {
      model.id = "deepseek-v4.1-flash"
      model.generation = { maxOutputTokens: 8192 }
    }
    const agent = role === "coder" ? "glm-coder" : "code-review"
    registry.effort = { [agent]: level }
    const frozen = role === "coder" ? freezeTask(registry, agent) : freezeReviewer(registry, agent)
    const slot = frozen.model.provider.models[frozen.model.alias].slot
    const body = { id_slot: slot, cache_prompt: true, reasoning_effort: "max", reasoningEffort: "max",
      chat_template_kwargs: { preserve_thinking: true, thinking: false, enable_thinking: false, reasoning_effort: "max" } }
    const output = { maxOutputTokens: 8192, options: structuredClone(body) }
    if (role === "coder") writerParams({ snapshot: frozen }, output)
    if (role === "reviewer") reviewerParams({ reviewer: { snapshot: frozen } }, output)
    const enabled = level === "high" || level === "max"
    assert.deepEqual(output.options, level === "default" ? body : { id_slot: slot, cache_prompt: true,
      chat_template_kwargs: { preserve_thinking: true, thinking: enabled, enable_thinking: enabled,
        ...(level === "max" ? { reasoning_effort: "max" } : {}) } })
    assert.equal(output.maxOutputTokens, 8192)
  })

test("a frozen task keeps the compaction setting it was admitted with when the default changes", async () => {
  const { freezeTask } = await import("../src/team-config.js")
  const { teamRegistry } = await import("./fixtures/team-registry.js")
  const registry = teamRegistry()
  delete registry.compaction
  const admitted = freezeTask(registry, "glm-coder", { paths: ["src/**"] })
  assert.equal(admitted.compaction.auto, true, "a new admission records the effective default")
  assert.equal(writerConfig({ ...task(), snapshot: { ...task().snapshot, compaction: admitted.compaction } }, "/project", { FIXTURE_KEY: "fixture" }).compaction.auto, true)
  for (const historical of [null, { prune: false }])
    assert.equal(writerConfig({ ...task(), snapshot: { ...task().snapshot, compaction: historical } }, "/project", { FIXTURE_KEY: "fixture" }).compaction.auto, false,
      "a task frozen while the default was off keeps it off after an upgrade")
  assert.equal(writerConfig({ ...task(), snapshot: { ...task().snapshot, compaction: { auto: false } } }, "/project", { FIXTURE_KEY: "fixture" }).compaction.auto, false)
})

test("a frozen coder instance gets its keyed provider's real key, which the runtime would not expand", () => {
  const config = { provider: {}, agent: {} }
  configureTaskInstance(config, task(), "/project", { FIXTURE_KEY: "real-secret" })
  const keyed = Object.values(config.provider).find((provider) => provider.options.apiKey !== "local")
  assert.equal(keyed.options.apiKey, "real-secret")
  assert.doesNotMatch(JSON.stringify(config.provider), /\{env:/)
  assert.deepEqual(withKeys({ local: { options: { apiKey: "local" } } }, {}), { local: { options: { apiKey: "local" } } })
  assert.equal(withKeys({ cloud: { options: { apiKey: "{env:MISSING}" } } }, {}).cloud.options.apiKey, "")
})

test("deep writer adapts to native results, honors live capabilities and yields to explicit escalations", () => {
  const created = task()
  const model = created.snapshot.model.provider.models.writer
  model.effort = { levels: ["off", "low", "medium", "high", "xhigh"], prefixChanges: false }
  created.snapshot.effort = "xhigh"
  created.snapshot.work = { kind: "implement", profile: "deep", adaptive: true }
  const user = { info: { role: "user", id: "msg", sessionID: "session" } }
  const step = (...parts) => writerStep([user, { info: { role: "assistant", parentID: "msg" }, parts }])
  const result = (tool, state) => ({ type: "tool", tool, state: { status: "completed", ...state } })
  const level = (step, options) => {
    const output = { options: {} }
    writerParams(created, output, { step, ...options })
    return output.options.reasoningEffort
  }
  assert.equal(level(writerStep([user])), "low")
  assert.equal(level(step(result("read"))), "high")
  assert.equal(level(step(result("edit"), result("write"))), "medium")
  assert.equal(level(step(result("edit")), { effortProfile: { ...model.effort, aliases: { medium: "high" } } }), "low")
  assert.equal(level(step(result("workflow_task_commit"))), "low")
  assert.equal(level(step(result("edit"), result("bash", { metadata: { exit: 1 } }))), "xhigh")
  assert.equal(level(step(result("read", { status: "error" }))), "xhigh")
  assert.equal(level(step(result("workflow_godot", { output: '{"ok":false,"exitCode":0}' }))), "xhigh")
  assert.equal(level(step(result("workflow_task_test", { output: '{"status":"failed"}' }))), "xhigh")
  assert.equal(level(writerStep([user, user])), "xhigh")
  assert.equal(level(writerStep([user]), { raised: "xhigh" }), "xhigh")
  assert.equal(level(writerStep([user]), { effortProfile: { ...model.effort, prefixChanges: true } }), "xhigh")
  assert.equal(level(writerStep([user]), { effortProfile: undefined }), undefined)
  delete created.snapshot.work.adaptive
  assert.equal(level(writerStep([user])), "xhigh")
})

test("an adaptive writer resumes with low effort after reasoning alone, preserving real tool results and answers", () => {
  const created = task()
  created.snapshot.model.provider.models.writer.effort = { levels: ["low", "high", "xhigh"], prefixChanges: false }
  created.snapshot.effort = "xhigh"
  created.snapshot.work = { kind: "implement", profile: "deep", adaptive: true }
  const user = { info: { role: "user", id: "u", sessionID: "s" } }
  const last = { info: { role: "assistant", finish: "stop", time: { completed: 42 } }, parts: [{ type: "reasoning", text: "Planning." }] }
  const level = (...parts) => writerParams(created, { options: {} }, { step: writerStep([{ ...last, parts: [...last.parts, ...parts] }, user]) }).level
  assert.equal(level(), "low")
  assert.equal(level({ type: "text", text: "A real answer." }), "xhigh")
  assert.equal(level({ type: "tool", tool: "write" }), "xhigh")
})

test("researchers receive a source-only role even on a creative or implementation route", () => {
  const worker = task()
  worker.snapshot.creative = true
  worker.snapshot.goal = { swarm: { question: "C1" } }
  assert.doesNotMatch(writerSystem(worker), /workflow_task_commit|workflow_task_done|workflow_review_request/)
  assert.match(writerSystem(worker), /final answer/)
  assert.deepEqual(writerPermissions(worker).filter((rule) => rule.action === "allow").map((rule) => rule.permission), ["read", "glob", "grep", "list"])
})
