import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import net from "node:net"
import { once } from "node:events"
import { fork } from "node:child_process"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { WATCH, createProductionWatch, incidentText, inferenceCorrelation } from "../src/production-watch.js"
import { createAction, moveAction } from "../src/production-records.js"
import { removeLast } from "./fixtures/remove-last.js"

// The availability watch against private stand-in servers on this machine (an HTTP health route and
// a TCP port): it keeps no timer and sends nothing without work; it looks every 120 s while main or
// the team works and every 15 s for five minutes after a step lands; two agreeing results change a
// check's state; one outage is one incident with one down and one recovery notice; every check
// unreachable at once reads as this machine offline; a gap starts a new baseline; a result from
// before a dispose is dropped; one process watches a workspace. Time and timers are the test's own.

async function fixture(t, { checks } = {}) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-production-watch-")))
  removeLast(t, workspace)
  await mkdir(path.join(workspace, ".nurel"), { recursive: true })
  const health = { status: 200, requests: 0, delay: 0 }
  const http = createServer(async (request, response) => {
    health.requests += 1
    if (health.delay) await new Promise((resolve) => setTimeout(resolve, health.delay))
    response.writeHead(health.status).end("ok")
  })
  http.listen(0, "127.0.0.1")
  await once(http, "listening")
  const tcp = net.createServer((socket) => socket.end())
  tcp.listen(0, "127.0.0.1")
  await once(tcp, "listening")
  t.after(() => { http.close(); tcp.close() })
  const lines = checks ?? [`api http http://127.0.0.1:${http.address().port}/health 200`, `db tcp 127.0.0.1:${tcp.address().port}`]
  await writeFile(path.join(workspace, ".nurel", "production.json"), JSON.stringify({ checks: lines }))
  const clock = { now: 1_800_000_000_000 }
  const pending = new Set()
  const timers = {
    setTimeout: (fn, ms) => { const handle = { fn, ms, unref() {} }; pending.add(handle); return handle },
    clearTimeout: (handle) => { pending.delete(handle) },
  }
  const incidents = []
  const recoveries = []
  const closed = []
  const team = { active: false }
  const watch = createProductionWatch({ workspace, now: () => clock.now, timers, teamActive: async () => team.active,
    onIncident: (incident) => { incidents.push(incident) }, onRecovery: (incident) => { recoveries.push(incident) }, onClosed: (incident) => { closed.push(incident) } })
  t.after(() => watch.dispose())
  // Runs the one timer that is due, as time passing would.
  const fire = async () => {
    const [handle] = pending
    assert.ok(handle, "a timer is waiting")
    pending.delete(handle)
    clock.now += handle.ms
    handle.fn()
    while (watch.active && !pending.size) await new Promise((resolve) => setTimeout(resolve, 5))
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  const declare = (next) => writeFile(path.join(workspace, ".nurel", "production.json"), JSON.stringify({ checks: next }))
  return { workspace, http, tcp, health, clock, pending, watch, incidents, recoveries, closed, team, fire, declare }
}

test("without work the watch keeps no timer and sends nothing; while main works it looks every 120 s, and stops when work ends", async (t) => {
  const f = await fixture(t)
  await f.watch.refresh()
  f.watch.activity(false)
  assert.equal(f.pending.size, 0)
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(f.health.requests, 0, "no request without work")
  f.watch.activity(true)
  assert.equal(f.pending.size, 1)
  assert.equal([...f.pending][0].ms, 0, "the first look is at once")
  await f.fire()
  assert.equal(f.health.requests, 1, "one request per check")
  assert.deepEqual([...f.pending].map((handle) => handle.ms), [WATCH.normalMs])
  f.watch.activity(false)
  assert.equal(f.pending.size, 0, "zero timers once work ends")
  f.team.active = true
  await f.watch.refresh()
  assert.equal(f.pending.size, 1, "team work keeps it looking with main idle")
  f.team.active = false
  await f.fire()
  assert.equal(f.pending.size, 0, "and it stops once the team has none")
})

test("a project without checks is looked at once per interval while main works, not again at once after each look", async (t) => {
  const f = await fixture(t, { checks: [] })
  f.watch.activity(true)
  assert.deepEqual([...f.pending].map((handle) => handle.ms), [0], "the first look is at once")
  await f.fire()
  assert.deepEqual([...f.pending].map((handle) => handle.ms), [WATCH.normalMs], "the next is an interval later")
  await f.fire()
  assert.deepEqual([...f.pending].map((handle) => handle.ms), [WATCH.normalMs])
  assert.equal(f.health.requests, 0)
})

test("a down needs two agreeing results; one outage is one incident, one recovery, and a quick relapse reopens it quietly", async (t) => {
  const f = await fixture(t)
  f.watch.activity(true)
  f.health.status = 502
  await f.watch.tick()
  assert.equal(f.incidents.length, 0, "one bad result asserts nothing")
  await f.watch.tick()
  assert.equal(f.incidents.length, 1)
  assert.deepEqual([f.incidents[0].check, f.incidents[0].kind, f.incidents[0].detail], ["api", "down", "HTTP 502, expected 200"])
  await f.watch.tick()
  assert.equal(f.incidents.length, 1, "no repeat while it stays down")
  f.health.status = 200
  await f.watch.tick()
  await f.watch.tick()
  assert.equal(f.recoveries.length, 1)
  assert.match(incidentText(f.recoveries[0], { recovered: true }), /^\[Production watch\] api \(http:\/\/127\.0\.0\.1:\d+\/health → 200\) answers again/)
  f.health.status = 503
  await f.watch.tick()
  await f.watch.tick()
  assert.equal(f.incidents.length, 1, "a relapse within ten minutes reopens the same incident without a new notice")
  const saved = JSON.parse(await readFile(path.join(f.workspace, ".nurel", "production", "incidents.json"), "utf8"))
  assert.deepEqual([saved.checks.api.state, saved.checks.api.incident.id, saved.checks.api.incident.reopened], ["down", f.incidents[0].id, 1], "a restart remembers it")
  f.health.status = 401
  f.health.status = 200
})

test("an incident names the steps it was observed after, the one touching its host first, and never a cause", async (t) => {
  const f = await fixture(t)
  const port = f.http.address().port
  const step = async (command, ago) => {
    const record = await createAction(f.workspace, { kind: "command", state: "approved", requester: { role: "main", agent: "nurel", sessionID: "ses_main" }, action: { command, cwd: f.workspace },
      risk: { level: "production", category: "service", reason: "restart" }, binding: command, policy: "p" })
    await moveAction(f.workspace, record.id, ["approved"], "started")
    const file = path.join(f.workspace, ".nurel", "production", "actions", `${record.id}.json`)
    const done = await moveAction(f.workspace, record.id, ["started"], "completed", { patch: { outcome: { exit: 0, failed: false, at: f.clock.now - ago } } })
    await writeFile(file, JSON.stringify({ ...done, updatedAt: f.clock.now - ago }))
    return record
  }
  await step("systemctl restart worker", 20000)
  const near = await step(`curl -X POST http://127.0.0.1:${port}/admin/reload`, 40000)
  f.watch.activity(true)
  f.health.status = 500
  await f.watch.tick()
  await f.watch.tick()
  const text = incidentText(f.incidents[0])
  assert.match(text, new RegExp(`Observed after: main \`curl -X POST http://127\\.0\\.0\\.1:${port}/admin/reload\``))
  assert.match(text, /cause unconfirmed\. Check it now/)
  assert.equal(f.incidents[0].observedAfter[0].id, near.id)
  assert.doesNotMatch(text, /caused by|because of/)
})

test("every check unreachable at once reads as this machine offline: no incident", async (t) => {
  const f = await fixture(t)
  f.watch.activity(true)
  f.http.close()
  f.tcp.close()
  await once(f.http, "close").catch(() => undefined)
  for (let index = 0; index < 3; index++) await f.watch.tick()
  assert.equal(f.incidents.length, 0)
})

test("after a gap (a sleep) results start a new baseline instead of a burst of stale verdicts", async (t) => {
  const f = await fixture(t)
  f.watch.activity(true)
  f.health.status = 502
  await f.watch.tick()
  f.clock.now += 30 * 60000
  await f.watch.tick()
  assert.equal(f.incidents.length, 0, "the result after the gap does not agree with the one before it")
  f.clock.now += WATCH.normalMs
  await f.watch.tick()
  assert.equal(f.incidents.length, 1)
})

test("a step that lands puts the watch on a 15 s look for five minutes, then it stops", async (t) => {
  const f = await fixture(t)
  f.watch.verify(f.clock.now)
  assert.deepEqual([...f.pending].map((handle) => handle.ms), [1000], "a look right after the step")
  await f.fire()
  assert.deepEqual([...f.pending].map((handle) => handle.ms), [WATCH.verifyMs])
  let looks = 1
  while (f.pending.size) {
    await f.fire()
    looks += 1
    assert.ok(looks < 40, "it ends")
  }
  assert.ok(f.clock.now >= f.watch.leaseUntil, "no timer once the lease is over")
  assert.ok(looks >= 18 && looks <= 22, `about 5 min / 15 s looks: ${looks}`)
})

test("a result from before a dispose is dropped, and one process watches a workspace", async (t) => {
  const f = await fixture(t)
  f.watch.activity(true)
  f.health.status = 502
  await f.watch.tick()
  f.health.delay = 300
  const late = f.watch.tick()
  await new Promise((resolve) => setTimeout(resolve, 50))
  await f.watch.dispose()
  await late
  assert.equal(f.incidents.length, 0, "the late second result cannot open an incident")
  assert.equal(f.pending.size, 0)

  const other = await fixture(t)
  await mkdir(path.join(other.workspace, ".nurel", "production"), { recursive: true })
  await writeFile(path.join(other.workspace, ".nurel", "production", "watch.json"), JSON.stringify({ version: 1, pid: process.ppid, host: (await import("../src/lock.js")).HOST, until: other.clock.now + 600000 }))
  other.watch.activity(true)
  await other.watch.tick()
  assert.equal(other.health.requests, 0, "another live process holds the watch")
})

test("an inference outage names a model-server step shortly before it, never as the cause", async (t) => {
  const f = await fixture(t)
  const record = await createAction(f.workspace, { kind: "command", state: "approved", requester: { role: "coder", agent: "glm-coder", taskID: `task-${"a".repeat(32)}`, sessionID: "ses_coder" },
    action: { command: "sudo systemctl restart llama-server", cwd: f.workspace }, risk: { level: "production", category: "inference", reason: "model server", inference: true }, binding: "b", policy: "p" })
  await moveAction(f.workspace, record.id, ["approved"], "started")
  const done = await moveAction(f.workspace, record.id, ["started"], "completed", { patch: { outcome: { exit: 0, failed: false, at: Date.now() - 30000 } } })
  const phrase = await inferenceCorrelation(f.workspace, done.outcome.at + 30000)
  assert.match(phrase, /^ It was observed 30 s after glm-coder \(task task-a+\) `sudo systemctl restart llama-server` \(pa-\w+\), a step that can take models offline; cause unconfirmed\.$/)
  assert.equal(await inferenceCorrelation(f.workspace, done.outcome.at - 1000), "", "nothing after the outage began counts")
})

test("a check whose target changes is another check: the old incident closes as changed, never recovered", async (t) => {
  const f = await fixture(t)
  const other = createServer((request, response) => response.writeHead(200).end())
  other.listen(0, "127.0.0.1")
  await once(other, "listening")
  t.after(() => other.close())
  const port = f.http.address().port
  f.watch.activity(true)
  f.health.status = 503
  await f.declare([`api http http://127.0.0.1:${port}/health 200`])
  await f.watch.tick()
  await f.watch.tick()
  assert.equal(f.incidents.length, 1)
  // The URL moves to a healthy server: the old one still fails, so nothing recovered.
  await f.declare([`api http http://127.0.0.1:${other.address().port}/health 200`])
  for (let index = 0; index < 3; index++) await f.watch.tick()
  assert.deepEqual([f.recoveries.length, f.closed.length, f.closed[0].closed, f.closed[0].id], [0, 1, "the check changed", f.incidents[0].id])
  assert.match(incidentText(f.closed[0]), /is closed: the check changed\. That target was not seen answering again\.$/)
  const saved = JSON.parse(await readFile(path.join(f.workspace, ".nurel", "production", "incidents.json"), "utf8")).checks.api
  assert.deepEqual([saved.state, saved.incident, saved.identity], ["up", null, `http http://127.0.0.1:${other.address().port}/health 200`])
  // The expected status changes: another check again.
  f.health.status = 503
  await f.declare([`api http http://127.0.0.1:${port}/health 200`])
  for (let index = 0; index < 3; index++) await f.watch.tick()
  assert.equal(f.incidents.length, 2)
  await f.declare([`api http http://127.0.0.1:${port}/health 503`])
  for (let index = 0; index < 3; index++) await f.watch.tick()
  assert.deepEqual([f.recoveries.length, f.closed.length, f.closed[1].id], [0, 2, f.incidents[1].id], "an expected status edit closes, it does not recover")
})

test("a TCP check moved to another endpoint, or removed, closes its open incident without a recovery", async (t) => {
  const f = await fixture(t)
  const closedPort = await new Promise((resolve) => { const probe = net.createServer(); probe.listen(0, "127.0.0.1", () => { const port = probe.address().port; probe.close(() => resolve(port)) }) })
  f.watch.activity(true)
  await f.declare([`db tcp 127.0.0.1:${closedPort}`, `api http http://127.0.0.1:${f.http.address().port}/health 200`])
  await f.watch.tick()
  await f.watch.tick()
  assert.deepEqual(f.incidents.map((incident) => incident.check), ["db"])
  await f.declare([`db tcp 127.0.0.1:${f.tcp.address().port}`, `api http http://127.0.0.1:${f.http.address().port}/health 200`])
  for (let index = 0; index < 3; index++) await f.watch.tick()
  assert.deepEqual([f.recoveries.length, f.closed.map((incident) => incident.closed)], [0, ["the check changed"]])
  await f.declare([`db tcp 127.0.0.1:${closedPort}`, `api http http://127.0.0.1:${f.http.address().port}/health 200`])
  for (let index = 0; index < 3; index++) await f.watch.tick()
  assert.equal(f.incidents.length, 2, "the old endpoint fails again: a new incident")
  await f.declare([`api http http://127.0.0.1:${f.http.address().port}/health 200`])
  for (let index = 0; index < 2; index++) await f.watch.tick()
  assert.deepEqual([f.recoveries.length, f.closed.at(-1).closed, f.closed.at(-1).check], [0, "the check was removed", "db"])
  const saved = JSON.parse(await readFile(path.join(f.workspace, ".nurel", "production", "incidents.json"), "utf8")).checks
  assert.deepEqual(Object.keys(saved), ["api"], "views no longer show the removed check down")
})

test("two processes never both hold the watch: only one probes, and a disposed watch releases only its own lease", async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-production-lease-")))
  removeLast(t, root)
  const counts = { requests: 0, inFlight: 0, most: 0 }
  const server = createServer((request, response) => {
    counts.requests += 1
    counts.inFlight += 1
    counts.most = Math.max(counts.most, counts.inFlight)
    setTimeout(() => { counts.inFlight -= 1; response.writeHead(200).end() }, 200)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const child = new URL("./fixtures/production-watch-child.js", import.meta.url)
  for (let trial = 0; trial < 3; trial++) {
    const workspace = path.join(root, `trial-${trial}`)
    await mkdir(path.join(workspace, ".nurel"), { recursive: true })
    await writeFile(path.join(workspace, ".nurel", "production.json"), JSON.stringify({ checks: [`api http http://127.0.0.1:${server.address().port}/health 200`] }))
    const before = counts.requests
    const pair = [0, 1].map(() => fork(child, [workspace], { stdio: ["ignore", "ignore", "inherit", "ipc"] }))
    // The barrier: both are ready before either looks.
    await Promise.all(pair.map((item) => new Promise((resolve) => item.once("message", resolve))))
    pair.forEach((item) => item.send({ go: true }))
    const exits = await Promise.all(pair.map((item) => once(item, "exit")))
    assert.ok(exits.every(([code]) => code === 0))
    assert.equal(counts.requests - before, 1, `trial ${trial}: exactly one process probed`)
    assert.equal(await readFile(path.join(workspace, ".nurel", "production", "watch.json"), "utf8").catch(() => "released"), "released", "the holder released its lease")
  }
  assert.equal(counts.most, 1, "never two probes at once")

  // In one process, a disposed watch's late release never drops a newer watch's lease.
  const f = await fixture(t)
  f.watch.activity(true)
  await f.watch.tick()
  const lease = JSON.parse(await readFile(path.join(f.workspace, ".nurel", "production", "watch.json"), "utf8"))
  const newer = createProductionWatch({ workspace: f.workspace, now: () => f.clock.now, timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} } })
  t.after(() => newer.dispose())
  await new Promise((resolve) => setTimeout(resolve, 50))
  await newer.tick()
  const taken = JSON.parse(await readFile(path.join(f.workspace, ".nurel", "production", "watch.json"), "utf8"))
  assert.notEqual(taken.token, lease.token, "the newer watch took over the disposed one's lease")
  await f.watch.dispose()
  assert.equal(JSON.parse(await readFile(path.join(f.workspace, ".nurel", "production", "watch.json"), "utf8")).token, taken.token, "the old watch released nothing of the newer one's")
})

test("removing the last check closes its incident once, whether checks is empty, the file is deleted, or a restart finds only the saved incident", async (t) => {
  const f = await fixture(t)
  const saved = () => readFile(path.join(f.workspace, ".nurel", "production", "incidents.json"), "utf8").then((text) => JSON.parse(text).checks)
  const down = async () => {
    await f.declare([`api http http://127.0.0.1:${f.http.address().port}/health 200`])
    f.health.status = 502
    // The first look after a change of production.json is dropped, as one from before it.
    for (let index = 0; index < 3; index++) await f.watch.tick()
  }
  f.watch.activity(true)
  await down()
  await f.declare([])
  for (let index = 0; index < 2; index++) await f.watch.tick()
  assert.deepEqual([f.closed.length, f.closed[0].closed, f.closed[0].check, f.recoveries.length], [1, "the check was removed", "api", 0])
  assert.deepEqual(await saved(), {}, "views no longer show the removed check down")
  const requests = f.health.requests
  await f.watch.tick()
  assert.deepEqual([f.closed.length, f.health.requests], [1, requests], "closed once, and nothing is probed without checks")
  f.watch.activity(false)
  assert.equal(f.pending.size, 0, "no checks and no work: no timer")

  f.watch.activity(true)
  await down()
  await rm(path.join(f.workspace, ".nurel", "production.json"))
  for (let index = 0; index < 2; index++) await f.watch.tick()
  assert.deepEqual([f.closed.length, f.closed[1].closed], [2, "the check was removed"])
  assert.deepEqual(await saved(), {})

  // A restart with an incident saved and no check configured closes it on its first look.
  await down()
  assert.equal(f.incidents.length, 3)
  await f.watch.dispose()
  await f.declare([])
  const closed = []
  const restarted = createProductionWatch({ workspace: f.workspace, now: () => f.clock.now, timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} }, onClosed: (incident) => { closed.push(incident) } })
  t.after(() => restarted.dispose())
  await restarted.tick()
  assert.deepEqual(closed.map((incident) => [incident.id, incident.closed]), [[f.incidents[2].id, "the check was removed"]])
  assert.deepEqual(await saved(), {})
})
