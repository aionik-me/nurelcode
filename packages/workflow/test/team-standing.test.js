import { test } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { validateRegistry } from "../src/registry.js"
import { buildConfig } from "../src/config.js"
import { teamGuide } from "../src/team-guide.js"
import { freezeTask, freezeReviewer, teamReport, updateTeam, validateTeam, REWARD_DEFAULTS } from "../src/team-config.js"
import { placements } from "../src/team-placement.js"
import { teamCapacity } from "../src/team-reminders.js"
import { teamStore } from "../src/team-store.js"
import { readTeamView } from "../src/team-view.js"
import { commitTask, createTaskWorktree, prepareTaskCandidate, runGit } from "../src/team-worktree.js"
import { readStanding, recordStanding, rewardsGuide, standingBrief, standingOf, standingScores, takeStandingNotice } from "../src/team-standing.js"
import { readTeamLog } from "../src/team-log.js"
import { agentDetailView } from "../src/ui/detail-model.js"
import { missionAgents } from "../src/ui/mission-model.js"
import { workflowRoster, workflowStatus } from "../src/status.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { removeLast } from "./fixtures/remove-last.js"

// Two servers of one coder model, two coders on each, and a reviewer.
function deployment(team = {}) {
  const provider = (port) => ({ kind: "openai-compatible", baseURL: `http://gpu.invalid:${port}/v1`, models: { coder: { id: "qwen36", tools: true, context: 262144, contextMode: "manual" } } })
  const agent = (model, role) => ({ kind: "agent", enabled: true, model, role, prompt: "Implement it" })
  return validateRegistry({ version: 1, main: "card/coder", defaultAgent: "nurel",
    providers: { card: provider(8001), "pool-a": provider(8082), "pool-b": provider(8083) },
    specialists: { "coder-a": agent("pool-a/coder", "coder"), "coder-b": agent("pool-a/coder", "coder"), "coder-c": agent("pool-b/coder", "coder"),
      "code-review": agent("pool-b/coder", "reviewer") },
    team: { concurrency: { "http://gpu.invalid:8082": 4, "http://gpu.invalid:8083": 4 }, ...team } })
}

// A Git project with a team store; task() makes a coder's task and takes it through an approved review by reviewer.
async function project(t) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-standing-")))
  removeLast(t, workspace)
  const git = async (args) => (await runGit(workspace, args)).toString().trim()
  await git(["init", "-q"])
  await git(["config", "user.name", "Fixture"])
  await git(["config", "user.email", "fixture@nurel.invalid"])
  await writeFile(path.join(workspace, "app.js"), "export const app = 1\n")
  await git(["add", "."])
  await git(["commit", "-qm", "base"])
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_main", directory: workspace }
  await store.registerCoordinator(coordinator)
  const task = async (agent, { approve = true, reviewer = "code-review" } = {}) => {
    const created = await store.createTask({ coordinator, snapshot: { ...snapshot(agent), permission: { maximumPaths: null, taskPaths: null, bash: ["pwd"] } },
      title: `Work by ${agent}`, prompt: "Work", baseCommit: await git(["rev-parse", "HEAD"]), baseTree: await git(["rev-parse", "HEAD^{tree}"]) })
    await createTaskWorktree(workspace, created)
    const bound = await store.bindSession(created.id, { revision: created.revision, sessionID: `ses_coder_${created.id}` })
    const running = await store.transition(created.id, { revision: bound.revision, state: "running" })
    if (!approve) return running
    await writeFile(path.join(running.worktree, "app.js"), "export const app = 2\n")
    await commitTask(workspace, await store.task(running.id), "feat: candidate")
    const candidate = await prepareTaskCandidate(workspace, await store.task(running.id))
    const id = `review-${randomUUID().replaceAll("-", "")}`
    await store.records("reviews").publish(`${id}.json`, { version: 1, id, taskID: running.id, coordinator, reviewer: { agent: reviewer }, candidate })
    let next = await store.task(running.id)
    for (const state of ["waiting-review", "reviewing", "approved"]) next = await store.transition(running.id, { revision: next.revision, state, candidate, reviewID: id })
    return next
  }
  return { workspace, store, coordinator, task }
}

test("main's rewards and concerns are checked against the task's records and kept in a bounded ledger", async (t) => {
  const { store, task } = await project(t)
  const registry = teamRegistry()
  const approved = await task("glm-coder")
  const running = await task("other-coder", { approve: false })
  const reward = (values) => recordStanding(store, registry, { agent: "glm-coder", taskID: approved.id, kind: "reward", behaviour: "tests", reason: "Added parser edge-case tests that fail without the fix", by: "ses_main", ...values })
  assert.deepEqual(await readStanding(store), [], "no ledger before the first reward")
  const first = await reward()
  assert.deepEqual([first.entry.agent, first.entry.kind, first.entry.behaviour, first.entry.what, first.entry.task, first.entry.title],
    ["glm-coder", "reward", "tests", REWARD_DEFAULTS.tests, approved.id, "Work by glm-coder"])
  assert.deepEqual([first.standing.rewards, first.standing.concerns, first.standing.score], [1, 0, 1])
  await assert.rejects(reward(), /already recorded/, "one reward per agent, task and behaviour")
  await assert.rejects(reward({ agent: "stranger" }), /stranger did no work on .*its coder is glm-coder and its reviewers code-review/)
  await assert.rejects(reward({ behaviour: "speed" }), /Name the behaviour you saw; the user rewards tests \(tests that prove the change\), first-pass/)
  await assert.rejects(reward({ behaviour: undefined }), /Name the behaviour/)
  await assert.rejects(reward({ reason: "good" }), /Give the evidence you checked/)
  await assert.rejects(recordStanding(store, registry, { agent: "other-coder", taskID: running.id, kind: "reward", behaviour: "tests", reason: "Looks like it has tests in it", by: "ses_main" }),
    /is running: reward work only once its review approved it/, "unapproved work earns no reward")
  // The reviewer of the approved candidate can be rewarded; a concern needs no approved work.
  assert.equal((await reward({ agent: "code-review", behaviour: "first-pass" })).entry.agent, "code-review")
  const concern = await recordStanding(store, registry, { agent: "other-coder", taskID: running.id, kind: "concern", reason: "Left debug logging in the request handler", by: "ses_main" })
  assert.deepEqual([concern.entry.kind, concern.entry.what, concern.standing.score], ["concern", undefined, -1])
  const off = updateTeam(registry, { reward: ["none"] })
  await assert.rejects(recordStanding(store, off, { agent: "glm-coder", taskID: approved.id, kind: "reward", behaviour: "focused", reason: "Three-line diff for a one-line bug", by: "ses_main" }), /turned rewards off/)
  assert.equal((await readStanding(store)).length, 3, "refusals change nothing")

  // Append-only with bounded history: the oldest entries go once 200 are kept.
  const ledger = store.records("standing")
  const entries = Array.from({ length: 200 }, (_, index) => ({ at: index + 1, agent: "glm-coder", kind: "reward", behaviour: "tests", what: "tests", task: `task-${index}`, title: "", reason: "Fixture reward entry", by: "ses_main" }))
  await ledger.write("ledger.json", { version: 1, entries })
  await reward({ behaviour: "focused" })
  const kept = await readStanding(store)
  assert.deepEqual([kept.length, kept[0].task, kept.at(-1).behaviour], [200, "task-1", "focused"])
})

test("a reward or concern without a kind is refused before anything is written, so the ledger stays whole", async (t) => {
  const { store, task } = await project(t)
  const registry = teamRegistry()
  const approved = await task("glm-coder")
  // The runtime hands a tool's arguments over unchecked: a call that left kind out once wrote an
  // entry without one, logged it as a concern and made the whole ledger unreadable.
  for (const kind of [undefined, "praise", ""])
    await assert.rejects(recordStanding(store, registry, { agent: "glm-coder", taskID: approved.id, kind, behaviour: "tests", reason: "Added parser edge-case tests that fail without the fix", by: "ses_main" }),
      /^Error: Say which this is with kind: "reward" for a behaviour the user rewards, or "concern" for poor work$/)
  assert.equal(await store.records("standing").read("ledger.json"), undefined, "nothing was written")
  await recordStanding(store, registry, { agent: "glm-coder", taskID: approved.id, kind: "reward", behaviour: "tests", reason: "Added parser edge-case tests that fail without the fix", by: "ses_main" })
  assert.deepEqual((await readStanding(store)).map((entry) => entry.kind), ["reward"])
})

// The damaged ledger's copy in .nurel/team/damaged, with its bytes.
async function damagedLedger(store) {
  const names = await readdir(path.join(store.directory, "damaged"))
  assert.equal(names.length, 1, names.join(", "))
  assert.match(names[0], /^\d+-ledger\.json$/)
  return { name: names[0], text: await readFile(path.join(store.directory, "damaged", names[0]), "utf8") }
}

test("a ledger with an entry that is not whole keeps its whole entries, sets the file aside once and tells main and the user once", async (t) => {
  const { store, task } = await project(t)
  const registry = teamRegistry()
  const approved = await task("glm-coder")
  const whole = (at, agent, behaviour, what) => ({ at, agent, kind: "reward", behaviour, what, task: approved.id, title: "Scaffold", reason: "Evidence main checked in the diff and tests", by: "ses_earlier" })
  const entries = [whole(1700000000000, "coder-1", "tests", "tests that prove the change"), whole(1700000001000, "code-review", "helpful", "a helpful message to a teammate"),
    whole(1700000002000, "coder-1", "tests", "tests that prove the change"),
    { at: 1700000003000, agent: "reviewer", task: "task-55555555555555555555555555555555", title: "Review sample model", reason: "Checked the model and its dependencies", by: "ses_later" }]
  const stored = `${JSON.stringify({ version: 1, entries })}\n`
  await mkdir(path.join(store.directory, "standing"), { recursive: true })
  await writeFile(path.join(store.directory, "standing", "ledger.json"), stored)
  // Readers that meet it at once set it aside once.
  const reads = await Promise.all([readStanding(store), readStanding(store), readStanding(store)])
  assert.deepEqual(reads.map((read) => read.map((entry) => entry.at)), Array(3).fill(entries.slice(0, 3).map((entry) => entry.at)), "the whole entries load")
  const copy = await damagedLedger(store)
  assert.equal(copy.text, stored, "its bytes are kept")
  const notice = { main: `The standing ledger (your rewards and concerns) had 1 entry that was not whole, so it was set aside (kept at .nurel/team/damaged/${copy.name}) and its 3 whole entries stay. `
    + 'Not kept: reviewer on task-55555555555555555555555555555555 (no kind). Record it again with workflow_reward and kind "reward" or "concern" if it still applies.',
  user: `The standing ledger had 1 entry that was not whole; it was set aside (kept at .nurel/team/damaged/${copy.name}) and its 3 whole entries stay.` }
  assert.deepEqual((await store.records("standing").read("ledger.json")).notice, notice)
  assert.ok((await readTeamLog(store.directory)).some((entry) => entry.type === "note"
    && entry.detail === `Set aside the standing ledger, which was damaged (1 entry is not whole); its bytes are kept as .nurel/team/damaged/${copy.name}, and its 3 whole entries stay.`))
  // Rewards go on, keeping the notice until main is told.
  await recordStanding(store, registry, { agent: "glm-coder", taskID: approved.id, kind: "reward", behaviour: "focused", reason: "A three-line diff for a one-line bug", by: "ses_main" })
  assert.equal((await readStanding(store)).length, 4)
  assert.deepEqual(await takeStandingNotice(store), notice)
  assert.equal(await takeStandingNotice(store), undefined, "told once")
  assert.equal((await readStanding(store)).length, 4, "taking the notice keeps the entries")
})

test("a reader without the store lock never finds the standing ledger missing while a damaged one is set aside", async (t) => {
  const { store, task } = await project(t)
  const approved = await task("glm-coder")
  await recordStanding(store, teamRegistry(), { agent: "glm-coder", taskID: approved.id, kind: "reward", behaviour: "tests", reason: "Added parser edge-case tests", by: "ses_main" })
  const file = path.join(store.directory, "standing", "ledger.json")
  await writeFile(file, "{ not json")
  // Lock-free reads, as readStanding makes first, racing the set-aside: each sees the damaged or the fresh ledger.
  const seen = []
  const settled = readStanding(store).finally(() => { seen.done = true })
  while (!seen.done) seen.push(await readFile(file, "utf8").then((text) => text === "{ not json" ? "damaged" : "fresh", (error) => error.code))
  assert.deepEqual(await settled, [])
  assert.deepEqual([...new Set(seen)].filter((item) => !["damaged", "fresh"].includes(item)), [], "never missing")
  assert.equal((await damagedLedger(store)).text, "{ not json", "the damaged bytes are kept")
})

test("a ledger that is not whole JSON or not a ledger is set aside and standing starts empty; a failed read is no damage", async (t) => {
  const { store, task } = await project(t)
  const registry = teamRegistry()
  const approved = await task("glm-coder")
  const file = path.join(store.directory, "standing", "ledger.json")
  await recordStanding(store, registry, { agent: "glm-coder", taskID: approved.id, kind: "reward", behaviour: "tests", reason: "Added parser edge-case tests", by: "ses_main" })
  await writeFile(file, "{ not json")
  assert.deepEqual(await readStanding(store), [])
  const copy = await damagedLedger(store)
  assert.equal(copy.text, "{ not json")
  assert.equal((await takeStandingNotice(store)).main, `The standing ledger (your rewards and concerns) was damaged (it is not whole JSON), so it was set aside (kept at .nurel/team/damaged/${copy.name}) and standing starts empty.`)
  await rm(path.join(store.directory, "damaged"), { recursive: true })
  await writeFile(file, JSON.stringify({ version: 2, entries: [] }))
  assert.deepEqual(await readStanding(store), [])
  assert.match((await takeStandingNotice(store)).main, /damaged \(it is not a standing ledger\)/)
  // A damaged ledger that cannot be set aside (its folder is taken) is reported, and set aside once it can be.
  await rm(path.join(store.directory, "damaged"), { recursive: true })
  await writeFile(file, "{ not json")
  await writeFile(path.join(store.directory, "damaged"), "")
  await assert.rejects(readStanding(store), /could not be set aside into \.nurel\/team\/damaged; NurelCode tries again at its next read/)
  await rm(path.join(store.directory, "damaged"))
  assert.deepEqual(await readStanding(store), [])
  // A ledger that cannot be opened just then is not damaged: the read fails and nothing is set aside.
  await rm(path.join(store.directory, "damaged"), { recursive: true })
  await chmod(file, 0o000)
  t.after(() => chmod(file, 0o600).catch(() => undefined))
  await assert.rejects(readStanding(store), (error) => error.code === "EACCES")
  await assert.rejects(readdir(path.join(store.directory, "damaged")), (error) => error.code === "ENOENT")
})

test("an agent's standing counts its latest entries and opens its brief with what main rewards", () => {
  const registry = teamRegistry()
  const entry = (agent, kind, at, extra = {}) => ({ at, agent, kind, task: `task-${at}`, title: `Task ${at}`, reason: `Reason ${at}`, ...(kind === "reward" ? { behaviour: "tests", what: "tests that prove the change" } : {}), ...extra })
  const entries = [entry("glm-coder", "concern", 1), ...Array.from({ length: 20 }, (_, index) => entry("glm-coder", "reward", index + 2)), entry("code-review", "concern", 30)]
  assert.deepEqual([standingOf(entries, "glm-coder").rewards, standingOf(entries, "glm-coder").concerns], [20, 0], "the oldest concern fell out of the latest 20")
  assert.deepEqual(standingOf(entries, "glm-coder").recent.map((item) => item.at), [21, 20, 19], "the newest three, newest first")
  assert.deepEqual(standingOf([], "glm-coder"), { rewards: 0, concerns: 0, score: 0, recent: [] })

  const fresh = standingBrief(registry, [], "glm-coder")
  assert.equal(fresh, "[Standing] Main spot-checks finished work and rewards tests that prove the change; first-pass approval; a helpful message to a teammate; a small focused diff. Free coders with higher standing get new work first.\nYou have no rewards yet.")
  const mixed = [entry("glm-coder", "reward", 1), entry("glm-coder", "concern", 2, { reason: "Left debug logging" })]
  assert.equal(standingBrief(registry, mixed, "glm-coder").split("\n")[1],
    'Your standing: 1 reward, 1 concern. Latest: concern on "Task 2": Left debug logging · rewarded for tests that prove the change on "Task 1": Reason 1. Do not repeat what earned a concern.')
  assert.doesNotMatch(standingBrief(registry, [], "code-review"), /Free coders/, "a reviewer is never picked by standing")
  assert.doesNotMatch(standingBrief(updateTeam(registry, { "reward-prefer": "off" }), [], "glm-coder"), /Free coders/)
  const custom = updateTeam(registry, { reward: ["team=a teammate unblocked by your message"] })
  assert.match(standingBrief(custom, [], "glm-coder"), /rewards a teammate unblocked by your message\./)
  assert.equal(standingBrief(updateTeam(registry, { reward: ["none"] }), mixed, "glm-coder"), undefined, "rewards off: no standing in the brief")

  // Frozen with the task (and a reviewer's review): a snapshot without one keeps its shape.
  assert.equal(freezeTask(registry, "glm-coder", { standing: fresh }).standing, fresh)
  assert.equal(Object.hasOwn(freezeTask(registry, "glm-coder"), "standing"), false)
  assert.equal(freezeReviewer(registry, "code-review", undefined, "[Standing] reviewer").standing, "[Standing] reviewer")
  assert.equal(Object.hasOwn(freezeReviewer(registry, "code-review"), "standing"), false)
})

test("free coders with higher standing are picked first, after free capacity, unless the user turns it off", () => {
  const registry = deployment()
  const order = (standing, load = new Map()) => placements(registry, { agents: ["coder-a", "coder-b", "coder-c"], load, standing }).map((option) => option.agent)
  assert.deepEqual(order(new Map()), ["coder-a", "coder-b", "coder-c"])
  assert.deepEqual(order(new Map([["coder-c", 2], ["coder-b", 1]])), ["coder-c", "coder-b", "coder-a"])
  assert.deepEqual(order(new Map([["coder-c", 2]]), new Map([["gpu.invalid:8083", 4]])), ["coder-a", "coder-b", "coder-c"], "a full server still comes last")
  assert.deepEqual(order(new Map([["coder-a", -1]])), ["coder-b", "coder-c", "coder-a"], "a concern puts a coder behind")
  const entries = [{ at: 1, agent: "coder-c", kind: "reward", task: "task-1", reason: "Tests", what: "tests" }, { at: 2, agent: "coder-b", kind: "concern", task: "task-2", reason: "Debug logs" }]
  assert.deepEqual([...standingScores(registry, entries)], [["coder-c", 1], ["coder-b", -1]])
  assert.deepEqual([...standingScores(deployment({ rewards: { prefer: false } }), entries)], [], "prefer off: standing never picks")
  assert.deepEqual([...standingScores(deployment({ rewards: { behaviours: {} } }), entries)], [], "rewards off")
  // Main sees each free coder's standing where it names one.
  assert.match(teamCapacity(registry, [], new Map(), standingScores(registry, entries)), /3 of 3 coders free, best first \(coder-c standing \+1, coder-a, coder-b standing -1\)/)
})

test("the rewarded behaviours are a team setting the user changes, listed in main's guidance and team show", () => {
  const registry = teamRegistry()
  assert.deepEqual(updateTeam(registry, { reward: ["tests=tests that prove the change", "team=a teammate unblocked by your message"] }).team.rewards,
    { behaviours: { tests: "tests that prove the change", team: "a teammate unblocked by your message" } })
  assert.deepEqual(updateTeam(registry, { reward: ["none"], "reward-prefer": "off" }).team.rewards, { behaviours: {}, prefer: false })
  assert.equal(updateTeam(updateTeam(registry, { reward: ["none"] }), { reward: ["default"] }).team?.rewards, undefined, "default clears the setting")
  assert.equal(updateTeam(updateTeam(registry, { "reward-prefer": "off" }), { "reward-prefer": "default" }).team?.rewards, undefined)
  for (const [options, message] of [[{ reward: ["none", "tests=x tests"] }, /alone/], [{ reward: ["tests"] }, /Use --reward ID=DESCRIPTION/], [{ "reward-prefer": "maybe" }, /on, off or default/]])
    assert.throws(() => updateTeam(registry, options), message)
  for (const rewards of [{ behaviours: { Tests: "tests that prove it" } }, { behaviours: { tests: "x" } }, { behaviours: { tests: "two\nlines" } }, { behaviours: [] }, { prefer: "yes" }, { extra: true },
    { behaviours: Object.fromEntries(Array.from({ length: 13 }, (_, index) => [`b${index}`, "a behaviour"])) }])
    assert.throws(() => validateTeam({ ...registry, team: { rewards } }), /team\.rewards/, JSON.stringify(rewards))
  assert.match(teamReport(registry), /Rewards: tests \(tests that prove the change\), first-pass \(first-pass approval\).* · standing picks among free coders: on/)
  assert.match(teamReport(updateTeam(registry, { reward: ["none"] })), /Rewards: off/)

  const prompt = (value) => buildConfig(value, "/nonexistent/workflow.json", "/nonexistent", {}).agent.nurel.prompt
  // Main's prompt says when to reward; the behaviours are in the team guide's rewards section, which its index names.
  assert.match(prompt(registry), /Now and then, after a task merges or is approved, spot-check it \(its diff, tests and messages\) and reward its coder or reviewer, or record a concern, with workflow_reward\./)
  assert.match(prompt(registry), /, rewards \(before your first reward\)/)
  assert.equal(teamGuide({ rewards: rewardsGuide(registry) }).sections.rewards, rewardsGuide(registry), "the rewards section lists the rewarded behaviours")
  assert.match(rewardsGuide(registry), /Never reward work you have not checked\. Rewarded: tests \(tests that prove the change\), first-pass \(first-pass approval\), helpful \(a helpful message to a teammate\), focused \(a small focused diff\)\./)
  const off = updateTeam(registry, { reward: ["none"] })
  assert.equal(rewardsGuide(off), undefined)
  assert.doesNotMatch(prompt(off), /workflow_reward/, "rewards off: main is not told to reward")
})

test("an agent's standing shows in its details and as a star count on its Mission control card", async (t) => {
  const { store, coordinator, task } = await project(t)
  const registry = teamRegistry()
  const approved = await task("glm-coder")
  await recordStanding(store, registry, { agent: "glm-coder", taskID: approved.id, kind: "reward", behaviour: "tests", reason: "Added parser edge-case tests", by: "ses_main" })
  await recordStanding(store, registry, { agent: "glm-coder", taskID: approved.id, kind: "concern", reason: "Left a debug log", by: "ses_main" })
  const view = await readTeamView(store, { sessionID: coordinator.sessionID })
  const standing = view.standing["glm-coder"]
  assert.deepEqual([standing.rewards, standing.concerns, standing.recent.map((entry) => entry.kind)], [1, 1, ["concern", "reward"]])
  const now = standing.recent[0].at + 5 * 60000
  const section = agentDetailView({ item: { id: "glm-coder", role: "coder", status: "idle" }, standing, now }).sections.find((item) => item.key === "standing")
  assert.deepEqual(section.rows.slice(0, 3), [
    { kind: "chips", chips: [{ text: "★ 1 reward", tone: "success", filled: true }, { text: "1 concern", tone: "warning" }], note: "score 0" },
    { kind: "pair", label: "5 min ago", value: "concern", tone: "warning" },
    { kind: "text", text: "Work by glm-coder: Left a debug log", tone: "textMuted" },
  ])
  assert.equal(agentDetailView({ item: { id: "glm-coder", role: "coder", status: "idle" }, now }).sections.some((item) => item.key === "standing"), false, "nothing recorded: no section")
  const status = workflowStatus(workflowRoster(registry), {})
  const cards = missionAgents({ status, standing: view.standing })
  assert.equal(cards.find((card) => card.id === "glm-coder").stars, 1)
  assert.equal(Object.hasOwn(cards.find((card) => card.id === "code-review"), "stars"), false, "no rewards: no star count")
})
