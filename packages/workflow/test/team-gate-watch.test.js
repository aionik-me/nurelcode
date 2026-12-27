import { test } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { GATE_WATCH, createGateWatch, formatHealth, gateHealth, gateLimit, suggestConcurrency } from "../src/team-gate-watch.js"
import { machinePool } from "../src/machine-pool.js"
import { saveRegistry } from "../src/registry.js"
import { saveStartCost } from "../src/start-cost.js"
import { readInbox } from "../src/team-mail.js"
import { readTeamLog } from "../src/team-log.js"
import { readTeamView } from "../src/team-view.js"
import { reviewCheckTask } from "./fixtures/review-check-task.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { removeLast } from "./fixtures/remove-last.js"

const MINUTE = 60000
// Now, so the machine pool's own slot times read sensibly beside the test's clock.
const T = Date.now()

// Two tasks of one coordinator in one workspace, a machine pool and a launch measurement of
// their own (never the user's config folder), and a clock the test moves.
async function watched(t, { heavySlots = 2, starts = true } = {}) {
  const first = await reviewCheckTask(t)
  const second = await reviewCheckTask(t, { workspace: first.workspace })
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-gate-watch-"))
  removeLast(t, directory)
  const registry = path.join(directory, "workflow.json")
  await saveRegistry(registry, { ...teamRegistry(), machine: { heavySlots } })
  const pool = machinePool({ registry, directory: path.join(directory, "slots"), pollMs: 10 })
  const startCost = path.join(directory, "start-cost.json")
  if (starts) await saveStartCost(startCost, { version: 1, at: T - 60 * MINUTE, slowMs: 150, targets: [
    { name: "NurelCode's git", file: "/usr/bin/git", args: ["--version"], ms: 11, runs: 3 },
    { name: "the git on your PATH", file: "/opt/homebrew/bin/git", args: ["--version"], ms: 640, runs: 3 },
    { name: "Node.js", file: "/usr/local/bin/node", args: ["--version"], ms: 210, runs: 3 }] })
  const clock = { now: T }
  const store = first.store
  const watch = () => createGateWatch({ store, machine: pool, startCost, now: () => clock.now, platform: "darwin" })
  const claim = (setup, state, minutesAgo, limit = 1) => ({ id: randomUUID().replaceAll("-", ""), reviewID: setup.review.id, taskID: setup.task.id,
    identityHash: "a".repeat(64), state, limit, ownerPID: process.pid, requestedAt: clock.now - minutesAgo * MINUTE, deadlineAt: clock.now + 1440 * MINUTE })
  const gate = (claims) => store.records("test-gates").write("active.json", { version: 1, claims })
  // Passing gate runs of earlier tasks, newest first, each with its command's run time.
  const history = (minutes) => Promise.all(minutes.map((value, index) => store.records(`review-checks/review-${randomUUID().replaceAll("-", "")}`).write("test.json",
    { kind: "test", status: "passed", startedAt: T - (index + 2) * 60 * MINUTE, finishedAt: T - (index + 1) * 60 * MINUTE, result: { elapsedMs: value * MINUTE } })))
  const notices = async () => (await store.records("gate-watch").list()).filter((name) => name !== "latest.json")
  const inbox = async () => (await readInbox(store, await store.actor(first.task.coordinator))).messages
  return { first, second, store, pool, clock, watch, claim, gate, history, notices, inbox, startCost }
}

test("the limit is three times the usual gate run, at least 15 min and at most 2 h, or 30 min without three passing runs", () => {
  assert.deepEqual(gateLimit([]), { usualMs: undefined, runs: 0, limitMs: 30 * MINUTE })
  assert.deepEqual(gateLimit([4 * MINUTE, 4 * MINUTE]), { usualMs: undefined, runs: 2, limitMs: 30 * MINUTE }, "two runs are no history")
  assert.deepEqual(gateLimit([3, 4, 50].map((value) => value * MINUTE)), { usualMs: 4 * MINUTE, runs: 3, limitMs: GATE_WATCH.floorMs }, "a fast suite still gets 15 min")
  assert.equal(gateLimit([10, 10, 11, 9].map((value) => value * MINUTE)).limitMs, 30 * MINUTE)
  assert.equal(gateLimit([60, 70, 80].map((value) => value * MINUTE)).limitMs, 120 * MINUTE, "a usual of hours is itself reported")
})

test("a test concurrency is suggested only when the queue is regularly over one with free heavy slots, bounded by those slots", () => {
  const samples = (count, waiting, free, start = T - 25 * MINUTE) => Array.from({ length: count }, (_, index) => ({ at: start + index * MINUTE, waiting, free }))
  assert.equal(suggestConcurrency({ samples: samples(6, 5, 3), current: 1, heavySlots: 4, now: T }), 4)
  assert.equal(suggestConcurrency({ samples: samples(6, 5, 3), current: 1, heavySlots: 2, now: T }), 2, "never past the machine's heavy slots")
  assert.equal(suggestConcurrency({ samples: samples(6, 2, 3), current: 1, heavySlots: 8, now: T }), 3, "the typical queue bounds it")
  assert.equal(suggestConcurrency({ samples: samples(10, 30, 40), current: 1, heavySlots: 64, now: T }), 16, "never past the setting's maximum")
  assert.equal(suggestConcurrency({ samples: samples(6, 5, 0), current: 1, heavySlots: 4, now: T }), undefined, "no free slot, no gain")
  assert.equal(suggestConcurrency({ samples: samples(6, 1, 3), current: 1, heavySlots: 4, now: T }), undefined, "one waiting task is not a backed-up queue")
  assert.equal(suggestConcurrency({ samples: samples(5, 5, 3), current: 1, heavySlots: 4, now: T }), undefined, "fewer than six samples are not regular")
  assert.equal(suggestConcurrency({ samples: samples(6, 5, 3, T - 90 * MINUTE), current: 1, heavySlots: 4, now: T }), undefined, "only the last half hour counts")
  assert.equal(suggestConcurrency({ samples: samples(6, 5, 3), current: 4, heavySlots: 4, now: T }), undefined, "already at the machine's slots")
  const mixed = [...samples(3, 5, 3), ...samples(3, 0, 3, T - 10 * MINUTE)]
  assert.equal(suggestConcurrency({ samples: mixed, current: 1, heavySlots: 4, now: T }), 4, "half the samples is regular")
  assert.equal(suggestConcurrency({ samples: [...samples(2, 5, 3), ...samples(4, 0, 3, T - 10 * MINUTE)], current: 1, heavySlots: 4, now: T }), undefined)
})

test("a gate run over three times its usual time is told once, with its numbers and causes, to the coordinator once it is attached", async (t) => {
  const setup = await watched(t)
  await setup.history([4, 4, 5, 3, 4, 4, 6, 4, 4, 3, 5, 4])
  const held = await Promise.all(["npm test", "cargo build"].map((command) => setup.pool.acquire({ command, project: "/work/other-app", until: Infinity, holdMs: 3600000 })))
  t.after(() => Promise.all(held.map((slot) => slot.release())))
  const running = setup.claim(setup.first, "running", 14)
  await setup.gate([running, setup.claim(setup.second, "waiting", 13)])
  const watch = setup.watch()
  assert.deepEqual([...await watch.check({ attached: () => false })], [])
  assert.deepEqual(await setup.notices(), [], "14 min is under the 15 min limit")
  setup.clock.now += 2 * MINUTE
  assert.deepEqual([...await watch.check({ attached: () => false })], [], "an unattached coordinator is not mailed")
  assert.deepEqual(await setup.notices(), [`${running.id}.json`])
  assert.deepEqual(await setup.inbox(), [])
  const notice = await setup.store.records("gate-watch").read(`${running.id}.json`)
  assert.deepEqual(notice.coordinators, { ses_main: { taskID: setup.first.task.id, status: "pending", tries: 0 } }, "kept for when it attaches")
  assert.equal(notice.kind, "slow")
  assert.equal(notice.summary, `Merge gate slow: ${setup.first.task.agent}'s gate test has run 16 min (usual 4 min); 1 task waiting`)
  assert.deepEqual(notice.causes, ["Program starts are slow: the git on your PATH takes 640 ms per start", "Machine heavy slots: 2 of 2 in use"])
  const body = notice.body
  assert.match(body, new RegExp(`The gate test of ${setup.first.task.agent}'s task ${setup.first.task.id} \\("Review"\\) has run for 16 min`))
  assert.match(body, /its passing runs here usually take 4 min \(the median of the last 12\), so main is told after 15 min\. 1 task waits for the gate \(the oldest for 15 min\), and the workspace runs 1 gate test at a time \(team\.testConcurrency\)\./)
  assert.match(body, /Slow program starts: at launch \(\d\d:\d\d\) NurelCode's git 11 ms, the git on your PATH 640 ms, Node\.js 210 ms \(slow: over 150 ms\)/)
  assert.match(body, /System Settings > Privacy & Security > Developer Tools/)
  assert.match(body, /Machine heavy-command slots: 2 of 2 in use \((?:npm test|cargo build) in other-app for \d+ (?:s|min); (?:npm test|cargo build) in other-app for \d+ (?:s|min)\)\. Gate tests wait for these slots/)
  assert.match(body, /The test command itself: `test -f src\/api\/app\.js`/)
  assert.match(body, /nurelcode team set --test-concurrency N/)
  assert.match(body, /nurelcode team stats/)
  assert.match(body, new RegExp(`cancel its task with workflow_task_cancel and start a replacement from its branch ${setup.first.task.branch}`))
  assert.match(body, /workflow_task_test on their final commit/)
  const log = (await readTeamLog(setup.store.directory)).filter((entry) => entry.type === "note" && entry.from === "root")
  assert.deepEqual(log.map((entry) => [entry.task, entry.detail]), [[setup.first.task.id, notice.summary]])
  // The UI shows it while the run lasts.
  const view = await readTeamView(setup.store, { sessionID: "ses_main" })
  assert.deepEqual(view.gate, { key: running.id, at: notice.at, title: "Merge gate slow", summary: notice.summary, causes: notice.causes, body })
  assert.equal((await readTeamView(setup.store, { sessionID: "ses_other" })).gate, null, "another coordinator's view leaves it out")
  // Attached: mailed once, urgent, and the root is told whom to wake.
  setup.clock.now += 10 * MINUTE
  assert.deepEqual([...await watch.check({ attached: (id) => id === "ses_main" })], ["ses_main"])
  assert.deepEqual([...await watch.check({ attached: () => true })], [])
  assert.deepEqual([...await setup.watch().check({ attached: () => true })], [], "a reloaded root neither repeats nor resends it")
  const mail = await setup.inbox()
  assert.equal(mail.length, 1)
  assert.deepEqual([mail[0].urgent, mail[0].intent, mail[0].body], [true, "finding", body])
  assert.deepEqual(await setup.notices(), [`${running.id}.json`])
  assert.equal((await setup.store.records("gate-watch").read(`${running.id}.json`)).coordinators.ses_main.status, "sent")
  // Its run over, the view lets the notice go.
  await setup.gate([])
  assert.equal((await readTeamView(setup.store, { sessionID: "ses_main" })).gate, null)
})

test("without history a run is told after 30 min, timed from its command's start, and its health is reported", async (t) => {
  const setup = await watched(t, { starts: false })
  const running = setup.claim(setup.first, "running", 40)
  await setup.gate([running])
  await setup.store.records(`review-checks/${setup.first.review.id}`).write("test.json", { id: running.id, kind: "test", status: "running", startedAt: setup.clock.now - 25 * MINUTE })
  const watch = setup.watch()
  await watch.check({ attached: () => true })
  assert.deepEqual(await setup.notices(), [], "it waited 15 min for its turn and has run 25 min")
  const health = await gateHealth(setup.store, { now: setup.clock.now })
  assert.deepEqual(health, { usualMs: undefined, runs: 0, limitMs: 30 * MINUTE, running: 1, waiting: 0, concurrency: 1,
    longest: { taskID: setup.first.task.id, agent: setup.first.task.agent, elapsedMs: 25 * MINUTE, state: "running" } })
  assert.equal(formatHealth({ gate: health }), ["Health", "  Program starts: not measured",
    "  Gate median: not known yet (0 of 3 passing runs recorded); main is told of a gate run after 30 min",
    `  Longest current gate run: 25 min (${setup.first.task.agent}, ${setup.first.task.id})`, "  Gate queue: 0 waiting, 1 running, 1 at a time", ""].join("\n"))
  setup.clock.now += 6 * MINUTE
  assert.deepEqual([...await watch.check({ attached: () => true })], ["ses_main"])
  const [mail] = await setup.inbox()
  assert.match(mail.body, /has run for 31 min \(since \d\d:\d\d\); no passing gate run is recorded here yet to compare with, so main is told after 30 min\. No other task waits for the gate\./)
  assert.doesNotMatch(mail.body, /program starts/i, "no measurement, no claim about starts")
  assert.match(mail.body, /check how long it takes when run by hand/)
})

test("a queue that backs up behind a normal run is told once per limit, with a suggested concurrency, and that run turning slow is told again", async (t) => {
  const setup = await watched(t, { heavySlots: 4, starts: false })
  await setup.history([4, 4, 4])
  // The run started a minute ago, after waiting its turn behind earlier ones; two tasks wait.
  const running = setup.claim(setup.first, "running", 10)
  await setup.gate([running, setup.claim(setup.second, "waiting", 9), setup.claim(setup.second, "waiting", 8)])
  await setup.store.records(`review-checks/${setup.first.review.id}`).write("test.json", { id: running.id, kind: "test", status: "running", startedAt: setup.clock.now - MINUTE })
  const watch = setup.watch()
  // Sampled each minute: two tasks wait while all four heavy slots are free.
  for (let minute = 0; minute < 7; minute++) {
    await watch.check({ attached: () => true })
    setup.clock.now += MINUTE
  }
  assert.deepEqual(await setup.notices(), [], "the oldest has waited 15 min, not more")
  await watch.check({ attached: () => true })
  assert.deepEqual(await setup.notices(), [`${running.id}-queue.json`])
  const queue = await setup.store.records("gate-watch").read(`${running.id}-queue.json`)
  assert.equal(queue.kind, "queue")
  assert.equal(queue.summary, "Merge gate backed up: 2 tasks waiting, the oldest for 16 min (usual run 4 min)")
  assert.match(queue.body, /^Automatic team notice: tasks are queueing for the pre-merge test gate\. 2 tasks wait for the gate \(the oldest for 16 min\), and the workspace runs 1 gate test at a time \(team\.testConcurrency\)\. Running now: the gate test of .+, for 8 min; its passing runs here usually take 4 min/)
  assert.match(queue.body, /Raise team\.testConcurrency from 1 to 3: in the last half hour tasks regularly queued for the gate while 4 of the machine's 4 heavy slots were free\. Ask the user to run `nurelcode team set --test-concurrency 3`; tasks started afterwards use it\./)
  assert.deepEqual(queue.causes, ["Suggested team.testConcurrency: 3 (now 1)"])
  assert.doesNotMatch(queue.body, /workflow_task_cancel/, "nothing is stuck yet")
  for (let minute = 0; minute < 6; minute++) {
    setup.clock.now += MINUTE
    await watch.check({ attached: () => true })
  }
  assert.deepEqual(await setup.notices(), [`${running.id}-queue.json`], "the queue is not told again while the run is normal")
  setup.clock.now += MINUTE
  await watch.check({ attached: () => true })
  assert.deepEqual(await setup.notices(), [`${running.id}-queue.json`], "15 min is not over the limit")
  setup.clock.now += MINUTE
  await watch.check({ attached: () => true })
  assert.deepEqual(await setup.notices(), [`${running.id}-queue.json`, `${running.id}.json`], "past 15 min the run itself is told")
  assert.equal((await setup.store.records("gate-watch").read(`${running.id}.json`)).summary, `Merge gate slow: ${setup.first.task.agent}'s gate test has run 16 min (usual 4 min); 2 tasks waiting`)
  // The next run is normal and its queue was told less than one limit ago.
  const next = setup.claim(setup.second, "running", 30)
  await setup.gate([next, setup.claim(setup.first, "waiting", 29), setup.claim(setup.first, "waiting", 28)])
  await setup.store.records(`review-checks/${setup.second.review.id}`).write("test.json", { id: next.id, kind: "test", status: "running", startedAt: setup.clock.now - MINUTE })
  await watch.check({ attached: () => true })
  assert.equal((await setup.notices()).length, 2)
  assert.equal((await setup.inbox()).length, 2, "each notice is mailed once")
})

test("right after a restart an old queue is not told: the gates a previous process left start again first", async (t) => {
  const setup = await watched(t, { heavySlots: 4, starts: false })
  await setup.history([4, 4, 4])
  // Claims left by a process that ended 14 hours ago; nothing runs yet.
  await setup.gate([setup.claim(setup.first, "waiting", 14 * 60), setup.claim(setup.second, "waiting", 14 * 60)])
  const watch = setup.watch()
  await watch.check({ attached: () => true })
  assert.deepEqual(await setup.notices(), [], "no notice within the restart grace")
  setup.clock.now += 6 * MINUTE
  await watch.check({ attached: () => true })
  assert.equal((await setup.notices()).length, 1, "a queue still waiting after the grace is told")
})

test("a gate record that cannot be read drops no queue notice; the notice is told once it reads again", async (t) => {
  const setup = await watched(t, { heavySlots: 4, starts: false })
  const waiting = setup.claim(setup.first, "waiting", 60)
  await setup.store.records("gate-watch").write(`${waiting.id}-queue.json`, { version: 1, key: `${waiting.id}-queue`, kind: "queue", claimID: waiting.id, taskID: setup.first.task.id,
    at: setup.clock.now - 30 * MINUTE, summary: "Merge gate backed up", body: "Automatic team notice: tasks are queueing for the pre-merge test gate.",
    coordinators: { [setup.first.task.coordinator.sessionID]: { status: "pending", taskID: setup.first.task.id } } })
  await setup.gate([])
  await writeFile(path.join(setup.store.directory, "test-gates", "active.json"), "{\"version\": 1, \"claims\": [")
  const watch = setup.watch()
  setup.clock.now += 6 * MINUTE
  await watch.check({ attached: () => true })
  const kept = await setup.store.records("gate-watch").read(`${waiting.id}-queue.json`)
  assert.equal(kept.coordinators[setup.first.task.coordinator.sessionID].status, "pending", "not dropped as gone")
  await setup.gate([waiting])
  await watch.check({ attached: () => true })
  assert.equal((await setup.inbox()).length, 1, "told once the gate reads again")
})

test("a queue notice saved before a restart waits out the grace, and is dropped once its queue has gone", async (t) => {
  const setup = await watched(t, { heavySlots: 4, starts: false })
  const gone = setup.claim(setup.first, "waiting", 60)
  await setup.store.records("gate-watch").write(`${gone.id}-queue.json`, { version: 1, key: `${gone.id}-queue`, kind: "queue", claimID: gone.id, taskID: setup.first.task.id,
    at: setup.clock.now - 30 * MINUTE, summary: "Merge gate backed up", body: "Automatic team notice: tasks are queueing for the pre-merge test gate.",
    coordinators: { [setup.first.task.coordinator.sessionID]: { status: "pending", taskID: setup.first.task.id } } })
  await setup.gate([])
  const watch = setup.watch()
  await watch.check({ attached: () => true })
  assert.equal((await setup.inbox()).length, 0, "nothing is mailed within the restart grace")
  setup.clock.now += 6 * MINUTE
  await watch.check({ attached: () => true })
  assert.equal((await setup.inbox()).length, 0, "the queue it told of has gone")
  const saved = await setup.store.records("gate-watch").read(`${gone.id}-queue.json`)
  assert.equal(saved.coordinators[setup.first.task.coordinator.sessionID].status, "dropped")
})

// A run that was slow, or whose owner had ended, and has since left the gate (its task ready, merged
// or replaced): main would cancel and replace a task that no longer needs it.
test("slow and owner-gone notices whose run has left the gate are dropped, not mailed", async (t) => {
  const setup = await watched(t, { starts: false })
  const runs = ["slow", "owner-gone"].map((kind) => ({ kind, claim: setup.claim(setup.first, "running", 60) }))
  for (const run of runs) await setup.store.records("gate-watch").write(`${run.claim.id}.json`, { version: 1, key: run.claim.id, kind: run.kind, claimID: run.claim.id,
    taskID: setup.first.task.id, at: setup.clock.now - 30 * MINUTE, summary: "Merge gate slow", body: "Automatic team notice: the gate test is slow.",
    coordinators: { [setup.first.task.coordinator.sessionID]: { status: "pending", taskID: setup.first.task.id } } })
  await setup.gate([])
  setup.clock.now += 6 * MINUTE
  assert.deepEqual([...await setup.watch().check({ attached: () => true })], [])
  assert.equal((await setup.inbox()).length, 0)
  for (const run of runs) assert.equal((await setup.store.records("gate-watch").read(`${run.claim.id}.json`)).coordinators[setup.first.task.coordinator.sessionID].status, "dropped")
})
