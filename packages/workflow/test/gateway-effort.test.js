import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { effortProfile } from "../src/effort-policy.js"
import { connectModels, gatewayUpdates } from "../src/nurel-connect.js"
import { applyModelChanges } from "../src/model-sync.js"
import { buildConfig } from "../src/config.js"
import { loadRegistry, saveRegistry, validateRegistry } from "../src/registry.js"
import effortPlugin from "../src/effort-plugin.js"
import { sample, changed, gatewayRegistry } from "./fixtures/nurel-gateway.js"
import { removeLast } from "./fixtures/remove-last.js"
const gateway = { kind: "nurel", baseURL: "http://gateway.test:8088/v1", apiKeyEnv: "NUREL_CONNECT_KEY" }

test("a gateway role takes the effort levels of the model answering it now; a published reasoning cap wins over the family", () => {
  const glm = effortProfile(gateway, { id: "glm" })
  assert.deepEqual([glm.levels, glm.default], [["low", "high", "max"], "max"], "direct gateway glm alias uses GLM's family fallback")
  assert.equal(effortProfile(gateway, { id: "@main", gateway: { role: "main", serves: "glm" } }), undefined, "gateway role without published capabilities does not invent GLM levels")
  assert.equal(effortProfile(gateway, { id: "@coder", gateway: { role: "coder", serves: "qwen36" } }), undefined, "a family NurelCode does not know offers none rather than guessing")
  const doc = changed()
  doc.models = doc.models.map((model) => model.alias === "qwen36" ? { ...model, caps: { ...model.caps, reasoning: { levels: ["off", "low", "high"], default: "high" } } } : model)
  const models = Object.fromEntries(connectModels(doc).map((entry) => [entry.name, entry.model]))
  assert.deepEqual(models.qwen36.effort, { levels: ["off", "low", "high"], default: "high" })
  assert.deepEqual(effortProfile(gateway, models.qwen36).levels, ["off", "low", "high"])
  assert.equal(models.ornith?.effort, undefined, "nothing published, nothing stored")
  assert.equal(connectModels(sample).some((entry) => "effort" in entry.model && entry.model.effort === undefined), false)
})

test("a running session asks a role for the effort levels of the model serving it now, not the one it was configured with", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-gateway-effort-"))
  removeLast(t, directory)
  const filename = path.join(directory, "workflow.json")
  // Configured with @main on pennyroyal, which publishes no levels; main's effort is set to high.
  const before = await gatewayRegistry()
  await saveRegistry(filename, { ...before, effort: { nurel: "high" } })
  const config = buildConfig(before, filename, directory, { NUREL_CONNECT_KEY: "placeholder" })
  const hooks = await effortPlugin({ directory }, config.plugin.find(([url]) => url.endsWith("effort-plugin.js"))[1])
  const ask = async () => {
    const output = { options: {} }
    await hooks["chat.params"]({ agent: "nurel", model: { providerID: "nurel", id: "main" } }, output)
    return output.options.reasoningEffort
  }
  assert.equal(await ask(), undefined, "pennyroyal takes no named effort")
  // The gateway gives @main to qwen36, which publishes low and high; pennyroyal, offline but still in
  // @main's chain, cannot receive a request until it returns.
  const doc = { ...changed({ pennyroyal: { state: "offline" }, qwen36: { caps: { tools: true, vision: true, embeddings: false, reasoning: { efforts: ["low", "high"] } } } }), rev: 37 }
  await saveRegistry(filename, { ...validateRegistry(applyModelChanges(before, gatewayUpdates(before, "nurel", doc))), effort: { nurel: "high" } })
  assert.equal(await ask(), "high", "offline routes do not suppress the explicit choice")
  // Once every model @main can fall through to takes it, model sync saves the role's levels and the
  // session's next request asks for high, with no reload.
  const all = { ...changed({ pennyroyal: { state: "offline", caps: { tools: true, vision: false, embeddings: false, reasoning: { efforts: ["low", "high", "max"] } } },
    qwen36: { caps: { tools: true, vision: true, embeddings: false, reasoning: { efforts: ["low", "high"] } } } }), rev: 38 }
  const saved = await loadRegistry(filename)
  await saveRegistry(filename, { ...validateRegistry(applyModelChanges(saved, gatewayUpdates(saved, "nurel", all))), effort: { nurel: "high" } })
  assert.equal(await ask(), "high")
})

test("Main keeps a supported fallback through a transient, cache-changing restoration within one user turn", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-effort-turn-"))
  removeLast(t, directory)
  const filename = path.join(directory, "workflow.json")
  const registry = await gatewayRegistry()
  const update = async (levels, prefixChanges, choice = "max") => {
    registry.providers.nurel.models.main.effort = { levels, recommended: levels[0], ...(prefixChanges === undefined ? {} : { prefixChanges }) }
    await saveRegistry(filename, { ...registry, effort: { nurel: choice } })
  }
  const short = ["low", "high"]
  const full = [...short, "max"]
  await update(short, false)
  const hooks = await effortPlugin({ directory }, { registry: filename, workspace: directory, profiles: { "nurel/main": null } })
  const ask = async (id = "turn", sessionID = "session") => {
    const output = { options: {} }
    await hooks["chat.params"]({ sessionID, message: { id }, agent: "nurel", model: { providerID: "nurel", id: "main" } }, output)
    return output.options.reasoningEffort
  }
  assert.equal(await ask(), "low")
  await update(full)
  assert.equal(await ask(), "low", "a change of gateway capacity must not invalidate the prompt")
  assert.equal(await ask("turn", "another"), "max", "a different session starts at the user's preferred effort")
  assert.equal(await ask("next"), "max", "the preference applies to the next turn")
  await update(short, false)
  assert.equal(await ask("next"), "low", "an unsupported level goes away immediately")
  await update(full, true, "high")
  assert.equal(await ask("next"), "high", "a new explicit choice applies immediately")
  await update(short, false)
  assert.equal(await ask("next"), "low")
  await update(full, false)
  assert.equal(await ask("next"), "max", "a qualified cache-stable change is safe now")
  await update(short, false)
  assert.equal(await ask("next"), "low")
  await update(["high", "max"], true)
  assert.equal(await ask("next"), "max", "the fallback must still be available")
})

test("L65 Item 2: GLM gateway role with a fallback omitting capabilities does not invent low/high/max; truthful capabilities choose xhigh", async () => {
  const { taskWork } = await import("../src/task-profiles.js")
  const { writerParams } = await import("../src/team-writer.js")
  // Role @coder backed by glm (publishing low/medium/high/xhigh) with a fallback that omits reasoning caps ->
  // roleEffortOf produces no agreed effort intersection; effortProfile MUST NOT invent low/high/max!
  const docMissing = {
    ...sample,
    models: [
      { alias: "glm", state: "ready", context: { window: 524288, max_output: 65536 }, caps: { tools: true, vision: false, embeddings: false, reasoning: { efforts: ["low", "medium", "high", "xhigh"], default: "high" } } },
      { alias: "backup", state: "ready", context: { window: 131072, max_output: 32768 }, caps: { tools: true, vision: false, embeddings: false } },
    ],
    roles: { coder: ["glm", "backup"] },
  }
  const missingRole = Object.fromEntries(connectModels(docMissing).map((entry) => [entry.model.id, entry.model]))["@coder"]
  assert.equal(missingRole.effort, undefined, "fallback omitting capabilities leaves role effort unset")
  assert.equal(effortProfile(gateway, missingRole), undefined, "gateway role with absent published effort must not invent GLM low/high/max")
  const regMissing = { version: 1, providers: { nurel: { ...gateway, models: { coder: missingRole } } }, specialists: {} }
  const deepMissing = taskWork(regMissing, "glm-coder", { provider: regMissing.providers.nurel, model: missingRole }, { title: "Refactor architecture", prompt: "Deep refactor", profile: "deep" })
  assert.equal(deepMissing.effort.level, null, "deep task on role with no agreed levels must stay at model default")
  const outMissing = { options: {} }
  writerParams({ snapshot: { effort: deepMissing.effort.level, model: { provider: { ...gateway, models: { coder: missingRole } }, alias: "coder" } } }, outMissing)
  assert.equal(outMissing.options.reasoningEffort, undefined, "writer must not send fabricated reasoningEffort")

  // With truthful published capabilities across the role chain, reachableEffort chooses xhigh for a deep task!
  const docTruthful = {
    ...docMissing,
    models: docMissing.models.map((model) => ({ ...model, caps: { ...model.caps, reasoning: { efforts: ["low", "medium", "high", "xhigh"], default: "high" } } })),
  }
  const truthfulRole = Object.fromEntries(connectModels(docTruthful).map((entry) => [entry.model.id, entry.model]))["@coder"]
  assert.deepEqual(effortProfile(gateway, truthfulRole)?.levels, ["low", "medium", "high", "xhigh"])
  const regTruthful = { version: 1, providers: { nurel: { ...gateway, models: { coder: truthfulRole } } }, specialists: {} }
  const deepTruthful = taskWork(regTruthful, "glm-coder", { provider: regTruthful.providers.nurel, model: truthfulRole }, { title: "Refactor architecture", prompt: "Deep refactor", profile: "deep" })
  assert.equal(deepTruthful.effort.level, "xhigh", "deep task selects xhigh from truthful published levels")
  const outTruthful = { options: {} }
  writerParams({ snapshot: { effort: deepTruthful.effort.level, model: { provider: { ...gateway, models: { coder: truthfulRole } }, alias: "coder" } } }, outTruthful)
  assert.equal(outTruthful.options.reasoningEffort, "xhigh")
})

test("Connect rechecks role levels on failover and preserves explicit review choices across tiers", async () => {
  const { reviewEffort } = await import("../src/task-profiles.js")
  const { reviewerParams } = await import("../src/team-review-config.js")
  const { liveEffortProfile } = await import("../src/effort-policy.js")
  const engine = (alias, state, efforts) => ({ alias, state, context: { window: 65536 }, caps: { tools: true,
    ...(efforts ? { reasoning: { efforts, defaultEffort: "high" } } : {}) } })
  const models = [engine("first", "ready", ["low", "medium", "high"]), engine("second", "busy", ["low", "high"]), engine("cold", "offline")]
  const chain = models.map((item) => item.alias)
  const roles = { main: chain, coder: chain, reviewer: chain, vision: chain }
  const read = () => Object.fromEntries(connectModels({ ...sample, models, roles, roleEfforts: { reviewer: "low", vision: "low" } })
    .filter((entry) => entry.model.gateway.role).map((entry) => [entry.model.gateway.role, entry.model]))
  const routes = read()
  for (const role of Object.keys(roles)) {
    assert.deepEqual(routes[role].effort.levels, ["low", "high"])
    assert.equal(routes[role].effort.recommended, role === "coder" ? "high" : "low")
  }
  const provider = { ...gateway, models: routes }
  const selected = { provider, model: routes.reviewer }
  for (const tier of ["T0", "T1", "T2", "T3", undefined]) {
    assert.equal(reviewEffort({}, "review", selected, tier, "high"), "low")
    assert.equal(reviewEffort({ effort: { review: "high" } }, "review", selected, tier, "low"), "high")
  }
  const model = { providerID: "g", alias: "reviewer", provider }
  const ask = () => {
    const output = { options: {} }
    reviewerParams({ reviewer: { snapshot: { model, effort: "low" } } }, output, {
      effortProfile: liveEffortProfile({ providers: { g: { ...provider, models: read() } } }, model),
    })
    return output.options.reasoningEffort
  }
  assert.equal(ask(), "low")
  models[2].state = "ready"
  assert.equal(ask(), undefined)
  models[2] = engine("cold", "busy", ["high"])
  assert.equal(ask(), "high")
  models[2].state = "offline"
  assert.equal(ask(), "low")
})

test("routine implementation and investigation retain explicit effort and avoid disabled or aliased reductions", async () => {
  const { taskWork } = await import("../src/task-profiles.js")
  const run = (input, extra) => taskWork({}, "writer", { provider: gateway, model: { id: "@coder", gateway: { role: "coder" },
    effort: { levels: ["low", "medium", "high"], ...extra } } }, input).effort.level
  assert.equal(run({ tier: "T2" }), "low")
  assert.equal(run({ tier: "T2" }, { off: ["low"] }), null)
  assert.equal(run({ kind: "plan" }), "medium")
  assert.equal(run({ kind: "plan" }, { aliases: { medium: "high" } }), "high")
  assert.equal(run({ kind: "plan", effort: "low" }), "low")
  assert.equal(run({ kind: "plan", profile: "deep" }), "high")
  assert.equal(run({ tier: "T2", effort: "high" }), "high")
})

test("Connect prefix cost follows the serving template and prevents automatic effort switching", async () => {
  const { readConnect } = await import("../src/nurel-connect.js")
  const { adaptiveLevels } = await import("../src/task-profiles.js")
  const provider = { ...gateway, baseURL: "http://prefix-cost.test:8088/v1" }
  const models = ["fast", "other"].map((alias) => ({ alias, state: "ready", caps: { reasoning: { efforts: ["low", "high"] } } }))
  const { doc } = await readConnect(provider, { NUREL_CONNECT_KEY: "test" }, async () => Response.json({
    schema: "nurel.connect/v1", rev: 3, models, roles: { coder: ["fast", "other"], main: ["other", "fast"] },
  }, { headers: { "X-Nurel-Prefix-Changes": '["fast"]' } }))
  const registry = Object.fromEntries(connectModels(doc).map((e) => [e.name, e.model]))
  for (const key of ["fast", "coder"]) {
    assert.equal(registry[key].effort.prefixChanges, true)
    assert.equal(adaptiveLevels(registry[key].effort, "high"), false)
  }
  assert.equal(adaptiveLevels(registry.main.effort, "high"), true)
})

test("prefix cost can change on revalidation without rewriting earlier readers", async () => {
  const { readConnect } = await import("../src/nurel-connect.js")
  const { effortProfile } = await import("../src/effort-policy.js")
  const provider = { ...gateway, baseURL: "http://revalidate-cost.test:8088/v1" }
  const read = async (response) => (await readConnect(provider, { NUREL_CONNECT_KEY: "test" }, async () => response)).doc
  const cost = (doc) => effortProfile(provider, connectModels(doc).find((entry) => entry.name === "coder").model).prefixChanges
  const initial = await read(Response.json({ schema: "nurel.connect/v1", rev: 3, roles: { coder: ["fast"] },
    models: [{ alias: "fast", state: "ready", caps: { reasoning: { efforts: ["low", "high"] } } }] }, { headers: { etag: "v1" } }))
  assert.equal(cost(initial), true)
  const stable = await read(new Response(null, { status: 304, headers: { "X-Nurel-Prefix-Changes": "[]" } }))
  assert.equal(cost(stable), false)
  assert.equal(cost(await read(new Response(null, { status: 304, headers: { "X-Nurel-Prefix-Changes": '["fast"]' } }))), true)
  assert.equal(cost(stable), false)
})
