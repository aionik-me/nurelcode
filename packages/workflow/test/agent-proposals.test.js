import { test } from "node:test"
import assert from "node:assert/strict"
import { access, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { saveRegistry, loadRegistry, validateRegistry, resolveModel } from "../src/registry.js"
import { detectContext } from "../src/context.js"
import { configureSlots, configureSlotCount } from "../src/slots.js"
import { agentHealth, proposeAgentChange, loadAgentProposals, decideAgentProposal, proposalDetails, proposalSummary } from "../src/agent-proposals.js"
import agentsPlugin from "../src/agents-plugin.js"
import { buildConfig } from "../src/config.js"
import { removeLast } from "./fixtures/remove-last.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))

function workstation() {
  const data = structuredClone(example)
  Object.assign(data.providers.lan.models.glm, { id: "/weights/GLM-5.3-Flash.gguf", context: 524288, contextMode: "manual" })
  data.providers.ollama.models["muse-review-model"] = { id: "muse-glimmer:latest", tools: true }
  data.providers.ollama.models.qwen = { id: "qwen3.8:27b-mlx", tools: true }
  data.providers.openrouter.apiKeyEnv = "OPENROUTER_API_KEY"
  data.providers.openrouter.models.cloud = { id: "vendor/cloud", tools: true }
  data.specialists["muse-review"] = { kind: "agent", role: "reviewer", enabled: true, model: "ollama/muse-review-model", description: "Second-opinion review", steps: 32 }
  data.specialists["code-review"] = { ...data.specialists["code-review"], enabled: false, model: "ollama/qwen" }
  let registry = configureSlotCount(validateRegistry(data), 3)
  for (const [name, slot] of [["coder-a", "1"], ["coder-b", "2"]]) {
    registry.specialists[name] = { kind: "agent", role: "coder", enabled: false, model: null, description: "coder", profile: "General implementation and tests", steps: 40 }
    registry = configureSlots(registry, name, { "agent-slot": slot })
  }
  return validateRegistry(registry)
}

async function project(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-proposals-"))
  removeLast(t, directory)
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, workstation())
  return { directory, filename }
}

test("agent health refuses listed llama.cpp models when admission cannot verify their context", async () => {
  const registry = workstation()
  Object.values(registry.providers.lan.models).forEach((model) => { model.contextMode = "auto" })
  const transport = async (url, init) => {
    assert.equal(init.method ?? "GET", "GET")
    if (new URL(url).pathname.endsWith("/models")) return Response.json({ data: [{ id: registry.providers.lan.models.glm.id }] })
    return Response.json({}, { status: 404 })
  }
  const rows = await agentHealth(registry, {}, transport)
  for (const name of ["nurel", "coder-a", "coder-b"]) {
    const row = rows.find((row) => row.name === name)
    assert.match(row.health, /context unavailable: .*neither \/slots nor \/props/)
    await assert.rejects(detectContext(resolveModel(registry, row.model), {}, transport), /neither \/slots nor \/props/)
  }
})

test("agent health uses the same pinned allocation as admission and distinguishes a missing slot", async () => {
  const registry = workstation()
  Object.values(registry.providers.lan.models).forEach((model) => { model.contextMode = "auto" })
  const transport = async (url, init) => {
    assert.equal(init.method ?? "GET", "GET")
    if (new URL(url).pathname.endsWith("/models")) return Response.json({ data: [{ id: registry.providers.lan.models.glm.id }] })
    if (new URL(url).pathname.endsWith("/slots")) return Response.json([{ id: 0, n_ctx: 524288 }, { id: 1, n_ctx: 262144 }])
    return Response.json({}, { status: 404 })
  }
  const rows = await agentHealth(registry, {}, transport)
  for (const name of ["nurel", "coder-a"]) {
    const row = rows.find((row) => row.name === name)
    assert.equal(row.health, "ok")
    assert.equal(row.context.tokens, (await detectContext(resolveModel(registry, row.model), {}, transport)).context)
  }
  assert.match(rows.find((row) => row.name === "coder-b").health, /context unavailable: Cannot verify context for pinned slot 2/)
})

test("keyed private server status sends authenticated metadata GETs while keyed cloud stays uncontacted", async () => {
  const registry = workstation()
  registry.providers.lan.apiKeyEnv = "NUREL_FIXTURE_KEY"
  const asked = []
  const transport = async (url, init) => {
    asked.push(String(url))
    assert.equal(new URL(url).hostname, "192.168.231.21")
    assert.equal(init.method ?? "GET", "GET")
    assert.equal(init.headers.Authorization, "Bearer fixture-private-key")
    return Response.json({ data: [{ id: registry.providers.lan.models.glm.id }] })
  }
  const rows = await agentHealth(registry, { NUREL_FIXTURE_KEY: "fixture-private-key", OPENROUTER_API_KEY: "fixture-cloud-key" }, transport)
  assert.equal(rows.find((row) => row.name === "nurel").health, "ok")
  assert.equal(asked.filter((url) => new URL(url).hostname === "192.168.231.21").length, 1)
  assert.equal(asked.some((url) => url.includes("openrouter")), false)
})

test("authenticated status is confined to private IPs and localhost, including IPv6", async () => {
  for (const [host, checked] of [["127.0.0.1", true], ["10.0.0.5", true], ["172.16.0.4", true], ["172.31.255.4", true], ["localhost", true], ["dev.localhost", true], ["[::1]", true], ["[fd00::12]", true], ["[fe80::12]", true], ["172.32.0.4", false], ["127.0.0.1.evil.invalid", false], ["10.0.0.1.evil.invalid", false], ["api.vendor.invalid", false], ["[2001:db8::1]", false]]) {
    const registry = workstation()
    registry.providers.lan.baseURL = `http://${host}:8080/v1`
    registry.providers.lan.apiKeyEnv = "NUREL_FIXTURE_KEY"
    const asked = []
    const transport = async (url) => {
      if (new URL(url).host !== new URL(registry.providers.lan.baseURL).host) throw new Error("Other fixture provider offline")
      asked.push(url)
      return Response.json({ data: [{ id: registry.providers.lan.models.glm.id }] })
    }
    const row = (await agentHealth(registry, { NUREL_FIXTURE_KEY: "fixture-private-key" }, transport)).find((row) => row.name === "nurel")
    assert.equal(asked.length, checked ? 1 : 0, host)
    if (checked) assert.equal(row.health, "ok", host)
    if (!checked) assert.match(row.health, /not contacted/, host)
  }
})

test("agent health comes from the servers: reachable, listed, Ollama loaded or not; cloud is never contacted", async () => {
  const registry = workstation()
  const asked = []
  const transport = async (url) => {
    asked.push(new URL(url).host + new URL(url).pathname)
    if (url.includes("openrouter")) throw new Error("must not contact the cloud")
    if (url.endsWith("/api/tags")) return Response.json({ models: [{ name: "muse-glimmer:latest" }] })
    if (url.endsWith("/api/ps")) return Response.json({ models: [] })
    throw new Error("connect ECONNREFUSED")
  }
  const rows = Object.fromEntries((await agentHealth(registry, {}, transport)).map((row) => [row.name, row]))
  assert.equal(rows["muse-review"].health, "ok")
  assert.equal(rows["muse-review"].loaded, "not loaded; loads when a review or task starts", "unloaded is not 'missing'")
  assert.match(rows["code-review"].health, /model qwen3\.8:27b-mlx is not listed by 127\.0\.0\.1:11434/)
  assert.match(rows.nurel.health, /server unreachable: .*ECONNREFUSED/)
  assert.equal(rows["coder-a"].slot, 1)
  assert.equal(asked.filter((item) => item.endsWith("/api/tags")).length, 1, "each server is asked once")
  assert.ok(!asked.some((item) => item.includes("openrouter")))
})

test("a proposal is checked as it would be applied, waits for the user, and applies only on approval", async (t) => {
  const { directory, filename } = await project(t)
  const before = await loadRegistry(filename)
  const proposal = await proposeAgentChange(directory, filename, "nurel", { action: "model", agent: "muse-review", model: "ollama/qwen", reason: "muse-glimmer keeps unloading" })
  assert.equal(proposal.status, "pending")
  assert.equal(proposalSummary(proposal), "muse-review → ollama/qwen")
  assert.deepEqual(await loadRegistry(filename), before, "proposing changes nothing")
  await decideAgentProposal(directory, filename, proposal.id, true)
  assert.equal((await loadRegistry(filename, directory)).specialists["muse-review"].model, "ollama/qwen")
  assert.equal((await loadRegistry(filename)).specialists["muse-review"].model, before.specialists["muse-review"].model, "approval keeps the shared default for other projects")
  const [stored] = await loadAgentProposals(directory)
  assert.deepEqual([stored.status, stored.result.model], ["accepted", "ollama/qwen"])
  await assert.rejects(decideAgentProposal(directory, filename, proposal.id, true), /already accepted/)
  const second = await proposeAgentChange(directory, filename, "nurel", { action: "disable", agent: "muse-review", reason: "not needed" })
  await decideAgentProposal(directory, filename, second.id, false)
  assert.equal((await loadRegistry(filename)).specialists["muse-review"].enabled, true, "a rejection changes nothing")
})

test("proposals that would break a launch, use a cloud model or spam the user are refused with a reason", async (t) => {
  const { directory, filename } = await project(t)
  await assert.rejects(proposeAgentChange(directory, filename, "nurel", { action: "model", agent: "muse-review", model: "openrouter/cloud", reason: "faster" }), /cloud model; the user chooses cloud models/)
  await assert.rejects(proposeAgentChange(directory, filename, "nurel", { action: "add", agent: "lan-reviewer", model: "lan/glm", role: "reviewer", reason: "more reviews" }),
    /All 3 slots|slot/, "a team reviewer on the full GLM server is refused, as in the manager")
  await assert.rejects(proposeAgentChange(directory, filename, "nurel", { action: "model", agent: "ghost", model: "ollama/qwen", reason: "x" }), /Unknown agent: ghost/)
  await assert.rejects(proposeAgentChange(directory, filename, "nurel", { action: "model", agent: "muse-review", model: "ollama/qwen", reason: " " }), /reason is required/)
  await assert.rejects(proposeAgentChange(directory, filename, "nurel", { action: "add", agent: "My_Agent", model: "ollama/qwen", reason: "x" }), /cannot be an agent name/)
  for (let index = 0; index < 5; index++)
    await proposeAgentChange(directory, filename, "nurel", { action: "description", agent: "muse-review", description: `Review ${index}`, reason: "clearer" })
  await assert.rejects(proposeAgentChange(directory, filename, "nurel", { action: "description", agent: "muse-review", description: "Review 6", reason: "clearer" }), /5 proposals already await the user/)
})

test("an approval re-checks against the agents as they are now", async (t) => {
  const { directory, filename } = await project(t)
  const proposal = await proposeAgentChange(directory, filename, "nurel", { action: "add", agent: "lan-reviewer", model: "lan/glm", role: "reviewer", description: "GLM review", reason: "second opinion" })
    .catch(() => undefined)
  assert.equal(proposal, undefined)
  const free = await proposeAgentChange(directory, filename, "nurel", { action: "add", agent: "glm-reviewer", model: "lan/glm", role: "primary", reason: "chat about the plan" })
  const registry = await loadRegistry(filename)
  registry.specialists["glm-reviewer"] = { kind: "agent", enabled: true, model: "ollama/qwen", description: "taken meanwhile", steps: 32 }
  await saveRegistry(filename, registry)
  await assert.rejects(decideAgentProposal(directory, filename, free.id, true), /already exists/)
  assert.equal((await loadAgentProposals(directory)).find((item) => item.id === free.id).status, "pending", "a failed approval stays pending")
})

test("the coordinator and chat agents get the tools; others are refused; every launch loads the plugin", async (t) => {
  const { directory, filename } = await project(t)
  const config = buildConfig(await loadRegistry(filename), filename, directory)
  const options = config.plugin.find((item) => Array.isArray(item) && String(item[0]).endsWith("agents-plugin.js"))[1]
  assert.deepEqual(options, { registry: filename, workspace: directory, coordinator: "nurel", chatAgents: [] })
  assert.match(config.agent.nurel.prompt, /Check it before concluding a model is missing/)
  assert.match(config.agent.nurel.prompt, /Never change models on the inference servers/)
  // Scratch work in the OS temp folders never stops an unattended run for a permission prompt.
  assert.equal(config.agent.nurel.permission.external_directory["/tmp/*"], "allow")
  assert.equal(config.agent.nurel.permission.external_directory["*"], "ask")
  const hooks = await agentsPlugin({ directory }, { ...options, chatAgents: ["thinker"] })
  const result = await hooks.tool.workflow_agent_propose.execute({ action: "disable", agent: "muse-review", reason: "testing" }, { agent: "thinker" })
  assert.match(result, /Proposal prop-[a-f0-9]{8} recorded/)
  await assert.rejects(hooks.tool.workflow_agent_propose.execute({ action: "disable", agent: "muse-review", reason: "x" }, { agent: "muse-review" }), /Only the coordinator or a chat agent/)
})

test("decisions are serialized: a concurrent approve and reject cannot both win", async (t) => {
  const { directory, filename } = await project(t)
  const proposal = await proposeAgentChange(directory, filename, "nurel", { action: "disable", agent: "muse-review", reason: "race" })
  const results = await Promise.allSettled([decideAgentProposal(directory, filename, proposal.id, true), decideAgentProposal(directory, filename, proposal.id, false)])
  assert.deepEqual(results.map((result) => result.status).sort(), ["fulfilled", "rejected"])
  const [stored] = (await loadAgentProposals(directory)).filter((item) => item.id === proposal.id)
  const disabled = (await loadRegistry(filename)).specialists["muse-review"].enabled === false
  assert.equal(disabled, stored.status === "accepted", "the registry matches the recorded decision")
  assert.match(results.find((result) => result.status === "rejected").reason.message, /already (accepted|rejected)/)
})

test("the pending cap holds under concurrent proposals, and ids are never overwritten", async (t) => {
  const { directory, filename } = await project(t)
  const results = await Promise.allSettled(Array.from({ length: 8 }, (_, index) =>
    proposeAgentChange(directory, filename, "nurel", { action: "description", agent: "muse-review", description: `Review ${index}`, reason: "clearer" })))
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 5)
  assert.ok(results.filter((result) => result.status === "rejected").every((result) => /5 proposals already await the user/.test(result.reason.message)))
  assert.equal((await loadAgentProposals(directory)).filter((item) => item.status === "pending").length, 5)
})

test("a change that would leave an agent on a cloud model is refused at proposal and at approval", async (t) => {
  const { directory, filename } = await project(t)
  const registry = await loadRegistry(filename)
  registry.specialists["cloud-review"] = { kind: "agent", enabled: false, model: "openrouter/cloud", description: "cloud", steps: 32 }
  await saveRegistry(filename, registry)
  await assert.rejects(proposeAgentChange(directory, filename, "nurel", { action: "enable", agent: "cloud-review", reason: "more reviews" }), /cloud-review would run on openrouter\/cloud, a cloud model/)
  const local = await proposeAgentChange(directory, filename, "nurel", { action: "model", agent: "muse-review", model: "ollama/qwen", reason: "steadier" })
  const moved = await loadRegistry(filename)
  moved.providers.ollama.apiKeyEnv = "OLLAMA_CLOUD_KEY"
  await saveRegistry(filename, moved)
  await assert.rejects(decideAgentProposal(directory, filename, local.id, true), /a cloud model/)
  const [stored] = (await loadAgentProposals(directory)).filter((item) => item.id === local.id)
  assert.equal(stored.status, "pending")
  assert.match(stored.lastError, /a cloud model/)
  assert.equal((await loadRegistry(filename)).specialists["muse-review"].model, "ollama/muse-review-model")
})

test("malformed records and a proposals directory linked outside the workspace are not trusted", async (t) => {
  const { directory, filename } = await project(t)
  const store = path.join(directory, ".nurel", "agent-proposals")
  await mkdir(store, { recursive: true })
  await writeFile(path.join(store, "prop-00000001.json"), JSON.stringify({ version: 1, id: "prop-00000001", at: 1, by: "nurel", action: "explode", agent: "x", reason: "r", status: "pending" }))
  await writeFile(path.join(store, "prop-00000002.json"), JSON.stringify({ version: 1, id: "prop-99999999", at: 1, by: "nurel", action: "disable", agent: "muse-review", reason: "r", status: "pending" }))
  await writeFile(path.join(store, "prop-00000003.json"), "{not json")
  assert.deepEqual(await loadAgentProposals(directory), [], "wrong action, mismatched id and bad JSON are ignored")
  assert.equal(proposalSummary({ action: "explode", agent: "x" }), "explode x")
  const outside = await mkdtemp(path.join(tmpdir(), "nurel-outside-"))
  removeLast(t, outside)
  const linked = await mkdtemp(path.join(tmpdir(), "nurel-linked-"))
  removeLast(t, linked)
  await mkdir(path.join(linked, ".nurel"))
  await symlink(outside, path.join(linked, ".nurel", "agent-proposals"))
  await assert.rejects(proposeAgentChange(linked, filename, "nurel", { action: "disable", agent: "muse-review", reason: "r" }), /outside|inside|workspace/i)
  await assert.rejects(loadAgentProposals(linked), /outside|inside|workspace/i)
})

test("an /api/ps failure reports the loaded state as unknown, not unloaded", async () => {
  const transport = async (url) => url.endsWith("/api/tags") ? Response.json({ models: [{ name: "muse-glimmer:latest" }] })
    : url.endsWith("/api/ps") ? new Response("busy", { status: 503 }) : Promise.reject(new Error("ECONNREFUSED"))
  const row = (await agentHealth(workstation(), {}, transport)).find((item) => item.name === "muse-review")
  assert.equal(row.health, "ok")
  assert.match(row.loaded, /^unknown: /)
})

test("nothing is created outside the workspace when .nurel itself points elsewhere", async (t) => {
  const { filename } = await project(t)
  const outside = await mkdtemp(path.join(tmpdir(), "nurel-outside-state-"))
  removeLast(t, outside)
  const linked = await mkdtemp(path.join(tmpdir(), "nurel-linked-state-"))
  removeLast(t, linked)
  await symlink(outside, path.join(linked, ".nurel"))
  await assert.rejects(proposeAgentChange(linked, filename, "nurel", { action: "disable", agent: "muse-review", reason: "r" }), /must stay inside the workspace/)
  await assert.rejects(access(path.join(outside, "agent-proposals")), /ENOENT/, "no directory was created outside")
})

test("what Approve writes is shown in full: a description, and an added agent's role, model and description", async (t) => {
  const { directory, filename } = await project(t)
  const long = `Reviews ${"carefully ".repeat(38)}`.trim()
  const described = await proposeAgentChange(directory, filename, "nurel", { action: "description", agent: "muse-review", description: long, reason: "clearer routing" })
  const details = proposalDetails(described)
  assert.ok(details.includes(long), "the whole proposed description")
  assert.match(details, /muse-review's description, which main reads to route work, becomes:/)
  assert.match(details, /Reason: clearer routing/)
  const added = await proposeAgentChange(directory, filename, "nurel", { action: "add", agent: "glm-chat", model: "lan/glm", role: "primary", description: "Talks plans through", reason: "a second voice" })
  assert.match(proposalDetails(added), /Adds glm-chat as a chat agent on lan\/glm\.\nIts description, which main reads to route work: Talks plans through/)
  const plain = await proposeAgentChange(directory, filename, "nurel", { action: "add", agent: "qwen-coder", model: "ollama/qwen", role: "coder", reason: "more hands" })
  assert.equal(plain.description, "more hands", "without a description the reason is the description, and the record says so")
  assert.match(proposalDetails(plain), /Adds qwen-coder as a coder on ollama\/qwen\.\nIts description, which main reads to route work: more hands/)
  await decideAgentProposal(directory, filename, plain.id, true)
  assert.equal((await loadRegistry(filename)).specialists["qwen-coder"].description, "more hands", "what was shown is what was written")
  for (const proposal of [{ action: "model", model: "ollama/qwen" }, { action: "role", role: "coder" }, { action: "enable" }, { action: "disable" }, { action: "remove" }])
    assert.match(proposalDetails({ agent: "muse-review", reason: "r", ...proposal }), /muse-review/)
})

test("one set of limits: a proposal the store would not show is refused when made", async (t) => {
  const { directory, filename } = await project(t)
  await assert.rejects(proposeAgentChange(directory, filename, "nurel", { action: "add", agent: "wordy", model: "ollama/qwen", description: "x".repeat(401), reason: "r" }), /description is 1-400 characters/)
  await assert.rejects(proposeAgentChange(directory, filename, "nurel", { action: "description", agent: "muse-review", description: "x".repeat(401), reason: "r" }), /description is 1-400 characters/)
  await assert.rejects(proposeAgentChange(directory, filename, "nurel", { action: "add", agent: "wordy", model: "ollama/qwen", reason: "x".repeat(401) }), /description is 1-400 characters/,
    "the reason standing in for a description keeps the description's limit")
  await assert.rejects(proposeAgentChange(directory, filename, "nurel", { action: "model", agent: "muse-review", model: `ollama/${"q".repeat(200)}`, reason: "r" }), /model is at most 200 characters/)
  assert.deepEqual(await loadAgentProposals(directory), [], "nothing was recorded")
})

test("a disabled agent cannot be moved onto a cloud model either", async (t) => {
  const { directory, filename } = await project(t)
  await assert.rejects(proposeAgentChange(directory, filename, "nurel", { action: "model", agent: "code-review", model: "openrouter/cloud", reason: "cheaper" }), /code-review would run on openrouter\/cloud, a cloud model/)
  await assert.rejects(proposeAgentChange(directory, filename, "nurel", { action: "add", agent: "cloud-coder", model: "openrouter/cloud", role: "coder", reason: "more" }), /a cloud model/)
  const registry = await loadRegistry(filename)
  registry.specialists["cloud-review"] = { kind: "agent", enabled: false, model: "openrouter/cloud", description: "cloud", steps: 32 }
  await saveRegistry(filename, registry)
  const renamed = await proposeAgentChange(directory, filename, "nurel", { action: "description", agent: "cloud-review", description: "Cloud review, off", reason: "clearer" })
  assert.equal(renamed.status, "pending", "a disabled agent the user put on a cloud model keeps it for changes that leave the model alone")
})

test("an approval interrupted after the registry changed is recorded truthfully on the next decision", async (t) => {
  for (const [decision, saved] of [[true, true], [false, true], [true, false], [false, false]]) {
    const { directory, filename } = await project(t)
    const proposal = await proposeAgentChange(directory, filename, "nurel", { action: "add", agent: "qwen-reviewer", model: "ollama/qwen", role: "primary", reason: "chat" })
    const before = await loadRegistry(filename)
    await decideAgentProposal(directory, filename, proposal.id, true)
    const after = await loadRegistry(filename)
    // Replay the record as it stood between the effect being recorded and the decision.
    await writeFile(path.join(directory, ".nurel", "agent-proposals", `${proposal.id}.json`), JSON.stringify({ ...proposal, status: "applying",
      effect: { before: null, after: after.specialists["qwen-reviewer"] } }))
    if (!saved) await saveRegistry(filename, before)
    const result = decideAgentProposal(directory, filename, proposal.id, decision)
    if (saved && !decision) await assert.rejects(result, /already applied before an interruption and is recorded as accepted/)
    else await result
    const stored = (await loadAgentProposals(directory)).find((item) => item.id === proposal.id)
    const present = Object.hasOwn((await loadRegistry(filename)).specialists, "qwen-reviewer")
    assert.equal(stored.status, saved || decision ? "accepted" : "rejected", `${decision ? "approve" : "reject"}, ${saved ? "saved" : "not saved"}`)
    assert.equal(present, stored.status === "accepted", "the record matches the registry")
  }
})
