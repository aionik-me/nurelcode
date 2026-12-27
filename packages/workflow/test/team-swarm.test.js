import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, realpath, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { execFile } from "node:child_process"
import { createServer } from "node:http"
import { promisify } from "node:util"
import { acceptSuggestedGoal, applyCriterionChange, loadGoal, recordEvidence, reuseGoal, savedGoals, setGoalSwarm, setUserGoal, shownGoal } from "../src/goal.js"
import { suggestGoals } from "../src/goal-suggestions.js"
import { focusLine, goalFocus, goalLink } from "../src/goal-focus.js"
import { teamStore } from "../src/team-store.js"
import { pauseTeam } from "../src/team-pause.js"
import { controlRun, runReport } from "../src/relentless.js"
import { cancelRecord } from "../src/cancel-record.js"
import { keeperUser } from "../src/goal-keeper-state.js"
import { directedQuestion, swarmWork } from "../src/team-swarm.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { removeLast } from "./fixtures/remove-last.js"

async function fixture(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-swarm-")))
  removeLast(t, directory)
  const store = await teamStore(directory)
  const coordinator = { sessionID: "ses_main", directory }
  await store.registerCoordinator(coordinator)
  await setUserGoal(directory, "Export with no lost rows")
  const add = (text) => applyCriterionChange(directory, { action: "add", payload: { text }, by: "user", reason: "Coverage" })
  await add("Verify one row")
  const shown = shownGoal(await loadGoal(directory))
  const enable = (on) => setGoalSwarm(directory, on, shown)
  const link = goalLink(await goalFocus(store), { serves: "C1" })
  const start = (agent, ticket) => store.createTask({
    snapshot: { ...snapshot(agent), goal: ticket ? { ...link, swarm: ticket } : link, ...ticket ? { work: { kind: "plan" } } : {} },
    coordinator, title: "Export", prompt: "Check rows", baseCommit: "1".repeat(40), baseTree: "2".repeat(40),
  })
  const work = async (session = coordinator.sessionID) => swarmWork(await goalFocus(store), session)
  return { directory, store, shown, enable, add, start, work }
}

test("Swarm is opt-in, reserves other requirements, fences old starts and deduplicates simultaneous admissions", async (t) => {
  const f = await fixture(t)
  await f.start("owner")
  assert.deepEqual(await f.work(), [])
  await f.enable(true)
  await f.add("Verify many rows")
  assert.deepEqual(await f.work("ses_other"), [])
  const options = await f.work()
  assert.deepEqual(options.map((item) => item.reserve), [1, 1])
  assert.deepEqual(options.map((item) => item.ticket.strategy), ["Alternative", "Counterexample"])
  const results = await Promise.allSettled(["a", "b"].map((agent) => f.start(agent, options[0].ticket)))
  assert.equal(results.filter((item) => item.status === "fulfilled").length, 1, JSON.stringify(results))
  assert.match(results.find((item) => item.status === "rejected").reason.message, /already tried/)
  const line = focusLine(await goalFocus(f.store))
  assert.match(line, /C1 open, 1 active/)
  assert.match(line, /investigating: C1 Alternative by/)
  await f.enable(false)
  await f.enable(true)
  await assert.rejects(f.start("stale", options[1].ticket), /stopped/)
  assert.deepEqual((await f.work()).map((item) => item.ticket.strategy), ["Counterexample"])
  await recordEvidence(f.directory, { criterion: "C1", kind: "test", outcome: "fail", summary: "One row missing", command: "npm test", source: "attested", by: "nurel" })
  const remaining = await f.work()
  assert.deepEqual(remaining.map((item) => item.ticket.strategy), ["Counterexample", "Recovery"])
  assert.match(remaining[1].args.prompt, /Recorded failure: .*attested test.*One row missing/)
  await pauseTeam(f.store, { by: "user", reason: "Stop work" })
  await assert.rejects(f.start("paused", remaining[0].ticket), /stopped/)
})

test("saved targets recheck evidence, do not inherit automatic work and reject changed selections and unsafe records", async (t) => {
  const f = await fixture(t)
  await f.enable(true)
  await recordEvidence(f.directory, { criterion: "C1", kind: "check", outcome: "pass", summary: "One row", command: "npm test", source: "observed", by: "nurel" })
  await setUserGoal(f.directory, "Build the importer")
  const archive = path.join(f.directory, ".nurel/goals/archive")
  await symlink(path.join(archive, "G1.json"), path.join(archive, "G6.json"))
  await writeFile(path.join(archive, "G7.json"), "{")
  const saved = await savedGoals(f.directory)
  assert.deepEqual(saved.map((item) => item.id), ["G1"])
  await assert.rejects(f.enable(true), /changed/)
  const shown = shownGoal(await loadGoal(f.directory))
  await assert.rejects(reuseGoal(f.directory, { ...saved[0], token: "" }, shown), /changed/)
  await reuseGoal(f.directory, saved[0], shown)
  const fresh = await loadGoal(f.directory)
  assert.equal(fresh.goal.id, "G3")
  assert.equal(fresh.goal.statement, f.shown.statement)
  assert.equal(fresh.goal.swarm, undefined)
  assert.equal(fresh.criteria[0].text, "Verify one row")
  assert.deepEqual(fresh.criteria[0].evidence, [])
  await assert.rejects(reuseGoal(f.directory, saved[0], shown), /changed/)
  await assert.rejects(acceptSuggestedGoal(f.directory, "Another outcome", shown), /changed/)
})

test("Main suggests choices without tools, file contents or ledger writes, malformed replies cannot start work", async (t) => {
  const f = await fixture(t)
  await writeFile(path.join(f.directory, "rows.csv"), "private contents")
  const registry = teamRegistry()
  const requests = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    requests.push(JSON.parse(Buffer.concat(chunks)))
    const content = requests.length > 1 ? "sure!" : JSON.stringify(["Reopen a file and verify row order", "Reopen a file and verify row order", "\u001b[2J", f.shown.statement])
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{ message: { content } }] }))
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())
  registry.providers.lan.baseURL = `http://127.0.0.1:${server.address().port}/v1`
  const suggest = async () => suggestGoals(f.directory, registry, await loadGoal(f.directory), AbortSignal.timeout(5000))
  const choices = await suggest()
  assert.deepEqual(choices, ["Reopen a file and verify row order"])
  assert.equal(requests[0].tools, undefined)
  assert.match(JSON.stringify(requests), /rows.csv/)
  assert.doesNotMatch(JSON.stringify(requests), /private contents/)
  await assert.rejects(suggest(), /no usable goals/)
  assert.deepEqual(shownGoal(await loadGoal(f.directory)), f.shown)
  const chosen = await acceptSuggestedGoal(f.directory, choices[0], f.shown, "ses_main")
  assert.equal(chosen.statement, choices[0])
  assert.equal(chosen.criteriaAsk.session, "ses_main")
})

test("CLI lists, reuses and toggles Swarm only for the selected goal", async (t) => {
  const f = await fixture(t)
  const goal = async (...args) => (await promisify(execFile)(process.execPath, [path.resolve("src/entry.js"), "goal", ...args], { cwd: f.directory })).stdout
  await setUserGoal(f.directory, "Build the importer")
  assert.match(await goal("list"), /Current G2.*\nSaved G1/)
  assert.match(await goal("reuse", "G1"), /Started G3 from G1/)
  assert.match(await goal("swarm", "on"), /Swarm on for G3/)
  assert.match(await goal("show"), /Swarm on/)
  assert.match(await goal("swarm", "off"), /Swarm off for G3/)
})

test("Research investigates distinct questions without an implementation owner and rejects stale, duplicate and wrong-session starts", async (t) => {
  const f = await fixture(t)
  await f.enable(true)
  const original = (await loadGoal(f.directory)).goal.swarm
  await f.add("Inspect export order")
  await keeperUser(f.store, { sessionID: "ses_main", messageID: "msg_research", at: Date.now() })
  await controlRun(f.directory, "on", { research: true, overnight: true })
  assert.match((await runReport(f.directory)).lines[0], /Research.*overnight/)
  await assert.rejects(f.enable(false), /Research manages/)
  assert.deepEqual(await f.work("ses_other"), [])
  const options = await f.work()
  assert.deepEqual(options.map((item) => [item.args.serves, item.ticket.strategy]), [
    ["C1", "Evidence"], ["C2", "Evidence"], ["C1", "Challenge"], ["C2", "Challenge"],
  ])
  assert.ok(options.every((item) => item.args.kind === "plan" && item.reserve === 0 && !item.ticket.owner))
  const race = await Promise.allSettled(["a", "b"].map((agent) => f.start(agent, options[0].ticket)))
  assert.equal(race.filter((item) => item.status === "fulfilled").length, 1, JSON.stringify(race))
  assert.equal((await f.work()).length, 3)
  await assert.rejects(f.start("other", options[1].ticket), /no longer applicable/)
  await recordEvidence(f.directory, { criterion: "C1", kind: "check", outcome: "fail", command: "npm test", summary: "Missing first row", source: "observed", by: "nurel" })
  const resolve = (await f.work()).find((item) => item.ticket.strategy === "Resolve")
  assert.match(resolve.args.prompt, /Missing first row/)
  await controlRun(f.directory, "off")
  await assert.rejects(f.start("stale", resolve.ticket), /stopped/)
  assert.deepEqual((await loadGoal(f.directory)).goal.swarm, original)
  await controlRun(f.directory, "on", { research: true })
  await assert.rejects(f.start("stale", options[2].ticket), /stopped/)
  await pauseTeam(f.store, { by: "user", reason: "Pause" })
  await assert.rejects(f.start("paused", (await f.work())[0].ticket), /stopped/)
})

test("Research keeps new verification details local and admits a single targeted follow-up after a report", async (t) => {
  const f = await fixture(t)
  await keeperUser(f.store, { sessionID: "ses_main", messageID: "msg_research", at: Date.now() })
  await controlRun(f.directory, "on", { research: true })
  const next = async () => directedQuestion(await goalFocus(f.store), "ses_main", "C1")
  await assert.rejects(f.start("manual"), /only its own read-only investigations/)
  assert.equal(await next(), undefined)
  const probe = await f.start("first", (await f.work())[0].ticket)
  assert.equal(await next(), undefined)
  await f.store.transition(probe.id, { revision: probe.revision, state: "cancelled", phase: "ended", lastError: cancelRecord({ plan: true }) })
  await applyCriterionChange(f.directory, { action: "add", payload: { text: "Add precise citations" }, by: "nurel", reason: "Cite sources", automatic: true })
  assert.deepEqual((await f.work()).map((item) => [item.args.serves, item.ticket.strategy]), [["C1", "Challenge"]])
  const follow = await next()
  assert.equal(follow.strategy, "Follow-up")
  assert.equal(follow.question, "C1")
  await f.start("next", follow)
  await assert.rejects(f.start("dup", follow), /already tried/)
  assert.equal(await next(), undefined)
  assert.match((await runReport(f.directory)).lines.join(" "), /1\/2 reports delivered/)
})

test("a clean headless exit reports unfinished tasks from its own run only", async (t) => {
  const { checkRunCompletion, runLimits } = await import("../src/headless-run.js")
  const f = await fixture(t)
  const limits = runLimits()
  const result = { code: 0, replies: [{ sessionID: "ses_main" }] }
  const logs = []
  const check = (outcome = result, window = limits) => checkRunCompletion(outcome, f.directory, window, (line) => logs.push(line))
  assert.equal(await check(), result)
  await f.start("artist")
  for (const unrelated of [{ ...result, code: 1 }, { ...result, replies: [] }, { ...result, replies: [{ sessionID: "other" }] }])
    assert.equal(await check(unrelated), unrelated)
  assert.equal(await check(result, runLimits({}, Date.now() + 5000)), result)
  assert.equal(logs.length, 0)
  assert.equal((await check()).code, 3)
  assert.match(logs[0], /unfinished team work.*artist.*mission/)
})
