import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createServer } from "node:http"
import { fileURLToPath } from "node:url"
import { saveRegistry, loadRegistry, validateRegistry, updateRegistry } from "../src/registry.js"
import { setEffort, effortReport, updateEffort, verifyEffort, recordEffort } from "../src/effort.js"
import { effortProfile, effortOptions, ollamaEffort } from "../src/effort-policy.js"
import effortPlugin from "../src/effort-plugin.js"
import { buildConfig } from "../src/config.js"
import { callSpecialist, doctor } from "../src/endpoints.js"
import { removeAgent } from "../src/agents.js"
import { prepareTui } from "../src/tui-config.js"
import { removeLast } from "./fixtures/remove-last.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
const cli = fileURLToPath(new URL("../src/entry.js", import.meta.url))

// Bounded waits for the race tests: a step that never happens fails with its name, and
// a held CLI child that exits early fails at once instead of leaving the test waiting.
function within(promise, ms, what) {
  let timer
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not happen within ${ms} ms`)), ms) })]).finally(() => clearTimeout(timer))
}

function heldChild(t, args) {
  const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] })
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL") })
  const errors = []
  child.stderr.on("data", (chunk) => errors.push(chunk))
  child.stdout.resume()
  const closed = once(child, "close").then(([code]) => ({ code, errors: Buffer.concat(errors).toString() }))
  return { closed, early: closed.then((result) => { throw new Error(`CLI exited before its held request: ${result.code} ${result.errors}`) }) }
}

function registry() {
  const data = structuredClone(example)
  data.providers.lan.models.glm.id = "/weights/GLM-5.3-Flash.gguf"
  data.specialists["code-review"].model = data.main
  data.specialists["code-review"].enabled = true
  return data
}

async function temporary(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-effort-"))
  removeLast(t, directory)
  return path.join(directory, "workflow.json")
}

test("effort uses exact model levels, separates roles sharing an alias and rejects unsupported changes", () => {
  const original = registry()
  const main = setEffort(original, "main", "high")
  const both = setEffort(main, "code-review", "low")
  assert.equal(original.effort, undefined)
  assert.deepEqual(both.effort, { nurel: "high", "code-review": "low" })
  assert.deepEqual(both.providers, original.providers)
  assert.deepEqual(both.specialists, original.specialists)
  assert.equal(effortReport(original, "main")[0].effective, "default (model max)")
  assert.equal(effortReport(both, "code-review")[0].effective, "low")
  assert.throws(() => setEffort(both, "main", "medium"), /Unsupported effort/)
  assert.throws(() => setEffort(both, "main", "off"), /Unsupported effort/)
  assert.throws(() => setEffort(both, "missing", "high"), /Unknown effort target/)
  assert.throws(() => setEffort(both, "main", undefined), /required/)
  assert.throws(() => setEffort(both, "image-to-text", "high"), /verified effort profile/)
  assert.deepEqual(setEffort(both, "main", "default").effort, { "code-review": "low" })
  assert.deepEqual(removeAgent(both, "code-review").effort, { nurel: "high" })
})

test("effort profiles are validated and unknown models require explicitly declared support", () => {
  const data = registry()
  data.providers.lan.models.glm.id = "custom-model"
  assert.equal(effortReport(data, "main")[0].supported, false)
  data.providers.lan.models.glm.effort = { levels: ["low", "medium", "high"], default: "medium", transport: "openai" }
  assert.equal(effortReport(validateRegistry(data), "main")[0].effective, "default (model medium)")
  assert.equal(setEffort(data, "main", "high").effort.nurel, "high")
  for (const profile of [{ levels: [] }, { levels: ["low", "low"] }, { levels: ["low"], default: "max" }, { levels: ["low"], transport: "made-up" }])
    assert.throws(() => validateRegistry({ ...data, providers: { ...data.providers, lan: { ...data.providers.lan, models: { glm: { ...data.providers.lan.models.glm, effort: profile } } } } }), /effort/)
  assert.throws(() => validateRegistry({ ...data, effort: { missing: "high" } }), /Unknown effort target/)
})

for (const [id, template, profile] of [
  ["deepseek-v4.1-flash", { thinking: false, enable_thinking: false }],
  ["deepseek-v4.1-flash", { reasoning_effort: "max" }],
  ["GLM-5.3-Flash", { reasoning_effort: "high" }],
  ["custom-model", { thinking_budget: 256 }, { levels: ["low", "high"], default: "high",
    kwargs: { low: { thinking_budget: 128 }, high: { thinking_budget: 256 } } }],
]) test(`Default effort label respects ${id} template controls ${JSON.stringify(template)}`, () => {
  const data = registry()
  const model = data.providers.lan.models.glm
  Object.assign(model, { id, body: { reasoning_effort: "high", chat_template_kwargs: template }, ...(profile ? { effort: profile } : {}) })
  const original = structuredClone(data)
  const declared = effortProfile(data.providers.lan, model)
  for (const target of ["main", "code-review"]) {
    const row = effortReport(data, target)[0]
    assert.equal(row.effective, "default (model configuration)")
    assert.equal(row.defaultLabel, row.effective, "the Default option uses the same label even when another level is selected")
    assert.deepEqual(row.levels, declared.levels)
    assert.equal(row.default, "high", "template verification keeps the declared body default")
    assert.deepEqual(effortOptions(row, "default", model.body), model.body, "reporting leaves request defaults untouched")
    const explicit = effortReport(setEffort(data, target, "high"), target)[0]
    assert.equal(explicit.effective, "high")
    assert.equal(explicit.defaultLabel, row.defaultLabel)
  }
  assert.deepEqual(data, original, "reporting never edits the registry")
})

test("unrelated template settings keep the advertised effort default label", () => {
  const data = registry()
  data.providers.lan.models.glm.body = { chat_template_kwargs: { preserve_thinking: true } }
  const row = effortReport(data, "main")[0]
  assert.equal(row.effective, "default (model max)")
})

test("native effort hot reloads on each turn without altering messages, slot routing or output budgets", async (t) => {
  const filename = await temporary(t)
  const data = registry()
  data.effort = { nurel: "high", "code-review": "low" }
  await saveRegistry(filename, data)
  const config = buildConfig(data, filename, path.dirname(filename))
  const options = config.plugin.find(([url]) => url.endsWith("effort-plugin.js"))[1]
  const hooks = await effortPlugin({}, options)
  const invoke = async (agent) => {
    const output = { maxOutputTokens: undefined, options: { id_slot: 1, cache_prompt: true, chat_template_kwargs: { preserve_thinking: true } } }
    const input = { agent, model: { providerID: "lan", id: "glm" }, message: { parts: [{ text: "unchanged history" }] } }
    const before = structuredClone(input)
    await hooks["chat.params"](input, output)
    assert.deepEqual(input, before)
    assert.equal(output.options.id_slot, 1)
    assert.equal(output.options.cache_prompt, true)
    assert.equal(output.options.chat_template_kwargs.preserve_thinking, true)
    assert.equal(output.maxOutputTokens, undefined)
    return output.options
  }
  assert.equal((await invoke("nurel")).reasoning_effort, "high")
  assert.equal((await invoke("code-review")).reasoning_effort, "low")
  await updateEffort(filename, { machine: true }, "code-review", "max")
  assert.equal((await invoke("code-review")).chat_template_kwargs.reasoning_effort, "max")
  assert.equal((await invoke("nurel")).reasoning_effort, "high")
  await updateEffort(filename, { machine: true }, "main", "default")
  assert.deepEqual(await invoke("nurel"), { id_slot: 1, cache_prompt: true, chat_template_kwargs: { preserve_thinking: true } })
  const ui = await prepareTui(data, {}, true, filename)
  t.after(ui.cleanup)
  assert.equal(ui.env.NUREL_WORKFLOW_REGISTRY, filename)
  assert.equal(JSON.parse(await readFile(ui.tuiConfig, "utf8")).plugin[0][1].registry, filename)
})

test("effort CLI persists updates, reports defaults, and leaves invalid requests unchanged", async (t) => {
  const filename = await temporary(t)
  await saveRegistry(filename, registry())
  const workspace = path.dirname(filename)
  const run = async (...args) => {
    const child = spawn(process.execPath, [cli, "--registry", filename, "--workspace", workspace, "effort", ...args], { stdio: ["ignore", "pipe", "pipe"] })
    const output = []
    const errors = []
    child.stdout.on("data", (chunk) => output.push(chunk))
    child.stderr.on("data", (chunk) => errors.push(chunk))
    const [code] = await once(child, "close")
    return { code, text: Buffer.concat(output).toString(), error: Buffer.concat(errors).toString() }
  }
  assert.equal((await run("set", "main", "high")).code, 0)
  assert.equal((await run("set", "code-review", "max")).code, 0)
  // The levels are this project's; the defaults, every other project's, stay.
  assert.deepEqual((await loadRegistry(filename, workspace)).effort, { nurel: "high", "code-review": "max" })
  assert.equal((await loadRegistry(filename)).effort, undefined)
  const before = await readFile(filename, "utf8")
  const invalid = await run("set", "main", "medium")
  assert.equal(invalid.code, 1)
  assert.match(invalid.error, /Unsupported effort/)
  assert.equal(await readFile(filename, "utf8"), before)
  assert.equal((await run("reset", "main")).code, 0)
  assert.equal(JSON.parse((await run("show", "main")).text)[0].effective, "default (model max)")
})

test("text specialists and OpenRouter use the configured effort without inventing a generation cap", async (t) => {
  const filename = await temporary(t)
  const data = registry()
  data.specialists.reader = { kind: "text", model: "lan/glm", enabled: true }
  data.effort = { reader: "high" }
  const calls = []
  const response = await callSpecialist(data, "reader", { prompt: "Summarize." }, path.dirname(filename), {}, async (url, init) => {
    calls.push(JSON.parse(init.body))
    return Response.json({ choices: [{ message: { content: "Summary" } }] })
  })
  assert.match(response.content[0].text, /Summary/)
  assert.equal(calls[0].reasoning_effort, "high")
  assert.equal(calls[0].max_tokens, undefined)
  assert.deepEqual(effortOptions(effortProfile({ kind: "openrouter" }, data.providers.lan.models.glm), "high", { reasoning: { exclude: false }, temperature: 0.2 }),
    { reasoning: { exclude: false, effort: "high" }, temperature: 0.2 })
})

// The reviewer's report: a text helper launched at effort high kept sending high after the project chose
// default, because the MCP server fell back to the launch's level when the view had none.
test("the MCP server's specialist requests take this project's effort as saved now, default meaning none", async (t) => {
  const filename = await temporary(t)
  const workspace = path.dirname(filename)
  const sent = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    sent.push(JSON.parse(Buffer.concat(chunks).toString()).reasoning_effort ?? "none")
    response.setHeader("content-type", "application/json")
    response.end(JSON.stringify({ choices: [{ message: { content: "Summary" } }] }))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const data = registry()
  data.providers.lan.baseURL = `http://127.0.0.1:${server.address().port}/v1`
  data.specialists.reader = { kind: "text", model: "lan/glm", enabled: true }
  data.effort = { reader: "high" }
  await saveRegistry(filename, data)
  const child = spawn(process.execPath, [fileURLToPath(new URL("../src/mcp.js", import.meta.url)), "--registry", filename, "--workspace", workspace], { stdio: ["pipe", "pipe", "pipe"] })
  t.after(() => child.kill())
  const replies = []
  const waiting = { next: Promise.withResolvers() }
  child.stdout.on("data", (chunk) => chunk.toString().split("\n").filter(Boolean).forEach((line) => { replies.push(JSON.parse(line)); waiting.next.resolve() }))
  const ask = async (id) => {
    waiting.next = Promise.withResolvers()
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "specialist_reader", arguments: { prompt: "Summarize." } } })}\n`)
    await within(waiting.next.promise, 10000, `reply ${id}`)
  }
  await ask(1)
  await updateEffort(filename, { workspace }, "reader", "default")
  await ask(2)
  assert.deepEqual(replies.map((reply) => reply.result?.content?.[0]?.text), ["Summary", "Summary"], JSON.stringify(replies))
  assert.deepEqual(sent, ["high", "none"])
})

test("template verification tests GLM effort without inference and detects an ignored level", async () => {
  const calls = []
  const transport = async (url, init) => {
    assert.equal(url, "http://192.168.231.21:8080/apply-template")
    const body = JSON.parse(init.body)
    calls.push(body)
    const level = body.chat_template_kwargs.reasoning_effort
    assert.equal(body.reasoning_effort, level)
    return Response.json({ prompt: `<|system|>Reasoning Effort: ${level[0].toUpperCase()}${level.slice(1)}<|user|>Effort capability check.` })
  }
  assert.equal((await verifyEffort(registry(), "main", {}, transport)).verified, true)
  assert.equal(calls.length, 3)
  assert.ok(calls.every((call) => call.id_slot === undefined && call.max_tokens === undefined))
  await assert.rejects(verifyEffort(registry(), "main", {}, async () => Response.json({ prompt: "Reasoning Effort: Max" })), /did not apply reasoning_effort=low/)
})

test("effort plugin keeps the last valid settings while the registry is mid-edit and skips unsupported stored levels", async (t) => {
  const filename = await temporary(t)
  const data = registry()
  data.effort = { nurel: "high" }
  await saveRegistry(filename, data)
  const options = buildConfig(data, filename, path.dirname(filename)).plugin.find(([url]) => url.endsWith("effort-plugin.js"))[1]
  const hooks = await effortPlugin({}, options)
  const invoke = async () => {
    const output = { options: { id_slot: 0 } }
    await hooks["chat.params"]({ agent: "nurel", model: { providerID: "lan", id: "glm" } }, output)
    return output.options
  }
  assert.equal((await invoke()).reasoning_effort, "high")
  await writeFile(filename, '{ "version": 1, "effort": ')
  assert.equal((await invoke()).reasoning_effort, "high")
  await saveRegistry(filename, { ...data, effort: { nurel: "ultra" } })
  assert.deepEqual(await invoke(), { id_slot: 0 })
})

// Each project's turns take the levels chosen there: the plugin reads the project its launch is for, from
// any instance of it (a coder's worktree too), and a level chosen in one project leaves another's as it was.
test("effort applies each project's own levels, read for the launch's project from any of its instances", async (t) => {
  const filename = await temporary(t)
  const [a, b] = ["a", "b"].map((name) => path.join(path.dirname(filename), name))
  await Promise.all([a, b, path.join(a, "worktree")].map((folder) => mkdir(folder, { recursive: true })))
  const data = registry()
  data.effort = { nurel: "low" }
  await saveRegistry(filename, data)
  const level = async (workspace) => {
    const hooks = await effortPlugin({ directory: path.join(a, "worktree") }, buildConfig(data, filename, workspace).plugin.find(([url]) => url.endsWith("effort-plugin.js"))[1])
    const output = { options: {} }
    await hooks["chat.params"]({ agent: "nurel", model: { providerID: "lan", id: "glm" } }, output)
    return output.options.reasoning_effort
  }
  assert.deepEqual([await level(a), await level(b)], ["low", "low"])
  await updateEffort(filename, { workspace: a }, "main", "high")
  assert.deepEqual([await level(a), await level(b)], ["high", "low"])
  await updateEffort(filename, { workspace: b }, "main", "default")
  assert.deepEqual([await level(a), await level(b)], ["high", undefined], "B's default means no level, whatever the shared one")
})

test("concurrent effort changes from several harness processes are all kept", async (t) => {
  const filename = await temporary(t)
  await saveRegistry(filename, registry())
  // Each change reads, edits and replaces the whole registry; without serialization a later
  // writer drops an earlier writer's change (seen when the TUI and a reviewer turn overlap).
  await Promise.all([updateEffort(filename, { machine: true }, "main", "high"), updateEffort(filename, { machine: true }, "code-review", "max"), updateEffort(filename, { machine: true }, "main", "high")])
  assert.deepEqual((await loadRegistry(filename)).effort, { nurel: "high", "code-review": "max" })
})

test("a slow CLI registry change never overwrites an effort change saved while it waited", async (t) => {
  const filename = await temporary(t)
  const held = Promise.withResolvers()
  const entered = Promise.withResolvers()
  // A model server whose inventory answer is held, as a slow LAN server's would be.
  const server = createServer(async (request, response) => {
    entered.resolve()
    await held.promise
    response.setHeader("content-type", "application/json")
    response.end(JSON.stringify({ data: [{ id: "/weights/GLM-5.3-Flash-new.gguf" }] }))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const data = registry()
  data.providers.lan.baseURL = `http://127.0.0.1:${server.address().port}/v1`
  await saveRegistry(filename, data)
  const child = heldChild(t, [cli, "--registry", filename, "discover", "lan", "--select-main"])
  await within(Promise.race([entered.promise, child.early]), 10000, "the held discovery request")
  await updateEffort(filename, { machine: true }, "code-review", "max")
  held.resolve()
  const result = await within(child.closed, 10000, "discovery exit")
  assert.equal(result.code, 0, result.errors)
  const saved = await loadRegistry(filename)
  assert.equal(saved.providers.lan.models.glm.id, "/weights/GLM-5.3-Flash-new.gguf")
  assert.deepEqual(saved.effort, { "code-review": "max" }, "the discovery save kept the effort change made while it waited")
})

test("discovery refuses to apply an inventory to a main model or catalog that changed while it waited", async (t) => {
  const filename = await temporary(t)
  const hold = { gate: Promise.withResolvers(), entered: Promise.withResolvers() }
  const server = createServer(async (request, response) => {
    hold.entered.resolve()
    await hold.gate.promise
    response.setHeader("content-type", "application/json")
    response.end(JSON.stringify({ data: [{ id: "/weights/GLM-5.3-Flash-new.gguf" }] }))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const data = registry()
  data.providers.lan.baseURL = `http://127.0.0.1:${server.address().port}/v1`
  data.providers.lan.models.other = { ...data.providers.lan.models.glm, id: "/weights/other.gguf" }
  await saveRegistry(filename, data)
  const discoverWhile = async (change) => {
    Object.assign(hold, { gate: Promise.withResolvers(), entered: Promise.withResolvers() })
    const child = heldChild(t, [cli, "--registry", filename, "discover", "lan", "--select-main"])
    await within(Promise.race([hold.entered.promise, child.early]), 10000, "the held discovery request")
    await updateRegistry(filename, change, { machine: true })
    hold.gate.resolve()
    return within(child.closed, 10000, "discovery exit")
  }
  const switched = await discoverWhile((current) => { current.main = "lan/other"; return current })
  assert.equal(switched.code, 1)
  assert.match(switched.errors, /main model or its server changed during discovery/)
  const saved = await loadRegistry(filename)
  assert.deepEqual([saved.main, saved.providers.lan.models.other.id, saved.providers.lan.models.glm.id], ["lan/other", "/weights/other.gguf", "/weights/GLM-5.3-Flash.gguf"])
  await updateRegistry(filename, (current) => { current.main = "lan/glm"; return current }, { machine: true })
  // Same URL and ID, but a different credential can select a different catalog.
  const credential = await discoverWhile((current) => { current.providers.lan.apiKeyEnv = "OTHER_KEY"; return current })
  assert.equal(credential.code, 1)
  assert.match(credential.errors, /main model or its server changed during discovery/)
  assert.equal((await loadRegistry(filename)).providers.lan.models.glm.id, "/weights/GLM-5.3-Flash.gguf")
})

test("context --save applies only the limits it read, keeps concurrent changes and refuses a model that moved", async (t) => {
  const filename = await temporary(t)
  const gates = []
  const arrivals = { next: Promise.withResolvers() }
  // A llama.cpp server whose slot report is held until the test has changed the registry.
  const server = createServer(async (request, response) => {
    const gate = Promise.withResolvers()
    gates.push(gate)
    arrivals.next.resolve()
    await gate.promise
    response.setHeader("content-type", "application/json")
    response.end(JSON.stringify(request.url.includes("slots") ? [{ id: 0, n_ctx: 131072 }, { id: 1, n_ctx: 131072 }] : { default_generation_settings: { n_ctx: 131072, params: { n_predict: -1 } } }))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const data = registry()
  data.providers.lan.baseURL = `http://127.0.0.1:${server.address().port}/v1`
  await saveRegistry(filename, data)
  const save = async (change) => {
    arrivals.next = Promise.withResolvers()
    const child = heldChild(t, [cli, "--registry", filename, "context", "lan", "--save"])
    await within(Promise.race([arrivals.next.promise, child.early]), 10000, "the held context read")
    await change()
    // Later reads in the same command (for example /props) are released as they arrive.
    const release = setInterval(() => { for (const gate of gates.splice(0)) gate.resolve() }, 10)
    try {
      return await within(child.closed, 10000, "context --save exit")
    } finally {
      clearInterval(release)
    }
  }
  const kept = await save(() => updateEffort(filename, { machine: true }, "code-review", "max"))
  assert.equal(kept.code, 0, kept.errors)
  const saved = await loadRegistry(filename)
  assert.equal(saved.providers.lan.models.glm.context, 131072)
  assert.deepEqual(saved.effort, { "code-review": "max" })
  const moved = await save(() => updateRegistry(filename, (current) => { current.providers.lan.models.glm.id = "/weights/other.gguf"; return current }, { machine: true }))
  assert.equal(moved.code, 1)
  assert.match(moved.errors, /lan\/glm changed while its context was read; run context again/)
  assert.equal((await loadRegistry(filename)).providers.lan.models.glm.id, "/weights/other.gguf")
  // A manual limit set while the read was held is the user's decision; the old reading must not replace it.
  const manual = await save(() => updateRegistry(filename, (current) => { Object.assign(current.providers.lan.models.glm, { contextMode: "manual", context: 65536 }); return current }, { machine: true }))
  assert.equal(manual.code, 1)
  assert.match(manual.errors, /changed while its context was read/)
  assert.deepEqual([(await loadRegistry(filename)).providers.lan.models.glm.contextMode, (await loadRegistry(filename)).providers.lan.models.glm.context], ["manual", 65536])
  // A slot moved while held has a different allocation; the old slot's limit must not land on it.
  await updateRegistry(filename, (current) => { Object.assign(current.providers.lan.models.glm, { contextMode: undefined, context: 32768 }); delete current.providers.lan.models.glm.contextMode; return current }, { machine: true })
  const slotted = await save(() => updateRegistry(filename, (current) => { current.providers.lan.parallelSlots = 2; current.providers.lan.models.glm.slot = 1; return current }, { machine: true }))
  assert.equal(slotted.code, 1)
  assert.match(slotted.errors, /changed while its context was read/)
  assert.deepEqual([(await loadRegistry(filename)).providers.lan.models.glm.slot, (await loadRegistry(filename)).providers.lan.models.glm.context], [1, 32768])
  // A reading taken under another account belongs to that account's allocation.
  const account = await save(() => updateRegistry(filename, (current) => { current.providers.lan.apiKeyEnv = "OTHER_KEY"; return current }, { machine: true }))
  assert.equal(account.code, 1)
  assert.match(account.errors, /changed while its context was read/)
  assert.equal((await loadRegistry(filename)).providers.lan.models.glm.context, 32768)
})

// DeepSeek V4.1 Flash's live template (2026-10-11): thinking defaults on, "max" adds a preamble
// before the system prompt, thinking:false closes the think block, and other levels change nothing.
function deepseek() {
  const data = registry()
  data.providers.lan.models.glm.id = "deepseek-v4.1-flash"
  data.providers.lan.models.glm.effort = { levels: ["off", "high", "max"], default: "high", transport: "llama.cpp", prefixChanges: true, kwargs: { off: { thinking: false } } }
  return validateRegistry(data)
}
const deepseekTemplate = (body) => {
  const kwargs = body.chat_template_kwargs ?? {}
  return `<bos>${kwargs.reasoning_effort === "max" ? "Reasoning Effort: Absolute maximum.\n" : ""}<User>check<Assistant>${kwargs.thinking === false ? "</think>" : "<think>"}`
}

test("an effort level can send the exact chat template variables its model reads instead of reasoning_effort", async (t) => {
  const data = deepseek()
  const profile = effortReport(data, "main")[0]
  assert.deepEqual(effortOptions(profile, "off", { id_slot: 0, chat_template_kwargs: { preserve_thinking: true } }),
    { id_slot: 0, chat_template_kwargs: { preserve_thinking: true, thinking: false } }, "no reasoning_effort the template would ignore")
  assert.equal(effortOptions(profile, "max", {}).chat_template_kwargs.reasoning_effort, "max")
  assert.deepEqual(effortOptions(profile, "off", { reasoning_effort: "max", reasoningEffort: "max", chat_template_kwargs: { reasoning_effort: "max", preserve_thinking: true } }),
    { chat_template_kwargs: { preserve_thinking: true, thinking: false } }, "an effort from model body defaults cannot contradict a mapped level")
  const filename = await temporary(t)
  data.effort = { nurel: "off" }
  await saveRegistry(filename, data)
  const hooks = await effortPlugin({}, buildConfig(data, filename, path.dirname(filename)).plugin.find(([url]) => url.endsWith("effort-plugin.js"))[1])
  const invoke = async () => {
    const output = { options: {} }
    await hooks["chat.params"]({ agent: "nurel", model: { providerID: "lan", id: "glm" } }, output)
    return output.options
  }
  assert.deepEqual(await invoke(), { chat_template_kwargs: { thinking: false } }, "the SDK's camel-case reasoningEffort is not set for a mapped level")
  await updateEffort(filename, { machine: true }, "main", "max")
  assert.equal((await invoke()).reasoningEffort, "max")
  const invalid = (kwargs, transport = "llama.cpp") => () => validateRegistry({ ...data, providers: { ...data.providers, lan: { ...data.providers.lan,
    models: { ...data.providers.lan.models, glm: { ...data.providers.lan.models.glm, effort: { ...data.providers.lan.models.glm.effort, transport, kwargs } } } } } })
  assert.throws(invalid({ low: { thinking: false } }), /not one of the effort levels/)
  assert.throws(invalid({ off: {} }), /nonempty object/)
  assert.throws(invalid({ off: { thinking: { nested: true } } }), /plain values/)
  assert.throws(invalid({ off: { thinking: false } }, "openai"), /needs the llama.cpp effort transport/)
})

test("template verification checks any llama.cpp model's levels without inference and names an ignored level", async () => {
  const calls = []
  const transport = async (url, init) => {
    assert.equal(url, "http://192.168.231.21:8080/apply-template")
    const body = JSON.parse(init.body)
    calls.push(body)
    return Response.json({ prompt: deepseekTemplate(body) })
  }
  assert.deepEqual((await verifyEffort(deepseek(), "main", {}, transport)).levels, ["off", "high", "max"])
  assert.equal(calls.length, 4, "one render with no effort, then one per level")
  assert.ok(calls.every((call) => call.id_slot === undefined && call.max_tokens === undefined))
  const ignored = deepseek()
  ignored.providers.lan.models.glm.effort = { levels: ["low", "high", "max"], default: "high", transport: "llama.cpp" }
  await assert.rejects(verifyEffort(ignored, "main", {}, async (_url, init) => Response.json({ prompt: deepseekTemplate(JSON.parse(init.body)) })), /ignored effort low: the rendered prompt is unchanged/)
  const unconfigured = deepseek()
  delete unconfigured.providers.lan.models.glm.effort
  unconfigured.providers.lan.models.glm.id = "another-open-model"
  await assert.rejects(verifyEffort(unconfigured, "main", {}, transport), /has no effort levels configured/)
})

for (const target of ["main", "code-review"]) for (const template of [undefined, { thinking: false, enable_thinking: false }])
  test(`template verification keeps the declared default for ${target} with a body max default${template ? " and thinking override" : ""}`, async () => {
    const data = deepseek()
    delete data.providers.lan.models.glm.effort
    data.providers.lan.models.glm.body = { reasoning_effort: "max", ...(template ? { chat_template_kwargs: template } : {}) }
    assert.equal(effortReport(data, target)[0].default, "max", "the displayed default still describes the model body")
    const original = structuredClone(data)
    const calls = []
    const verified = await verifyEffort(data, target, {}, async (_url, init) => {
      const body = JSON.parse(init.body)
      calls.push(body)
      return Response.json({ prompt: deepseekTemplate(body) })
    })
    assert.equal(verified.verified, true)
    assert.deepEqual(verified.levels, ["off", "high", "max"])
    assert.equal(calls.length, 4)
    assert.equal(calls[0].reasoning_effort, undefined, "template probes intentionally omit model body defaults")
    assert.equal(calls[0].chat_template_kwargs, undefined)
    assert.ok(calls.every((call) => call.id_slot === undefined && call.max_tokens === undefined))
    assert.deepEqual(data, original, "verification does not edit model or role configuration")
  })

test("template verification still rejects an ignored level with a body max default", async () => {
  const data = deepseek()
  data.providers.lan.models.glm.body = { reasoning_effort: "max" }
  data.providers.lan.models.glm.effort = { levels: ["low", "high", "max"], default: "high", transport: "llama.cpp" }
  await assert.rejects(verifyEffort(data, "main", {}, async (_url, init) => Response.json({ prompt: deepseekTemplate(JSON.parse(init.body)) })),
    /ignored effort low: the rendered prompt is unchanged/)
})

test("main's effort levels follow the model the session switched to, and fall back to the registry's main", () => {
  const data = registry()
  data.providers.cloud = { kind: "openrouter", baseURL: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY",
    models: { coder: { id: "vendor/coder", tools: true, effort: { levels: ["low", "high", "xhigh"], default: "high" } } } }
  const switched = effortReport(data, "main", "cloud/coder")[0]
  assert.equal(switched.model, "cloud/coder")
  assert.deepEqual(switched.levels, ["low", "high", "xhigh"])
  assert.equal(setEffort(data, "main", "xhigh", "cloud/coder").effort.nurel, "xhigh", "a level only the switched model has can be chosen")
  for (const session of [undefined, "missing/model", "cloud/absent"])
    assert.equal(effortReport(data, "main", session)[0].model, data.main, `session ${session}`)
})

test("known families get /effort levels without configuration, and a registry profile replaces them", async () => {
  const data = deepseek()
  delete data.providers.lan.models.glm.effort
  const built = effortReport(data, "main")[0]
  assert.deepEqual([built.levels, built.default, built.transport, built.prefixChanges], [["off", "high", "max"], "high", "llama.cpp", true])
  assert.deepEqual(effortOptions(built, "off", {}), { chat_template_kwargs: { thinking: false, enable_thinking: false } })
  assert.deepEqual(effortOptions(built, "max", {}).chat_template_kwargs, { thinking: true, enable_thinking: true, reasoning_effort: "max" })
  // A model body that turns thinking off is overridden by an explicit level, and kept for Default.
  const off = { chat_template_kwargs: { thinking: false, enable_thinking: false } }
  assert.deepEqual(effortOptions(built, "high", off), { chat_template_kwargs: { thinking: true, enable_thinking: true } })
  assert.deepEqual(effortOptions(built, "max", off).chat_template_kwargs, { thinking: true, enable_thinking: true, reasoning_effort: "max" })
  assert.deepEqual(effortOptions(built, "default", off), off)
  const calls = []
  const rendered = await verifyEffort(data, "main", {}, async (_url, init) => { calls.push(JSON.parse(init.body)); return Response.json({ prompt: deepseekTemplate(JSON.parse(init.body)) }) })
  assert.deepEqual(rendered.levels, ["off", "high", "max"])
  const glm = registry()
  glm.providers.lan.models.glm.id = "/nvme/GLM-5.3-Flash-GGUF/UD-IQ4_XS/GLM-5.3-Flash-UD-IQ4_XS-00001-of-00005.gguf"
  assert.deepEqual(effortReport(glm, "main")[0].levels, ["low", "high", "max"])
  const ollama = registry()
  ollama.providers.ollama.models.glimmer = { id: "muse-glimmer:latest", tools: true }
  ollama.providers.ollama.models.deepseek = { id: "deepseek-v4-flash", tools: true }
  assert.equal(effortReport({ ...ollama, main: "ollama/deepseek" }, "main")[0].supported, false, "the DeepSeek template variables are a llama.cpp detail")
  const configured = deepseek()
  configured.providers.lan.models.glm.effort = { levels: ["high", "max"], default: "high", transport: "llama.cpp" }
  assert.deepEqual(effortReport(configured, "main")[0].levels, ["high", "max"])
  // A hand-written GLM profile keeps the warning that a change rereads the whole cached prompt.
  glm.providers.lan.models.glm.effort = { levels: ["low", "high", "max"], transport: "llama.cpp" }
  assert.equal(effortReport(glm, "main")[0].prefixChanges, true)
  glm.providers.lan.models.glm.effort.prefixChanges = false
  assert.equal(effortReport(glm, "main")[0].prefixChanges, false, "unless it turns the warning off")
})

test("Ollama's advertised thinking levels become a model's effort levels once, and verify without inference", async (t) => {
  assert.deepEqual(ollamaEffort({ values: [false, "low", "medium", "high", "max"], default: "high" }),
    { levels: ["none", "low", "medium", "high", "max"], default: "high", transport: "openai", source: "ollama" })
  assert.deepEqual(ollamaEffort({ values: [false, true], default: true }), { levels: ["none", "high"], default: "high", transport: "openai", source: "ollama" })
  for (const thinking of [undefined, {}, { values: [true] }, { values: "high" }]) assert.equal(ollamaEffort(thinking), undefined)
  const data = registry()
  data.providers.ollama.models.glimmer = { id: "muse-glimmer:latest", tools: true }
  data.specialists["muse-review"] = { kind: "agent", role: "reviewer", enabled: true, model: "ollama/glimmer", description: "Review" }
  const advertised = { capabilities: ["completion", "tools", "thinking"], thinking: { values: [false, "low", "medium", "high", "max"], default: "high" } }
  const transport = async (url) => url.endsWith("/api/tags") ? Response.json({ models: [{ name: "muse-glimmer:latest" }, { name: "local-qwen" }] })
    : url.endsWith("/api/show") ? Response.json(advertised) : Response.json({ data: [{ id: data.providers.lan.models.glm.id }] })
  const checked = (await doctor(validateRegistry(data), false, {}, transport)).find((item) => item.model === "ollama/glimmer")
  assert.deepEqual(checked.effort.levels, ["none", "low", "medium", "high", "max"])
  const recorded = recordEffort(data, [checked])
  assert.deepEqual(effortReport(recorded, "muse-review")[0].levels, ["none", "low", "medium", "high", "max"])
  assert.equal(effortOptions(effortReport(recorded, "muse-review")[0], "none", {}).reasoning_effort, "none")
  assert.equal(recorded.providers.ollama.models.glimmer.effort.observed, undefined, "only the levels are stored")
  assert.equal((await doctor(recorded, false, {}, transport)).find((item) => item.model === "ollama/glimmer").effort, undefined, "an unchanged list is not rewritten")
  // Ollama's list changed: recorded levels follow it. A hand-written profile is never replaced.
  advertised.thinking = { values: [false, "low", "high"], default: "low" }
  const refreshed = (await doctor(recorded, false, {}, transport)).find((item) => item.model === "ollama/glimmer")
  assert.deepEqual(recordEffort(recorded, [refreshed]).providers.ollama.models.glimmer.effort, { levels: ["none", "low", "high"], default: "low", transport: "openai", source: "ollama" })
  recorded.providers.ollama.models.glimmer.effort = { levels: ["low", "high"], transport: "openai" }
  assert.deepEqual(recordEffort(recorded, [refreshed]).providers.ollama.models.glimmer.effort.levels, ["low", "high"])
  assert.equal((await doctor(recorded, false, {}, transport)).find((item) => item.model === "ollama/glimmer").effort, undefined)
  // A successful read without levels retires recorded ones; a hand-written profile stays.
  delete advertised.thinking
  const auto = recordEffort(data, [checked])
  const gone = (await doctor(auto, false, {}, transport)).find((item) => item.model === "ollama/glimmer")
  assert.equal(recordEffort(auto, [gone]).providers.ollama.models.glimmer.effort, undefined)
  assert.equal((await doctor(recorded, false, {}, transport)).find((item) => item.model === "ollama/glimmer").effort, undefined)
  advertised.thinking = { values: [false, "low", "medium", "high", "max"], default: "high" }
  // Edited while the launch was checking: another server, another model, or a removed alias get nothing.
  for (const change of [
    (next) => { next.providers.ollama.baseURL = "http://replacement.invalid/v1" },
    (next) => { next.providers.ollama.models.glimmer.id = "other-model:latest" },
    (next) => { delete next.providers.ollama.models.glimmer; delete next.specialists["muse-review"] },
  ]) {
    const next = structuredClone(data)
    change(next)
    assert.equal(recordEffort(next, [checked]).providers.ollama.models.glimmer?.effort, undefined)
  }
  assert.deepEqual((await verifyEffort(recordEffort(data, [checked]), "muse-review", {}, transport)).method, "Ollama /api/show thinking levels; no inference")
  await assert.rejects(verifyEffort(recorded, "muse-review", {}, async () => Response.json({ thinking: { values: [false, "high"] } })),
    /Ollama does not list low for muse-glimmer:latest; it accepts none, high/)
})

test("Default names the level a model body already sets", () => {
  const data = registry()
  data.providers.ollama.models.vision = { id: "qwen3.5:35b", vision: true, body: { reasoning_effort: "none" }, effort: { levels: ["none", "high"], default: "high", transport: "openai", source: "ollama" } }
  data.specialists["image-to-text"] = { ...data.specialists["image-to-text"], enabled: true, model: "ollama/vision" }
  const row = effortReport(validateRegistry(data), "image-to-text")[0]
  assert.equal(row.default, "none")
  assert.equal(row.effective, "default (model none)")
})

test("a native model's body reasoning_effort reaches the compatible SDK under its camel-case name", async (t) => {
  const data = registry()
  data.providers.ollama.models.review = { id: "local-qwen", tools: true, body: { reasoning_effort: "none" },
    effort: { levels: ["none", "high"], default: "high", transport: "openai", source: "ollama" } }
  data.specialists["code-review"].model = "ollama/review"
  const filename = await temporary(t)
  await saveRegistry(filename, data)
  const config = buildConfig(data, filename, path.dirname(filename))
  assert.deepEqual(config.provider.ollama.models.review.options, { reasoning_effort: "none", reasoningEffort: "none" })
  const hooks = await effortPlugin({}, config.plugin.find(([url]) => url.endsWith("effort-plugin.js"))[1])
  const invoke = async () => {
    const output = { options: { ...config.provider.ollama.models.review.options } }
    await hooks["chat.params"]({ agent: "code-review", model: { providerID: "ollama", id: "review" } }, output)
    return output.options
  }
  assert.equal((await invoke()).reasoningEffort, "none", "Default keeps the body's level")
  await updateEffort(filename, { machine: true }, "code-review", "high")
  assert.equal((await invoke()).reasoningEffort, "high", "an explicit level replaces it")
})

test("solo Ollama keeps auxiliary generation off and scopes routine effort to the current user turn", async (t) => {
  const filename = await temporary(t)
  const model = { id: "local:latest", tools: true, context: 32768, effort: ollamaEffort({ values: [false, true], default: true }) }
  const data = validateRegistry({ version: 1, main: "local/model", providers: { local: { kind: "ollama", baseURL: "http://127.0.0.1:11434/v1", models: { model } } }, specialists: {} })
  await saveRegistry(filename, data)
  const config = buildConfig(data, filename, path.dirname(filename), {}, new Set(), { headless: true })
  assert.equal(config.agent.title.disable, true)
  assert.equal(config.agent.summary.disable, true)
  assert.equal(config.plugin.find(([url]) => url.endsWith("repeat-calls-plugin.js"))[1].verifyEdits, data.main)
  const hooks = await effortPlugin({}, config.plugin.find(([url]) => url.endsWith("effort-plugin.js"))[1])
  const turn = async (text, id) => {
    const input = { sessionID: "s", agent: "nurel", model: { providerID: "local", id: "model" }, message: { id } }
    await hooks["chat.message"](input, { message: input.message, parts: [{ type: "text", text }] })
    const output = { options: {} }
    await hooks["chat.params"](input, output)
    return output.options.reasoningEffort
  }
  assert.equal(await turn('"Fix the rounding bug."', "a"), "none")
  const next = async () => {
    const output = { options: {} }
    await hooks["chat.params"]({ sessionID: "s", agent: "nurel", model: { providerID: "local", id: "model" }, message: { id: "a" } }, output)
    return output.options.reasoningEffort
  }
  const check = exit => hooks["tool.execute.after"]({ sessionID: "s", tool: "bash", args: { command: "node --test" } }, { metadata: { exit } })
  await check(1)
  assert.equal(await next(), "none")
  await hooks["tool.execute.after"]({ sessionID: "s", tool: "edit" }, {})
  await check(1)
  assert.equal(await next(), undefined)
  await check(0)
  assert.equal(await next(), undefined)
  assert.equal(await turn("Fix a race in production", "b"), undefined)
  await saveRegistry(filename, { ...data, effort: { nurel: "high" } })
  assert.equal(await turn("Run tests", "c"), "high")
  const calls = []
  const result = await doctor(data, "unmetered", {}, async (url) => {
    calls.push(new URL(url).pathname)
    return Response.json(url.endsWith("/api/tags") ? { models: [{ name: model.id }] } : { capabilities: ["tools"] })
  })
  assert.equal(result[0].ok, true)
  assert.deepEqual(calls, ["/api/tags", "/api/show"])
})
