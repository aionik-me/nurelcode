import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"
import { loadRegistry, saveRegistry, updateRegistry } from "../src/registry.js"
import { agentAdmin, createAgent, setAgentRole, setMainModel, listedModel, setAgentModel, setAgentDescription, setAgentEnabled, removeAgentNamed, serverModels, adoptServerModel, suggestedChoice, modelChoices } from "../src/agent-admin.js"
import { KEY, changed, gatewayRegistry } from "./fixtures/nurel-gateway.js"
import { newRegistry, addEndpoint } from "../src/endpoint-setup.js"
import { buildConfig } from "../src/config.js"
import { tools } from "../src/mcp.js"
import { removeLast } from "./fixtures/remove-last.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))

async function workspace(t, registry = structuredClone(example)) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-agent-admin-"))
  removeLast(t, directory)
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  return filename
}

test("a fresh install lists disabled roles before discovery without selecting any model", async (t) => {
  const filename = await workspace(t)
  const before = await readFile(filename, "utf8")
  const state = await agentAdmin(filename, path.dirname(filename))
  assert.deepEqual(state.agents.map((agent) => [agent.name, agent.enabled, agent.model, agent.modelName, agent.destination]), [
    ["code-review", false, null, "No model selected", null],
    ["image-to-text", false, null, "No model selected", null],
    ["text-to-image", false, null, "No model selected", null],
  ])
  assert.deepEqual(state.models, [])
  assert.deepEqual(state.modelsByKind, { agent: [], text: [], vision: [], image: [] })
  await assert.rejects(setAgentEnabled(filename, path.dirname(filename), "code-review", true, state.agents[0].revision), /Choose a model.*before enabling/)
  assert.equal(await readFile(filename, "utf8"), before, "viewing or an invalid enable must not edit settings")
})

// An Ollama server as a new install sees it: main's model registered, the rest only on the server.
const OLLAMA = {
  "qwen3.6:35b": { capabilities: ["completion", "tools", "thinking", "vision"], details: { parameter_size: "36.0B" } },
  "gemma4:latest": { capabilities: ["completion", "vision", "tools", "thinking"], details: { parameter_size: "8.0B" } },
  "glm-ocr:bf16": { capabilities: ["completion", "vision", "tools"], details: { parameter_size: "1.1B" } },
  "qwen3.5:122b": { capabilities: ["completion", "vision", "tools", "thinking"], details: { parameter_size: "125.1B" } },
  "nomic-embed-text:latest": { capabilities: ["embedding"], details: { parameter_size: "137M" } },
}
function ollamaServer(seen) {
  return async (url, init) => {
    const { host, pathname } = new URL(url)
    seen.push(`${host}${pathname}`)
    if (host === "ollama.test:11434" && pathname === "/api/tags") return Response.json({ models: Object.keys(OLLAMA).map((name) => ({ name })) })
    if (host === "ollama.test:11434" && pathname === "/api/show") return Response.json(OLLAMA[JSON.parse(init.body).model])
    throw new TypeError("fetch failed")
  }
}

test("a new install's agents are offered the models its servers serve, image-to-text only those taking images, with a quick general one suggested", async (t) => {
  const registry = addEndpoint(await newRegistry(), { provider: { kind: "ollama", baseURL: "http://ollama.test:11434/v1" }, models: [{ id: "qwen3.6:35b" }], main: "qwen3.6:35b" }).registry
  registry.providers.gone = { kind: "openai-compatible", baseURL: "http://unreachable.test:8000/v1", models: {} }
  const filename = await workspace(t, registry)
  const seen = []
  const vision = await serverModels(filename, "vision", {}, ollamaServer(seen))
  assert.deepEqual(vision.map((model) => model.id), ["gemma4:latest", "glm-ocr:bf16", "qwen3.5:122b"], "main's registered model and the embedder are not offered")
  assert.deepEqual(seen.filter((item) => !/\/api\/(tags|show)$/.test(item)), ["unreachable.test:8000/v1/models"], "metadata reads only; a server that does not answer offers nothing")
  assert.equal(suggestedChoice("vision", [], vision).id, "gemma4:latest", "at least 7B, then not thinking, then smallest: an OCR-sized model is not the default")
  assert.deepEqual((await serverModels(filename, "agent", {}, ollamaServer([]))).map((model) => model.id), ["gemma4:latest", "glm-ocr:bf16", "qwen3.5:122b"], "a model without tool calling is no agent")
  assert.deepEqual(await serverModels(filename, "image", {}, ollamaServer([])), [])
  const state = await agentAdmin(filename, path.dirname(filename))
  const reference = await adoptServerModel(filename, vision[0])
  const image = state.agents.find((agent) => agent.name === "image-to-text")
  const chosen = await setAgentModel(filename, path.dirname(filename), "image-to-text", reference, image.revision)
  const enabled = await setAgentEnabled(filename, path.dirname(filename), "image-to-text", true, JSON.stringify(chosen.specialists["image-to-text"]))
  const model = enabled.providers.ollama.models[reference.split("/")[1]]
  assert.deepEqual([model.id, model.vision, model.visionDetected.available, model.body], ["gemma4:latest", true, true, { reasoning_effort: "none" }])
  assert.equal(enabled.specialists["image-to-text"].model, reference)
  buildConfig(await loadRegistry(filename, path.dirname(filename)), filename, path.dirname(filename), {})
  assert.deepEqual((await serverModels(filename, "vision", {}, ollamaServer([]))).map((item) => item.id), ["glm-ocr:bf16", "qwen3.5:122b"], "an adopted model is a registered one")
  await updateRegistry(filename, (current) => { delete current.providers.gone; return current }, { machine: true })
  await assert.rejects(adoptServerModel(filename, { provider: "gone", id: "late-model", name: "late-model" }), /no longer set up/)
})

test("model pickers list the models running now first and mark the others with why, without removing any registration", async (t) => {
  // A gateway (its connect document says what runs), a direct server that lists one of its two
  // models, one that does not answer, and a cloud catalog nobody asks.
  const registry = await gatewayRegistry()
  registry.providers.nurel.baseURL = "http://gateway.test:8088/v1"
  registry.providers.direct = { kind: "openai-compatible", baseURL: "http://direct.test:8001/v1", models: {
    gone: { id: "pennyroyal", name: "pennyroyal on .40", tools: true, context: 65536 }, live: { id: "qwen36", name: "qwen36 on .40", tools: true, context: 65536 }, plain: { id: "glm-generic", name: "glm on .40", context: 65536 } } }
  registry.providers.down = { kind: "openai-compatible", baseURL: "http://down.test:8002/v1", models: { old: { id: "old", tools: true, context: 32768 } } }
  registry.providers.cloud = { kind: "openrouter", baseURL: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY", models: { big: { id: "x/big", tools: true, context: 200000 } } }
  const filename = await workspace(t, registry)
  const before = await readFile(filename, "utf8")
  const doc = changed({ pennyroyal: { state: "offline" }, deepseek: { state: "standby" } })
  const seen = []
  const transport = async (url) => {
    const { host, pathname } = new URL(url)
    seen.push(`${host}${pathname}`)
    if (host === "gateway.test:8088" && pathname === "/nurel/v1/connect") return Response.json(doc)
    if (host === "direct.test:8001" && pathname === "/v1/models") return Response.json({ data: [{ id: "qwen36" }] })
    throw new TypeError("fetch failed")
  }
  const choices = await modelChoices(filename, "agent", { NUREL_CONNECT_KEY: KEY, OPENROUTER_API_KEY: "sk-test-fake" }, transport)
  const marks = Object.fromEntries(choices.registered.map((model) => [model.reference, [model.running, model.status]]))
  assert.deepEqual(marks["nurel/coder"], [true, "Nurel Connect picks · qwen36 answers now"], "a role says the model answering for it")
  assert.deepEqual(marks["nurel/pennyroyal"], [false, "not serving · its agents' role answers"], "offline: its agents go to their role")
  assert.deepEqual(marks["nurel/deepseek"], [false, "not serving · its agents' role answers"], "on standby, the same")
  assert.ok(choices.registered.slice(0, 3).every((model) => model.role), "the gateway's roles come first: Nurel Connect picks the model")
  assert.ok(choices.toolless.every((model) => !choices.registered.some((item) => item.reference === model.reference)), "a model without tool calling is listed apart, with why, never silently left out")
  assert.deepEqual(choices.toolless.find((model) => model.reference === "direct/plain"), { reference: "direct/plain", name: "glm on .40", destination: "direct.test:8001", gateway: false })
  assert.deepEqual(marks["direct/live"], [true, "ready"])
  assert.deepEqual(marks["direct/gone"], [false, "not served by direct.test:8001 now"])
  assert.deepEqual(marks["down/old"], [false, "server unreachable"])
  assert.deepEqual(marks["cloud/big"], [undefined, "not checked"], "a cloud catalog is never downloaded")
  const order = choices.registered.map((model) => model.running)
  assert.deepEqual(order, [...order.filter((running) => running === true), ...order.filter((running) => running === undefined), ...order.filter((running) => running === false)], "running first, then not checked, then not running")
  assert.ok(!seen.some((item) => item.startsWith("openrouter.ai")), "the cloud catalog is not read")
  assert.equal(await readFile(filename, "utf8"), before, "no registration is removed or changed")
  // An empty environment still falls back to the machine's saved gateway key.
  const keyless = await modelChoices(filename, "agent", { HOME: path.dirname(filename), NURELCODE_KEY_STORE: "file" }, transport)
  assert.deepEqual(keyless.registered.find((model) => model.reference === "nurel/coder").running, undefined, "without the gateway's key here its models are not checked, not down")
  assert.deepEqual(choices.offered, [], "the direct server serves nothing unregistered")
})

test("each specialist can choose and enable a compatible chat, vision or image model", async (t) => {
  const registry = structuredClone(example)
  registry.providers.lan.models.glm.id = "loaded-llama-model"
  registry.providers.ollama.models.vision = { id: "vision:latest", vision: true }
  registry.providers.ollama.models.text = { id: "text:latest" }
  registry.providers["image-local"].models.image = { id: "local-image", image: true }
  registry.providers.openrouter.models.image = { id: "vendor/image", image: true }
  const filename = await workspace(t, registry)
  const { modelsByKind } = await agentAdmin(filename, path.dirname(filename))
  assert.deepEqual(modelsByKind.agent.map((model) => model.reference), ["lan/glm"])
  assert.deepEqual(modelsByKind.vision.map((model) => model.reference), ["ollama/vision"])
  assert.deepEqual(modelsByKind.image.map((model) => model.reference), ["image-local/image", "openrouter/image"])
  assert.equal(modelsByKind.text.some((model) => model.reference === "ollama/text"), true)
  assert.equal(modelsByKind.text.some((model) => model.reference === "image-local/image"), false)
  for (const [name, reference] of [["code-review", "lan/glm"], ["image-to-text", "ollama/vision"], ["text-to-image", "image-local/image"]]) {
    const row = (await agentAdmin(filename, path.dirname(filename))).agents.find((agent) => agent.name === name)
    await setAgentModel(filename, path.dirname(filename), name, reference, row.revision)
    const selected = (await agentAdmin(filename, path.dirname(filename))).agents.find((agent) => agent.name === name)
    assert.equal(selected.enabled, false, "assigning a model keeps an unconfigured role disabled")
    await setAgentEnabled(filename, path.dirname(filename), name, true, selected.revision)
  }
  assert.equal((await agentAdmin(filename, path.dirname(filename))).agents.every((agent) => agent.enabled), true)
  const before = await readFile(filename, "utf8")
  const vision = (await agentAdmin(filename, path.dirname(filename))).agents.find((agent) => agent.name === "image-to-text")
  await assert.rejects(setAgentModel(filename, path.dirname(filename), vision.name, "lan/glm", vision.revision), /vision: true/)
  assert.equal(await readFile(filename, "utf8"), before, "incompatible assignments fail without writes")
})

// Main on slot 0 of a two-slot llama.cpp server, a background reviewer on slot 1, an Ollama chat
// model and a vision-only model.
function slotted() {
  const registry = structuredClone(example)
  registry.providers.lan.parallelSlots = 2
  Object.assign(registry.providers.lan.models.glm, { id: "/weights/glm.gguf", slot: 0 })
  registry.providers.lan.models["glm-slot-1"] = { ...registry.providers.lan.models.glm, name: "GLM · slot 1", slot: 1 }
  registry.providers.ollama.models.qwen = { id: "qwen3:8b", tools: true }
  registry.providers.ollama.models.vision = { id: "vision:latest", vision: true }
  Object.assign(registry.specialists["code-review"], { model: "lan/glm-slot-1", enabled: true, background: true })
  return registry
}

test("a picker marks the entry of the model an agent or main is on: a slot alias is its model's entry", () => {
  const registry = slotted()
  assert.equal(listedModel(registry, "lan/glm").reference, "lan/glm")
  assert.equal(listedModel(registry, "lan/glm-slot-1").reference, "lan/glm", "one llama.cpp model's slot aliases are one entry")
  assert.equal(listedModel(registry, "ollama/qwen").reference, "ollama/qwen")
  assert.equal(listedModel(registry, "ollama/vision"), undefined, "a model no chat agent can use is not listed for one")
  assert.equal(listedModel(registry, "ollama/vision", "vision").reference, "ollama/vision")
  assert.equal(listedModel(registry, null), undefined)
})

test("main moves to another chat model from the manager, and a move that would not launch is refused with a reason", async (t) => {
  const filename = await workspace(t, slotted())
  const shown = await agentAdmin(filename, path.dirname(filename))
  assert.deepEqual(shown.main, { name: "nurel", model: "lan/glm", modelName: "GLM 5.3 on LAN", slot: 0, choice: "lan/glm" })
  assert.equal(shown.agents.find((agent) => agent.name === "code-review").choice, "lan/glm")
  const before = await readFile(filename, "utf8")
  await assert.rejects(setMainModel(filename, path.dirname(filename), "ollama/vision", shown.main.model), /Main model must support chat and tools/)
  await assert.rejects(setMainModel(filename, path.dirname(filename), "lan/glm-slot-1", shown.main.model), /Background agent code-review would share main slot 1/)
  await assert.rejects(setMainModel(filename, path.dirname(filename), "ollama/missing", shown.main.model), /Unknown model alias/)
  assert.equal(await readFile(filename, "utf8"), before, "a refusal writes nothing")
  const updated = await setMainModel(filename, path.dirname(filename), "ollama/qwen", shown.main.model)
  assert.equal(updated.main, "ollama/qwen")
  assert.deepEqual(updated.specialists, slotted().specialists, "agents keep their models and slots")
  buildConfig(await loadRegistry(filename, path.dirname(filename)), filename, path.dirname(filename), {})
  assert.deepEqual((await agentAdmin(filename, path.dirname(filename))).main, { name: "nurel", model: "ollama/qwen", modelName: "qwen3:8b", slot: undefined, choice: "ollama/qwen" })
  // A dialog opened before that change shows the old main: it is refused, not overwritten.
  const moved = await readFile(filename, "utf8")
  await assert.rejects(setMainModel(filename, path.dirname(filename), "lan/glm", shown.main.model), /Main's model changed while this dialog was open; reopen/)
  assert.equal(await readFile(filename, "utf8"), moved)
  assert.equal((await setMainModel(filename, path.dirname(filename), "lan/glm", "ollama/qwen")).main, "lan/glm")
})

test("stale dialogs cannot edit, disable or remove an agent changed by another command", async (t) => {
  const registry = structuredClone(example)
  registry.providers.lan.models.glm.id = "loaded-llama-model"
  Object.assign(registry.specialists["code-review"], { model: "lan/glm", enabled: true })
  const filename = await workspace(t, registry)
  const stale = (await agentAdmin(filename, path.dirname(filename))).agents.find((agent) => agent.name === "code-review")
  await updateRegistry(filename, (current) => {
    current.specialists[stale.name].description = "Changed in another terminal"
    return current
  }, { machine: true })
  const before = await readFile(filename, "utf8")
  for (const change of [
    () => setAgentModel(filename, path.dirname(filename), stale.name, "lan/glm", stale.revision),
    () => setAgentDescription(filename, path.dirname(filename), stale.name, "Stale dialog text", stale.revision),
    () => setAgentEnabled(filename, path.dirname(filename), stale.name, false, stale.revision),
    () => removeAgentNamed(filename, path.dirname(filename), stale.name, stale.revision),
  ]) {
    await assert.rejects(change(), /changed while this dialog was open; reopen/)
    assert.equal(await readFile(filename, "utf8"), before)
  }
  const refreshed = (await agentAdmin(filename, path.dirname(filename))).agents.find((agent) => agent.name === stale.name)
  await setAgentDescription(filename, path.dirname(filename), stale.name, "New dialog text", refreshed.revision)
  assert.equal((await loadRegistry(filename, path.dirname(filename))).specialists[stale.name].description, "New dialog text")
})

test("unrelated registry edits survive while a dialog is open", async (t) => {
  const filename = await workspace(t)
  const row = (await agentAdmin(filename, path.dirname(filename))).agents.find((agent) => agent.name === "code-review")
  await updateRegistry(filename, (current) => {
    current.providers.ollama.baseURL = "http://other-host:11434/v1"
    current.specialists["image-to-text"].description = "Another editor changed this role"
    return current
  }, { machine: true })
  await setAgentDescription(filename, path.dirname(filename), row.name, "Review tests and regressions", row.revision)
  const saved = await loadRegistry(filename, path.dirname(filename))
  assert.equal(saved.providers.ollama.baseURL, "http://other-host:11434/v1")
  assert.equal(saved.specialists["image-to-text"].description, "Another editor changed this role")
  assert.equal(saved.specialists[row.name].description, "Review tests and regressions")
})

test("concurrent dialogs using the same revision cannot silently overwrite one another", async (t) => {
  const filename = await workspace(t)
  const row = (await agentAdmin(filename, path.dirname(filename))).agents.find((agent) => agent.name === "code-review")
  const outcomes = await Promise.allSettled([
    setAgentDescription(filename, path.dirname(filename), row.name, "First dialog", row.revision),
    setAgentDescription(filename, path.dirname(filename), row.name, "Second dialog", row.revision),
  ])
  assert.equal(outcomes.filter((outcome) => outcome.status === "fulfilled").length, 1)
  assert.match(outcomes.find((outcome) => outcome.status === "rejected").reason.message, /changed while this dialog was open/)
  assert.ok(["First dialog", "Second dialog"].includes((await loadRegistry(filename, path.dirname(filename))).specialists[row.name].description))
})

test("a removed agent cannot be edited from an old dialog", async (t) => {
  const filename = await workspace(t)
  const row = (await agentAdmin(filename, path.dirname(filename))).agents.find((agent) => agent.name === "code-review")
  await removeAgentNamed(filename, path.dirname(filename), row.name, row.revision)
  const before = await readFile(filename, "utf8")
  await assert.rejects(setAgentDescription(filename, path.dirname(filename), row.name, "Old dialog", row.revision), /Unknown agent.*reopen/)
  assert.equal(await readFile(filename, "utf8"), before)
})

test("model offer, withdraw and agent description have CLI help without a registry", async () => {
  for (const [args, expected] of [
    [["model", "-h"], /model offer PROVIDER\/ALIAS/],
    [["model", "offer", "-h"], /Coding-team.*dedicated coordinator\nlanes/],
    [["model", "withdraw", "--help"], /still.*\n.*used by main/],
    [["agent", "update", "-h"], /--description TEXT/],
    [["agent", "-h"], /\/agents opens the agent manager/],
  ]) {
    const { stdout, stderr } = await promisify(execFile)(process.execPath,
      [fileURLToPath(new URL("../src/cli.js", import.meta.url)), "--registry", "/nonexistent/nurel-agent-admin.json", ...args])
    assert.equal(stderr, "")
    assert.match(stdout, expected)
    assert.match(stdout, /Examples:/)
  }
})

test("an agent name is checked when it is typed, with a working suggestion", async (t) => {
  const { agentNameProblem, suggestAgentName } = await import("../src/agent-admin.js")
  assert.equal(agentNameProblem("second-review", ["code-review"]), undefined)
  assert.match(agentNameProblem("my_agent"), /"my_agent" cannot be an agent name: use lowercase letters, digits and hyphens, starting with a letter, up to 48 characters, for example my-agent$/)
  assert.match(agentNameProblem("code-review", ["code-review"]), /code-review already exists; choose another name or edit that agent/)
  assert.match(agentNameProblem("nurel"), /nurel already exists/)
  for (const [typed, suggested] of [["my_agent", "my-agent"], ["My Reviewer!", "my-reviewer"], ["2fast", "fast"], ["___", ""], ["a".repeat(60), "a".repeat(48)]])
    assert.equal(suggestAgentName(typed), suggested, typed)
  for (const typed of ["my_agent", "My Reviewer!", "a".repeat(60)]) assert.equal(agentNameProblem(suggestAgentName(typed)), undefined, `suggestion for ${typed} is valid`)
})

test("a model without tool calling is added as a text helper main asks by prompt, and as no agent", async (t) => {
  const registry = await gatewayRegistry()
  registry.providers.direct = { kind: "openai-compatible", baseURL: "http://direct.test:8001/v1", models: { plain: { id: "maths-generic", name: "maths on .40", context: 65536 } } }
  const filename = await workspace(t, registry)
  const directory = path.dirname(filename)
  const before = await readFile(filename, "utf8")
  for (const role of ["primary", "reviewer", "coder"])
    await assert.rejects(createAgent(filename, directory, { name: "maths", model: "direct/plain", description: "Proofs", role }), /tools/, `${role}: an agent calls tools`)
  assert.equal(await readFile(filename, "utf8"), before, "a refusal writes nothing")
  assert.ok((await agentAdmin(filename, directory)).modelsByKind.text.some((model) => model.reference === "direct/plain"), "the text helper's picker lists it")
  const added = await createAgent(filename, directory, { name: "maths", model: "direct/plain", description: "Proofs and derivations: give it the whole problem", role: "text" })
  assert.deepEqual([added.specialists.maths.kind, added.specialists.maths.enabled, added.specialists.maths.model, added.specialists.maths.role], ["text", true, "direct/plain", undefined])
  const loaded = await loadRegistry(filename, directory)
  buildConfig(loaded, filename, directory, {})
  const tool = tools(loaded).find((item) => item.name === "specialist_maths")
  assert.match(tool.description, /^Proofs and derivations: give it the whole problem Uses direct\/plain\./, "main reads its description and model")
  assert.deepEqual(tool.inputSchema.required, ["prompt"])
  assert.ok((await agentAdmin(filename, directory)).agents.some((agent) => agent.name === "maths" && agent.kind === "text" && agent.enabled))
})

test("Creative in Add and Change role uses the chosen gateway route and retains coder settings", async (t) => {
  const doc = structuredClone(changed())
  doc.roles.creative = [...doc.roles.coder]
  const registry = await gatewayRegistry(doc)
  registry.specialists["coder-1"].specialties = ["graphics"]
  const filename = await workspace(t, registry)
  const directory = path.dirname(filename)
  const view = await agentAdmin(filename, directory)
  const route = view.routes.find((item) => item.role === "creative").reference
  const revision = view.agents.find((item) => item.name === "coder-1").revision
  await assert.rejects(setAgentRole(filename, directory, "coder-1", "creative", revision, "nurel/coder"), /tool-capable/)
  const saved = await setAgentRole(filename, directory, "coder-1", "creative", revision, route)
  assert.equal(saved.specialists["coder-1"].model, route)
  assert.deepEqual(saved.specialists["coder-1"].specialties, ["graphics"])
  await assert.rejects(setAgentRole(filename, directory, "coder-1", "coder", revision, "nurel/coder"), /changed/)
  await setAgentRole(filename, directory, "coder-1", "coder", undefined, "nurel/coder")
  const added = await createAgent(filename, directory, { name: "artist", model: route, description: "Creative", role: "creative" })
  assert.equal(added.specialists.artist.role, "coder")
  assert.equal(added.specialists.artist.model, route)
  assert.equal(added.specialists["coder-1"].model, "nurel/coder")
  buildConfig(added, filename, directory, { NUREL_CONNECT_KEY: KEY })
})
