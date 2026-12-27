import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { once } from "node:events"
import { mkdtemp, readFile, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { validateRegistry, saveRegistry, loadRegistry, registryModels } from "../src/registry.js"
import { withLock } from "../src/lock.js"
import { detectModelChanges, applyModelChanges, syncModels, modelFetch, describeModelChange, watchModelChanges, resumedModel, describeResumedModel } from "../src/model-sync.js"
import modelSyncPlugin from "../src/model-sync-plugin.js"
import { setStrengths } from "../src/agents.js"
import { useRuntime } from "../src/engine/index.js"
import { removeLast } from "./fixtures/remove-last.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))

// The AMD host's review port, as the registry described it before the swap: Glimmer, used by
// three agents and a council member named after it.
function amd(baseURL = "http://192.168.231.26:8081/v1") {
  const data = structuredClone(example)
  data.providers.lan.models.glm.id = "glm-5.3"
  data.providers["gpu45-review"] = { kind: "openai-compatible", baseURL, models: {
    reviewer: { id: "glimmer", name: "Glimmer on .45", tools: true, context: 262144, contextMode: "manual" } } }
  data.providers["gpu45-coder"] = { kind: "openai-compatible", baseURL: "http://192.168.231.26:8082/v1", models: {
    coder: { id: "qwen36", name: "Qwen 3.6 on .45", tools: true, context: 262144, contextMode: "manual" } } }
  data.specialists["code-review"] = { ...data.specialists["code-review"], enabled: true, model: "gpu45-review/reviewer", description: "Adversarial review; Glimmer reads every change" }
  data.specialists["project-check"] = { kind: "agent", enabled: true, model: "gpu45-review/reviewer", description: "Check milestone requirements and evidence", steps: 32 }
  data.specialists.discover = { kind: "agent", enabled: true, model: "gpu45-review/reviewer", description: "Discovery on Glimmer: investigates a question across the codebase", steps: 32 }
  data.council = { members: { glimmer: { enabled: true, description: "Independent reviewer on a different model (Glimmer on the .45 node)", model: "gpu45-review/reviewer" } } }
  return validateRegistry(data)
}

const served = (...models) => ({ "gpu45-review": { ok: true, models: models.map((model) => typeof model === "string" ? { id: model } : model) } })

test("a server that swapped its one model moves the alias, its name and the descriptions, never the keys", () => {
  const registry = amd()
  const before = structuredClone(registry)
  const found = detectModelChanges(registry, served({ id: "ornith", context: 131072 }))
  assert.deepEqual(found.ambiguous, [])
  assert.deepEqual(found.unreachable, [])
  assert.deepEqual(found.updates, [{ provider: "gpu45-review", alias: "reviewer", from: "glimmer", to: "ornith", name: "Ornith on .45", context: 131072, references: [
    { kind: "agent", name: "code-review", fields: ["description"], staleName: false },
    { kind: "agent", name: "project-check", fields: [], staleName: false },
    { kind: "agent", name: "discover", fields: ["description"], staleName: false },
    { kind: "council", name: "glimmer", fields: ["description"], staleName: true },
  ], served: { replaced: "glimmer" }, replaced: true }])
  assert.equal(describeModelChange(found.updates[0]), "gpu45-review now serves ornith (was glimmer); code-review, project-check, discover and council member glimmer follow it. Council member glimmer is still named after glimmer.")
  const updated = applyModelChanges(registry, found.updates)
  assert.deepEqual(registry, before, "detection and application are pure")
  // Another model took the name: what was kept by the name alone (outcomes before identities) is not its.
  assert.deepEqual(updated.providers["gpu45-review"].models.reviewer, { id: "ornith", name: "Ornith on .45", tools: true, context: 131072, contextMode: "manual", served: { replaced: "glimmer" } })
  assert.equal(updated.specialists["code-review"].description, "Adversarial review; Ornith reads every change")
  assert.equal(updated.specialists.discover.description, "Discovery on Ornith: investigates a question across the codebase")
  assert.equal(updated.council.members.glimmer.description, "Independent reviewer on a different model (Ornith on the .45 node)")
  // Agent ids and council member keys are identities.
  assert.deepEqual(Object.keys(updated.specialists), Object.keys(registry.specialists))
  assert.deepEqual(Object.keys(updated.council.members), ["glimmer"])
  assert.equal(updated.specialists["code-review"].model, "gpu45-review/reviewer")
  validateRegistry(updated)

  // The port now serves the coders' model: the registry's own way of writing it is reused.
  const again = detectModelChanges(updated, served({ id: "qwen36", context: 262144 }))
  assert.equal(again.updates[0].name, "Qwen 3.6 on .45")
  assert.equal(applyModelChanges(updated, again.updates).specialists.discover.description, "Discovery on Qwen 3.6: investigates a question across the codebase")
  // A name that never named the model becomes "<model> on <host>"; no reported context keeps the configured one.
  const plain = structuredClone(registry)
  plain.providers["gpu45-review"].models.reviewer.name = "Review box"
  assert.deepEqual(detectModelChanges(plain, served("ornith")).updates.map((update) => [update.name, update.context]), [["Ornith on .26", 262144]])
})

test("among several served models only a clear successor of the same family is chosen", () => {
  const registry = applyModelChanges(amd(), detectModelChanges(amd(), served("ornith")).updates)
  const found = detectModelChanges(registry, served("qwen36", { id: "ornith-1.5", context: 262144 }, "embed-small"))
  assert.deepEqual(found.updates.map((update) => [update.from, update.to, update.name]), [["ornith", "ornith-1.5", "Ornith 1.5 on .45"]])
  const next = applyModelChanges(registry, found.updates)
  // The new name extends the old one; it is not doubled where it already appears.
  assert.equal(next.specialists.discover.description, "Discovery on Ornith 1.5: investigates a question across the codebase")
  const later = detectModelChanges(next, served("qwen36", "ornith-2"))
  assert.deepEqual(later.updates.map((update) => [update.to, update.name]), [["ornith-2", "Ornith 2 on .45"]])
  assert.equal(applyModelChanges(next, later.updates).specialists.discover.description, "Discovery on Ornith 2: investigates a question across the codebase")
  // A served name can differ when its weights' root is of the same family.
  assert.deepEqual(detectModelChanges(registry, served("qwen36", { id: "reviewer-b", root: "/models/Ornith-2" })).updates.map((update) => update.to), ["reviewer-b"])
})

test("a successor keeps a manual context as its ceiling, as the same model's report does", () => {
  const found = detectModelChanges(amd(), served("qwen36", { id: "glimmer-2", context: 524288, contextFrom: "llama.cpp /props" }))
  assert.deepEqual(found.updates.map((update) => [update.to, update.context, update.contextFrom]), [["glimmer-2", 262144, undefined]], "the server only lowers a manual context")
  assert.deepEqual(detectModelChanges(amd(), served("qwen36", { id: "glimmer-2", context: 131072, contextFrom: "llama.cpp /props" })).updates.map((update) => [update.context, update.contextFrom]),
    [[131072, "llama.cpp /props"]])
})

test("strengths follow the model: a successor keeps them, an unrelated model drops them and the change says so", () => {
  const registry = setStrengths(applyModelChanges(amd(), detectModelChanges(amd(), served("ornith")).updates), "gpu45-review/reviewer", ["council", "ideation"])
  const strengths = (next) => next.providers["gpu45-review"].models.reviewer.strengths
  // A successor chosen among several, or a server's only model of the same family.
  for (const models of [["qwen36", "ornith-1.5"], ["ornith-2"], [{ id: "reviewer-b", root: "/models/Ornith-2" }]]) {
    const found = detectModelChanges(registry, served(...models))
    assert.equal(found.updates.length, 1, JSON.stringify(models))
    assert.equal(Object.hasOwn(found.updates[0], "strengthsDropped"), false)
    assert.deepEqual(strengths(applyModelChanges(registry, found.updates)), ["council", "ideation"], JSON.stringify(models))
  }
  const swapped = detectModelChanges(registry, served("qwen36")).updates
  assert.deepEqual(swapped[0].strengthsDropped, ["council", "ideation"])
  assert.equal(strengths(applyModelChanges(registry, swapped)), undefined)
  assert.equal(describeModelChange(swapped[0]), "gpu45-review now serves qwen36 (was ornith); code-review, project-check, discover and council member glimmer follow it (strengths council, ideation dropped: new model).")
  // Nothing to drop on an untagged model.
  assert.equal(Object.hasOwn(detectModelChanges(amd(), served("qwen36")).updates[0], "strengthsDropped"), false)
})

test("several candidates, or none, are reported as ambiguous and nothing changes", () => {
  const registry = amd()
  for (const models of [["ornith", "qwen36"], ["glimmer-2", "glimmer-3"], []]) {
    const found = detectModelChanges(registry, served(...models))
    assert.deepEqual(found.updates, [], models.join(", "))
    assert.deepEqual(found.ambiguous, [{ provider: "gpu45-review", alias: "reviewer", from: "glimmer", available: models }])
  }
  // A server's only model that another alias already names was not swapped in: one of several was removed.
  const library = structuredClone(registry)
  library.providers["gpu45-review"].models.vision = { id: "muse-vision", vision: true }
  const removed = detectModelChanges(library, served("glimmer"))
  assert.deepEqual([removed.updates, removed.ambiguous], [[], [{ provider: "gpu45-review", alias: "vision", from: "muse-vision", available: ["glimmer"] }]])
})

test("an unreachable provider is reported and changes nothing", () => {
  const found = detectModelChanges(amd(), { "gpu45-review": { ok: false, error: "Cannot reach http://192.168.231.26:8081/v1/models: ECONNREFUSED" }, "no-such-provider": { ok: true, models: [] } })
  assert.deepEqual(found, { updates: [], ambiguous: [], unreachable: [{ provider: "gpu45-review", error: "Cannot reach http://192.168.231.26:8081/v1/models: ECONNREFUSED" }] })
})

test("a still-served model records a reported context: a manual one only lower, an automatic one either way", () => {
  const registry = amd()
  const lowered = detectModelChanges(registry, served({ id: "glimmer", context: 131072 })).updates
  assert.deepEqual(lowered, [{ provider: "gpu45-review", alias: "reviewer", from: "glimmer", to: "glimmer", name: "Glimmer on .45", context: 131072, references: [] }])
  assert.match(describeModelChange(lowered[0]), /gpu45-review\/reviewer now has 131072 tokens of context.*applies once nothing runs/)
  assert.equal(applyModelChanges(registry, lowered).providers["gpu45-review"].models.reviewer.context, 131072)
  assert.deepEqual(detectModelChanges(registry, served({ id: "glimmer", context: 1048576 })).updates, [], "a manual context is never raised")
  assert.deepEqual(detectModelChanges(registry, served("glimmer")).updates, [], "no reported context, no change")
  const automatic = structuredClone(registry)
  delete automatic.providers["gpu45-review"].models.reviewer.contextMode
  assert.deepEqual(detectModelChanges(automatic, served({ id: "glimmer", context: 1048576 })).updates.map((update) => update.context), [1048576])
  // An update read before the registry changed applies only to the model it was read from.
  assert.equal(applyModelChanges(amd(), [{ ...lowered[0], from: "something-else" }]).providers["gpu45-review"].models.reviewer.context, 262144)
})

// A fake inference server on a free local port: GET /v1/models lists its models; a chat request
// for any other model gets the 404 vLLM sends.
async function server(t, models, { key } = {}) {
  const seen = { lists: 0, chats: [] }
  const http = createServer(async (request, response) => {
    if (key && request.headers.authorization !== `Bearer ${key}`) return response.writeHead(401).end()
    if (request.method === "GET" && request.url === "/v1/models") {
      seen.lists++
      return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: models.map((model) => ({ object: "model", owned_by: "vllm", ...model })) }))
    }
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    seen.chats.push(body.model)
    if (!models.some((model) => model.id === body.model))
      return response.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: `The model \`${body.model}\` does not exist.`, type: "NotFoundError", code: 404 } }))
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{ message: { content: "ok" } }] }))
  })
  http.listen(0, "127.0.0.1")
  await once(http, "listening")
  t.after(() => new Promise((resolve) => http.close(resolve)))
  return { url: `http://127.0.0.1:${http.address().port}/v1`, seen }
}

async function closedPort() {
  const http = createServer()
  http.listen(0, "127.0.0.1")
  await once(http, "listening")
  const port = http.address().port
  await new Promise((resolve) => http.close(resolve))
  return `http://127.0.0.1:${port}/v1`
}

// A real sync reads every provider: the others are closed local ports, never a server on the LAN.
async function offline(registry) {
  registry.providers.lan.baseURL = await closedPort()
  registry.providers["gpu45-coder"].baseURL = await closedPort()
  return registry
}

async function folder(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-model-sync-"))
  removeLast(t, directory)
  return directory
}

test("syncModels reads every server, backs up, applies under the registry lock and logs, past an unreachable one", async (t) => {
  const review = await server(t, [{ id: "ornith", max_model_len: 131072, root: "/models/ornith" }], { key: "fixture-key" })
  const main = await server(t, [{ id: "glm-5.3" }])
  const directory = await folder(t)
  const filename = path.join(directory, "workflow.json")
  const registry = amd(review.url)
  registry.providers["gpu45-review"].apiKeyEnv = "NUREL_TEST_KEY"
  registry.providers.lan.baseURL = main.url
  registry.providers["gpu45-coder"].baseURL = await closedPort()
  await saveRegistry(filename, registry)
  const original = await readFile(filename, "utf8")

  // Another process holds the registry lock and saves its own edit meanwhile.
  const lock = Promise.withResolvers()
  const taken = Promise.withResolvers()
  const holder = withLock(`${filename}.lock`, async () => {
    taken.resolve()
    const edited = structuredClone(registry)
    edited.specialists["project-check"].description = "Edited while the lock was held"
    await saveRegistry(filename, edited)
    await lock.promise
  })
  await taken.promise
  const syncing = syncModels({ filename, env: { NUREL_TEST_KEY: "fixture-key" }, now: () => Date.UTC(2026, 9, 16, 12, 30, 0) })
  await delay(300)
  assert.equal((await loadRegistry(filename)).providers["gpu45-review"].models.reviewer.id, "glimmer", "nothing is written while another process holds the lock")
  lock.resolve()
  await holder
  const result = await syncing

  assert.deepEqual(result.updates.map((update) => [update.provider, update.alias, update.from, update.to, update.name, update.context]), [["gpu45-review", "reviewer", "glimmer", "ornith", "Ornith on .45", 131072]])
  assert.deepEqual(result.unreachable.map((item) => item.provider), ["gpu45-coder"])
  assert.match(result.unreachable[0].error, /Cannot reach/)
  assert.deepEqual(result.ambiguous, [])
  const saved = await loadRegistry(filename)
  assert.equal(saved.providers["gpu45-review"].models.reviewer.id, "ornith")
  assert.equal(saved.specialists.discover.description, "Discovery on Ornith: investigates a question across the codebase")
  assert.equal(saved.specialists["project-check"].description, "Edited while the lock was held", "the other process's edit is kept")
  // The backup is the file as it was just before this change, beside the registry.
  assert.equal(path.dirname(result.backup), path.join(directory, "backups"))
  assert.match(path.basename(result.backup), /^workflow-before-model-sync-\d{8}-\d{6}-\d{3}\.json$/)
  const backedUp = JSON.parse(await readFile(result.backup, "utf8"))
  assert.equal(backedUp.providers["gpu45-review"].models.reviewer.id, "glimmer")
  assert.equal(backedUp.specialists["project-check"].description, "Edited while the lock was held")
  assert.notEqual(original, await readFile(filename, "utf8"))
  const log = (await readFile(path.join(directory, "model-changes.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  assert.deepEqual(log, [{ at: "2026-10-16T12:30:00.000Z", provider: "gpu45-review", alias: "reviewer", from: "glimmer", to: "ornith", name: "Ornith on .45", context: 131072, change: "replaced", backup: result.backup }])
  assert.ok(review.seen.lists >= 1 && main.seen.lists >= 1)

  // Nothing left to change: no backup, no log entry, no write.
  const quiet = await syncModels({ filename, env: { NUREL_TEST_KEY: "fixture-key" } })
  assert.deepEqual([quiet.updates, quiet.backup], [[], undefined])
  assert.equal((await readdir(path.join(directory, "backups"))).length, 1)
  // A missing key is that provider's failure only, and names the variable, never a value.
  const keyless = await syncModels({ filename, env: {} })
  assert.match(keyless.unreachable.find((item) => item.provider === "gpu45-review").error, /Missing NUREL_TEST_KEY/)
})

test("the remap fetch sends a stale upstream id as the alias's current one, and leaves others alone", async (t) => {
  const directory = await folder(t)
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, applyModelChanges(amd(), detectModelChanges(amd(), served("ornith")).updates))
  const sent = []
  const transport = async (url, init) => { sent.push({ url, init }); return Response.json({ ok: true }) }
  // The session was started while the alias still named glimmer.
  const wrapped = modelFetch(transport, { registry: filename, provider: "gpu45-review", models: { reviewer: { id: "glimmer" } } })
  const url = "http://192.168.231.26:8081/v1/chat/completions"
  await wrapped(url, { method: "POST", body: JSON.stringify({ model: "glimmer", messages: [{ role: "user", content: "hi" }], stream: true }) })
  assert.deepEqual(JSON.parse(sent[0].init.body), { model: "ornith", messages: [{ role: "user", content: "hi" }], stream: true })
  const current = { method: "POST", body: JSON.stringify({ model: "ornith", messages: [] }) }
  await wrapped(url, current)
  assert.equal(sent[1].init, current, "a current id is sent untouched")
  const listing = { method: "GET" }
  await wrapped("http://192.168.231.26:8081/v1/models", listing)
  assert.equal(sent[2].init, listing)
  // Another provider's model of that name is not this alias's.
  await modelFetch(transport, { registry: filename, provider: "lan", models: { glm: { id: "glm-5.3" } } })(url, { method: "POST", body: JSON.stringify({ model: "glimmer" }) })
  assert.equal(JSON.parse(sent[3].init.body).model, "glimmer")
})

for (const asRequest of [false, true]) test(`a model-not-found answer starts a recheck and retries the ${asRequest ? "Request" : "URL"} once with the new id`, async (t) => {
  const directory = await folder(t)
  const filename = path.join(directory, "workflow.json")
  const review = await server(t, [{ id: "ornith", max_model_len: 131072 }])
  await saveRegistry(filename, await offline(amd(review.url)))
  const results = []
  t.after(watchModelChanges(filename, (result) => results.push(result)))
  // The default recheck: a real sync against the fake server.
  const wrapped = modelFetch(fetch, { registry: filename, provider: "gpu45-review", models: { reviewer: { id: "glimmer" } } })
  const url = `${review.url}/chat/completions`
  const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "glimmer", messages: [] }) }
  const response = await wrapped(asRequest ? new Request(url, init) : url, asRequest ? undefined : init)
  assert.equal(response.status, 200)
  assert.deepEqual(review.seen.chats, ["glimmer", "ornith"])
  assert.equal((await loadRegistry(filename)).providers["gpu45-review"].models.reviewer.id, "ornith")
  await delay(10)
  assert.deepEqual(results.map((result) => result.updates.map((update) => update.to)), [["ornith"]])

  // When the recheck changes nothing, the server's answer is returned as it came, once.
  const calls = []
  const failing = modelFetch(async (url, init) => { calls.push(JSON.parse(init.body).model); return new Response('{"error":"model \\"gone\\" not found, try pulling it first"}', { status: 404 }) },
    { registry: filename, provider: "gpu45-review", models: { reviewer: { id: "ornith" } }, recheck: async () => {} })
  const answer = await failing(`${review.url}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "gone" }) })
  assert.equal(answer.status, 404)
  assert.match(await answer.text(), /not found/)
  assert.deepEqual(calls, ["gone"])
  // A 400 that names an unknown model counts too; one about something else does not.
  const checks = []
  const bad = (text) => modelFetch(async () => new Response(text, { status: 400 }), { registry: filename, provider: "gpu45-review", models: {}, recheck: async () => { checks.push(text) } })
  await bad("Invalid model name: gone")(`${review.url}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "gone" }) })
  await bad("max_tokens is too large")(`${review.url}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "gone" }) })
  assert.deepEqual(checks, ["Invalid model name: gone"])
})

test("the plugin wraps every provider and shows each applied change as a toast", async (t) => {
  useRuntime("1.19.4")
  t.after(() => useRuntime(undefined))
  const directory = await folder(t)
  const filename = path.join(directory, "workflow.json")
  const review = await server(t, [{ id: "ornith" }])
  await saveRegistry(filename, await offline(amd(review.url)))
  const toasts = []
  const hooks = await modelSyncPlugin({ directory, client: { tui: { async showToast(request) { toasts.push(request.body) } } } }, { registry: filename, workspace: directory })
  t.after(() => hooks.dispose())
  const config = { provider: { "gpu45-review": { options: { baseURL: review.url }, models: { reviewer: { id: "glimmer" } } } } }
  await hooks.config(config)
  // A request from the stale session triggers the recheck through the wrapped fetch.
  const response = await config.provider["gpu45-review"].options.fetch(`${review.url}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "glimmer" }) })
  assert.equal(response.status, 200)
  await delay(20)
  assert.deepEqual(toasts.map((toast) => [toast.title, toast.variant]), [["Models", "info"]])
  assert.match(toasts[0].message, /^gpu45-review now serves ornith \(was glimmer\); code-review, project-check, discover and council member glimmer follow it\./)
  // A task worktree's Instance wraps fetches but neither toasts nor checks on a timer.
  const task = await mkdtemp(path.join(directory, "task-"))
  const other = await modelSyncPlugin({ directory: task, client: {} }, { registry: filename, workspace: directory })
  assert.equal(typeof other.config, "function")
  assert.equal(typeof other.dispose, "function")
  await other.dispose()
})

test("a resumed session whose last model the registry no longer has continues on its agent's model, with a note", () => {
  const startedAt = Date.now()
  const user = (id, providerID, modelID, created = startedAt - 3600000) => ({ info: { id, role: "user", agent: "nurel", time: { created }, model: { providerID, modelID } }, parts: [] })
  const reply = { info: { id: "a", role: "assistant", providerID: "lan", modelID: "glm" }, parts: [] }
  const known = registryModels({ providers: { nurel: { models: { main: {}, coder: {} } } } })
  assert.deepEqual([...known], ["nurel/main", "nurel/coder"])
  const change = resumedModel([user("u1", "lan", "glm"), reply, user("u2", "nurel", "main", startedAt + 5)], known, startedAt)
  assert.deepEqual(change, { from: "lan/glm", to: "nurel/main", messageID: "u2" })
  assert.equal(describeResumedModel(change), "This session last used lan/glm, which the NurelCode registry no longer has; it continues on nurel/main.")
  assert.equal(resumedModel([user("u1", "nurel", "coder"), reply, user("u2", "nurel", "main")], known, startedAt), undefined, "a model the registry still has was the user's choice")
  assert.equal(resumedModel([user("u1", "lan", "glm", startedAt + 1), reply, user("u2", "nurel", "main", startedAt + 5)], known, startedAt), undefined,
    "a model switched while this runtime runs is no resumed session's")
  assert.equal(resumedModel([user("u1", "nurel", "main"), reply, user("u2", "nurel", "main")], known, startedAt), undefined)
  assert.equal(resumedModel([user("u1", "lan", "glm")], known, startedAt), undefined, "a session's first turn changes nothing")
  assert.equal(resumedModel([user("u1", "lan", "glm"), reply], known, startedAt), undefined)
})
