import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdtemp, mkdir, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { capacityReader } from "../src/connect-capacity.js"
import { teamStore } from "../src/team-store.js"
import { createTeamScheduler, laneFile, nextWorker, teamFetch } from "../src/team-transport.js"
import { connectFetch, gatewayRefusal } from "../src/nurel-leases.js"
import { modelFetch } from "../src/model-sync.js"
import { sendTimeouts } from "../src/engine/index.js"
import { teamPolicy } from "../src/team-config.js"
import { readTeamView } from "../src/team-view.js"
import { teamPanel } from "../src/team-panel.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"
import { removeLast } from "./fixtures/remove-last.js"

const moduleURL = new URL("../src/team-transport.js", import.meta.url).href

// A team whose coders and main run on a nurel gateway (Nurel Connect), with each coder's requests
// on the real request path the team plugin builds: the team scheduler, then the provider timeouts,
// model sync and the gateway's lease layer, then the network. Every gateway agent shares one lane,
// the gateway's. reconcile: the policy a task froze; NurelCode 0.7.0-beta.56 froze manual.
async function gatewayTeam(t, gateway, { reconcile = "manual", capacity } = {}) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-gateway-lanes-")))
  removeLast(t, directory)
  const registry = path.join(directory, "workflow.json")
  const provider = { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: "NUREL_TEST_KEY",
    models: { main: { id: "@main", context: 524288, tools: true, gateway: { role: "main", serves: "pennyroyal", streams: 2 } },
      coder: { id: "@coder", context: 262144, tools: true, gateway: { role: "coder", serves: "qwen36", streams: 2 } } } }
  await writeFile(registry, JSON.stringify({ providers: { gw: provider } }))
  const store = await teamStore(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const main = { main: true, coordinator: true, reference: "gw/main", provider, model: provider.models.main, policy: { concurrency: 4, prefillLimit: 0, reconcile } }
  const scheduler = await createTeamScheduler({ workspace: directory, configuredLanes: [main], capacity, pollMs: 5 })
  const lane = new URL(gateway.url).host
  const coder = async (name) => {
    const frozen = snapshot(name)
    frozen.model = { reference: "gw/coder", providerID: "gw", alias: "coder", upstreamID: "@coder", destination: gateway.url, lane,
      provider: { ...structuredClone(provider), models: { coder: provider.models.coder } } }
    Object.assign(frozen.team, { concurrency: 4, prefillLimit: 0, reconcile })
    const task = await store.createTask({ snapshot: frozen, coordinator: { sessionID: "ses_main", directory }, title: name, prompt: "Synthetic task", baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
    await mkdir(task.worktree, { recursive: true })
    const bound = await store.bindSession(task.id, { revision: task.revision, sessionID: `ses_${name}` })
    await store.transition(task.id, { revision: bound.revision, state: "running", phase: "executing" })
    const connection = connectFetch(fetch, { registry, provider: "gw", label: name, role: "coder", env: { NUREL_TEST_KEY: gateway.key } })
    t.after(() => connection.release())
    const send = teamFetch(sendTimeouts({ timeout: 600000 })(modelFetch(connection, { registry, provider: "gw", models: provider.models })), scheduler,
      { directory: task.worktree, isPreGenerationRejection: (result) => gatewayRefusal(result.response) })
    t.after(() => send.dispose())
    const request = (init = {}, content = "go") => send(`${gateway.url}/v1/chat/completions`, { method: "POST", ...init,
      headers: { authorization: `Bearer ${gateway.key}`, "content-type": "application/json", "x-nurel-agent": "nurel-writer", "x-session-affinity": `ses_${name}`,
        "x-nurel-team-session": `ses_${name}`, "x-nurel-team-model": "gw/coder", "x-nurel-team-user": "msg_1" },
      body: JSON.stringify({ model: "@coder", messages: [{ role: "user", content }], stream: true }) })
    return { task, request }
  }
  return { directory, store, scheduler, lane, provider, main, coder }
}

test("a gateway agent's request that ended without a finish leaves no unconfirmed work on the gateway lane, and the agent goes on", async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const team = await gatewayTeam(t, gateway)
  const coder = await team.coder("coder-1")
  const unconfirmed = async () => (await team.scheduler.inspect(team.lane)).leases.filter((lease) => lease.state === "unknown")
  // The gateway relays an engine's failure as a complete answer (502, an engine had the request).
  gateway.reply((_entry, response) => response.writeHead(502, { "content-type": "application/json", "x-nurel-dispatched": "true" })
    .end(JSON.stringify({ error: { message: "upstream failed", type: "server_error", code: "upstream_error" } })))
  const failed = await coder.request()
  assert.equal(failed.status, 400)
  await failed.text()
  assert.deepEqual(await unconfirmed(), [], "the gateway answered in full; nothing of that request runs on")
  // The coder's next request is admitted rather than refused as already having an open generation.
  assert.match(await (await coder.request()).text(), /"finish_reason":"stop"/)
  // An answer the user interrupts while it streams: the closed connection ends it at the gateway.
  gateway.reply((_entry, response) => {
    response.writeHead(200, { "content-type": "text/event-stream", "x-nurel-dispatched": "true" })
    response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "par" } }] })}\n\n`)
  })
  const controller = new AbortController()
  const interrupted = await coder.request({ signal: controller.signal })
  const reader = interrupted.body.getReader()
  await reader.read()
  controller.abort(new DOMException("The user interrupted the turn", "AbortError"))
  await assert.rejects(reader.read(), (error) => error.name === "AbortError")
  await until(async () => (await team.scheduler.inspect(team.lane)).leases.length === 0)
  assert.deepEqual(await unconfirmed(), [])
  assert.match(await (await coder.request()).text(), /"finish_reason":"stop"/)
  const outcomes = (await team.scheduler.inspect(team.lane)).completed.map((entry) => entry.outcome)
  assert.equal(outcomes.filter((outcome) => outcome === "provider finish: stop").length, 2, "finished answers settle by their finish")
  assert.equal(outcomes.length, 4)
})

test("new gateway tasks freeze a lane that trusts a closed connection", () => {
  const provider = { kind: "nurel", baseURL: "http://192.168.231.21:8088/v1", models: { coder: { id: "@coder", gateway: { role: "coder", serves: "qwen36", streams: 8 } } } }
  assert.equal(teamPolicy({ providers: { gw: provider } }, provider).reconcile, "trust-disconnect")
  const direct = { kind: "openai-compatible", baseURL: "http://192.168.231.26:8081/v1", models: {} }
  assert.equal(teamPolicy({ providers: { lan: direct } }, direct).reconcile, "manual", "a direct server keeps its own default")
})

test("a NurelCode process that exits mid-answer leaves no unconfirmed work on the gateway lane", async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const team = await gatewayTeam(t, gateway)
  const coder = await team.coder("coder-2")
  // An earlier process (beta.56 froze manual) held main's and a coder's dispatched requests when it exited.
  const code = `
    const { createTeamScheduler } = await import(${JSON.stringify(moduleURL)});
    const [workspace, lanes, coder] = process.argv.slice(1).map((value, index) => index ? JSON.parse(value) : value);
    const scheduler = await createTeamScheduler({ workspace, configuredLanes: lanes });
    const tickets = [];
    for (const request of [{ actor: { sessionID: "ses_main", directory: workspace }, modelReference: "gw/main" }, coder]) {
      const ticket = await scheduler.acquire(request);
      await scheduler.dispatch(ticket);
      tickets.push(ticket);
    }
    process.stdout.write(JSON.stringify(tickets));
  `
  const child = spawn(process.execPath, ["--input-type=module", "-e", code, team.directory, JSON.stringify([team.main]),
    JSON.stringify({ actor: { sessionID: "ses_coder-2", directory: coder.task.worktree }, modelReference: "gw/coder" })], { stdio: ["ignore", "pipe", "pipe"] })
  const output = []
  const errors = []
  child.stdout.on("data", (chunk) => output.push(chunk))
  child.stderr.on("data", (chunk) => errors.push(chunk))
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL") })
  await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", (exit) => exit === 0 ? resolve() : reject(new Error(Buffer.concat(errors).toString()))) })
  assert.equal(JSON.parse(Buffer.concat(output).toString()).length, 2)
  const lane = await team.scheduler.inspect(team.lane)
  assert.deepEqual(lane.leases, [], "the exited process's connections to the gateway closed with it")
  assert.equal(lane.blockedReason, null)
  assert.match(await (await coder.request()).text(), /"finish_reason":"stop"/, "the coder's own session runs again")
})

test("the first gateway request after an upgrade frees what an earlier process left unconfirmed on the gateway lane", async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const team = await gatewayTeam(t, gateway)
  const coder = await team.coder("coder-3")
  const exited = spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
  await new Promise((resolve) => exited.once("close", resolve))
  // As 0.7.0-beta.56 left it: a manual gateway lane holding an interrupted answer of main and one of
  // this coder's own session, both from a process that has since exited.
  const entry = (ticket, sessionID, extra) => ({ token: randomUUID(), ticket, pid: exited.pid, sessionID, directory: team.directory, modelReference: "gw/main",
    deadlineAt: Number.MAX_SAFE_INTEGER, createdAt: Date.now() - 60000, state: "unknown", prefillDone: true, outcome: "cancelled", ...extra })
  await team.store.records("lanes").write(path.basename(laneFile(team.lane)), { version: 1, revision: 9, key: team.lane, physical: team.lane, baseURL: `${gateway.url}/v1`, slot: null,
    capacity: 4, prefillLimit: 0, reconcile: "manual", hostsMain: true, nextTicket: 3, queue: [], completed: [],
    leases: [entry(1, "ses_main", { main: true, taskID: null }), entry(2, "ses_coder-3", { main: false, taskID: coder.task.id, directory: coder.task.worktree, modelReference: "gw/coder" })] })
  assert.match(await (await coder.request()).text(), /"finish_reason":"stop"/)
  const lane = await team.scheduler.inspect(team.lane)
  assert.deepEqual([lane.reconcile, lane.leases], ["trust-disconnect", []])
  assert.equal(lane.completed.filter((item) => /owner exited/.test(item.outcome)).length, 2)
})

test("four coders working on the gateway read running beside an unconfirmed request of main there; only the coder it holds up gets a warning", async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const team = await gatewayTeam(t, gateway)
  const coders = []
  for (const name of ["coder-1", "coder-2", "coder-3", "coder-4"]) coders.push(await team.coder(name))
  // The gateway lane as beta.56 left it while this process runs: main's interrupted answer unknown.
  const entry = (ticket, sessionID, extra) => ({ token: randomUUID(), ticket, pid: process.pid, sessionID, directory: team.directory, modelReference: "gw/main",
    deadlineAt: Number.MAX_SAFE_INTEGER, createdAt: Date.now() - 60000, state: "unknown", prefillDone: true, outcome: "cancelled", ...extra })
  const lane = (leases) => team.store.records("lanes").write(path.basename(laneFile(team.lane)), { version: 1, revision: 9, key: team.lane, physical: team.lane, baseURL: `${gateway.url}/v1`,
    slot: null, capacity: 4, prefillLimit: 0, reconcile: "manual", hostsMain: true, nextTicket: 3, queue: [], completed: [], leases })
  const main = entry(1, "ses_main", { main: true, taskID: null })
  await lane([main])
  const status = { main: { id: "nurel", main: true, status: "running", enabled: true },
    specialists: coders.map((coder) => ({ id: coder.task.agent, enabled: true, kind: "agent", role: "coder", status: "enabled" })) }
  const panel = async () => teamPanel(status, (await readTeamView(team.store, { sessionID: "ses_main" })).tasks).find((group) => group.title === "Coders").items
  assert.deepEqual((await panel()).map((item) => [item.id, item.status, item.label, item.problem, item.warning]),
    coders.map((coder) => [coder.task.agent, "running", "running", undefined, undefined]))
  // coder-4's own earlier request is unconfirmed: its next request waits on reconcile, so it alone says so.
  await lane([main, entry(2, "ses_coder-4", { main: false, taskID: coders[3].task.id, directory: coders[3].task.worktree, modelReference: "gw/coder" })])
  const fourth = (await panel())[3]
  assert.deepEqual([fourth.status, fourth.label, fourth.problem], ["running", "running", undefined])
  assert.match(fourth.warning, /unconfirmed earlier request: nurelcode team reconcile --lanes/)
  assert.ok((await panel()).slice(0, 3).every((item) => item.warning === undefined))
})

test("team reconcile --lanes lists a gateway lane's unconfirmed requests by exact token, and each resets alone", async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const team = await gatewayTeam(t, gateway)
  const coder = await team.coder("coder-1")
  const entry = (ticket, sessionID, extra) => ({ token: randomUUID(), ticket, pid: process.pid, sessionID, directory: team.directory, modelReference: "gw/main",
    deadlineAt: Number.MAX_SAFE_INTEGER, createdAt: Date.now() - 60000, state: "unknown", prefillDone: true, outcome: "cancelled", ...extra })
  const leases = [entry(1, "ses_main", { main: true, taskID: null }), entry(2, "ses_coder-1", { main: false, taskID: coder.task.id, directory: coder.task.worktree, modelReference: "gw/coder" })]
  await team.store.records("lanes").write(path.basename(laneFile(team.lane)), { version: 1, revision: 9, key: team.lane, physical: team.lane, baseURL: `${gateway.url}/v1`,
    slot: null, capacity: 4, prefillLimit: 0, reconcile: "manual", hostsMain: true, nextTicket: 3, queue: [], completed: [], leases })
  const cli = (...args) => new Promise((resolve) => execFile(process.execPath, [fileURLToPath(new URL("../src/cli.js", import.meta.url)), "--workspace", team.directory,
    "--registry", path.join(team.directory, "missing-registry.json"), "team", "reconcile", ...args], { timeout: 10000 }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr })))
  const listed = await cli("--lanes")
  assert.equal(listed.code, 0, listed.stderr)
  assert.deepEqual(JSON.parse(listed.stdout).map((lane) => [lane.lane, lane.leases.map((lease) => [lease.token, lease.sessionID, lease.reason])]),
    [[team.lane, leases.map((lease) => [lease.token, lease.sessionID, "cancelled"])]])
  for (const lease of leases) {
    const reset = await cli("--lane", team.lane, "--token", lease.token, "--assume-stopped")
    assert.equal(reset.code, 0, reset.stderr)
    assert.equal(JSON.parse(reset.stdout).status, "reset")
  }
  assert.deepEqual(JSON.parse((await cli("--lanes")).stdout), [])
  assert.match(await (await coder.request()).text(), /"finish_reason":"stop"/, "the coder's session runs again")
})

async function until(check) {
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.fail("The lane did not settle within its deadline")
}

test("zero starts parks workers without a lease, leaves Main free and resumes one on refresh", { timeout: 20000 }, async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const cap = { mode: "shadow", in_use: 1, waiting: 0, background_starts: 0, reason: "reserve" }
  gateway.state.models[0].capacity = cap
  const team = await gatewayTeam(t, gateway, { capacity: capacityReader({ env: { NUREL_TEST_KEY: gateway.key } }) })
  const first = await team.coder("first")
  const second = await team.coder("second")
  const controller = new AbortController()
  t.after(() => controller.abort())
  const send = (coder) => coder.request({ signal: controller.signal }).then((response) => response.text())
  const answer = send(first)
  const lane = () => team.scheduler.inspect(team.lane)
  await until(async () => (await lane()).queue[0]?.capacityReason === "reserve")
  const cancelled = assert.rejects(send(second), /abort/i)
  await until(async () => (await lane()).queue[1]?.capacityReason === "reserve")
  assert.equal((await lane()).leases.length, 0)
  assert.equal((await lane()).queue[0].capacitySource, "gateway")
  assert.equal(gateway.leaseRequests().length, 0)
  assert.equal(gateway.chats().length, 0)
  assert.equal((await readTeamView(team.store, { sessionID: "ses_main" })).tasks[0].queue.capacity, "reserve")
  const main = await team.scheduler.acquire({ actor: { sessionID: "ses_main", directory: team.directory }, modelReference: "gw/main" })
  await team.scheduler.finish(main, { outcome: "not-dispatched" })
  cap.background_starts = 1
  assert.match(await answer, /"finish_reason":"stop"/)
  await until(async () => (await lane()).queue[0]?.capacityReason === "burst")
  controller.abort()
  await cancelled
  assert.equal((await lane()).queue.length, 0)
  assert.equal(gateway.chats().length, 1)
  assert.equal(gateway.state.requests.filter((item) => item.search === "?view=capacity").length, 2)
})

test("large prompts are staggered even when the view suggests multiple starts", async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  gateway.state.models[0].capacity = { mode: "shadow", in_use: 0, waiting: 0, background_starts: 3, reason: "reserve" }
  const team = await gatewayTeam(t, gateway, { capacity: capacityReader({ env: { NUREL_TEST_KEY: gateway.key } }) })
  const warm = await team.coder("warm")
  assert.match(await (await warm.request()).text(), /"finish_reason":"stop"/)
  const coder = await team.coder("cold")
  const input = "a".repeat(100000)
  assert.match(await (await coder.request({}, input)).text(), /"finish_reason":"stop"/)
  const controller = new AbortController()
  const pending = assert.rejects(coder.request({ signal: controller.signal }, input), /abort/i)
  await until(async () => (await team.scheduler.inspect(team.lane)).queue[0]?.capacityReason === "cold_prefill")
  assert.equal((await team.scheduler.inspect(team.lane)).queue[0].capacitySource, "local")
  const small = await team.coder("small")
  assert.match(await (await small.request()).text(), /"finish_reason":"stop"/)
  controller.abort()
  await pending
  assert.equal(gateway.chats().length, 3)
  assert.equal(gateway.state.requests.filter((item) => item.search === "?view=capacity").length, 1,
    "the small request did not consume the large prompt allowance")
})

test("cold prefill favors only recent eligible tool continuations and bounds each ticket's wait", () => {
  const first = { sessionID: "old", taskID: "old", cacheRoute: "a", cachePressure: true }
  const warm = { ...first, sessionID: "warm" }
  const done = { sessionID: "warm", cacheRoute: "a", endedAt: 100, outcome: "provider finish: tool_calls" }
  assert.equal(nextWorker([first, warm], [done], 101), warm)
  for (const barrier of [{ taskID: null }, { cacheRoute: "b" }, { passes: 2 }])
    assert.equal(nextWorker([first, { ...first, ...barrier }, warm], [done], 101), first)
  for (const patch of [{ cacheRoute: "b" }, { outcome: "rejected" }, { endedAt: 400 }])
    assert.equal(nextWorker([first, warm], [{ ...done, ...patch }], 101), first)
  assert.equal(nextWorker([first, warm], [done], 61000), first)
  assert.equal(nextWorker([{ ...first, cachePressure: false }, warm], [done], 101).sessionID, "old")
})

test("a waiting coder gets the third grant even under repeated live tool continuations", { timeout: 15000 }, async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const capacity = { view: { at: Date.now(), until: Date.now() + 1000, spent: 0 }, reason: "cold_prefill", starts: 1, route: "shared" }
  const team = await gatewayTeam(t, gateway, { capacity: async () => {
    if (Date.now() >= capacity.view.until) capacity.view = { at: Date.now(), until: Date.now() + 1000, spent: 0 }
    return capacity
  } })
  const warm = await team.coder("returning")
  const other = await team.coder("waiting")
  const order = []
  const send = async (coder) => {
    gateway.reply((_entry, response) => response.writeHead(200, { "content-type": "text/event-stream" })
      .end('data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"name":"read","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n'))
    await (await coder.request({}, "a".repeat(100000))).text()
    order.push(coder === warm ? "warm" : "other")
  }
  await send(warm)
  const pending = send(other)
  await until(async () => (await team.scheduler.inspect(team.lane)).queue[0]?.sessionID === "ses_waiting")
  await Promise.all([pending, send(warm).then(() => send(warm)).then(() => send(warm))])
  assert.deepEqual(order, ["warm", "warm", "warm", "other", "warm"])
})
