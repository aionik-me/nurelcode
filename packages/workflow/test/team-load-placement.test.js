import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdir, mkdtemp, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { validateRegistry } from "../src/registry.js"
import { equivalentModels, freezeTask, freezeReviewer, mainReserve } from "../src/team-config.js"
import { equivalentAgents, freeLanes, holdLane, laneRoom, liveLoad, placeInTurn, placements } from "../src/team-placement.js"
import { coderPlacements } from "../src/coder-routing.js"
import { teamCapacity } from "../src/team-reminders.js"
import { teamStore } from "../src/team-store.js"
import { createTeamScheduler } from "../src/team-transport.js"
import { removeLast } from "./fixtures/remove-last.js"

// The live deployment's shape on fixture hosts: main on the coordinator card (8001, 512K) with the
// worker card (8002, 256K) serving the same model, two servers of one coder model (8082, 8083)
// and a reviewer model tagged for reviews (8081).
function deployment() {
  const provider = (port, alias, id, extra = {}) => ({ kind: "openai-compatible", baseURL: `http://gpu.invalid:${port}/v1`,
    models: { [alias]: { id, tools: true, context: 262144, contextMode: "manual", ...extra } } })
  const agent = (model, role, prompt) => ({ kind: "agent", enabled: true, model, ...(role ? { role } : {}), ...(prompt ? { prompt } : {}) })
  return validateRegistry({
    version: 1, main: "card/coordinator", defaultAgent: "nurel",
    providers: {
      card: provider(8001, "coordinator", "pennyroyal", { context: 524288 }), workers: provider(8002, "worker", "pennyroyal"),
      "pool-a": provider(8082, "coder", "qwen36"), "pool-b": provider(8083, "worker", "qwen36"),
      review: provider(8081, "reviewer", "ornith", { strengths: ["council", "ideation", "review"] }),
    },
    specialists: {
      "coder-a": agent("pool-a/coder", "coder", "Implement it"), "coder-b": agent("pool-a/coder", "coder", "Implement it"),
      "coder-i": agent("pool-b/worker", "coder", "Implement it"),
      "coder-e": agent("workers/worker", "coder"), "coder-f": agent("workers/worker", "coder"),
      "code-review": agent("review/reviewer", "reviewer", "Review it"), "code-review-b": agent("workers/worker", "reviewer", "Review it"),
      "code-review-d": agent("pool-b/worker", "reviewer", "Review it"), "project-check": agent("review/reviewer", "reviewer", "Check the milestone"),
    },
    team: {
      concurrency: Object.fromEntries([[8001, 6], [8002, 6], [8081, 4], [8082, 6], [8083, 2]].map(([port, value]) => [`http://gpu.invalid:${port}`, value])),
      prefer: { "http://gpu.invalid:8002": 10, "http://gpu.invalid:8082": 5, "http://gpu.invalid:8083": 5 },
    },
  })
}

const lanes = (entries) => new Map(Object.entries(entries).map(([port, count]) => [`gpu.invalid:${port}`, count]))
const coders = ["coder-a", "coder-b", "coder-i", "coder-e", "coder-f"]

async function workspace(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-load-")))
  removeLast(t, directory)
  const store = await teamStore(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  return store
}

// A /slots server on this machine: answer decides each reply; seen records each request.
async function slotsServer(t, answer) {
  const seen = []
  const server = createServer((request, response) => {
    seen.push([request.url, request.headers.authorization])
    answer(response)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => {
    server.closeAllConnections()
    return new Promise((resolve) => server.close(resolve))
  })
  return { seen, baseURL: `http://127.0.0.1:${server.address().port}/v1`, lane: `127.0.0.1:${server.address().port}` }
}

test("a named coder keeps its task while its server has room", () => {
  const registry = deployment()
  const [first] = placements(registry, { agents: equivalentAgents(registry, "coder-i"), preferred: "coder-i", load: lanes({ 8083: 1, 8082: 0 }) })
  assert.deepEqual(first, { agent: "coder-i", reference: "pool-b/worker" }, "one free opening is enough; no note")
})

test("a named coder on a full server runs the same model on an idle server and main hears why in one line", () => {
  const registry = deployment()
  const [first] = placements(registry, { agents: equivalentAgents(registry, "coder-a"), preferred: "coder-a", load: lanes({ 8082: 6 }) })
  assert.deepEqual(first, { agent: "coder-a", reference: "pool-b/worker", note: "gpu.invalid:8082 is full, so coder-a runs on gpu.invalid:8083 with the same model" })
  const [elsewhere] = placements(registry, { agents: equivalentAgents(registry, "coder-a"), preferred: "coder-a", load: lanes({ 8082: 6, 8083: 2 }) })
  assert.deepEqual(elsewhere, { agent: "coder-a", reference: "pool-a/coder" }, "with every equivalent server full it waits on its own")
})

test("a task named for a busy coder is picked up by a free equivalent coder instead of waiting", () => {
  const registry = deployment()
  assert.deepEqual(equivalentAgents(registry, "coder-a"), ["coder-a", "coder-b", "coder-i"], "the same role, prompt, profile, permissions, bounds and effort")
  const [first] = placements(registry, { agents: equivalentAgents(registry, "coder-a"), preferred: "coder-a", busy: new Set(["coder-a"]), load: lanes({ 8082: 1 }) })
  assert.deepEqual(first, { agent: "coder-b", reference: "pool-a/coder", note: "coder-a is busy, so coder-b took it on gpu.invalid:8082 with qwen36" })
  assert.deepEqual(placements(registry, { agents: ["coder-a"], preferred: "coder-a", busy: new Set(["coder-a"]) }), [], "no free equivalent: nothing to place")
})

test("a substitute needs the same bounds, steps, profile and effort, and a model that does at least as much", () => {
  const registry = deployment()
  const twin = { ...registry.specialists["coder-a"] }
  registry.providers.big = { kind: "openai-compatible", baseURL: "http://gpu.invalid:8090/v1", models: { coder: { id: "bigger", tools: true, context: 524288 } } }
  registry.providers.small = { kind: "openai-compatible", baseURL: "http://gpu.invalid:8091/v1", models: { coder: { id: "smaller", tools: true, context: 32768 } } }
  registry.providers.seeing = { kind: "openai-compatible", baseURL: "http://gpu.invalid:8092/v1", models: { coder: { id: "qwen36", tools: true, context: 262144, vision: true } } }
  Object.assign(registry.specialists, {
    "more-steps": { ...twin, steps: 99 }, "more-requests": { ...twin, modelRequests: 999 }, "more-tools": { ...twin, toolCalls: 999 }, "longer": { ...twin, timeoutMs: 60000 },
    "profiled": { ...twin, profile: "Frontend specialist" }, "effortful": twin, "small-model": { ...twin, model: "small/coder" },
    "sees": { ...twin, model: "seeing/coder" }, "bigger-model": { ...twin, model: "big/coder" },
  })
  registry.effort = { effortful: "max" }
  validateRegistry(registry)
  assert.deepEqual(equivalentAgents(registry, "coder-a"), ["coder-a", "coder-b", "coder-i", "bigger-model"])
  const [first] = placements(registry, { agents: equivalentAgents(registry, "coder-a"), preferred: "coder-a", busy: new Set(["coder-a", "coder-b", "coder-i"]) })
  assert.deepEqual(first, { agent: "bigger-model", reference: "big/coder", note: "coder-a is busy, so bigger-model took it on gpu.invalid:8090 with bigger instead of qwen36" },
    "a different model is named, never swapped in silently")
  assert.deepEqual(equivalentAgents(registry, "coder-e"), ["coder-e", "coder-f"], "Pennyroyal coders with another prompt never take a Qwen coder's task")
})

test("free capacity wins over the static server preference, which only breaks ties", () => {
  const registry = deployment()
  const order = (load) => placements(registry, { agents: coders, load }).map((option) => option.agent)
  assert.deepEqual(order(lanes({})).slice(0, 3), ["coder-e", "coder-f", "coder-a"], "two idle six-lane servers tie; prefer 10 breaks it")
  assert.deepEqual(order(lanes({ 8002: 2 })).slice(0, 2), ["coder-a", "coder-b"], "the preferred server already runs two: the idle one has more free openings")
  assert.deepEqual(order(lanes({ 8002: 6, 8082: 6 })).slice(0, 1), ["coder-i"], "both busy servers are full: the idle same-model server takes it before main's card")
})

test("worker overflow uses the coordinator card but always leaves main its two openings", () => {
  const registry = deployment()
  assert.equal(mainReserve(registry), 2, "another server serves main's model, so work can overflow onto main's")
  assert.equal(laneRoom(registry, "card/coordinator", lanes({})), 4, "six openings, two kept for main")
  const [first] = placements(registry, { agents: equivalentAgents(registry, "coder-e"), preferred: "coder-e", load: lanes({ 8002: 6 }) })
  assert.deepEqual(first, { agent: "coder-e", reference: "card/coordinator", note: "gpu.invalid:8002 is full, so coder-e runs on gpu.invalid:8001 with the same model" })
  const [waiting] = placements(registry, { agents: equivalentAgents(registry, "coder-e"), preferred: "coder-e", load: lanes({ 8002: 6, 8001: 4 }) })
  assert.deepEqual(waiting, { agent: "coder-e", reference: "workers/worker" }, "the card's free openings are used up; main's two are never offered")
  const auto = placements(registry, { agents: coders, load: lanes({ 8002: 6 }) })
  assert.ok(auto.findIndex((option) => option.reference === "card/coordinator") > auto.findIndex((option) => option.agent === "coder-i"), "overflow onto main's card comes after every worker server with room")
})

test("one server shared by main and its agents keeps every opening for them", () => {
  const registry = deployment()
  registry.providers = { card: registry.providers.card }
  registry.specialists = { "coder-e": { kind: "agent", role: "coder", enabled: true, model: "card/coordinator" } }
  registry.team = { concurrency: { "http://gpu.invalid:8001": 4 } }
  validateRegistry(registry)
  assert.equal(mainReserve(registry), 0, "no other server serves main's model, so nothing can overflow onto it")
  assert.equal(laneRoom(registry, "card/coordinator", lanes({})), 4)
})

test("overflow never moves work onto a smaller context or another vision", () => {
  const registry = deployment()
  assert.deepEqual(equivalentModels(registry, "workers/worker"), ["card/coordinator"], "256K work may run on the 512K card")
  assert.deepEqual(equivalentModels(registry, "card/coordinator"), [], "512K work never runs on the 256K card, where a review without compaction could fail")
  registry.providers["pool-b"].models.worker.vision = true
  assert.deepEqual(equivalentModels(registry, "pool-a/coder"), [], "nor on a server that sees images when its own does not")
})

test("overflow and substitutes retain tool use and the effective generation output cap", () => {
  const registry = deployment()
  registry.providers["pool-a"].models.coder.generation = { maxOutputTokens: 32768 }
  registry.providers["pool-b"].models.worker.generation = { maxOutputTokens: 16384 }
  assert.deepEqual(equivalentModels(registry, "pool-a/coder"), [])
  assert.deepEqual(equivalentAgents(registry, "coder-a"), ["coder-a", "coder-b"])
  registry.providers["pool-b"].models.worker.generation.maxOutputTokens = 65536
  assert.deepEqual(equivalentModels(registry, "pool-a/coder"), ["pool-b/worker"])
  registry.providers["pool-b"].models.worker.tools = false
  assert.deepEqual(equivalentModels(registry, "pool-a/coder"), [])
  assert.deepEqual(equivalentAgents(registry, "coder-a"), ["coder-a", "coder-b"])
})

test("automatic Connect review prefers a different ready engine without waiting for a loading or offline model", () => {
  const registry = deployment()
  const agents = ["code-review", "code-review-b", "code-review-d"]
  const models = ["deepseek", "mistral5nano", "qwen4"]
  for (const [index, agent] of agents.entries()) {
    const [provider, alias] = registry.specialists[agent].model.split("/")
    const entry = registry.providers[provider]
    Object.assign(entry, { kind: "nurel", baseURL: "http://fixture.invalid:8088/v1" })
    Object.assign(entry.models[alias], { id: models[index], gateway: { state: index === 2 ? "offline" : "ready" } })
  }
  const author = registry.providers.review
  const authorTask = { sessionID: "ses_coder", snapshot: { model: { provider: author, alias: "reviewer" } } }
  const pick = preferred => placements(registry, { agents, preferred, kind: "review", authorTask })[0].agent
  assert.equal(pick(), "code-review-b")
  assert.equal(pick("code-review"), "code-review")
  registry.providers.workers.models.worker.gateway.state = "loading"
  assert.equal(pick(), "code-review")
  registry.providers.workers.models.worker.gateway.state = "ready"
  authorTask.snapshot.model = { provider: registry.providers.workers, alias: "worker" }
  assert.equal(pick(), "code-review")
})

test("reviews prefer a reviewer tagged for reviews while it is idle, and a named reviewer with room keeps the review", () => {
  const registry = deployment()
  const reviewers = equivalentAgents(registry, "code-review-b")
  assert.deepEqual(reviewers, ["code-review", "code-review-b", "code-review-d"], "project-check checks milestones, so it is no substitute")
  const named = (load) => placements(registry, { agents: reviewers, preferred: "code-review-b", load, kind: "review" })[0]
  assert.deepEqual(named(lanes({ 8002: 3 })), { agent: "code-review-b", reference: "workers/worker" })
  assert.deepEqual(named(lanes({ 8002: 6 })), { agent: "code-review", reference: "review/reviewer", note: "code-review-b has no free opening on gpu.invalid:8002, so code-review took it on gpu.invalid:8081 with ornith instead of pennyroyal" })
  const best = (load) => placements(registry, { agents: reviewers, load, kind: "review" })[0].agent
  assert.equal(best(lanes({})), "code-review", "an idle reviewer server tagged for reviews beats the preferred worker card")
  assert.equal(best(lanes({ 8081: 4 })), "code-review-b", "a full one gives way to the most free openings")
  registry.providers.review.models.reviewer.strengths = ["council", "ideation"]
  assert.equal(best(lanes({})), "code-review-b", "a council tag alone is no review strength")
})

test("only the same model on another worker server counts as equivalent", () => {
  const registry = deployment()
  registry.providers.cloud = { kind: "openrouter", baseURL: "https://cloud.invalid/api/v1", apiKeyEnv: "CLOUD_KEY", models: { worker: { id: "qwen36", tools: true, context: 262144 } } }
  registry.providers.keyed = { kind: "openai-compatible", baseURL: "http://gpu.invalid:8084/v1", apiKeyEnv: "POOL_KEY", models: { worker: { id: "qwen36", tools: true, context: 262144 } } }
  registry.providers.pinned = { kind: "openai-compatible", contextSource: "llama.cpp", parallelSlots: 2, baseURL: "http://gpu.invalid:8085/v1", models: { worker: { id: "qwen36", tools: true, context: 262144, slot: 1 } } }
  registry.providers.chat = { kind: "openai-compatible", baseURL: "http://gpu.invalid:8086/v1", models: { worker: { id: "qwen36", tools: true, context: 262144 }, talk: { id: "talker", tools: true, context: 32768, offered: true } } }
  assert.deepEqual(equivalentModels(registry, "pool-a/coder", {}), ["pool-b/worker"], "no cloud gateway, unkeyed server, pinned slot or coordinator-lane server")
  assert.deepEqual(equivalentModels(registry, "pool-a/coder", { POOL_KEY: "fixture" }), ["pool-b/worker", "keyed/worker"])
})

test("a task or review frozen on an overflow model runs there, and any other model is refused", () => {
  const registry = deployment()
  const task = freezeTask(registry, "coder-e", { model: "card/coordinator" })
  assert.deepEqual([task.agent, task.model.reference, task.model.lane, task.team.concurrency], ["coder-e", "card/coordinator", "gpu.invalid:8001", 6])
  assert.equal(freezeTask(registry, "coder-e").model.reference, "workers/worker")
  assert.throws(() => freezeTask(registry, "coder-e", { model: "pool-b/worker" }), /does not serve coder-e's model/)
  assert.equal(freezeReviewer(registry, "code-review-b", "card/coordinator").model.lane, "gpu.invalid:8001")
  assert.throws(() => freezeReviewer(registry, "code-review", "card/coordinator"), /does not serve code-review's model/)
})

test("the coordinator wake lists free coders by free capacity and the free lanes per role and server", () => {
  const registry = deployment()
  const tasks = [{ agent: "coder-a", state: "running", title: "Core" }]
  const capacity = teamCapacity(registry, tasks, lanes({ 8082: 1, 8002: 6 }))
  assert.match(capacity, /^Team now: 4 of 5 coders free, best first \(coder-b, coder-i, coder-e, coder-f\); coder-a running on "Core"\./)
  assert.match(capacity, /Free lanes: coders gpu\.invalid:8082 5\/6, gpu\.invalid:8083 2\/2, gpu\.invalid:8001 4\/6 overflow; reviewers gpu\.invalid:8081 4\/4, gpu\.invalid:8083 2\/2, gpu\.invalid:8001 4\/6 overflow, gpu\.invalid:8082 5\/6 overflow\./)
  assert.doesNotMatch(capacity, /a task per|a review per/)
  assert.equal(teamCapacity(registry, tasks, lanes({ 8001: 4, 8002: 6, 8081: 4, 8082: 6, 8083: 2 })), "", "idle agents on full lanes cannot start immediately")
  assert.equal(freeLanes(registry, lanes({ 8001: 4, 8002: 6, 8081: 4, 8082: 6, 8083: 2 })), "", "nothing is free")
})

test("placements in one workspace are made one at a time, and a held lane counts until it is released", async (t) => {
  const store = await workspace(t)
  const registry = deployment()
  const order = []
  const first = placeInTurn(store, async () => {
    await setTimeout(50)
    order.push("first")
    return holdLane(store, registry, "pool-b/worker")
  })
  const second = placeInTurn(store, async () => {
    order.push("second")
    return (await liveLoad(store, registry)).get("gpu.invalid:8083")
  })
  const release = await first
  assert.equal(await second, 1, "the second placement sees the lane the first holds")
  assert.deepEqual(order, ["first", "second"])
  release()
  release()
  assert.equal((await liveLoad(store, registry)).get("gpu.invalid:8083"), 0, "released once, however often it is called")
})

test("live load counts coders from setup to review and testing, admitted reviews, and other users' busy slots but not main's", async (t) => {
  const store = await workspace(t)
  const busy = [{ id: 0, is_processing: true }, { id: 1, is_processing: true }, { id: 2, is_processing: true }, { id: 3, is_processing: false }]
  const server = await slotsServer(t, (response) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(busy)))
  const registry = deployment()
  registry.providers.local = { kind: "openai-compatible", contextSource: "llama.cpp", apiKeyEnv: "LOCAL_KEY", baseURL: server.baseURL,
    models: { worker: { id: "local-model", tools: true, context: 32768 } } }
  const coordinator = { sessionID: "ses_main", directory: store.workspace }
  const admit = (agent) => store.createTask({ snapshot: freezeTask(registry, agent), coordinator, title: agent, prompt: "Work", baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
  const coder = await admit("coder-i")
  await mkdir(coder.worktree, { recursive: true })
  const running = await store.transition(coder.id, { revision: (await store.bindSession(coder.id, { revision: coder.revision, sessionID: "ses_bound" })).revision, state: "running", phase: "executing" })
  await store.transition(coder.id, { revision: running.revision, state: "waiting-review", phase: "waiting-review" })
  await admit("coder-a")
  const mainLane = { main: true, coordinator: true, reference: "card/coordinator", provider: registry.providers.card, model: registry.providers.card.models.coordinator,
    policy: { concurrency: 6, prefillLimit: 0, reconcile: "manual" } }
  const scheduler = await createTeamScheduler({ workspace: store.workspace, configuredLanes: [mainLane] })
  const mainTicket = await scheduler.acquire({ actor: coordinator, modelReference: "card/coordinator", messageID: "msg_main" })
  assert.equal((await liveLoad(store, registry)).get(server.lane), 0, "without a fetch no server is asked")
  const load = await liveLoad(store, registry, { fetch, env: { LOCAL_KEY: "fixture-key" } })
  assert.equal(load.get("gpu.invalid:8083"), 1, "a coder waiting for its review keeps its cached context on its server")
  assert.equal(load.get("gpu.invalid:8082"), 1, "a task still in setup is about to generate there")
  assert.equal(load.get("gpu.invalid:8001"), 0, "main's own request is not worker load; its openings are reserved instead")
  assert.equal(load.get(server.lane), 3, "other users of the server show in its busy slots")
  assert.deepEqual(server.seen, [["/slots", "Bearer fixture-key"]])
  // On main's own llama.cpp server, main's open request is part of the busy slots; its reserve already covers it.
  registry.providers.card.contextSource = "llama.cpp"
  registry.providers.card.baseURL = server.baseURL.replace("/v1", "/card/v1")
  const shared = { ...mainLane, provider: registry.providers.card }
  const own = await createTeamScheduler({ workspace: store.workspace, configuredLanes: [shared] })
  const ownTicket = await own.acquire({ actor: coordinator, modelReference: "card/coordinator", messageID: "msg_main" })
  delete registry.providers.local
  assert.equal((await liveLoad(store, registry, { fetch, env: {} })).get(server.lane), 2, "three busy slots, one of them main's")
  await own.finish(ownTicket, { outcome: "not-dispatched" })
  await scheduler.finish(mainTicket, { outcome: "not-dispatched" })
})

test("a /slots refusal or silence is not asked again for a while, and a missing key asks nothing", async (t) => {
  const store = await workspace(t)
  const refusing = await slotsServer(t, (response) => { response.statusCode = 401; response.end(JSON.stringify({ error: "Invalid API Key" })) })
  const silent = await slotsServer(t, () => {})
  const keyless = await slotsServer(t, (response) => response.end("[]"))
  const registry = deployment()
  const llama = (baseURL, extra = {}) => ({ kind: "openai-compatible", contextSource: "llama.cpp", baseURL, models: { worker: { id: "local-model", tools: true, context: 32768 } }, ...extra })
  Object.assign(registry.providers, { refusing: llama(refusing.baseURL), silent: llama(silent.baseURL),
    "a-keyless": llama(keyless.baseURL), "b-keyed": llama(keyless.baseURL, { apiKeyEnv: "MISSING_KEY" }) })
  const started = Date.now()
  const first = await liveLoad(store, registry, { fetch, env: {} })
  assert.ok(Date.now() - started < 5000, "a silent server is given up on after a second")
  assert.deepEqual([first.get(refusing.lane), first.get(silent.lane), first.get(keyless.lane)], [0, 0, 0])
  await liveLoad(store, registry, { fetch, env: {} })
  assert.deepEqual([refusing.seen.length, silent.seen.length], [1, 1], "neither is asked again soon")
  assert.deepEqual(keyless.seen, [], "providers sharing a server use the first one's key by name that names one; when it is not set, nothing is sent")
})

test("slot discovery skips missing keys, cancels refused bodies and caches timeout failures", async (t) => {
  const store = await workspace(t)
  const registry = deployment()
  const provider = (host, extra = {}) => ({ kind: "openai-compatible", contextSource: "llama.cpp", baseURL: `http://${host}.invalid:8080/v1`,
    models: { worker: { id: "fixture", tools: true, context: 32768 } }, ...extra })
  Object.assign(registry.providers, { refused: provider("refused"), silent: provider("silent"),
    "a-unkeyed": provider("keyless"), "b-keyed": provider("keyless", { apiKeyEnv: "MISSING_KEY" }) })
  const seen = []
  const cancelled = []
  const request = async (url, options) => {
    seen.push(url)
    if (url.includes("silent")) return new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }))
    return new Response(new ReadableStream({ cancel: () => cancelled.push(url) }), { status: 401 })
  }
  // Keep this test alive while AbortSignal.timeout's unreferenced timer fires.
  await Promise.all([liveLoad(store, registry, { fetch: request, env: {} }), setTimeout(1100)])
  await liveLoad(store, registry, { fetch: request, env: {} })
  assert.deepEqual(seen.sort(), ["http://refused.invalid:8080/slots", "http://silent.invalid:8080/slots"])
  assert.deepEqual(cancelled, ["http://refused.invalid:8080/slots"])
})

test("overflow follows what each server runs, not the name it serves it under", () => {
  const registry = deployment()
  // pool-b restarted on other weights under the same id; another server serves pool-a's weights by another name.
  registry.providers["pool-a"].models.coder.served = { identity: "Qwen3.6-27B-Q8_0.gguf" }
  registry.providers["pool-b"].models.worker.served = { identity: "Flashnext-30B-A3B-Q4_K_M.gguf", replaced: "Qwen3.6-27B-Q8_0.gguf" }
  registry.providers["pool-c"] = { kind: "openai-compatible", baseURL: "http://gpu.invalid:8084/v1",
    models: { worker: { id: "qwen-coder", tools: true, context: 262144, contextMode: "manual", served: { identity: "Qwen3.6-27B-Q8_0.gguf" } } } }
  validateRegistry(registry)
  assert.deepEqual(equivalentModels(registry, "pool-a/coder"), ["pool-c/worker"], "the same weights under another name take the overflow; other weights under the same name do not")
  assert.deepEqual(equivalentModels(registry, "pool-b/worker"), [], "nothing else runs Flashnext")
})

test("a specialist on a shared model gets matching work, with bounded title and path inference and an explicit override", async () => {
  const registry = deployment()
  const options = { agents: coders, load: new Map() }
  const first = async (task, extra) => (await coderPlacements(registry, { ...options, ...extra }, task))[0]
  const ordinary = placements(registry, options)
  registry.specialists["coder-b"].specialties = ["ui", "graphics", "gaming", "physics", "lab-tools"]
  assert.deepEqual(await coderPlacements(registry, options, { title: "Build CLI", prompt: "Out of scope: UI" }), ordinary)
  assert.equal((await first({ title: "Build HUD" })).agent, "coder-b")
  assert.equal((await first({ title: "Tune the scene", paths: ["scene/water.gdshader"] })).agent, "coder-b")
  assert.equal((await first({ title: "Lab tools" })).agent, "coder-b")
  assert.equal((await first({ title: "Revise controls", specialties: ["physics"] })).agent, "coder-b")
  assert.equal((await first({ title: "Revise controls", specialties: ["physics"] }, { busy: new Set(["coder-b"]) })).agent, ordinary[0].agent)
  registry.providers.workers.models.worker.strengths = ["graphics"]
  assert.equal((await first({ title: "Fix shaders" })).agent, "coder-b")
  assert.equal((await first({ title: "Fix shaders", assignment: "auto" })).agent, "coder-e")
  assert.equal((await first({ title: "Fix shaders", assignment: "prefer" }, { load: lanes({ 8082: 6, 8083: 2 }) })).agent, "coder-e")
  assert.equal((await first({ title: "Fix shaders", specialties: ["backend"] })).agent, "coder-e")
  const full = { load: lanes({ 8001: 100, 8002: 100, 8082: 100, 8083: 100 }), freeOnly: true }
  assert.equal(await first({ title: "Build CLI" }, full), undefined)
  await assert.rejects(first({ title: "Fix shaders" }, full), /No free, eligible coder/)
})

test("required tags, explicit coder, minimum window and direct image input never silently fall back", async () => {
  const registry = deployment()
  const agent = registry.specialists["coder-b"]
  agent.specialties = ["graphics", "ui"]
  const unavailable = new Set(["coder-b"])
  const choose = (task, extra = {}) => coderPlacements(registry, { agents: coders, load: new Map(), ...extra }, task)
  const need = { assignment: "require", specialties: ["ui", "graphics"] }
  assert.deepEqual((await choose(need)).map((item) => item.agent), ["coder-b"])
  await assert.rejects(choose(need, { busy: unavailable }), /No free, eligible coder/)
  await assert.rejects(choose({ assignment: "require" }, { busy: unavailable, preferred: "coder-b" }), /coder-b/)
  await assert.rejects(choose({ assignment: "require" }), /named coder/)
  await assert.rejects(choose({ ...need, needs_vision: true }), /vision/)
  registry.providers["pool-a"].models.coder.vision = true
  assert.equal((await choose({ ...need, needs_vision: true, minimum_context: 262144 }))[0].agent, "coder-b")
  await assert.rejects(choose({ ...need, minimum_context: 262145 }), /262145/)
  await assert.rejects(choose({ specialties: ["ui", ""] }), /tags/)
  await assert.rejects(choose({ assignment: "fast" }), /assignment/)
  agent.assignment = "require"
  await assert.rejects(choose({ title: "HUD" }, { busy: unavailable }), /eligible/)
  await assert.rejects(choose({ title: "HUD" }, { agents: ["coder-e"], coders, preferred: "coder-e" }), /eligible/)
  assert.equal((await choose({ title: "HUD" }))[0].agent, "coder-b")
})

test("specialty history is scoped to the model, project and task, with a sample floor and an opt-out", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-specialty-")))
  removeLast(t, workspace)
  const store = await teamStore(workspace)
  const registry = deployment()
  const options = { agents: ["coder-e", "coder-b"], load: new Map() }
  const pick = async () => (await coderPlacements(registry, options, { specialties: ["physics"] }, store))[0]
  const record = (n, tag) => store.records("learned").write("outcomes.json", { version: 1, outcomes: Array.from({ length: n }, () => ({
    specialtyModel: "qwen36", specialties: [tag], reviewRounds: 0, firstPass: true, success: true, minutes: 2, output: 800,
  })) })
  await record(5, "testing")
  assert.equal((await pick()).agent, "coder-e")
  await record(4, "physics")
  assert.equal((await pick()).agent, "coder-e")
  await record(5, "physics")
  assert.equal((await pick()).agent, "coder-b")
  assert.match((await pick()).note, /5\/5 similar/)
  registry.specialists["coder-b"].learning = false
  assert.equal((await pick()).agent, "coder-e")
  delete registry.specialists["coder-b"].learning
  registry.providers["pool-a"].models.coder.served = { identity: "replacement" }
  assert.equal((await pick()).agent, "coder-e")
})

test("a gateway specialist must have a serving model, and a role's fallback vision alone cannot qualify it", async () => {
  const registry = deployment()
  registry.providers.gateway = { kind: "nurel", baseURL: "http://route.invalid:8088/v1", models: {
    coder: { id: "@coder", context: 262144, tools: true, vision: true, gateway: { role: "coder", streams: 4, serves: "art", state: "offline", images: "other" } },
  } }
  registry.specialists.artist = { ...registry.specialists["coder-a"], model: "gateway/coder", specialties: ["graphics"] }
  const pick = (task) => coderPlacements(registry, { agents: ["coder-e", "artist"], load: new Map() }, { title: "Shaders", ...task })
  assert.equal((await pick())[0].agent, "coder-e")
  const general = () => coderPlacements(registry, { agents: ["artist", "coder-e"], preferred: "artist" }, { title: "Update logs" })
  assert.deepEqual((await general()).map((item) => item.agent), ["coder-e"], "untagged work also excludes an offline route")
  const route = registry.providers.gateway.models.coder.gateway
  assert.doesNotMatch(teamCapacity(registry, []), /artist|route\.invalid/)
  route.state = "ready"
  assert.match(teamCapacity(registry, []), /artist.*route\.invalid/)
  assert.equal((await pick())[0].agent, "artist")
  await assert.rejects(pick({ needs_vision: true }), /vision/)
  route.images = "serving"
  assert.equal((await pick({ needs_vision: true }))[0].routing.engine, "art")
  const reviewers = () => placements(registry, { kind: "review", preferred: "artist", agents: ["artist", "coder-e"] })
  assert.equal(reviewers()[0].agent, "artist")
  route.state = "busy"
  assert.deepEqual(reviewers().map((item) => item.agent), ["coder-e", "artist"], "busy reviewers stay available as fallback")
  assert.doesNotMatch(teamCapacity(registry, []), /artist|route\.invalid/)
  assert.equal((await general())[0].agent, "coder-e", "a ready route takes general work before a busy one")
  assert.equal((await pick())[0].agent, "coder-e")
})

test("a fresh named assignment respects Auto specialties inside the named coder's eligibility boundary", async () => {
  const registry = deployment()
  const artist = registry.specialists["coder-b"]
  artist.assignment = "auto"
  artist.specialties = ["ui", "ux", "graphics", "game", "design"]
  const options = { coders, agents: equivalentAgents(registry, "coder-a"), preferred: "coder-a" }
  const pick = async (task, extra) => (await coderPlacements(registry, { ...options, ...extra }, task))[0]
  const hud = { title: "Three.js presentation, intro/title/HUD/pause/results UI and main orchestration" }
  const assigned = await pick(hud)
  assert.equal(assigned.agent, "coder-b")
  assert.match(assigned.note, /better specialty match than coder-a.*matched ui/)
  assert.doesNotMatch(assigned.note, /no free opening/)
  assert.equal((await pick({ title: "Fix intro hold/CTA so journey passes" })).agent, "coder-b")
  assert.equal((await pick({ title: "Fix onboarding" })).agent, "coder-b")
  assert.equal((await pick({ title: "Polish", paths: ["src/StartMenu.ts"] })).agent, "coder-b")
  assert.equal((await pick(hud, { busy: new Set(["coder-b"]) })).agent, "coder-a")
  assert.equal((await pick(hud, { continuation: true })).agent, "coder-a")
  assert.equal((await pick({ ...hud, assignment: "require" })).agent, "coder-a")
  await assert.rejects(pick({ ...hud, specialties: ["ui"], assignment: "require" }), /eligible/)
  assert.equal((await pick({ title: "Procedural WebAudio engine, music and SFX module" })).agent, "coder-a")
  artist.specialties = ["ui-ux"]
  assert.equal((await pick(hud, { preferred: undefined, agents: coders })).agent, "coder-b")
  artist.prompt = "Different restrictions"
  assert.equal((await pick(hud, { agents: equivalentAgents(registry, "coder-a") })).agent, "coder-a")
})

test("a Connect coder awaiting review keeps task ownership but releases its unpinned lane", async (t) => {
  const { gatewayRegistry } = await import("./fixtures/nurel-gateway.js")
  const registry = await gatewayRegistry()
  const store = await workspace(t)
  const snapshot = freezeTask(registry, "coder-1")
  const coordinator = { sessionID: "ses_main", directory: store.workspace }
  const task = await store.createTask({ coordinator, snapshot, title: "API", prompt: "Work", baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
  assert.equal((await liveLoad(store, registry)).get(snapshot.model.lane), 1)
  await mkdir(task.worktree, { recursive: true })
  const bound = await store.bindSession(task.id, { revision: task.revision, sessionID: "ses_one" })
  const running = await store.transition(task.id, { revision: bound.revision, state: "running", phase: "executing" })
  const waiting = await store.transition(task.id, { revision: running.revision, state: "waiting-review", phase: "waiting-review" })
  const load = await liveLoad(store, registry)
  assert.equal(load.get(snapshot.model.lane), 0)
  assert.match(teamCapacity(registry, [waiting], load), /1 of 2 coders free, best first \(coder-2\)/)
})
