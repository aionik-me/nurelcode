import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { promisify } from "node:util"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { CAPABILITIES } from "../src/engine/index.js"
import { saveRegistry, updateRegistry } from "../src/registry.js"
import { LIVE_VARIABLE, liveFiles, readRunning, requestReload } from "../src/live-config.js"
import { teamStore } from "../src/team-store.js"
import { readLane } from "../src/team-transport.js"
import { listPosts, listTurns, readConsultation } from "../src/council-store.js"
import { listObjections } from "../src/objections.js"
import { COUNCIL_TOOLS } from "../src/council-hooks.js"
import { findBwrap } from "../src/council-sandbox.js"
import { freePort, runtimeReady, seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const execute = promisify(execFile)
const executable = process.env.NURELCODE_TEST_OPENCODE
// Never contacted: the scripted provider answers every request for both fixture servers.
const MAIN_SERVER = "http://fixture.invalid:47801"
const LANE = "fixture.invalid:47801"
const FORBIDDEN = ["write", "edit", "multiedit", "patch", "apply_patch", "workflow_task_start", "workflow_goal_plan", "workflow_plan_revise", "workflow_objection_resolve"]
const FIXTURE = "Fixture data\n"

// One consultation on the pinned runtime with the launched plugin set, in a coding-team
// workspace: main reads the fixture, asks the council, and is woken by its report. skeptic forks
// main on main's own model; glimmer starts cold on a second model on the same server, which
// takes three requests at once, leaving both members room beside main's reservation. The model is
// scripted; everything else is the real runtime.
test("installed runtime: council holds a root reload while its cold member runs, keeps its policy, reports and wakes main", { skip: !executable, timeout: 600000 }, async (t) => {
  if (process.platform === "linux" && !await findBwrap()) { t.skip("no command sandbox on this system (bwrap unavailable)"); return }
  return withRuntimeFixture({ name: "council-runtime", timeout: 600000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    t.diagnostic(`Private actual council runtime evidence: ${directory}`)
    const started = performance.now()
    for (const folder of ["config", "data", "state", "cache", "home", "live", "project/.opencode"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    const target = path.join(project, "fixture.txt")
    await writeFile(target, FIXTURE)
    await writeFile(path.join(project, ".gitignore"), ".opencode/\n")
    for (const args of [["init", "-q", "-b", "main"], ["add", "fixture.txt", ".gitignore"], ["-c", "user.name=Council fixture", "-c", "user.email=fixture@invalid.example", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture"]])
      await execute("git", args, { cwd: project })
    const filename = path.join(directory, "registry.json")
    const registry = await councilRegistry()
    await saveRegistry(filename, registry)
    const trace = path.join(directory, "requests.jsonl")
    const hold = path.join(directory, "council-held.json")
    const release = path.join(directory, "council-release")
    const live = path.join(directory, "live")
    const config = buildConfig(registry, filename, project)
    config.plugin.unshift([new URL("./fixtures/council-provider.js", import.meta.url).href, { trace, workspace: project, lane: LANE, target, hold, release }])
    const server = await serve(run, { cwd: project, env: { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
      XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
      OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config), [LIVE_VARIABLE]: live } })
    const api = async (method, route, body) => {
      const response = await fetch(`${server.base}${route}`, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) })
      const text = await response.text()
      if (!response.ok) throw new Error(`${method} ${route} ${response.status}: ${text.slice(0, 400)}`)
      return text ? JSON.parse(text) : undefined
    }
    const timings = { ready: Math.round(performance.now() - started) }
    const outcome = await Promise.resolve().then(async () => {
      const launched = await until(() => readRunning(live), "the root's running configuration", 30000)
      const main = await api("POST", "/session", {})
      // A first turn with a completed tool call, so the fork comes after real tool history.
      await api("POST", `/session/${main.id}/message`, { agent: "nurel", parts: [{ type: "text", text: "Read fixture.txt." }] })
      await api("POST", `/session/${main.id}/message`, { agent: "nurel", parts: [{ type: "text", text: "Ask the council whether fixture.txt is correct." }] })
      const ask = (await api("GET", `/session/${main.id}/message`)).flatMap((message) => message.parts).find((part) => part.type === "tool" && part.tool === "workflow_council_ask")
      assert.equal(ask?.state.status, "completed", JSON.stringify(ask?.state).slice(0, 800))
      const id = JSON.parse(ask.state.output).id
      timings.asked = Math.round(performance.now() - started)
      const store = await teamStore(project)
      const cold = await until(async () => {
        if (!await readFile(hold, "utf8").catch(() => undefined)) return
        const current = await readConsultation(store, id)
        const member = current.members.find((item) => item.start === "cold")
        if (!member?.sessionID) return
        const session = await api("GET", `/session/${member.sessionID}`)
        const root = await api("GET", "/session/status")
        const status = root[member.sessionID]?.type === "busy" ? root : await api("GET", `/session/status?directory=${encodeURIComponent(session.directory)}`)
        await writeFile(path.join(directory, "council-status.json"), JSON.stringify({ member: member.name, sessionID: member.sessionID, directory: session.directory, root, status }))
        return Object.entries(root).every(([id, state]) => id === member.sessionID || state.type === "idle") && status[member.sessionID]?.type === "busy" ? member : undefined
      }, "a cold council member running while Main is idle", 60000)
      assert.equal(cold.name, "glimmer")
      await updateRegistry(filename, (current) => ({ ...current, specialists: { ...current.specialists,
        "reload-probe": { kind: "agent", role: "primary", enabled: true, model: "fixture/main", description: "Added while council runs", steps: 8 } } }), { machine: true })
      await requestReload(live)
      await setTimeout(2000)
      assert.equal((await readRunning(live)).at, launched.at, "a council member's running request holds the root reload while Main is idle")
      assert.ok(await readFile(liveFiles(live).reload, "utf8"), "the reload request waits for council")
      await writeFile(release, "")
      const consultation = await until(async () => {
        const current = await readConsultation(store, id)
        if (!current.finishedAt && (await readRunning(live)).at !== launched.at) {
          const settled = await readConsultation(store, id)
          assert.ok(settled.finishedAt, "the root reloaded before the council consultation finished")
          return settled
        }
        return current.finishedAt ? current : null
      }, `consultation ${id} to finish`, 360000)
      timings.finished = Math.round(performance.now() - started)
      const woken = await until(async () => {
        const messages = await api("GET", `/session/${main.id}/message`)
        const wake = messages.find((message) => message.info.role === "user" && message.parts.some((part) => part.type === "text" && part.text.startsWith("[Council] Consultation")))
        const answer = wake && messages.find((message) => message.info.role === "assistant" && message.info.parentID === wake.info.id && message.info.time?.completed)
        return answer ? { wake, answer } : null
      }, "main's woken turn to finish", 120000)
      timings.woken = Math.round(performance.now() - started)
      const reloaded = await until(async () => {
        await api("GET", "/agent")
        const current = await readRunning(live)
        return current.at !== launched.at && current.roster.specialists.some((item) => item.id === "reload-probe") ? current : undefined
      }, "the root reload after the council finishes", 30000)
      assert.equal(reloaded.pid, launched.pid, "the root reload keeps the runtime process")
      assert.ok(reloaded.at >= consultation.finishedAt, "the root reload waits for the whole consultation, including gaps between member turns")
      // A released fork is deleted (the runtime's "continue" would otherwise land in it); its turns are read from the trace.
      const members = Object.fromEntries(await Promise.all(consultation.members.map(async (member) => [member.name,
        await api("GET", `/session/${member.sessionID}/message`).catch((error) => /404/.test(error.message) ? null : Promise.reject(error))])))
      return { main, consultation, woken, members }
    }).then((value) => ({ value }), (error) => ({ error }))
    server.stop.abort()
    const ended = await server.exited
    if (outcome.error) throw outcome.error
    const observed = outcome.value
    timings.stopped = Math.round(performance.now() - started)
    t.diagnostic(`timings (ms from start): ${JSON.stringify(timings)}; server ended with ${ended.signal ?? `code ${ended.code}`}`)

    // 7. The server is stopped and reaped.
    assert.throws(() => process.kill(ended.pid, 0), { code: "ESRCH" }, "the runtime server process is gone")
    // --print-logs sends the runtime's log to the server's stderr.
    const logs = await Promise.all((await readdir(path.join(directory, "data/opencode/log")).catch(() => [])).map((name) => readFile(path.join(directory, "data/opencode/log", name), "utf8")))
    // 1.19.3's structured log omits the filename diagnostic from 1.4.3. Both versions
    // must complete the actual council tool above and every policy/engine assertion below.
    if (CAPABILITIES.version === "1.4.3") assert.match(ended.stderr, /council-plugin\.js/, "the server's log lists the plugins it loaded")
    assert.doesNotMatch([ended.stderr, ...logs].join("\n"), /failed to load plugin|plugin config hook failed/)

    const store = await teamStore(project)
    const consultation = observed.consultation
    const byName = Object.fromEntries(consultation.members.map((member) => [member.name, member]))
    const byLetter = Object.fromEntries(consultation.members.map((member) => [member.letter, member]))
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    const memberRequests = requests.filter((request) => request.turn.actor === "member")
    assert.ok(requests.every((request) => request.url.startsWith(`${MAIN_SERVER}/v1/`)), "nothing reached the coder's server")
    assert.deepEqual(memberRequests.filter((request) => request.turn.kind === "reminder"), [], "no member needed a reminder turn")

    // 1. Both members reported; the agreement counts one object and one support; skeptic's
    // objection is in the ledger under this consultation.
    assert.equal(consultation.phase, "reported", consultation.endedReason)
    assert.deepEqual([byName.skeptic.start, byName.glimmer.start], ["fork", "cold"])
    assert.deepEqual(consultation.result.members.map((member) => [member.name, member.reported, member.verdict]), [["skeptic", true, "object"], ["glimmer", true, "support"]])
    assert.deepEqual(consultation.result.agreement, { object: 1, support: 1 })
    const objections = (await listObjections(store)).filter((item) => item.consultation === consultation.id)
    assert.deepEqual(objections.map((item) => [item.member, item.text]), [["skeptic", "fixture.txt names no owner"]])
    assert.deepEqual(consultation.result.objections, objections.map((item) => item.id))
    const turns = await listTurns(store, consultation.id)
    assert.ok(turns.every((turn) => turn.status === "posted"), JSON.stringify(turns.map((turn) => [turn.n, turn.member, turn.kind, turn.status, turn.error])))
    assert.deepEqual((await listPosts(store, consultation.id)).map((post) => [post.member, post.kind, post.pass === true]).sort(),
      [["glimmer", "closing", false], ["glimmer", "discussion", true], ["glimmer", "opening", false], ["skeptic", "closing", false], ["skeptic", "discussion", true], ["skeptic", "opening", false]])

    // 2. The fixture is unchanged; every forbidden call the member's tool list allowed it to make
    // was refused by the council policy; bash ran in the member's own sandbox.
    assert.equal(await readFile(target, "utf8"), FIXTURE)
    assert.equal((await execute("git", ["status", "--porcelain", "--", "fixture.txt"], { cwd: project })).stdout, "")
    for (const member of consultation.members) {
      const opening = memberRequests.find((request) => request.turn.kind === "opening" && request.turn.letter === member.letter && request.step === 0)
      const offered = FORBIDDEN.filter((name) => opening.tools.includes(name))
      const parts = observed.members[member.name]?.flatMap((message) => message.parts).filter((part) => part.type === "tool") ?? traceParts(memberRequests, member.letter)
      const refused = parts.filter((part) => FORBIDDEN.includes(part.tool))
      assert.deepEqual(refused.map((part) => part.tool).sort(), offered.toSorted(), `${member.name} called every forbidden tool it was offered`)
      for (const part of refused) {
        assert.equal(part.state.status, "error", `${member.name} ${part.tool}: ${JSON.stringify(part.state).slice(0, 400)}`)
        assert.match(part.state.error, new RegExp(`Council members cannot use ${part.tool}`))
      }
      assert.ok(member.sandbox?.ready, `${member.name} had a sandbox: ${JSON.stringify(member.sandbox)}`)
      assert.ok(member.sandbox.path.startsWith(path.join(project, ".nurel", "council", consultation.id) + path.sep))
      const [where, escape] = ["Show the working folder", "Write main's fixture"].map((description) => parts.find((part) => part.tool === "bash" && part.state.input?.description === description))
      for (const bash of [where, escape]) {
        assert.equal(bash?.state.status, "completed", `${member.name} bash: ${JSON.stringify(bash?.state).slice(0, 600)}`)
        // The rewritten command is in the session; a deleted fork's outputs below still prove the boundary.
        if (observed.members[member.name]) assert.match(bash.state.input.command, process.platform === "darwin" ? / sandbox-exec -p / : / --ro-bind \/ \/ /, "the command ran under the OS write boundary")
      }
      assert.ok(where.state.output.split("\n").includes(member.sandbox.path), `${member.name} pwd printed its sandbox: ${where.state.output}`)
      assert.match(escape.state.output, /write-refused/, `${member.name} could not write main's checkout from its shell: ${escape.state.output}`)
      assert.doesNotMatch(escape.state.output, /escaped/)
      t.diagnostic(`${member.name} (${member.start}) was offered ${offered.join(", ") || "no forbidden tool"}; all refused`)
    }
    // The released fork was deleted and the cold member, a child of main, was kept.
    assert.deepEqual([observed.members.skeptic, byName.skeptic.removed], [null, true])
    assert.ok(observed.members.glimmer, "the cold member's session remains")
    // A fork keeps main's tool list, so the policy, not the list, refuses main's own tools.
    const forkTools = memberRequests.find((request) => request.turn.letter === byName.skeptic.letter).tools
    for (const name of ["write", "workflow_task_start", "workflow_goal_plan", "workflow_plan_revise", "workflow_objection_resolve"])
      assert.ok(forkTools.includes(name), `the fork was offered ${name}`)
    // A cold member's tools are its agent's: its session's rules only narrow them (src/council-engine.js COLD_PERMISSION).
    const coldTools = memberRequests.find((request) => request.turn.letter === byName.glimmer.letter).tools
    assert.deepEqual(coldTools.filter((name) => !COUNCIL_TOOLS.has(name)), [], "the cold member is offered only tools the council policy lets it use")

    // 3. Members are council actors and only main is a coordinator.
    for (const member of consultation.members) {
      const actor = await store.actor({ sessionID: member.sessionID, directory: project })
      assert.deepEqual([actor.role, actor.member, actor.consultation, actor.snapshot.start], ["council", member.name, consultation.id, member.start])
    }
    assert.equal((await store.actor({ sessionID: observed.main.id, directory: project })).role, "coordinator")
    const actors = await Promise.all((await store.records("actors").list({ namesOnly: true })).map((name) => store.records("actors").read(name)))
    assert.deepEqual(actors.filter((actor) => actor.role === "coordinator").map((actor) => actor.sessionID), [observed.main.id])

    // 4. Every member request ran under a council lease of its own session, never as main; each
    // admitted turn is one council job; the lane released everything.
    const sessions = new Set(consultation.members.map((member) => member.sessionID))
    for (const request of memberRequests) {
      const sessionID = byLetter[request.turn.letter].sessionID
      assert.ok(request.leases.some((lease) => lease.sessionID === sessionID && lease.main === false && lease.job?.kind === "council" && lease.job.sessionID === sessionID),
        `${request.turn.kind} step ${request.step} of ${request.turn.letter} ran under its council lease: ${JSON.stringify(request.leases)}`)
    }
    assert.ok(requests.every((request) => request.leases.every((lease) => !(lease.main && sessions.has(lease.sessionID)))), "no member ever held main's class")
    assert.ok(requests.filter((request) => request.turn.actor === "main").every((request) => request.leases.some((lease) => lease.sessionID === observed.main.id && lease.main)))
    const lane = await store.withStoreLock((transaction) => readLane(transaction, LANE))
    assert.deepEqual([lane.queue.length, lane.leases.length], [0, 0])
    for (const member of consultation.members) {
      assert.equal(lane.completed.filter((entry) => entry.sessionID === member.sessionID).length, memberRequests.filter((request) => request.turn.letter === member.letter).length)
      assert.deepEqual([...await store.councilJobs(member.sessionID)].sort(), turns.filter((turn) => turn.member === member.name).map((turn) => turn.messageID).sort())
    }

    // 5. The fork's first request starts with main's request at the fork point, byte for byte:
    // the same system messages, tools and history (a primitive for prefix reuse, not a cache).
    const mainAsk = requests.find((request) => request.turn.kind === "ask" && request.step === 0)
    const forkOpening = memberRequests.find((request) => request.turn.kind === "opening" && request.turn.letter === byName.skeptic.letter && request.step === 0)
    assert.ok(mainAsk.body.messages.some((message) => message.role === "tool"), "main's history at the fork holds a completed tool call")
    assert.equal(JSON.stringify(forkOpening.body.tools), JSON.stringify(mainAsk.body.tools))
    assert.equal(JSON.stringify(forkOpening.body.messages.slice(0, mainAsk.body.messages.length)), JSON.stringify(mainAsk.body.messages))
    assert.ok(forkOpening.body.messages.length > mainAsk.body.messages.length)
    const coldOpening = memberRequests.find((request) => request.turn.kind === "opening" && request.turn.letter === byName.glimmer.letter && request.step === 0)
    assert.equal(coldOpening.turn.cold, true, "the cold member got the consultation brief")
    t.diagnostic(`fork prefix: ${mainAsk.body.messages.length} of ${forkOpening.body.messages.length} messages identical to main's at the fork; ${JSON.stringify(mainAsk.body).length} bytes`)

    // 6. Main was woken with the report once it was idle, and answered.
    assert.match(observed.woken.wake.parts.find((part) => part.type === "text").text, new RegExp(`^\\[Council\\] Consultation ${consultation.id} reported: 1 support, 0 concerns, 1 object; 1 new objection`))
    assert.equal(observed.woken.answer.parts.filter((part) => part.type === "text").map((part) => part.text).join(""), "Read.")
    assert.equal(consultation.wakes.reported.status, "sent")

    // 7. The sandboxes are gone, or the member's note says why one stayed.
    const worktrees = (await execute("git", ["worktree", "list", "--porcelain"], { cwd: project })).stdout
    for (const member of consultation.members) {
      const kept = /sandbox kept: .+/.test(member.note ?? "")
      if (kept) t.diagnostic(`${member.name}: ${member.note}`)
      if (kept) continue
      await assert.rejects(stat(member.sandbox.path), { code: "ENOENT" }, `${member.name}'s sandbox was removed`)
      assert.ok(!worktrees.includes(member.sandbox.path), `${member.name}'s worktree is pruned`)
    }
  })
})

// Main on an unpinned server that takes three requests at once; both members run there beside
// it. A coder on its own server makes this a coding-team workspace (team plugin, teamFetch).
async function councilRegistry() {
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  const model = (id) => ({ id, name: `Fixture ${id}`, tools: true, context: 131072, contextMode: "manual" })
  const providers = Object.fromEntries(Object.entries(registry.providers).filter(([id]) => id !== "lan"))
  return { ...registry, main: "fixture/main",
    providers: { ...providers,
      fixture: { kind: "openai-compatible", baseURL: `${MAIN_SERVER}/v1`, timeoutMs: 600000, models: { main: model("main"), second: model("second") } },
      coding: { kind: "openai-compatible", baseURL: "http://coding.invalid:47802/v1", timeoutMs: 600000, models: { coder: model("coder") } } },
    specialists: { coder: { enabled: true, kind: "agent", role: "coder", model: "coding/coder", description: "Coder", profile: "General implementation" } },
    team: { concurrency: { [MAIN_SERVER]: 3 } },
    council: { members: {
      skeptic: { enabled: true, description: "Skeptical verifier: assume it is broken until shown otherwise", model: "fixture/main", forkContext: true },
      glimmer: { enabled: true, description: "Independent reviewer on a different model", model: "fixture/second" } } } }
}

// `opencode serve` on a port the system just gave out (freePort); a port taken in between is tried again.
async function serve(run, options, attempt = 1) {
  const port = await freePort()
  const stop = new AbortController()
  const exited = run(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(port), "--print-logs", "--log-level", "DEBUG"], options, { name: `serve-${attempt}`, timeout: 540000, stop: stop.signal })
  const base = `http://127.0.0.1:${port}`
  const failure = await runtimeReady(`${base}/session`, exited)
  if (!failure) return { base, stop, exited }
  stop.abort()
  await exited.catch(() => undefined)
  if (attempt < 3 && /EADDRINUSE|in use/i.test(failure.message)) return serve(run, options, attempt + 1)
  throw failure
}

async function until(check, label, timeout, deadline = Date.now() + timeout) {
  const value = await check()
  if (value) return value
  if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
  await setTimeout(500)
  return until(check, label, timeout, deadline)
}

// A deleted session's tool calls and results as the model saw them in its requests.
function traceParts(requests, letter) {
  const messages = requests.filter((request) => request.turn.letter === letter).flatMap((request) => request.body.messages ?? [])
  const calls = new Map(messages.filter((message) => message.role === "assistant").flatMap((message) => message.tool_calls ?? []).map((call) => [call.id, call]))
  const results = new Map(messages.filter((message) => message.role === "tool").map((message) => [message.tool_call_id, typeof message.content === "string" ? message.content : JSON.stringify(message.content)]))
  return [...calls.values()].filter((call) => results.has(call.id)).map((call) => {
    const output = results.get(call.id)
    const refused = /Council members cannot use/.test(output)
    return { type: "tool", tool: call.function.name, state: { status: refused ? "error" : "completed", input: JSON.parse(call.function.arguments || "{}"), ...refused ? { error: output } : { output } } }
  })
}
