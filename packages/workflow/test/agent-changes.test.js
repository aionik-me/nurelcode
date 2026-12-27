import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { saveRegistry, loadRegistry, updateRegistry, slotConflicts, validateRegistry, projectChoices, projectKey } from "../src/registry.js"
import { buildConfig, onboardingConfig } from "../src/config.js"
import { RUNTIME_SKILL } from "../src/engine/index.js"
import { configureSlots, configureSlotCount } from "../src/slots.js"
import { addAgent, offerModel, selectAgent, updateAgent, setStrengths, selectModel } from "../src/agents.js"
import { newRegistry, addEndpoint, needsMain } from "../src/endpoint-setup.js"
import { agentAdmin, agentRows, setMainModel, createAgent, setAgentModel, setAgentRole, setCoderRouting, setAgentEnabled, setAgentLook, removeAgentNamed, createCouncilMember, setCouncilMember, removeCouncilMember, setCouncilSettings, serverModels, adoptServerModel, selectableModels } from "../src/agent-admin.js"
import { addPlugin, removePlugin } from "../src/plugins/catalog.js"
import { updateTeam } from "../src/team-config.js"
import { applyProjectChange } from "../src/goal.js"
import { syncModels } from "../src/model-sync.js"
import { catalogCommand, refreshCatalog, updateRouting } from "../src/catalog.js"
import { updateEffort } from "../src/effort.js"
import { setVision } from "../src/vision.js"
import { updateCompaction } from "../src/compaction.js"
import { updateMachine } from "../src/machine-config.js"
import { updateGeneration } from "../src/generation.js"
import { recordThinking } from "../src/output-budget.js"
import { seedDefaultCouncil, proposeCouncil, withProposedCouncil } from "../src/council-defaults.js"
import { workflowRoster, workflowStatus } from "../src/status.js"
import { liveRoster, pendingNote } from "../src/ui/live-roster.js"
import { missionAgents, addableHelper } from "../src/ui/mission-model.js"
import { chooseTeam, chooseCouncil, withTeam } from "../src/setup-team.js"
import { connectModels } from "../src/nurel-connect.js"
import { thinkingView } from "./fixtures/nurel-gateway.js"
import { removeLast } from "./fixtures/remove-last.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))

// The layout the user runs: GLM main on slot 0 of a three-slot server, two coders on slots 1
// and 2, a local reviewer, a vision helper, a second server's reviewers turned off.
function workstation() {
  const data = structuredClone(example)
  Object.assign(data.providers.lan.models.glm, { id: "/weights/GLM-5.3-Flash.gguf", context: 524288, contextMode: "manual", offered: true })
  data.providers.ollama.models["muse-review-model"] = { id: "muse-glimmer:latest", tools: true, reasoning: true, strengths: ["council", "review"] }
  data.providers.ollama.models["qwen-vision"] = { id: "qwen3.5:35b", vision: true }
  data.providers.deepseek = { kind: "openai-compatible", contextSource: "llama.cpp", baseURL: "http://192.168.231.21:8090/v1", parallelSlots: 3,
    models: { flash: { id: "deepseek-v4.1-flash", tools: true, slot: 0 }, "code-review-slot-1": { id: "deepseek-v4.1-flash", tools: true, slot: 1 } } }
  data.specialists["code-review"] = { ...data.specialists["code-review"], enabled: false, background: true, model: "deepseek/code-review-slot-1" }
  data.specialists["image-to-text"] = { ...data.specialists["image-to-text"], enabled: true, model: "ollama/qwen-vision" }
  data.specialists["muse-review"] = { kind: "agent", role: "reviewer", enabled: true, model: "ollama/muse-review-model", description: "Second-opinion review", steps: 32 }
  let registry = configureSlotCount(configureSlots(validateRegistry(data), "code-review", { slots: "3", "agent-slot": "1" }), 3)
  registry.specialists["code-review"].enabled = false
  for (const [name, slot] of [["coder-a", "1"], ["coder-b", "2"]]) {
    registry.specialists[name] = { kind: "agent", role: "coder", enabled: false, model: null, description: "coder", profile: "General implementation and tests", steps: 40 }
    registry = configureSlots(registry, name, { "agent-slot": slot })
  }
  registry.specialists["code-review"] = { ...registry.specialists["code-review"], enabled: false, model: "deepseek/code-review-slot-1" }
  registry.council = { members: {
    skeptic: { enabled: true, description: "Skeptical verifier", model: registry.main, effort: "high", avatar: "owl", forkContext: true },
    glimmer: { enabled: true, description: "Second opinion on another model", model: "ollama/muse-review-model" },
  }, settings: { postsPerMember: 3 } }
  return validateRegistry(registry)
}

// Whatever the manager accepts must still launch: a saved registry always builds a config, for the
// project the change was made in (the registry's folder) and for the shared registry alone.
async function launches(filename) {
  for (const workspace of [path.dirname(filename), undefined]) {
    const registry = await loadRegistry(filename, workspace)
    assert.deepEqual(slotConflicts(registry), [], "a saved layout has no slot conflicts")
    buildConfig(registry, filename, workspace ?? path.dirname(filename), { OPENROUTER_API_KEY: "test" })
  }
}

// Project B beside A on one registry, with its own main and its own model for coder-a: coder-b's
// slot, where coders take turns.
function withProjectB(registry, b, coder = "lan/coder-b-slot-2") {
  return validateRegistry({ ...registry, projects: { ...registry.projects, [projectKey(b)]: { workspace: b, main: "deepseek/flash", specialists: { "coder-a": { model: coder } } } } })
}

// After a change made in project A: A's view, the shared registry alone and B's view each launch, and
// B keeps every choice of its own whose agent or member is still there. A change that left the shared
// defaults alone (a choice of A's) leaves B's view exactly as it read before. before: what
// projectChoices(filename, b) and the shared defaults were.
async function everyProjectLaunches(filename, { a, b }, before, label) {
  for (const [name, workspace] of [["project A", a], ["the shared registry alone", undefined], ["project B", b]]) {
    const registry = await loadRegistry(filename, workspace)
    assert.deepEqual(slotConflicts(registry), [], `${label}: ${name} has no slot conflicts`)
    try {
      buildConfig(registry, filename, workspace ?? path.dirname(filename), { OPENROUTER_API_KEY: "test" })
    } catch (error) {
      assert.fail(`${label} left ${name} unable to launch: ${error.message}`)
    }
  }
  const after = await projectChoices(filename, b)
  const value = (registry, key) => key.split(".").reduce((item, part) => item?.[part], registry)
  const present = (registry, [first, name, member]) => first === "specialists" || first === "effort" && name !== "nurel" ? Object.hasOwn(registry.specialists, name)
    : first === "council" ? Object.hasOwn(registry.council?.members ?? {}, member) : true
  const kept = before.b.own.filter((key) => present(after.registry, key.split(".")))
  assert.deepEqual(kept.map((key) => [key, value(after.registry, key)]), kept.map((key) => [key, value(before.b.registry, key)]), `${label}: B keeps its own choices`)
  assert.deepEqual(kept.filter((key) => !after.own.includes(key)), [], `${label}: B's choices stay B's`)
  if (JSON.stringify(defaults(await loadRegistry(filename))) === before.shared) assert.equal(JSON.stringify(after.registry), JSON.stringify(before.b.registry), `${label}: B's view reads as before`)
}

const defaults = (registry) => Object.fromEntries(Object.entries(registry).filter(([key]) => key !== "projects"))

// And a UI on a runtime launched with `before` shows it at once (src/ui/live-roster.js): every saved
// agent, on or off as saved, with a card in Mission control; one the runtime does not run yet was
// not on before; main's change is listed exactly when its model changed, and main shows the model
// its next message runs on or says when it moves. Nothing asks for a restart: the runtime reloads
// onto the configuration launches() builds (src/live-config-plugin.js).
function showsAtOnce(before, after, label) {
  const switchable = buildConfig(before, "/nonexistent/workflow.json", "/nonexistent", { OPENROUTER_API_KEY: "test" }).plugin
    .find(([url]) => url.endsWith("/live-config-plugin.js"))[1].switchable
  const shown = liveRoster(workflowRoster(before), workflowRoster(after), switchable)
  assert.equal(shown.changes.some((item) => item.id === "nurel"), before.main !== after.main, `${label}: main's change is listed only when its model moved`)
  if (before.main !== after.main) assert.ok(shown.coordinator.live ? shown.main.reference === after.main : pendingNote(shown.coordinator).endsWith("when the team is idle"), `${label}: main shows its next model or when it moves`)
  assert.ok([shown.coordinator, ...shown.specialists].every((item) => !/restart/.test(pendingNote(item) ?? "")), `${label}: nothing asks for a restart`)
  assert.deepEqual(shown.specialists.map((item) => [item.id, item.enabled]), Object.entries(after.specialists).map(([id, item]) => [id, item.enabled]), `${label}: shows the saved agents`)
  assert.ok(shown.specialists.filter((item) => item.pending === "start").every((item) => before.specialists[item.id]?.enabled !== true), `${label}: only an agent the runtime lacks waits to start`)
  // A helper off without a model is not on the team: Manage agents offers it under Add a helper instead.
  assert.deepEqual(missionAgents({ status: workflowStatus(shown, {}) }).map((card) => card.id).sort(),
    ["nurel", ...agentRows(after).filter((row) => !addableHelper(row)).map((row) => row.name)].sort(), `${label}: a card for each, but a helper to add`)
}

// Every change is made in project A (the registry's folder) while project B, beside it on the same
// registry, has its own main and coder choices.
test("every agent manager change in one project either is refused with a reason or leaves a registry that launches there, alone and in another project, which keeps its choices", { timeout: 240000 }, async (t) => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-agent-changes-")))
  removeLast(t, directory)
  const filename = path.join(directory, "workflow.json")
  const projects = { a: directory, b: path.join(directory, "b") }
  await mkdir(projects.b)
  const base = withProjectB(workstation(), projects.b)
  await saveRegistry(filename, base)
  assert.deepEqual((await projectChoices(filename, projects.b)).problems, [], "B's choices all apply")
  await launches(filename)
  const { agents, modelsByKind } = await agentAdmin(filename, directory)
  const outcomes = { applied: 0, refused: 0 }
  const attempt = async (label, change, start = base) => {
    await saveRegistry(filename, start)
    const before = { text: await readFile(filename, "utf8"), a: await loadRegistry(filename, projects.a), b: await projectChoices(filename, projects.b), shared: JSON.stringify(defaults(start)) }
    const result = await change().then(() => "applied", (error) => {
      assert.ok(error instanceof Error && error.message.length > 10, `${label}: refused with a reason`)
      return "refused"
    })
    outcomes[result]++
    // A refusal leaves the file byte for byte as it was; an applied change must launch everywhere.
    if (result === "refused") assert.equal(await readFile(filename, "utf8"), before.text, `${label}: refusal changed nothing`)
    await everyProjectLaunches(filename, projects, before, label)
    showsAtOnce(before.a, await loadRegistry(filename, projects.a), label)
    return result
  }
  for (const agent of agents) {
    await attempt(`${agent.name} specialties`, () => setCoderRouting(filename, directory, agent.name, { specialties: "ui,graphics", assignment: "prefer", learning: "off" }, agent.revision))
    await attempt(`${agent.name} require without tags`, () => setCoderRouting(filename, directory, agent.name, { specialties: "none", assignment: "require" }, agent.revision))
    const models = modelsByKind[agent.kind === "agent" ? "agent" : agent.kind]
    for (const model of models) await attempt(`${agent.name} -> ${model.reference}`, () => setAgentModel(filename, directory, agent.name, model.reference))
    if (agent.kind === "agent") for (const role of ["primary", "reviewer", "coder"])
      await attempt(`${agent.name} role ${role}`, () => setAgentRole(filename, directory, agent.name, role))
    await attempt(`${agent.name} ${agent.enabled ? "disable" : "enable"}`, () => setAgentEnabled(filename, directory, agent.name, !agent.enabled))
    await attempt(`${agent.name} look`, () => setAgentLook(filename, directory, agent.name, { icon: "★", color: "accent" }))
    await attempt(`${agent.name} avatar`, () => setAgentLook(filename, directory, agent.name, { avatar: "orb" }))
    await attempt(`${agent.name} bad avatar`, () => setAgentLook(filename, directory, agent.name, { avatar: "Bad Name" }))
    await attempt(`remove ${agent.name}`, () => removeAgentNamed(filename, directory, agent.name))
  }
  // The avatar every coder or every reviewer wears: only an avatar, and only for those roles.
  for (const [name, look, expected] of [["@coder", { avatar: "knight" }, "applied"], ["@reviewer", { avatar: "ghost" }, "applied"], ["@reviewer", { icon: "★" }, "refused"],
    ["@coder", { avatar: "Bad Name" }, "refused"], ["@main", { avatar: "eye" }, "refused"], ["@primary", { avatar: "drone" }, "refused"]])
    assert.equal(await attempt(`${name} ${JSON.stringify(look)}`, () => setAgentLook(filename, directory, name, look)), expected, `${name} ${JSON.stringify(look)}`)
  for (const model of modelsByKind.agent) for (const role of ["primary", "reviewer", "coder"])
    await attempt(`add ${role} on ${model.reference}`, () => createAgent(filename, directory, { name: "added", model: model.reference, description: "Added in a test", role }))
  // A text helper goes on any chat model, with tool calling or without.
  for (const model of modelsByKind.text)
    await attempt(`add text helper on ${model.reference}`, () => createAgent(filename, directory, { name: "added", model: model.reference, description: "Added in a test", role: "text" }))
  // Main's model from its edit, on every model the picker lists, and onto slot aliases of the
  // three-slot servers (refused where a coder holds that slot), then from a dialog left open.
  for (const model of modelsByKind.agent) assert.equal(await attempt(`main -> ${model.reference}`, () => setMainModel(filename, directory, model.reference, base.main)), "applied")
  for (const [reference, expected] of [[base.specialists["coder-a"].model, "refused"], [base.specialists["coder-b"].model, "refused"], ["deepseek/code-review-slot-1", "applied"]])
    assert.equal(await attempt(`main -> slot alias ${reference}`, () => setMainModel(filename, directory, reference, base.main)), expected, reference)
  assert.equal(await attempt("main from a stale dialog", () => setMainModel(filename, directory, "deepseek/flash", "ollama/muse-review-model")), "refused")
  // Models the servers serve that the registry lacks (an Ollama vision model, a second model on the
  // three-slot llama.cpp server): adopting each launches, and so does moving an agent onto it.
  const serving = async (url, init) => {
    const { host, pathname, searchParams } = new URL(url)
    if (host === "127.0.0.1:11434" && pathname === "/api/tags") return Response.json({ models: [{ name: "muse-glimmer:latest" }, { name: "qwen3.5:35b" }, { name: "gemma4:latest" }] })
    if (host === "127.0.0.1:11434" && pathname === "/api/show") return Response.json({ capabilities: ["completion", "tools", ...JSON.parse(init.body).model === "gemma4:latest" ? ["vision", "thinking"] : []], details: { parameter_size: "8.0B" } })
    if (host === "192.168.231.21:8090" && pathname === "/v1/models") return Response.json({ data: [{ id: "deepseek-v4.1-flash", owned_by: "llamacpp" }, { id: "qwen3-coder-next", owned_by: "llamacpp" }] })
    if (host === "192.168.231.21:8090" && pathname === "/props") return Response.json({ modalities: { vision: searchParams.get("model") === "qwen3-coder-next" } })
    throw new TypeError("fetch failed")
  }
  await saveRegistry(filename, base)
  const offered = { agent: await serverModels(filename, "agent", {}, serving), vision: await serverModels(filename, "vision", {}, serving) }
  assert.deepEqual(Object.values(offered).map((list) => list.map((choice) => `${choice.provider}/${choice.id}`)),
    [["ollama/gemma4:latest", "deepseek/qwen3-coder-next"], ["ollama/gemma4:latest", "deepseek/qwen3-coder-next"]])
  for (const [kind, name] of [["agent", "code-review"], ["vision", "image-to-text"]]) for (const choice of offered[kind]) {
    await saveRegistry(filename, base)
    if (await attempt(`adopt ${choice.id} for ${kind}`, () => adoptServerModel(filename, choice)) === "refused") continue
    const adopted = await loadRegistry(filename)
    const reference = `${choice.provider}/${Object.keys(adopted.providers[choice.provider].models).find((alias) => adopted.providers[choice.provider].models[alias].id === choice.id)}`
    if (await attempt(`${name} -> adopted ${reference}`, () => setAgentModel(filename, directory, name, reference), adopted) === "applied")
      await attempt(`${name} on ${reference} enabled`, () => setAgentEnabled(filename, directory, name, true), await loadRegistry(filename))
    if (kind === "agent") await attempt(`main -> adopted ${reference}`, () => setMainModel(filename, directory, reference, base.main), adopted)
  }
  // Text-to-image given an image model and turned on, then off, as a Mission control card or Manage
  // agents does it.
  const painting = validateRegistry({ ...structuredClone(base), providers: { ...base.providers, "image-local": { ...base.providers["image-local"], models: { painter: { id: "painter", image: true } } } } })
  assert.equal(await attempt("text-to-image -> image-local/painter", () => setAgentModel(filename, directory, "text-to-image", "image-local/painter"), painting), "applied")
  assert.equal(await attempt("text-to-image on painter enabled", () => setAgentEnabled(filename, directory, "text-to-image", true), await loadRegistry(filename)), "applied")
  assert.equal(await attempt("text-to-image disabled again", () => setAgentEnabled(filename, directory, "text-to-image", false), await loadRegistry(filename)), "applied")
  // The image and vision plugins' add and remove (nurelcode plugin add|remove, /plugins and Manage agents'
  // Add a helper, all through addHelper): on every model the agent manager lists for that kind and on a
  // chat model, refused; without a model; and removing what was added. From the registry as it was, and
  // once an image model is set up.
  for (const start of [base, painting]) for (const id of ["image", "vision"]) {
    for (const reference of [...selectableModels(start, id).map((model) => model.reference), "deepseek/flash"])
      if (await attempt(`plugin add ${id} on ${reference}`, () => addPlugin(id, { registry: filename, model: reference, transport: serving }), start) === "applied")
        assert.equal(await attempt(`plugin remove ${id} added on ${reference}`, () => removePlugin(id, { registry: filename }), await loadRegistry(filename)), "applied")
    await attempt(`plugin add ${id} without a model`, () => addPlugin(id, { registry: filename, transport: serving }), start)
    assert.equal(await attempt(`plugin remove ${id}`, () => removePlugin(id, { registry: filename }), start), "applied")
  }
  assert.equal(await attempt("plugin add image on a chat model", () => addPlugin("image", { registry: filename, model: "deepseek/flash" }), painting), "refused")
  // The default council, seeded at launch into a registry without one: on the server models offered
  // (adopting them), or on the ones set up when no server answers.
  for (const transport of [serving, async () => { throw new TypeError("fetch failed") }])
    assert.equal(await attempt("seed the default council", () => seedDefaultCouncil({ filename, env: {}, transport }), validateRegistry({ ...base, council: undefined })), "applied")
  assert.equal(await attempt("adopt from a server removed meanwhile", () => adoptServerModel(filename, { provider: "removed", id: "late", name: "late" })), "refused")
  // Cold council members run as the agent named council.
  assert.equal(await attempt("add an agent named council", () => createAgent(filename, directory, { name: "council", model: "ollama/muse-review-model", description: "Clash", role: "reviewer" })), "refused")
  assert.equal(await attempt("add an agent named councillor", () => createAgent(filename, directory, { name: "councillor", model: "ollama/muse-review-model", description: "No clash", role: "reviewer" })), "applied")
  // Strengths are model tags: any model takes valid ones or none, and a bad list is refused.
  for (const model of modelsByKind.agent) for (const [tags, expected] of [[["council", "ideation"], "applied"], [[], "applied"],
    [Array.from({ length: 9 }, (_, index) => `tag-${index}`), "refused"], [["bad tag!"], "refused"]])
    assert.equal(await attempt(`strengths ${model.reference} ${tags.join(" ")}`, () => updateRegistry(filename, (current) => setStrengths(current, model.reference, tags), { machine: true })), expected)
  // OpenRouter provider routing and fallbacks (nurelcode routing set), on the provider and on an offered
  // model main then moves onto; each value OpenRouter does not take is refused with its reason.
  const routed = validateRegistry({ ...structuredClone(base), providers: { ...base.providers, openrouter: { ...base.providers.openrouter,
    models: { cloud: { id: "vendor/cloud", tools: true, context: 131072, contextMode: "manual", output: 65536, outputMode: "manual", offered: true } } } } })
  for (const [target, values, expected] of [["openrouter", { "data-collection": "deny", zdr: "on" }, "applied"], ["openrouter", { "provider-sort": "price", "max-price": "prompt=1,completion=2" }, "applied"],
    ["openrouter/cloud", { order: "anthropic,deepinfra/turbo", "allow-fallbacks": "off", fallbacks: "vendor/second,vendor/third" }, "applied"],
    ["openrouter/cloud", { only: "anthropic", ignore: "together", "provider-sort": "latency" }, "applied"], ["openrouter/cloud", { order: "default", fallbacks: "default" }, "applied"],
    ["openrouter", { fallbacks: "vendor/second" }, "refused"], ["openrouter/cloud", { fallbacks: "vendor/cloud" }, "refused"], ["openrouter/cloud", { zdr: "sometimes" }, "refused"],
    ["openrouter/cloud", { "provider-sort": "cheapest" }, "refused"], ["openrouter", { "max-price": "prompt=-1" }, "refused"], ["openrouter/cloud", { order: "Not A Slug" }, "refused"],
    ["lan", { zdr: "on" }, "refused"], ["openrouter/missing", { zdr: "on" }, "refused"], ["openrouter", {}, "refused"]])
    assert.equal(await attempt(`routing ${target} ${JSON.stringify(values)}`, () => updateRegistry(filename, (current) => updateRouting(current, target, values), { machine: true }), routed), expected, `${target} ${JSON.stringify(values)}`)
  // A catalogue refresh (nurelcode catalog openrouter refresh): new limits and prices, the model gone from
  // the catalogue (warned of, left as it was), and a catalogue that cannot be read.
  const listing = (rows) => async () => Response.json({ data: rows })
  const row = { id: "vendor/cloud", name: "Cloud", context_length: 262144, pricing: { prompt: "0.000001", completion: "0.000004" }, supported_parameters: ["tools", "reasoning"],
    architecture: { input_modalities: ["text"], output_modalities: ["text"] }, top_provider: { context_length: 262144, max_completion_tokens: 131072 }, reasoning: { supported_efforts: ["high", "low"] } }
  for (const [label, transport, expected] of [["new limits", listing([row]), "applied"], ["the model gone", listing([]), "applied"], ["no context", listing([{ ...row, context_length: 1, top_provider: {} }]), "applied"],
    ["unreadable", async () => new Response("down", { status: 503 }), "refused"]])
    assert.equal(await attempt(`catalog refresh: ${label}`, () => refreshCatalog(filename, "openrouter", transport), routed), expected, label)
  const withRouting = updateRouting(updateRouting(routed, "openrouter", { zdr: "on" }), "openrouter/cloud", { order: "anthropic", fallbacks: "vendor/second" })
  assert.equal(await attempt("main -> a routed OpenRouter model", () => setMainModel(filename, directory, "openrouter/cloud", base.main), withRouting), "applied")
  // Output budgets, for one role or every role on a model, and thinking caps a launch records.
  for (const model of modelsByKind.agent) {
    for (const values of [{ role: "reviewer", "max-output": "98304", thinking: "65536" }, { role: "coder", thinking: "server" }, { "max-output": "server" },
      { thinking: "8192", "max-output": "16384" }, { role: "summary", "max-output": "default", thinking: "default" }, { role: "planner", thinking: "1" },
      { thinking: "-1" }, { "max-output": "0" }, { role: "coder", temperature: "1" }, { "thinking-gateway": "coder=extend" }, { role: "reviewer", "thinking-wall": "600" }])
      await attempt(`generation ${model.reference} ${JSON.stringify(values)}`, () => updateRegistry(filename, (current) => updateGeneration(current, model.reference, values), { machine: true }))
    const selected = model.reference.split("/")
    const observed = { baseURL: base.providers[selected[0]].baseURL, id: base.providers[selected[0]].models[selected[1]].id }
    for (const [thinking, expected] of [[{ source: "radiance", server: 65536 }, "applied"], [{ source: "sglang" }, "applied"], [{ remove: true }, "applied"], [{ source: "vllm" }, "refused"]])
      assert.equal(await attempt(`thinking ${model.reference} ${JSON.stringify(thinking)}`, () => updateRegistry(filename, (current) => recordThinking(current, [{ model: model.reference, thinking: { ...thinking, observed } }]), { machine: true })), expected)
  }
  // Whether the chat template keeps earlier reasoning is a per-model generation setting.
  for (const model of modelsByKind.agent) for (const [value, expected] of [["keep", "applied"], ["template", "applied"], ["default", "applied"], ["sometimes", "refused"]])
    assert.equal(await attempt(`template reasoning ${model.reference} ${value}`, () => updateRegistry(filename, (current) => updateGeneration(current, model.reference, { "template-reasoning": value }), { machine: true })), expected)
  const { council } = await agentAdmin(filename, directory)
  for (const value of ["1", "2", "16", "default", "0", "17", "invalid"])
    await attempt(`test concurrency ${value}`, () => updateRegistry(filename, (current) => updateTeam(current, { "test-concurrency": value }), { machine: true }))
  for (const value of ["changed", "always", "default", "never", ""])
    await attempt(`rebase review ${value}`, () => updateRegistry(filename, (current) => updateTeam(current, { "rebase-review": value }), { machine: true }))
  // The user's ceiling for a running task's budget (src/team-budget.js).
  for (const [options, expected] of [[{ "max-steps": "1" }, "applied"], [{ "max-steps": "1000" }, "applied"], [{ "max-steps": "default" }, "applied"],
    [{ "max-steps": "0" }, "refused"], [{ "max-steps": "1001" }, "refused"], [{ "max-steps": "many" }, "refused"],
    [{ "max-continuations": "0" }, "applied"], [{ "max-continuations": "64" }, "applied"], [{ "max-continuations": "default" }, "applied"],
    [{ "max-continuations": "65" }, "refused"], [{ "max-continuations": "-1" }, "refused"], [{ "max-steps": "256", "max-continuations": "16" }, "applied"],
    [{ "max-task-minutes": "1" }, "applied"], [{ "max-task-minutes": "1440" }, "applied"], [{ "max-task-minutes": "default" }, "applied"],
    [{ "max-task-minutes": "0" }, "refused"], [{ "max-task-minutes": "1441" }, "refused"], [{ "max-task-minutes": "an hour" }, "refused"],
    // How long a coder's turn may show no activity before it is resumed as stalled (src/team-watch.js).
    [{ "stall-minutes": "1" }, "applied"], [{ "stall-minutes": "240" }, "applied"], [{ "stall-minutes": "default" }, "applied"],
    [{ "stall-minutes": "0" }, "refused"], [{ "stall-minutes": "241" }, "refused"], [{ "stall-minutes": "soon" }, "refused"],
    // When a turn's repeated calls are refused (src/repeat-calls-plugin.js).
    [{ "repeat-limit": "4" }, "applied"], [{ "repeat-limit": "100" }, "applied"], [{ "repeat-limit": "default" }, "applied"],
    [{ "repeat-limit": "3" }, "refused"], [{ "repeat-limit": "101" }, "refused"], [{ "cycle-limit": "3" }, "applied"], [{ "cycle-limit": "50" }, "applied"],
    [{ "cycle-limit": "2" }, "refused"], [{ "cycle-limit": "lots" }, "refused"]])
    assert.equal(await attempt(`team budget ceiling ${JSON.stringify(options)}`, () => updateRegistry(filename, (current) => updateTeam(current, options), { machine: true })), expected, JSON.stringify(options))
  // Review angles (on, off, strict or default) and their cadence, TASKS/MINUTES or TASKS alone.
  for (const [value, expected] of [["on", "applied"], ["off", "applied"], ["strict", "applied"], ["default", "applied"], ["sometimes", "refused"], ["", "refused"]])
    assert.equal(await attempt(`review angles ${value}`, () => updateRegistry(filename, (current) => updateTeam(current, { "review-angles": value }), { machine: true })), expected, value)
  for (const [value, expected] of [["3/30", "applied"], ["1/0", "applied"], ["50/1440", "applied"], ["5", "applied"], ["default", "applied"],
    ["0/30", "refused"], ["51/30", "refused"], ["3/1441", "refused"], ["3/", "refused"], ["three", "refused"], ["-1/30", "refused"], ["", "refused"]])
    assert.equal(await attempt(`review cadence ${value}`, () => updateRegistry(filename, (current) => updateTeam(current, { "review-cadence": value }), { machine: true })), expected, value)
  // The behaviours main rewards: a list, none (rewards off) or default, and whether standing picks among free coders.
  for (const [options, expected] of [[{ reward: ["tests=tests that prove the change", "team=a teammate unblocked by your message"] }, "applied"], [{ reward: ["none"] }, "applied"],
    [{ reward: ["default"] }, "applied"], [{ "reward-prefer": "off" }, "applied"], [{ reward: ["none"], "reward-prefer": "default" }, "applied"],
    [{ reward: ["none", "tests=tests that prove it"] }, "refused"], [{ reward: ["Tests=upper case id"] }, "refused"], [{ reward: ["tests=x"] }, "refused"], [{ reward: ["tests"] }, "refused"],
    [{ "reward-prefer": "sometimes" }, "refused"]])
    assert.equal(await attempt(`team rewards ${JSON.stringify(options)}`, () => updateRegistry(filename, (current) => updateTeam(current, options), { machine: true })), expected, JSON.stringify(options))
  // The team pause: the wrap-up time, and whether and after how long an outage pauses the team (src/team-pause.js).
  for (const [options, expected] of [[{ "auto-pause": "off" }, "applied"], [{ "auto-pause": "on" }, "applied"], [{ "auto-pause": "default" }, "applied"], [{ "auto-pause": "sometimes" }, "refused"],
    [{ "outage-minutes": "5" }, "applied"], [{ "outage-minutes": "1440" }, "applied"], [{ "outage-minutes": "default" }, "applied"], [{ "outage-minutes": "0" }, "refused"], [{ "outage-minutes": "soon" }, "refused"],
    [{ "wrap-up-minutes": "1" }, "applied"], [{ "wrap-up-minutes": "60" }, "applied"], [{ "wrap-up-minutes": "default" }, "applied"], [{ "wrap-up-minutes": "61" }, "refused"],
    [{ "auto-pause": "off", "outage-minutes": "10", "wrap-up-minutes": "5" }, "applied"],
    // How long an ended task's sessions are kept (src/session-hygiene-plugin.js).
    [{ "session-days": "1" }, "applied"], [{ "session-days": "3650" }, "applied"], [{ "session-days": "default" }, "applied"], [{ "session-days": "off" }, "applied"], [{ "session-days": "0" }, "refused"], [{ "session-days": "3651" }, "refused"], [{ "session-days": "soon" }, "refused"],
    // The budget ceilings together with the pause and review-angle settings, in one change.
    [{ "max-steps": "200", "max-continuations": "6", "max-task-minutes": "300", "stall-minutes": "15", "wrap-up-minutes": "5", "auto-pause": "on", "review-angles": "strict", "review-cadence": "3/30" }, "applied"],
    [{ "max-task-minutes": "300", "wrap-up-minutes": "61" }, "refused"], [{ "stall-minutes": "15", "max-task-minutes": "0" }, "refused"]])
    assert.equal(await attempt(`team pause ${JSON.stringify(options)}`, () => updateRegistry(filename, (current) => updateTeam(current, options), { machine: true })), expected, JSON.stringify(options))
  // Task profiles: each profile's effort and budget and output multipliers (src/task-profiles.js).
  for (const [options, expected] of [[{ "task-profile": ["focused=effort:medium,budget:0.4,output:0.5"] }, "applied"], [{ "task-profile": ["deep=effort:high,output:room"] }, "applied"],
    [{ "task-profile": ["standard=budget:1.25", "deep=output:2"] }, "applied"], [{ "task-profile": ["focused=default"] }, "applied"], [{ "task-profile": ["default"] }, "applied"],
    [{ "task-profile": ["focused=effort:low;deep=effort:max"] }, "applied"], [{ "task-profile": ["fast=effort:low"] }, "refused"], [{ "task-profile": ["deep=budget:5"] }, "refused"],
    [{ "task-profile": ["deep=output:0.1"] }, "refused"], [{ "task-profile": ["deep=speed:2"] }, "refused"], [{ "task-profile": ["default", "deep=effort:max"] }, "refused"],
    [{ "task-profile": ["focused=effort:Low Effort"] }, "refused"], [{ "task-profile": ["focused"] }, "refused"]])
    assert.equal(await attempt(`team task profiles ${JSON.stringify(options)}`, () => updateRegistry(filename, (current) => updateTeam(current, options), { machine: true })), expected, JSON.stringify(options))
  // Warm worktree cache paths: a list, none (keep nothing) or default (derived from the artifacts).
  for (const [cache, expected] of [[["node_modules", ".venv"], "applied"], [["none"], "applied"], [["default"], "applied"], [["packages/*/node_modules"], "applied"],
    [["none", "node_modules"], "refused"], [["../outside"], "refused"], [[".nurel/cache"], "refused"], [["/abs"], "refused"]])
    assert.equal(await attempt(`team cache ${cache.join(" ")}`, () => updateRegistry(filename, (current) => updateTeam(current, { cache }), { machine: true })), expected, cache.join(" "))
  // This project's test settings main sets at once (workflow_team_propose): a team.* setup, test command
  // or artifact list is this project's; every other team setting applies to every project, so main
  // cannot change it, and keys main may never set are refused before anything is stored. Neither
  // kind touches the registry.
  for (const [input, expected] of [[{ setting: "team.worktreeSetup", value: "npm --prefix web ci" }, "applied"], [{ setting: "testing.setup", value: "none" }, "applied"],
    [{ setting: "team.worktreeArtifacts", paths: ["web/dist", "**/coverage"] }, "applied"], [{ setting: "testing.artifacts", paths: ["none"] }, "applied"],
    [{ setting: "team.worktreeArtifacts", paths: ["../outside"] }, "refused"], [{ setting: "testing.artifacts", paths: ["**/.git"] }, "refused"],
    [{ setting: "testing.artifacts", value: "web/dist" }, "refused"], [{ setting: "team.test", value: "npm --prefix web test" }, "applied"],
    [{ setting: "testing.lint", value: "npm run lint" }, "applied"], [{ setting: "testing.serve", value: "npm run dev" }, "applied"], [{ setting: "testing.full", value: "x".repeat(2001) }, "refused"],
    [{ setting: "testing.lint", value: "npm run lint" }, "refused"],
    [{ setting: "testing.overlays", paths: ["#hud", ".help-panel"] }, "applied"], [{ setting: "testing.overlays", paths: ["#hud { color: red }"] }, "refused"],
    [{ setting: "testing.overlays", paths: Array.from({ length: 21 }, (_, index) => `#panel${index}`) }, "refused"], [{ setting: "testing.overlays", value: "#hud" }, "refused"],
    [{ setting: "testing.overlays", paths: ["none"] }, "applied"],
    [{ setting: "testing.probe", value: "window.__scene?.report()" }, "applied"], [{ setting: "testing.probe", value: "x".repeat(1001) }, "refused"],
    [{ setting: "testing.probe", paths: ["window.__scene.report()"] }, "refused"], [{ setting: "testing.probe", value: "none" }, "applied"], [{ setting: "testing.probe", value: "default" }, "applied"],
    [{ setting: "testing.motion", value: "test/motion.json" }, "applied"], [{ setting: "testing.motion", value: "../motion.json" }, "refused"],
    [{ setting: "testing.motion", value: "/etc/motion.json" }, "refused"], [{ setting: "testing.motion", value: "test/motion.js" }, "refused"],
    [{ setting: "testing.motion", paths: ["test/motion.json"] }, "refused"], [{ setting: "testing.motion", value: "none" }, "applied"], [{ setting: "testing.motion", value: "default" }, "applied"],
    // The asset manifest's path (src/assets.js): a repo .json path or default; none names no manifest, so it is refused.
    [{ setting: "testing.assets", value: "design/assets.json" }, "applied"], [{ setting: "testing.assets", value: "../assets.json" }, "refused"],
    [{ setting: "testing.assets", value: ".nurel/assets.json" }, "refused"], [{ setting: "testing.assets", value: "assets/assets.yaml" }, "refused"],
    [{ setting: "testing.assets", paths: ["assets/assets.json"] }, "refused"], [{ setting: "testing.assets", value: "none" }, "refused"], [{ setting: "testing.assets", value: "default" }, "applied"],
    // The derivation challenges (src/challenge.js): interpreters, ceilings and a default obligation, checked in full.
    [{ setting: "testing.challenges", value: JSON.stringify({ interpreters: { ".ts": "node --experimental-strip-types" }, limits: { sideMs: 10000 } }) }, "applied"],
    [{ setting: "testing.challenges", value: JSON.stringify({ subjects: ["src/count.js#count"], require: ["small", "boundary"], reason: "counts", boundaries: ["[92]"] }) }, "applied"],
    [{ setting: "testing.challenges", value: JSON.stringify({ anchors: [] }) }, "refused"], [{ setting: "testing.challenges", value: "{subjects: none}" }, "refused"],
    [{ setting: "testing.challenges", value: JSON.stringify({ subjects: ["src/count.js"], require: ["small"], reason: "counts" }) }, "refused"],
    [{ setting: "testing.challenges", value: JSON.stringify({ subjects: ["src/count.js#count"], require: ["formula"], reason: "counts" }) }, "refused"],
    [{ setting: "testing.challenges", value: JSON.stringify({ limits: { sideMs: 99999999 } }) }, "refused"], [{ setting: "testing.challenges", value: JSON.stringify({ interpreters: { ".ts": "tsx && curl x" } }) }, "refused"],
    [{ setting: "testing.challenges", paths: ["src/count.js#count"] }, "refused"], [{ setting: "testing.challenges", value: "default" }, "applied"],
    // The finish level new goals start at (src/finish.js): ship, solid or polish, or default; none names no level, so it is refused.
    [{ setting: "testing.finish", value: "polish" }, "applied"], [{ setting: "testing.finish", value: "ship" }, "applied"], [{ setting: "testing.finish", value: "max" }, "refused"],
    [{ setting: "testing.finish", value: "none" }, "refused"], [{ setting: "testing.finish", paths: ["polish"] }, "refused"], [{ setting: "testing.finish", value: "default" }, "applied"],
    ...["team.setupTimeoutMs", "team.wrapUpMinutes", "team.autoPause", "team.outageMinutes", "team.maxSteps", "team.maxContinuations", "team.maxTaskMinutes", "team.profiles", "team.stallMinutes"]
      .map((setting) => [{ setting, value: "default" }, "refused"]),
    [{ setting: "team.concurrency", value: "4" }, "refused"], [{ setting: "providers", value: "{}" }, "refused"], [{ setting: "team.merge", value: "manual" }, "refused"],
    // The project's production surfaces (.nurel/production.json): lists main sets at once, checked in
    // full; who decides production steps is the user's alone (below).
    [{ setting: "production.hosts", paths: ["prod.example.com", "localhost:5433"] }, "applied"], [{ setting: "production.urls", paths: ["https://api.example.com"] }, "applied"],
    [{ setting: "production.urls", paths: ["https://user:pw@api.example.com"] }, "refused"], [{ setting: "production.paths", paths: ["/srv/app", "deploy/**"] }, "applied"],
    [{ setting: "production.services", paths: ["api", "worker"] }, "applied"], [{ setting: "production.checks", paths: ["api http https://api.example.com/health 200", "db tcp db.example.com:5432"] }, "applied"],
    [{ setting: "production.checks", paths: ["api command systemctl is-active api"] }, "refused"], [{ setting: "production.hosts", value: "prod.example.com" }, "refused"],
    [{ setting: "production.services", paths: ["none"] }, "applied"], [{ setting: "production.approval", value: "main" }, "refused"]])
    assert.equal(await attempt(`main sets ${JSON.stringify(input)}`, () => applyProjectChange(directory, { action: "setting", payload: input, reason: "the change matrix", by: "nurel", registry: filename })), expected, JSON.stringify(input))
  // Who decides production steps: the user sets it, recorded with undo; any value but the three is refused.
  for (const [input, expected] of [[{ setting: "production.approval", value: "user" }, "applied"], [{ setting: "production.approval", value: "anyone" }, "refused"],
    [{ setting: "production.approval", value: "main-or-user" }, "applied"], [{ setting: "production.approval", value: "default" }, "applied"]])
    assert.equal(await attempt(`the user sets ${JSON.stringify(input)}`, () => applyProjectChange(directory, { action: "setting", payload: input, reason: "the change matrix", by: "user", registry: filename })), expected, JSON.stringify(input))
  for (const [options, expected] of [[{ "heavy-slots": "1" }, "applied"], [{ "heavy-slots": "256" }, "applied"], [{ "heavy-slots": "default" }, "applied"],
    [{ "heavy-slots": "0" }, "refused"], [{ "heavy-slots": "257" }, "refused"], [{ "heavy-slots": "two" }, "refused"],
    [{ nice: "0" }, "applied"], [{ nice: "19" }, "applied"], [{ nice: "20" }, "refused"], [{ "wait-ms": "60000" }, "applied"], [{ "wait-ms": "999" }, "refused"],
    [{ heavy: ["npm test*", "make*"] }, "applied"], [{ heavy: ["none"] }, "applied"], [{ heavy: ["default"] }, "applied"],
    [{ heavy: ["default", "make*"] }, "refused"], [{ heavy: [" npm test"] }, "refused"], [{}, "refused"]])
    assert.equal(await attempt(`machine ${JSON.stringify(options)}`, () => updateRegistry(filename, (current) => updateMachine(current, options), { machine: true })), expected, JSON.stringify(options))
  for (const member of council) {
    for (const model of modelsByKind.agent) await attempt(`council ${member.name} -> ${model.reference}`, () => setCouncilMember(filename, directory, member.name, { model: model.reference }))
    await attempt(`council ${member.name} fork ${!member.forkContext}`, () => setCouncilMember(filename, directory, member.name, { forkContext: !member.forkContext }))
    await attempt(`council ${member.name} ${member.enabled ? "disable" : "enable"}`, () => setCouncilMember(filename, directory, member.name, { enabled: !member.enabled }))
    for (const effort of ["default", "max", "extreme"]) await attempt(`council ${member.name} effort ${effort}`, () => setCouncilMember(filename, directory, member.name, { effort }))
    await attempt(`council ${member.name} bad avatar`, () => setCouncilMember(filename, directory, member.name, { avatar: "Bad Name" }))
    assert.equal(await attempt(`council ${member.name} avatar delta`, () => setCouncilMember(filename, directory, member.name, { avatar: "delta" })), "applied")
    assert.equal(await attempt(`council ${member.name} avatar cleared`, () => setCouncilMember(filename, directory, member.name, { avatar: null })), "applied")
    // A set avatar is marked as the user's choice; a clear drops the mark with it; the mark is only ever true.
    assert.equal(await attempt(`council ${member.name} avatar sage`, () => setCouncilMember(filename, directory, member.name, { avatar: "sage" })), "applied")
    assert.deepEqual([(await loadRegistry(filename)).council.members[member.name].avatar, (await loadRegistry(filename)).council.members[member.name].avatarChosen], ["sage", true])
    assert.equal(await attempt(`council ${member.name} avatar sage then cleared`, () => setCouncilMember(filename, directory, member.name, { avatar: null }), await loadRegistry(filename)), "applied")
    const cleared = (await loadRegistry(filename)).council.members[member.name]
    assert.deepEqual(["avatar", "avatarChosen"].filter((key) => Object.hasOwn(cleared, key)), [])
    for (const value of ["yes", false, 1]) assert.equal(await attempt(`council ${member.name} avatarChosen ${value}`, () => setCouncilMember(filename, directory, member.name, { avatarChosen: value })), "refused")
    await attempt(`remove council ${member.name}`, () => removeCouncilMember(filename, directory, member.name))
  }
  for (const model of modelsByKind.agent) for (const forkContext of [false, true])
    await attempt(`council add on ${model.reference} fork ${forkContext}`, () => createCouncilMember(filename, directory, { name: "added-member", model: model.reference, description: "Added in a test", forkContext }))
  await attempt("council add named like an agent", () => createCouncilMember(filename, directory, { name: agents[0].name, model: modelsByKind.agent[0].reference, description: "Clash" }))
  for (const [spendCap, expected] of [[0.5, "applied"], [-1, "refused"], [5000, "refused"]])
    assert.equal(await attempt(`council add with spendCap ${spendCap}`, () => createCouncilMember(filename, directory, { name: "added-member", model: "ollama/muse-review-model", description: "Capped", spendCap, color: "#12ab34" })), expected)
  for (const settings of [{ postsPerMember: 5 }, { postsPerMember: 0 }, { completionCheck: false }, { dailySpendCap: 2 }, { quorum: 2 }])
    await attempt(`council settings ${JSON.stringify(settings)}`, () => setCouncilSettings(filename, directory, settings))
  assert.equal(await attempt("council settings from a stale screen", () => setCouncilSettings(filename, directory, { postsPerMember: 5 }, "{}")), "refused")
  assert.equal(await attempt("council settings from a current screen", () => setCouncilSettings(filename, directory, { postsPerMember: 5 }, JSON.stringify(base.council.settings))), "applied")
  // Main moves to another model while skeptic keeps its fork switch on. It starts cold, and the
  // manager still edits it; only moving it or turning the fork on is held to main's model.
  const away = "deepseek/flash"
  assert.equal(await attempt("main moves with a forked member", () => updateRegistry(filename, (current) => validateRegistry({ ...current, main: away }), { workspace: directory })), "applied")
  const moved = await loadRegistry(filename)
  assert.equal(moved.council.members.skeptic.forkContext, true)
  for (const [label, changes, expected] of [["disable", { enabled: false }, "applied"], ["describe", { description: "Still skeptical" }, "applied"], ["effort", { effort: "max" }, "applied"],
    ["stay on its model", { model: moved.council.members.skeptic.model }, "applied"], ["move to main", { model: away }, "applied"], ["fork off", { forkContext: false }, "applied"]])
    assert.equal(await attempt(`after main moves, skeptic ${label}`, () => setCouncilMember(filename, directory, "skeptic", changes), moved), expected, label)
  for (const model of modelsByKind.agent.filter((model) => model.reference !== away && model.reference !== moved.council.members.skeptic.model))
    assert.equal(await attempt(`after main moves, skeptic -> ${model.reference} with the fork on`, () => setCouncilMember(filename, directory, "skeptic", { model: model.reference }), moved), "refused")
  await attempt("after main moves, remove skeptic", () => removeCouncilMember(filename, directory, "skeptic"), moved)
  // A member never takes an enabled coder's slot. It may take a disabled coder's, and that coder
  // then cannot be enabled onto it.
  const coderSlot = base.specialists["coder-a"].model
  assert.equal(await attempt("council glimmer onto coder-a's slot", () => setCouncilMember(filename, directory, "glimmer", { model: coderSlot })), "refused")
  await assert.rejects(setCouncilMember(filename, directory, "glimmer", { model: coderSlot }), /Council member glimmer uses slot 1 on 192\.168\.231\.21:8080, which coder-a works in/)
  const idle = validateRegistry({ ...structuredClone(base), specialists: { ...base.specialists, "coder-a": { ...base.specialists["coder-a"], enabled: false } } })
  assert.equal(await attempt("council glimmer onto disabled coder-a's slot", () => setCouncilMember(filename, directory, "glimmer", { model: coderSlot }), idle), "applied")
  const borrowed = await loadRegistry(filename)
  assert.equal(await attempt("enable coder-a under a council member", () => setAgentEnabled(filename, directory, "coder-a", true), borrowed), "refused")
  await assert.rejects(setAgentEnabled(filename, directory, "coder-a", true), /Council member glimmer uses slot 1 on 192\.168\.231\.21:8080, which coder-a works in/)
  // A disabled member holds no slot: a reviewer comes back to the slot a member took while it
  // was off, and the member then cannot be enabled onto it.
  const reviewing = validateRegistry({ ...structuredClone(base), specialists: { ...base.specialists, "code-review": { ...base.specialists["code-review"], enabled: true } } })
  const reviewSlot = reviewing.specialists["code-review"].model
  assert.equal(await attempt("disable code-review", () => setAgentEnabled(filename, directory, "code-review", false), reviewing), "applied")
  assert.equal(await attempt("council add on code-review's free slot", () => createCouncilMember(filename, directory, { name: "slot-guest", model: reviewSlot, description: "Borrows a free slot" }), await loadRegistry(filename)), "applied")
  assert.equal(await attempt("disable slot-guest", () => setCouncilMember(filename, directory, "slot-guest", { enabled: false }), await loadRegistry(filename)), "applied")
  assert.equal(await attempt("enable code-review beside the disabled slot-guest", () => setAgentEnabled(filename, directory, "code-review", true), await loadRegistry(filename)), "applied")
  const returned = await loadRegistry(filename)
  assert.equal(returned.specialists["code-review"].model, reviewSlot, "the reviewer is back on its own slot")
  assert.equal(await attempt("enable slot-guest onto code-review's slot", () => setCouncilMember(filename, directory, "slot-guest", { enabled: true }), returned), "refused")
  await assert.rejects(setCouncilMember(filename, directory, "slot-guest", { enabled: true }), /Council member slot-guest uses slot 1 on 192\.168\.231\.21:8090, which code-review works in/)
  assert.deepEqual(await loadRegistry(filename), returned)
  // A slot free in A's view but where B's own coder works stays B's: the member is refused, naming B.
  const coderInB = withProjectB(reviewing, projects.b, "deepseek/code-review-slot-1")
  assert.equal(await attempt("council add on a slot B's coder works in", () => createCouncilMember(filename, directory, { name: "slot-guest", model: reviewSlot, description: "Borrows a free slot" }),
    validateRegistry({ ...coderInB, specialists: { ...coderInB.specialists, "code-review": { ...coderInB.specialists["code-review"], enabled: false } } })), "refused")
  await assert.rejects(createCouncilMember(filename, directory, { name: "slot-guest", model: reviewSlot, description: "Borrows a free slot" }), new RegExp(`^Error: ${projects.b} chose deepseek/code-review-slot-1 as coder-a's model, which this change would leave unusable there`))
  assert.ok(outcomes.applied > 20 && outcomes.refused > 0, JSON.stringify(outcomes))
})

// The changes only the command line makes: agent add (by --model, --url and --path), agent update --url,
// agent select, activate and deactivate, model offer|withdraw, effort set, model vision, compaction set,
// context --save, discover --select-main and catalog import. activate, deactivate, context and discover
// run through nurelcode itself, as their changes live in src/cli.js; lan's llama.cpp server answers on
// loopback for the last two.
test("every command-line-only change either is refused with a reason or leaves a registry that launches there, alone and in another project", { timeout: 360000 }, async (t) => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-cli-changes-")))
  removeLast(t, directory)
  const filename = path.join(directory, "workflow.json")
  const projects = { a: directory, b: path.join(directory, "b") }
  await mkdir(projects.b)
  const server = createServer((request, response) => {
    response.setHeader("content-type", "application/json")
    response.end(JSON.stringify(request.url.endsWith("/models") ? { data: [{ id: "/weights/GLM-5.3-Flash.gguf", owned_by: "llamacpp" }] }
      : request.url.includes("slots") ? [0, 1, 2].map((id) => ({ id, n_ctx: 262144 })) : {}))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const local = workstation()
  local.providers.lan.baseURL = `http://127.0.0.1:${server.address().port}/v1`
  const base = withProjectB(validateRegistry(local), projects.b)
  await saveRegistry(filename, base)
  await launches(filename)
  const entry = fileURLToPath(new URL("../src/entry.js", import.meta.url))
  const cli = (...args) => promisify(execFile)(process.execPath, [entry, "--registry", filename, "--workspace", directory, ...args], { cwd: directory, timeout: 60000, env: { ...process.env, NURELCODE_KEY_STORE: "file" } })
  const project = { workspace: directory }
  // OpenRouter's catalogue as it served it, for catalog import and agents added there by their id.
  const catalogue = JSON.parse(await readFile(new URL("./fixtures/openrouter-models.json", import.meta.url), "utf8"))
  const listing = async () => Response.json(catalogue)
  const outcomes = { applied: 0, refused: 0 }
  const attempt = async (label, change, start = base) => {
    await saveRegistry(filename, start)
    const before = { text: await readFile(filename, "utf8"), a: await loadRegistry(filename, projects.a), b: await projectChoices(filename, projects.b), shared: JSON.stringify(defaults(start)) }
    const result = await change().then(() => "applied", (error) => {
      assert.ok(error instanceof Error && error.message.length > 10, `${label}: refused with a reason`)
      return "refused"
    })
    outcomes[result]++
    if (result === "refused") assert.equal(await readFile(filename, "utf8"), before.text, `${label}: refusal changed nothing`)
    await everyProjectLaunches(filename, projects, before, label)
    showsAtOnce(before.a, await loadRegistry(filename, projects.a), label)
    return result
  }
  const references = Object.entries(base.providers).flatMap(([id, provider]) => Object.keys(provider.models).map((alias) => `${id}/${alias}`))
  // agent add: on each model, of each kind; at a new server; from a definition file, a bad one too.
  for (const reference of references) for (const kind of ["agent", "vision", "text"])
    await attempt(`agent add ${kind} on ${reference}`, () => updateRegistry(filename, (current) => addAgent(current, "added", { model: reference, kind, description: "Added in a test" }), project))
  assert.equal(await attempt("agent add an existing name", () => updateRegistry(filename, (current) => addAgent(current, "code-review", { model: "ollama/muse-review-model" }), project)), "refused")
  for (const [label, options, expected] of [["--url", { url: "http://127.0.0.1:9/v1", model: "remote-model" }, "applied"], ["--url ollama", { url: "http://127.0.0.1:9", "provider-kind": "ollama", model: "remote:latest", reasoning: true }, "applied"],
    ["--url openrouter", { url: "https://openrouter.ai", "provider-kind": "openrouter", model: "qwen/qwen4-35b-a3b" }, "applied"],
    ["--url openrouter, a model it does not list", { url: "https://openrouter.ai", "provider-kind": "openrouter", model: "vendor/unlisted" }, "applied"], ["--url without --model", { url: "http://127.0.0.1:9/v1" }, "refused"],
    ["--url at a provider name taken", { url: "http://127.0.0.1:9/v1", model: "remote-model", provider: "lan" }, "refused"], ["--url vision", { url: "http://127.0.0.1:9/v1", model: "eyes", kind: "vision" }, "applied"]])
    assert.equal(await attempt(`agent add ${label}`, () => updateRegistry(filename, (current) => addAgent(current, "remote", options, listing), project)), expected, label)
  await writeFile(path.join(directory, "definition.json"), JSON.stringify({ kind: "agent", model: "ollama/muse-review-model", description: "From a file", prompt: "Review." }))
  await writeFile(path.join(directory, "list.json"), "[]")
  assert.equal(await attempt("agent add --path", () => updateRegistry(filename, async (current) => addAgent(current, "from-file", { path: path.join(directory, "definition.json") }), project)), "applied")
  assert.equal(await attempt("agent add --path to a list", () => updateRegistry(filename, async (current) => addAgent(current, "from-file", { path: path.join(directory, "list.json") }), project)), "refused")
  // agent update --url: each agent moved to a new server.
  for (const name of Object.keys(base.specialists)) for (const options of [{ url: "http://127.0.0.1:9/v1", model: "moved-model" }, { url: "http://127.0.0.1:9", "provider-kind": "ollama", model: "moved:latest", reasoning: true },
    { url: "https://openrouter.ai", "provider-kind": "openrouter", model: "mistralai/mistral-medium-3-5" }])
    await attempt(`agent update ${name} --url ${options.url}`, () => updateRegistry(filename, (current) => updateAgent(current, name, options, listing), project))
  // agent select: nurel, every agent (a coder or a helper is refused) and a name that is no agent.
  for (const name of ["nurel", ...Object.keys(base.specialists), "constructor"])
    await attempt(`agent select ${name}`, () => updateRegistry(filename, (current) => selectAgent(current, name), project))
  assert.equal(await attempt("agent select a coder", () => updateRegistry(filename, (current) => selectAgent(current, "coder-a"), project)), "refused")
  // activate and deactivate, on the agent's own model and onto others.
  for (const name of [...Object.keys(base.specialists), "constructor"]) {
    await attempt(`deactivate ${name}`, () => cli("deactivate", name))
    await attempt(`activate ${name}`, () => cli("activate", name))
    for (const reference of ["lan/glm", "ollama/muse-review-model", "deepseek/flash", "ollama/qwen-vision"]) await attempt(`activate ${name} --model ${reference}`, () => cli("activate", name, "--model", reference))
  }
  assert.equal(await attempt("deactivate --model", () => cli("deactivate", "code-review", "--model", "lan/glm")), "refused")
  // model offer and withdraw, effort set and reset, and model vision on and off, on every model.
  for (const reference of references) {
    for (const offered of [true, false]) await attempt(`model ${offered ? "offer" : "withdraw"} ${reference}`, () => updateRegistry(filename, (current) => offerModel(current, reference, offered), { machine: true }))
    for (const enabled of [true, false]) await attempt(`model vision ${reference} ${enabled}`, () => updateRegistry(filename, (current) => setVision(current, reference, enabled), { machine: true }))
  }
  for (const target of ["main", ...Object.keys(base.specialists)]) for (const level of ["high", "default", "extreme"])
    await attempt(`effort set ${target} ${level}`, () => updateEffort(filename, project, target, level))
  for (const [values, expected] of [[{ auto: "off" }, "applied"], [{ auto: "on", reserve: "4096" }, "applied"], [{ reserve: "default" }, "applied"], [{ auto: "maybe" }, "refused"], [{ reserve: "-1" }, "refused"], [{}, "refused"]])
    assert.equal(await attempt(`compaction set ${JSON.stringify(values)}`, () => updateRegistry(filename, (current) => updateCompaction(current, values), { machine: true })), expected, JSON.stringify(values))
  // The limits read from lan's server saved, and main's upstream id from its one advertised model.
  assert.equal(await attempt("context lan --save", () => cli("context", "lan", "--save")), "applied")
  assert.equal((await loadRegistry(filename)).providers.lan.models.glm.context, 262144, "the allocation read was saved")
  assert.equal(await attempt("discover lan --select-main", () => cli("discover", "lan", "--select-main")), "applied")
  assert.equal(await attempt("discover --select-main on a provider that is not there", () => cli("discover", "nowhere", "--select-main")), "refused")
  // catalog import of every model OpenRouter's catalogue lists, offered where it calls tools, then again under a taken alias.
  for (const [index, model] of catalogue.data.entries()) for (const offer of [false, true])
    await attempt(`catalog import ${model.id}${offer ? " --offer" : ""}`, () => catalogCommand(filename, "openrouter", model.id, { alias: `imported-${index}`, ...offer ? { offer } : {} }, { OPENROUTER_API_KEY: "test" }, listing))
  const imported = await loadRegistry(filename)
  assert.equal(await attempt("catalog import under a taken alias", () => catalogCommand(filename, "openrouter", catalogue.data[0].id, { alias: "imported-5" }, { OPENROUTER_API_KEY: "test" }, listing), imported), "refused")
  // Main always calls tools: a registry with main on a model that cannot is refused, never saved.
  assert.equal(await attempt("main onto a model without tool calling", () => updateRegistry(filename, (current) => ({ ...current, main: "ollama/qwen-vision" }), { machine: true })), "refused")
  assert.throws(() => validateRegistry({ ...structuredClone(base), main: "ollama/qwen-vision" }), /^Error: Main's model ollama\/qwen-vision must support chat and tool calling \(tools: true\)/)
  assert.ok(outcomes.applied > 40 && outcomes.refused > 10, JSON.stringify(outcomes))
})

test("every model sync either is refused with a reason or leaves a registry that launches", { timeout: 120000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-model-sync-changes-"))
  removeLast(t, directory)
  const filename = path.join(directory, "workflow.json")
  const base = workstation()
  // With a fixed compaction reserve, a server reporting a context below it cannot be followed.
  const reserved = validateRegistry({ ...structuredClone(base), compaction: { ...base.compaction, reserved: 20000 } })
  const successor = (id) => id.replace(/(\.gguf)?(:[^/:]*)?$/, (_, gguf, tag) => `-2${tag ?? ""}`)
  // One alias per upstream model: slot aliases sharing it are followed together.
  const targets = [...new Map(Object.entries(base.providers).filter(([, provider]) => provider.kind !== "openrouter").flatMap(([providerID, provider]) =>
    Object.entries(provider.models).filter(([, model]) => model.id).map(([alias, model]) => [`${providerID}/${model.id}`, { providerID, alias, model }]))).values()]
  const outcomes = { applied: 0, refused: 0, unchanged: 0 }
  for (const target of targets) {
    // What runs under the alias as its server reports it (src/model-identity.js): an Ollama digest, else a weights root.
    const ollama = base.providers[target.providerID].kind === "ollama"
    const runs = (letter, id = target.model.id) => ({ id, ...ollama ? { digest: letter.repeat(64) } : { root: `/models/weights-${letter}` } })
    const identified = structuredClone(base)
    identified.providers[target.providerID].models[target.alias].served = { identity: ollama ? `digest:${"a".repeat(16)}` : "/models/weights-a" }
    for (const [label, models, start, followed] of [
    ["one other model", [{ id: "swapped-model", max_model_len: 131072 }], base],
    ["a successor among several", [{ id: successor(target.model.id) }, { id: "unrelated-model" }], base],
    ["several candidates", [{ id: "first-model" }, { id: "second-model" }], base],
    ["a smaller context", [{ id: target.model.id, max_model_len: 65536 }], base],
    ["a context below the reserve", [{ id: target.model.id, max_model_len: 4096 }], reserved],
    ["a swap below the reserve", [{ id: "swapped-model", max_model_len: 4096 }], reserved],
    ["an unreachable server", undefined, base],
    ["a first record of what runs", [runs("a")], base],
    ["another model under the same id", [runs("b")], identified, "replaced"],
    ["the same model under another id", [runs("a", "renamed-model")], identified, "renamed"],
  ]) {
    await saveRegistry(filename, start)
    // Every other server serves exactly what the registry names.
    const transport = async (url) => {
      const [providerID, provider] = Object.entries(start.providers).find(([, provider]) => url === (provider.kind === "ollama"
        ? `${provider.baseURL.replace(/\/v1\/?$/, "")}/api/tags` : `${provider.baseURL.replace(/\/$/, "")}/models`))
      if (providerID === target.providerID && !models) throw new TypeError("fetch failed")
      const listed = providerID === target.providerID ? models : Object.values(provider.models).filter((model) => model.id).map((model) => ({ id: model.id }))
      return Response.json(provider.kind === "ollama" ? { models: listed.map((model) => ({ name: model.id, ...model.digest ? { digest: model.digest } : {} })) } : { data: listed })
    }
    const name = `${target.providerID}/${target.alias} ${label}`
    const result = await syncModels({ filename, env: { OPENROUTER_API_KEY: "test" }, fetch: transport })
    const saved = await loadRegistry(filename)
    for (const item of result.refused) {
      assert.ok(item.reason.length > 10, `${name}: refused with a reason`)
      assert.deepEqual(saved.providers[item.provider].models[item.alias], start.providers[item.provider].models[item.alias], `${name}: a refusal changes nothing`)
    }
    for (const update of result.updates) {
      assert.equal(saved.providers[update.provider].models[update.alias].id, update.to, name)
      // Strengths stay with a successor and leave with an unrelated model.
      assert.deepEqual(saved.providers[update.provider].models[update.alias].strengths, update.strengthsDropped ? undefined : start.providers[update.provider].models[update.alias].strengths, name)
    }
    if (followed) assert.ok([...result.updates, ...result.refused].some((update) => update.provider === target.providerID && update.alias === target.alias && update[followed]), `${name}: ${followed} is followed or refused with a reason`)
    outcomes[result.updates.length ? "applied" : result.refused.length ? "refused" : "unchanged"]++
    await launches(filename).catch((error) => assert.fail(`${name} left a registry that cannot launch: ${error.message}`))
  }
  }
  assert.ok(outcomes.applied > 5 && outcomes.refused > 0 && outcomes.unchanged > 5, JSON.stringify(outcomes))
})

test("the user's thinker: a chat agent on the main model launches, and as a team reviewer it is moved or refused", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-thinker-"))
  removeLast(t, directory)
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, workstation())
  const added = await createAgent(filename, directory, { name: "thinker", model: "lan/glm", description: "thinking support agent", role: "primary" })
  assert.equal(added.specialists.thinker.model, "lan/glm", "a chat agent shares the main lane")
  // A project skill folder, so the skill tool is offered whatever this machine's home folder holds.
  await mkdir(path.join(directory, ".opencode", "skills"), { recursive: true })
  const config = buildConfig(added, filename, directory)
  assert.equal(config.agent.thinker.mode, "primary")
  assert.deepEqual(config.agent.thinker.permission, { skill: { "*": "allow", [RUNTIME_SKILL]: "deny" }, bash: config.agent.nurel.permission.bash, task: config.agent.nurel.permission.task },
    "a chat agent keeps the runtime's usual tools, its built-in skill left out, and asks before sudo, system-wide installs and git init as main does, and hands work only where main may")
  assert.equal(config.agent["muse-review"].mode, "subagent", "in a coding team a reviewer is not offered for switching")
  assert.equal(config.agent.nurel.permission.task.thinker, undefined, "the coordinator does not delegate to a chat agent")
  const team = config.plugin.find((item) => Array.isArray(item) && String(item[0]).endsWith("team-plugin.js"))[1]
  assert.deepEqual(team.chatAgents, ["thinker"], "a session started with the chat agent is registered as the coordinator's")
  for (const name of ["roster-plugin.js", "mail-plugin.js", "pause-plugin.js"])
    assert.deepEqual(config.plugin.find((item) => Array.isArray(item) && String(item[0]).endsWith(name))[1].chatAgents, ["thinker"], `${name} admits the chat agent like nurel`)
  assert.equal(team.lanes.filter((lane) => lane.coordinator).length, 1, "on the main model it adds no extra lane")
  await assert.rejects(setAgentRole(filename, directory, "thinker", "reviewer"), /All 3 slots on 192\.168\.231\.21:8080 are taken \(slot 0: main session, slot 1: coder-a, slot 2: coder-b\)/,
    "a team reviewer needs its own slot, and the full server is named")
  await setAgentEnabled(filename, directory, "coder-b", false)
  const moved = await setAgentRole(filename, directory, "thinker", "reviewer")
  assert.equal(moved.specialists.thinker.model, "lan/coder-b-slot-2", "with coder-b off, the reviewer takes its free slot (reusing the alias pinned there)")
  await launches(filename)
})

test("a registry saved before this check, with a reviewer on the main lane, still launches without it", async () => {
  const registry = workstation()
  registry.specialists.thinker = { kind: "agent", enabled: true, model: "lan/glm", description: "thinking support agent", steps: 32 }
  assert.match(slotConflicts(registry)[0], /Reviewer thinker would share main slot 0/)
  const config = buildConfig(registry, "/tmp/r.json", "/tmp")
  const actors = config.plugin.find((item) => Array.isArray(item) && String(item[0]).endsWith("team-actors-plugin.js"))[1]
  assert.deepEqual(Object.keys(actors.reviewers), ["muse-review"], "the misplaced reviewer is left out instead of failing the launch")
  // Left out of the team, it does not hold a lane either: a chat agent on another alias of the
  // main slot stays switchable.
  registry.providers.lan.models["glm-chat"] = { ...registry.providers.lan.models.glm, offered: undefined }
  registry.specialists.chat = { kind: "agent", role: "primary", enabled: true, model: "lan/glm-chat", description: "chat", steps: 32 }
  const lanes = buildConfig(validateRegistry(registry), "/tmp/r.json", "/tmp").plugin.find((item) => Array.isArray(item) && String(item[0]).endsWith("team-plugin.js"))[1].lanes
  assert.ok(lanes.some((lane) => lane.coordinator && lane.reference === "lan/glm-chat"), JSON.stringify(lanes.map((lane) => lane.reference)))
})

test("agents get an icon and color: role defaults, live edits, validation and cleanup on removal", async (t) => {
  const { agentLook, AGENT_ICONS } = await import("../src/appearance.js")
  const { updateAgent, removeAgent } = await import("../src/agents.js")
  assert.deepEqual(agentLook({}, { id: "nurel" }), { icon: "●", color: "primary" })
  assert.deepEqual(agentLook({}, { id: "coder-a", kind: "agent", role: "coder" }), { icon: "⚒", color: "warning" })
  assert.deepEqual(agentLook({}, { id: "muse-review", kind: "agent" }), { icon: "◎", color: "info" })
  assert.deepEqual(agentLook({ "coder-a": { color: "#ff8800" } }, { id: "coder-a", kind: "agent", role: "coder" }), { icon: "⚒", color: "#ff8800" })
  assert.ok(AGENT_ICONS.every((icon) => [...icon].length === 1), "single code point glyphs")
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-looks-"))
  removeLast(t, directory)
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, workstation())
  const main = await setAgentLook(filename, directory, "nurel", { icon: "★", color: "accent" })
  assert.deepEqual(main.appearance.nurel, { icon: "★", color: "accent" })
  const coder = await setAgentLook(filename, directory, "coder-a", { icon: "✎", color: "#12ab34" })
  assert.deepEqual(coder.appearance["coder-a"], { icon: "✎", color: "#12ab34" })
  for (const look of [{ icon: "" }, { icon: "abc" }, { icon: "\u0007" }, { color: "pink" }, { color: "#12345" }])
    await assert.rejects(setAgentLook(filename, directory, "coder-a", look), /appearance\.coder-a\.(icon|color)/, JSON.stringify(look))
  await assert.rejects(setAgentLook(filename, directory, "ghost", { icon: "★" }), /Unknown agent: ghost/)
  assert.deepEqual((await setAgentLook(filename, directory, "coder-a", { avatar: "bot" })).appearance["coder-a"], { icon: "✎", color: "#12ab34", avatar: "bot" }, "avatar merges beside icon and color")
  assert.equal((await setAgentLook(filename, directory, "nurel", { avatar: "critter" })).appearance.nurel.avatar, "critter")
  for (const avatar of ["Bad Name", "", "9lives", 3, "a".repeat(33)])
    await assert.rejects(setAgentLook(filename, directory, "coder-a", { avatar }), /appearance\.coder-a\.avatar/, String(avatar))
  await assert.rejects(setAgentLook(filename, directory, "coder-a", { shape: "x" }), /icon, color and avatar/)
  // A role's avatar dresses every agent of that role without one of its own, and nothing else.
  const dressed = await setAgentLook(filename, directory, "@coder", { avatar: "brassbot" })
  assert.deepEqual(dressed.appearance["@coder"], { avatar: "brassbot" })
  assert.deepEqual(agentLook(dressed.appearance, { id: "coder-b", kind: "agent", role: "coder" }), { icon: "⚒", color: "warning", avatar: "brassbot" })
  assert.equal(agentLook(dressed.appearance, { id: "coder-a", kind: "agent", role: "coder" }).avatar, "bot", "its own avatar wins")
  assert.equal(agentLook(dressed.appearance, { id: "muse-review", kind: "agent" }).avatar, undefined)
  assert.equal(agentLook(dressed.appearance, { id: "nurel", main: true }).avatar, "critter")
  await assert.rejects(setAgentLook(filename, directory, "@coder", { icon: "★" }), /appearance\.@coder takes only an avatar/)
  await assert.rejects(setAgentLook(filename, directory, "@main", { avatar: "eye" }), /Unknown agent: @main/)
  // Choosing the default again clears the avatar instead of saving an empty one.
  assert.deepEqual((await setAgentLook(filename, directory, "coder-a", { avatar: undefined })).appearance["coder-a"], { icon: "✎", color: "#12ab34" })
  assert.deepEqual((await setAgentLook(filename, directory, "@coder", { avatar: undefined })).appearance["@coder"], {})
  assert.equal((await updateAgent(coder, "coder-b", { avatar: "glyph" })).appearance["coder-b"].avatar, "glyph", "agent update --avatar alone is a valid change")
  assert.deepEqual((await updateAgent(coder, "coder-b", { icon: "▲", color: "success" })).appearance["coder-b"], { icon: "▲", color: "success" })
  assert.equal(removeAgent(coder, "coder-a").appearance["coder-a"], undefined, "removing an agent drops its look")
  await launches(filename)
})

test("appearance accepts an avatar pack or file name and refuses anything else", () => {
  const withLook = (look) => ({ ...structuredClone(example), appearance: { nurel: look } })
  assert.equal(validateRegistry(withLook({ avatar: "bot" })).appearance.nurel.avatar, "bot")
  assert.equal(validateRegistry(withLook({ icon: "★", color: "accent", avatar: "my-face-2" })).appearance.nurel.avatar, "my-face-2")
  assert.throws(() => validateRegistry(withLook({ avatar: "Bad Name" })), /appearance\.nurel\.avatar/)
  assert.throws(() => validateRegistry(withLook({ shape: "x" })), /icon, color and avatar/)
})

test("moving an agent to another server keeps its icon, color and avatar", async () => {
  const registry = structuredClone(example)
  const name = Object.keys(registry.specialists).find((id) => registry.specialists[id].kind === "agent")
  registry.appearance = { ...registry.appearance, [name]: { icon: "★", color: "accent" } }
  const moved = await updateAgent(registry, name, { url: "http://127.0.0.1:9/v1", model: "m", avatar: "orb" })
  assert.deepEqual(moved.appearance[name], { icon: "★", color: "accent", avatar: "orb" })
  assert.doesNotThrow(() => validateRegistry(moved))
})

test("without a main model, adding servers and changing agents either is refused with a reason or leaves a registry that starts", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-no-main-changes-"))
  removeLast(t, directory)
  const filename = path.join(directory, "workflow.json")
  // A new setup that added a server for agents and no main model yet.
  const agentsServer = { kind: "openai-compatible", baseURL: "http://gpu-box.example:8000/v1", timeoutMs: 1800000 }
  const mainServer = { kind: "ollama", baseURL: "http://127.0.0.1:11434/v1", timeoutMs: 1800000 }
  const base = addEndpoint(await newRegistry(), { provider: agentsServer, models: [{ id: "reviewer-14b" }, { id: "coder-32b", context: 131072 }] }).registry
  assert.deepEqual([base.main, Object.keys(base.providers)], [null, ["gpu-box"]])
  // Without a main model a launch opens the UI that adds one; with one, the full launch config builds.
  const starts = async () => {
    const registry = await loadRegistry(filename)
    assert.deepEqual(slotConflicts(registry), [], "a saved layout has no slot conflicts")
    if (needsMain(registry)) return assert.equal(onboardingConfig().default_agent, "nurel")
    buildConfig(registry, filename, directory, {})
  }
  const outcomes = { applied: 0, refused: 0 }
  const attempt = async (label, change, start = base) => {
    await saveRegistry(filename, start)
    const result = await change().then(() => "applied", (error) => {
      assert.ok(error instanceof Error && error.message.length > 10, `${label}: refused with a reason`)
      return "refused"
    })
    outcomes[result]++
    if (result === "refused") assert.deepEqual(await loadRegistry(filename), start, `${label}: refusal changed nothing`)
    await starts().catch((error) => assert.fail(`${label} left a registry that cannot start: ${error.message}`))
    return result
  }
  const added = (fields) => () => updateRegistry(filename, (current) => addEndpoint(current, fields).registry, { workspace: directory })
  assert.equal(await attempt("add the main server", added({ provider: mainServer, models: [{ id: "qwen3:32b" }], main: "qwen3:32b" })), "applied")
  assert.equal((await loadRegistry(filename)).main, "ollama/qwen3-32b")
  assert.equal(await attempt("add a server for agents only", added({ provider: mainServer, models: [{ id: "qwen3:32b" }] })), "applied")
  assert.equal(await attempt("main on a model the server does not list", added({ provider: mainServer, models: [{ id: "qwen3:32b" }], main: "missing" })), "refused")
  assert.equal(await attempt("a new server under a name in use", added({ name: "gpu-box", provider: mainServer, models: [{ id: "qwen3:32b" }] })), "refused")
  assert.equal(await attempt("a server set up already, under another name", added({ name: "renamed", provider: agentsServer, models: [{ id: "reviewer-14b" }] })), "refused")
  assert.equal(await attempt("the same server again", added({ provider: agentsServer, models: [{ id: "reviewer-14b" }, { id: "new-model" }] })), "applied")
  assert.equal(await attempt("an agents model as main", () => updateRegistry(filename, (current) => selectModel(current, "gpu-box/coder-32b"), { workspace: directory })), "applied")
  const { agents, modelsByKind } = await agentAdmin(filename, directory)
  for (const agent of agents) {
    for (const model of modelsByKind[agent.kind === "agent" ? "agent" : agent.kind]) await attempt(`${agent.name} -> ${model.reference}`, () => setAgentModel(filename, directory, agent.name, model.reference))
    await attempt(`${agent.name} ${agent.enabled ? "disable" : "enable"}`, () => setAgentEnabled(filename, directory, agent.name, !agent.enabled))
    await attempt(`remove ${agent.name}`, () => removeAgentNamed(filename, directory, agent.name))
  }
  for (const model of modelsByKind.agent) for (const role of ["primary", "reviewer", "coder"])
    await attempt(`add ${role} on ${model.reference}`, () => createAgent(filename, directory, { name: "added", model: model.reference, description: "Added before a main model", role }))
  // Main's edit in the manager chooses the first main model, as the CLI's model select does.
  for (const model of modelsByKind.agent) assert.equal(await attempt(`main from the manager -> ${model.reference}`, () => setMainModel(filename, directory, model.reference, null)), "applied")
  assert.ok(outcomes.applied > 5 && outcomes.refused > 2, JSON.stringify(outcomes))
})

// A nurel gateway (src/nurel-connect.js) from the connect kit's sample document.
const gatewayDoc = JSON.parse(await readFile(new URL("./fixtures/nurel-gateway/connect.json", import.meta.url), "utf8"))
const gatewayProvider = { kind: "nurel", baseURL: "http://192.168.231.21:8088/v1", apiKeyEnv: "NUREL_CONNECT_KEY", timeoutMs: 1800000, gateway: { id: "nurel-system", name: "nurel (system)" } }

// About a thousand changes, each saved, applied under the registry's lock, read back and built: some
// ten seconds of this process's CPU, nothing remote, and the lock bounds each of its own waits. Its
// time on the clock is that work times the machine's load (over three minutes in a loaded batch), so
// the test has no clock limit of its own: one only failed the matrix for the load it ran under.
test("with a nurel gateway, every manager, connect and model sync change is refused with a reason or leaves a registry that launches", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-gateway-changes-"))
  removeLast(t, directory)
  const filename = path.join(directory, "workflow.json")
  const env = { OPENROUTER_API_KEY: "test", NUREL_CONNECT_KEY: "placeholder" }
  // Two layouts: the gateway as main with coders and a reviewer on its roles beside the user's
  // three-slot llama.cpp server; and that server as main with the gateway for agents only.
  const onGateway = async () => {
    const data = workstation()
    data.specialists["coder-a"].enabled = false
    data.specialists["coder-b"].enabled = false
    const added = addEndpoint(data, { provider: gatewayProvider, doc: gatewayDoc, main: "@main" })
    return (await withTeam(added.registry, added.provider, { coders: 2, reviewers: 1 })).registry
  }
  const beside = addEndpoint(workstation(), { provider: gatewayProvider, doc: gatewayDoc }).registry
  const launchesWith = async () => {
    const registry = await loadRegistry(filename)
    assert.deepEqual(slotConflicts(registry), [], "a saved layout has no slot conflicts")
    buildConfig(registry, filename, directory, env)
  }
  const outcomes = { applied: 0, refused: 0 }
  const attempt = async (label, change, start) => {
    await saveRegistry(filename, start)
    const result = await change().then(() => "applied", (error) => {
      assert.ok(error instanceof Error && error.message.length > 10, `${label}: refused with a reason`)
      return "refused"
    })
    outcomes[result]++
    if (result === "refused") assert.deepEqual(await loadRegistry(filename), start, `${label}: refusal changed nothing`)
    await launchesWith().catch((error) => assert.fail(`${label} left a registry that cannot launch: ${error.message}`))
    return result
  }
  // Every other server lists exactly what the registry names, so only the gateway's document changes.
  const serving = (base, doc) => async (url) => {
    if (new URL(url).pathname === "/nurel/v1/connect") return Response.json(doc)
    const provider = Object.values(base.providers).find((item) => url === (item.kind === "ollama" ? `${item.baseURL.replace(/\/v1\/?$/, "")}/api/tags` : `${item.baseURL}/models`))
    const listed = Object.values(provider?.models ?? {}).filter((model) => model.id).map((model) => ({ id: model.id }))
    return Response.json(provider?.kind === "ollama" ? { models: listed.map((model) => ({ name: model.id })) } : { data: listed })
  }
  for (const [layout, base] of [["gateway main", await onGateway()], ["gateway beside", beside]]) {
    await saveRegistry(filename, base)
    await launchesWith()
    const { agents, modelsByKind } = await agentAdmin(filename, directory)
    const gatewayModels = modelsByKind.agent.filter((model) => model.reference.startsWith("nurel/"))
    assert.ok(gatewayModels.length >= 15, `${layout}: the gateway's roles and models are choices for agents`)
    for (const agent of agents) {
      for (const model of modelsByKind[agent.kind === "agent" ? "agent" : agent.kind]) await attempt(`${layout}: ${agent.name} -> ${model.reference}`, () => setAgentModel(filename, directory, agent.name, model.reference), base)
      if (agent.kind === "agent") for (const role of ["primary", "reviewer", "coder"]) await attempt(`${layout}: ${agent.name} role ${role}`, () => setAgentRole(filename, directory, agent.name, role), base)
      await attempt(`${layout}: ${agent.name} ${agent.enabled ? "disable" : "enable"}`, () => setAgentEnabled(filename, directory, agent.name, !agent.enabled), base)
      await attempt(`${layout}: remove ${agent.name}`, () => removeAgentNamed(filename, directory, agent.name), base)
    }
    for (const model of gatewayModels) for (const role of ["primary", "reviewer", "coder"])
      await attempt(`${layout}: add ${role} on ${model.reference}`, () => createAgent(filename, directory, { name: "added", model: model.reference, description: "Added on the gateway", role }), base)
    for (const model of modelsByKind.text.filter((item) => item.reference.startsWith("nurel/")))
      await attempt(`${layout}: add text helper on ${model.reference}`, () => createAgent(filename, directory, { name: "added", model: model.reference, description: "Added on the gateway", role: "text" }), base)
    for (const model of gatewayModels) await attempt(`${layout}: main -> ${model.reference}`, () => setMainModel(filename, directory, model.reference, base.main), base)
    for (const model of gatewayModels.slice(0, 4)) await attempt(`${layout}: council on ${model.reference}`, () => createCouncilMember(filename, directory, { name: "gateway-member", model: model.reference, description: "On the gateway" }), base)
    // Connect again with every answer of the team step, as connect and setup apply them (the gateway
    // as main, the counts, then the council on what the team leaves), on this layout with its council
    // and without one: refused with a reason (a count out of range) or exactly the counts asked for.
    const roles = Object.fromEntries(connectModels(gatewayDoc).filter((entry) => entry.model.gateway.role).map((entry) => [entry.model.gateway.role, entry.model]))
    const teamStep = (values) => async (current) => {
      const connected = addEndpoint(current, { provider: gatewayProvider, doc: gatewayDoc, main: "@main" })
      const staffed = (await withTeam(connected.registry, connected.provider, await chooseTeam({ registry: current, roles, values }))).registry
      const seats = await chooseCouncil({ registry: staffed, picks: staffed.council === undefined ? await proposeCouncil(staffed, env, async () => { throw new TypeError("no server answers") }) : [], values, write: () => {} })
      return seats ? withProposedCouncil(staffed, seats) : staffed
    }
    const count = (registry, role) => Object.values(registry.specialists).filter((item) => item.kind === "agent" && (item.role ?? "reviewer") === role && item.enabled).length
    const bare = structuredClone(base)
    delete bare.council
    for (const [start, councils] of [[base, [undefined, "1"]], [bare, [undefined, "0", "1", "3", "4"]]])
      for (const coders of [undefined, "0", "1", "3", "17"]) for (const reviewers of [undefined, "0", "1", "2", true]) for (const council of councils) {
        const values = { coders, ...reviewers === true ? { reviewer: true } : { reviewers }, council }
        const label = `${layout}${start.council ? "" : " without a council"}: team step ${JSON.stringify(values)}`
        if (await attempt(label, () => updateRegistry(filename, teamStep(values), { workspace: directory }), start) === "refused") continue
        const saved = await loadRegistry(filename)
        assert.deepEqual([count(saved, "coder"), count(saved, "reviewer")], [coders === undefined ? count(start, "coder") : Number(coders), reviewers === undefined ? count(start, "reviewer") : Number(reviewers)], label)
        assert.equal(Object.keys(saved.council.members).length, start.council ? Object.keys(start.council.members).length : Number(council ?? 3), label)
      }
    // The gateway answering at another address (its host on another network) moves there with
    // everything on it and the team's settings for it, also out of the split an earlier connect at
    // the new address left (a second provider there); with the team step as connect applies it.
    const elsewhere = { ...gatewayProvider, baseURL: "http://10.237.16.112:8088/v1" }
    const split = structuredClone(base)
    split.providers["nurel-1"] = { ...structuredClone(base.providers.nurel), baseURL: elsewhere.baseURL }
    const tuned = updateTeam(validateRegistry(split), { concurrency: ["http://192.168.231.21:8088=4", "http://10.237.16.112:8088=8"], reconcile: ["http://192.168.231.21:8088=trust-disconnect"] })
    const moveStep = (values) => async (current) => {
      const connected = addEndpoint(current, { provider: elsewhere, doc: gatewayDoc, main: "@main" })
      return (await withTeam(connected.registry, connected.provider, await chooseTeam({ registry: current, roles, values }))).registry
    }
    for (const [label, start] of [["moved", base], ["moved with team settings", updateTeam(base, { concurrency: ["http://192.168.231.21:8088=4"] })], ["split", validateRegistry(split)], ["split with team settings", tuned]])
      for (const values of [{}, { coders: "3", reviewers: "1" }, { coders: "17" }]) {
        // Only a count out of range is refused.
        if (await attempt(`${layout}: gateway ${label} ${JSON.stringify(values)}`, () => updateRegistry(filename, moveStep(values), { workspace: directory }), start) === "refused" && values.coders === "17") continue
        const saved = await loadRegistry(filename)
        assert.ok(Object.values(saved.providers).every((provider) => !provider.baseURL.startsWith("http://192.168.231.21:8088")), `${layout}: gateway ${label}: nothing is left at the old address`)
        assert.deepEqual(Object.keys(saved.providers).filter((id) => saved.providers[id].kind === "nurel"), Object.keys(start.providers).filter((id) => start.providers[id].kind === "nurel"), `${layout}: gateway ${label}: no provider added`)
        if (start.team?.concurrency) assert.deepEqual(saved.team.concurrency, { "http://10.237.16.112:8088": start === tuned ? 8 : 4 }, `${layout}: gateway ${label}: the team's settings follow`)
      }
    // Slot pinning stays refused on the gateway, and its team concurrency takes the scheduler's range.
    assert.equal(await attempt(`${layout}: pin a slot on the gateway`, () => updateRegistry(filename, (current) => {
      current.providers.nurel.models.coder.slot = 1
      return current
    }, { machine: true }), base), "refused")
    for (const [value, expected] of [["4", "applied"], ["16", "applied"], ["17", "refused"]])
      assert.equal(await attempt(`${layout}: gateway concurrency ${value}`, () => updateRegistry(filename, (current) => updateTeam(current, { concurrency: [`http://192.168.231.21:8088=${value}`] }), { machine: true }), base), expected)
    // Thinking continuity per role (src/generation.js thinkingRequests): each mode for a role or a whole
    // model, a wall clock, taking it back, and what is refused; also where the offer publishes a policy.
    const viewed = structuredClone(base)
    for (const model of Object.values(viewed.providers.nurel.models)) model.gateway.thinking = { version: 2, modes: ["off", "observe", "guard", "extend"], defaultMode: "observe",
      ceilings: { budget: 262144, folds: 4, wall: 3600, answer: 32768 }, defaults: { budget: 131072, folds: 3, wall: 2400, scope: "answer", loop: "tolerant" }, progress: 15 }
    for (const start of [base, viewed]) for (const model of gatewayModels.slice(0, 4)) for (const [values, expected] of [[{ "thinking-gateway": "coder=extend" }, "applied"],
      [{ role: "reviewer", "thinking-gateway": "guard", "thinking-wall": "1200" }, "applied"], [{ "thinking-gateway": "observe" }, "applied"], [{ role: "coordinator", "thinking-gateway": "off" }, "applied"],
      [{ role: "coder", thinking: "server", "thinking-gateway": "extend" }, "applied"], [{ "thinking-gateway": "default", "thinking-wall": "default" }, "applied"],
      [{ role: "summary", "thinking-gateway": "extend" }, "refused"], [{ "thinking-gateway": "sometimes" }, "refused"], [{ "thinking-wall": "0" }, "refused"]])
      assert.equal(await attempt(`${layout}${start === viewed ? " with thinking policies" : ""}: thinking ${model.reference} ${JSON.stringify(values)}`,
        () => updateRegistry(filename, (current) => updateGeneration(current, model.reference, values), { machine: true }), start), expected)
    // A gateway ends a request whose connection ends: its lane only ever trusts a disconnect.
    for (const [value, expected] of [["trust-disconnect", "applied"], ["default", "applied"], ["manual", "refused"], ["slots", "refused"]])
      assert.equal(await attempt(`${layout}: gateway reconcile ${value}`, () => updateRegistry(filename, (current) => updateTeam(current, { reconcile: [`http://192.168.231.21:8088=${value}`] }), { machine: true }), base), expected)
    // Model sync follows each change of the document, or refuses it with its reason.
    const variants = [
      ["a role switch", { qwen36: { state: "offline" } }],
      ["every role member down", Object.fromEntries(["pennyroyal", "qwen36", "ornith"].map((alias) => [alias, { state: "standby" }]))],
      ["a smaller budget", { pennyroyal: { context: { window: 131072, max_output: 32768 } } }],
      ["no published budget", { pennyroyal: { context: undefined }, qwen36: { context: undefined } }],
      ["roles without tools", Object.fromEntries(["pennyroyal", "qwen36", "ornith"].map((alias) => [alias, { caps: { tools: false, vision: false, embeddings: false } }]))],
      ["fewer streams", { qwen36: { concurrency: { streams: 1, affinity: "backend" } } }],
      // The connect thinking view's policies (src/nurel-connect.js THINKING_VIEW), readable or not.
      ["thinking policies", { qwen36: { thinking: thinkingView() }, pennyroyal: { thinking: thinkingView({ modes: ["off", "observe", "guard"] }) } }],
      ["unreadable thinking policies", { qwen36: { thinking: { modes: "extend", ceilings: { budget: -1 } } }, pennyroyal: { thinking: [] } }],
    ]
    for (const [label, models] of variants) for (const removed of [[], ["swift", "qwen36-a"], ["pennyroyal"]]) {
      const doc = { ...structuredClone(gatewayDoc), models: gatewayDoc.models.filter((model) => !removed.includes(model.alias)).map((model) => ({ ...structuredClone(model), ...models[model.alias] })) }
      const name = `${layout}, model sync with ${label}${removed.length ? ` without ${removed.join(", ")}` : ""}`
      await saveRegistry(filename, base)
      const result = await syncModels({ filename, env, fetch: serving(base, doc) })
      const saved = await loadRegistry(filename)
      for (const item of result.refused) {
        assert.ok(item.reason.length > 10, `${name}: refused with a reason`)
        assert.deepEqual(saved.providers[item.provider].models[item.alias], base.providers[item.provider].models[item.alias], `${name}: a refusal changes nothing`)
      }
      assert.deepEqual(result.unreachable, [], name)
      outcomes[result.updates.length ? "applied" : "refused"]++
      await launchesWith().catch((error) => assert.fail(`${name} left a registry that cannot launch: ${error.message}`))
    }
    // Aliases the gateway renames (in its roles too): an agent, a council member and main on them
    // follow to the new name, or what is on them stays offline when the rename is not clear.
    const onAliases = structuredClone(base)
    onAliases.specialists["renamed-look"] = { kind: "agent", role: "reviewer", enabled: true, model: "nurel/qwen27b", description: "On an alias the gateway renames", steps: 32 }
    onAliases.council = { ...onAliases.council, members: { ...onAliases.council?.members, "renamed-member": { enabled: true, description: "On a renamed alias", model: "nurel/swift" } } }
    const renamedDoc = (changes, removed = []) => ({ ...structuredClone(gatewayDoc), rev: gatewayDoc.rev + 1,
      models: gatewayDoc.models.filter((model) => !removed.includes(model.alias)).map((model) => ({ ...structuredClone(model), ...changes[model.alias] })),
      roles: Object.fromEntries(Object.entries(gatewayDoc.roles).map(([role, chain]) => [role, chain.map((alias) => changes[alias]?.alias ?? alias)])) })
    for (const [label, doc, start, moved] of [
      ["agents' aliases renamed", renamedDoc({ qwen27b: { alias: "qwen27b-v2", display: "qwen27b-v2" }, swift: { alias: "swift-2", display: "swift-2" } }), validateRegistry(onAliases), ["qwen27b", "swift"]],
      ["main's alias renamed", renamedDoc({ qwen27b: { alias: "qwen27b-v2", display: "qwen27b-v2" } }), validateRegistry({ ...structuredClone(onAliases), main: "nurel/qwen27b" }), ["qwen27b"]],
      ["a role's alias renamed", renamedDoc({ pennyroyal: { alias: "pennyroyal-2", display: "pennyroyal-2" } }), base, ["pennyroyal"]],
      ["a rename that is not clear", renamedDoc({ swift: { alias: "swift-c", display: "swift-c" } }, ["swift-b"]), validateRegistry(onAliases), []],
    ]) {
      const name = `${layout}, model sync with ${label}`
      await saveRegistry(filename, start)
      const result = await syncModels({ filename, env, fetch: serving(start, doc) })
      const saved = await loadRegistry(filename)
      for (const item of result.refused) assert.ok(item.reason.length > 10, `${name}: refused with a reason`)
      assert.deepEqual(result.updates.filter((item) => item.renamed).map((item) => item.renamed).sort(), moved, `${name}: what was renamed is followed`)
      const references = [saved.main, ...Object.values(saved.specialists).map((item) => item.model), ...Object.values(saved.council?.members ?? {}).map((member) => member.model)]
      for (const update of result.updates.filter((item) => item.renamed)) {
        assert.equal(saved.providers.nurel.models[update.renamed], undefined, `${name}: ${update.renamed} moved`)
        assert.ok(!references.includes(`nurel/${update.renamed}`), `${name}: nothing is left on ${update.renamed}`)
      }
      assert.ok(references.filter((reference) => reference?.startsWith("nurel/")).every((reference) => saved.providers.nurel.models[reference.slice(6)]), `${name}: every reference names a model`)
      outcomes[result.updates.length ? "applied" : "refused"]++
      await launchesWith().catch((error) => assert.fail(`${name} left a registry that cannot launch: ${error.message}`))
    }
  }
  assert.ok(outcomes.applied > 50 && outcomes.refused > 5, JSON.stringify(outcomes))
})

test("a council member's chosen avatar round-trips through the registry and always wins over the theme's cast", async (t) => {
  const { councilCards, memberLook } = await import("../src/ui/council-model.js")
  const { avatarTargets } = await import("../src/ui/avatar-picker-model.js")
  const { withDefaultCouncil } = await import("../src/council-defaults.js")
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-member-avatar-"))
  removeLast(t, directory)
  const filename = path.join(directory, "workflow.json")
  const cast = { council: ["wizard", "gear", "flask"] }
  const seated = async (theme) => councilCards({ rows: (await agentAdmin(filename, directory)).council, cast: theme })
  // A new setup saves no avatars: the automatic pick seats the default members as before.
  const base = workstation()
  delete base.council
  const fresh = withDefaultCouncil(base, [base.main, base.main, base.main])
  assert.ok(Object.values(fresh.council.members).every((member) => member.avatar === undefined && member.avatarChosen === undefined))
  await saveRegistry(filename, fresh)
  assert.deepEqual((await seated()).map((card) => [card.name, memberLook(card).pack]), [["skeptic", "sage"], ["pragmatist", "gear"], ["inventor", "flask"]])
  assert.deepEqual((await seated(cast)).map((card) => memberLook(card).pack), ["wizard", "gear", "flask"])
  // The user picks the skeptic's original sage under a cast that would give it wizard: it sticks.
  await setCouncilMember(filename, directory, "skeptic", { avatar: "sage" })
  const skeptic = avatarTargets({ council: await seated(cast), cast }).find((row) => row.key === "council:skeptic")
  assert.deepEqual([skeptic.pack, skeptic.choice], ["sage", "sage"])
  assert.deepEqual((await seated(cast)).map((card) => memberLook(card).pack), ["sage", "wizard", "gear"], "the others share the cast's packs out")
  // Clearing it returns it to the theme's pick.
  await setCouncilMember(filename, directory, "skeptic", { avatar: null })
  const cleared = avatarTargets({ council: await seated(cast), cast }).find((row) => row.key === "council:skeptic")
  assert.deepEqual([cleared.pack, cleared.choice], ["wizard", undefined])
  // A legacy avatar without the mark: setup's own for that member follows the theme, any other is honored.
  await updateRegistry(filename, (current) => ({ ...current, council: { ...current.council, members: { ...current.council.members,
    skeptic: { ...current.council.members.skeptic, avatar: "sage" }, pragmatist: { ...current.council.members.pragmatist, avatar: "skull" } } } }), { machine: true })
  assert.deepEqual((await seated(cast)).map((card) => memberLook(card).pack), ["wizard", "skull", "gear"])
  assert.equal((await loadRegistry(filename)).council.members.skeptic.avatar, "sage", "the legacy value stays in the file")
})

test("a registry saved with the inventor's lamp, a pack replaced since, loads and launches with the flask in its place", async (t) => {
  const { councilCards, memberLook } = await import("../src/ui/council-model.js")
  const { withDefaultCouncil } = await import("../src/council-defaults.js")
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-replaced-pack-"))
  removeLast(t, directory)
  const filename = path.join(directory, "workflow.json")
  const base = workstation()
  delete base.council
  const seeded = withDefaultCouncil(base, [base.main, base.main, base.main])
  const body = { avatar: "lamp", metadata: { avatar: "lamp" }, items: [{ avatar: "lamp" }] }
  seeded.providers.lan.models.glm.body = body
  // As older setups saved it: setup's lamp on the inventor, and a member who chose the lamp.
  await saveRegistry(filename, { ...seeded, appearance: { ...seeded.appearance, nurel: { avatar: "lamp" } }, council: { ...seeded.council, members: { ...seeded.council.members,
    pragmatist: { ...seeded.council.members.pragmatist, avatar: "lamp", avatarChosen: true }, inventor: { ...seeded.council.members.inventor, avatar: "lamp" } } } })
  const registry = await loadRegistry(filename)
  assert.deepEqual([registry.appearance.nurel.avatar, registry.council.members.pragmatist.avatar, registry.council.members.inventor.avatar], ["flask", "flask", "flask"])
  assert.deepEqual(registry.providers.lan.models.glm.body, body, "model request fields are not avatar settings")
  await launches(filename)
  // The chosen one keeps the flask under any cast; setup's own follows the theme, as it did as the lamp.
  assert.deepEqual(councilCards({ rows: (await agentAdmin(filename, directory)).council, cast: { council: ["wizard", "fox", "flask"] } }).map((card) => memberLook(card).pack), ["wizard", "flask", "fox"])
  // The next save keeps the new name.
  await updateRegistry(filename, (current) => current, { machine: true })
  const saved = JSON.parse(await readFile(filename, "utf8"))
  assert.deepEqual([saved.appearance.nurel.avatar, saved.council.members.pragmatist.avatar, saved.council.members.inventor.avatar], ["flask", "flask", "flask"])
  assert.deepEqual(saved.providers.lan.models.glm.body, body, "saving preserves opaque request fields too")
})
