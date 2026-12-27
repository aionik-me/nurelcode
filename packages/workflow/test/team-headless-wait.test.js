import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { buildConfig } from "../src/config.js"
import { freezeTask } from "../src/team-config.js"
import { mailNotice, readInbox, sendMail } from "../src/team-mail.js"
import { attachSession } from "../src/team-attach.js"
import { reviewTask } from "./fixtures/review-task.js"
import { getReviewRunner } from "../src/team-review-runner.js"
import { repository } from "./fixtures/team-repo.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { teamEventPlugin } from "./fixtures/session-events.js"
import { removeLast } from "./fixtures/remove-last.js"

// The team plugin as a headless launch configures it (nurelcode run -- run), in a workspace whose
// coordinator has one coder working.
async function headlessTeam(t, runWindow) {
  const repo = await repository(t)
  const coordinator = { sessionID: "ses_coord", directory: repo.directory }
  await repo.store.registerCoordinator(coordinator)
  const base = repo.head()
  const created = await repo.store.createTask({ coordinator, snapshot: freezeTask(teamRegistry(), "glm-coder"), title: "App", prompt: "Raise the app", baseCommit: base.commit, baseTree: base.tree })
  await mkdir(created.worktree, { recursive: true })
  const bound = await repo.store.bindSession(created.id, { revision: created.revision, sessionID: "ses_coder" })
  const task = await repo.store.transition(bound.id, { revision: bound.revision, state: "running" })
  const options = buildConfig(teamRegistry(), "/tmp/registry.json", repo.directory, {}, new Set(), { headless: true, runWindow }).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  const hooks = await teamEventPlugin({ directory: repo.directory, client: { session: {} } }, options)
  t.after(() => hooks.dispose?.())
  const context = (signal = new AbortController().signal) => ({ sessionID: "ses_coord", agent: "nurel", messageID: "msg_1", abort: signal, metadata() {} })
  return { repo, coordinator, task, wait: hooks.tool.workflow_team_wait, status: hooks.tool.workflow_task_status, context }
}

test("a headless main waits for its team in one call, which returns what a wake would bring, so the run lives while coders work", async (t) => {
  const team = await headlessTeam(t)
  const started = Date.now()
  const waiting = team.wait.execute({}, team.context())
  await setTimeout(200)
  assert.equal(await Promise.race([waiting.then(() => "returned"), setTimeout(100, "waiting")]), "waiting", "it waits while the coder works and nothing needs main")
  // The coder asks main a question it must answer before it can go on: urgent mail, which wakes main in the terminal UI.
  const coder = await team.repo.store.actor({ sessionID: "ses_coder", directory: team.task.worktree })
  await sendMail(team.repo.store, coder, { to: "coordinator", intent: "question", urgent: true, body: "Which port should the dev server use?" })
  assert.match(await waiting, /^\[Team\] Urgent mail from glm-coder\. Read it with workflow_inbox and act on it\./)
  assert.ok(Date.now() - started < 10000, "it returns within a few seconds of the notice")
})

test("a timed wait wakes for a new scope request once even if Main has yet to read the inbox", async (t) => {
  const team = await headlessTeam(t, { explicit: true, minutes: 12, until: Date.now() + 720000 })
  const coder = await team.repo.store.actor({ sessionID: "ses_coder", directory: team.task.worktree })
  const main = await team.repo.store.actor(team.coordinator)
  const request = await sendMail(team.repo.store, coder, { to: "coordinator", intent: "request", body: "Please add test/shell.test.mjs to my paths" })
  assert.equal(request.urgent, false)
  assert.match(await team.wait.execute({}, team.context(AbortSignal.timeout(5000))), /workflow_inbox/)
  // The mail plugin attaches the notice to this result before another wait starts.
  assert.match(await mailNotice(team.repo.store, main, "call_wait"), /1 new message/)
  await assert.rejects(team.wait.execute({}, team.context(AbortSignal.timeout(300))), { name: "AbortError" })
  assert.deepEqual((await readInbox(team.repo.store, main)).messages.map((item) => item.id), [request.id])
})

test("a headless main with no task working is told so at once, and ends its turn and the run", async (t) => {
  const team = await headlessTeam(t)
  // Another coordinator's coder is not this main's to wait for.
  const other = { sessionID: "ses_other", directory: team.repo.directory }
  await team.repo.store.registerCoordinator(other)
  assert.equal(await team.wait.execute({}, { ...team.context(), sessionID: other.sessionID }), "[Team] None of your tasks is active any more. Check workflow_task_status, then report the result.")
})

test("a long headless wait gives Main time to verify and can still resume without polling", { timeout: 15000 }, async (t) => {
  const run = { minutes: 32 }
  const team = await headlessTeam(t, run)
  run.until = Date.now() + 641000
  const result = await team.wait.execute({}, team.context())
  assert.match(result, /deadline approaching.*Still working/)
  assert.match(result, /workflow_team_wait again/)
  await assert.rejects(team.wait.execute({}, team.context(AbortSignal.timeout(300))), { name: "AbortError" })
})

test("a team wait started after the finish reminder leaves time to report without a polling loop", { timeout: 10000 }, async (t) => {
  const run = { minutes: 32 }
  const team = await headlessTeam(t, run)
  run.until = Date.now() + 31000
  const result = await team.wait.execute({}, team.context())
  assert.match(result, /until the headless deadline.*Still working.*Report verified results.*Do not wait again/)
  assert.ok(Date.now() < run.until)
  await assert.rejects(team.wait.execute({}, team.context(AbortSignal.timeout(300))), { name: "AbortError" })
  run.until = Date.now() + 2000
  assert.match(await team.wait.execute({}, team.context()), /Do not wait again/)
  assert.ok(Date.now() < run.until)
})

test("a headless main's wait ends with the user's interrupt", async (t) => {
  const team = await headlessTeam(t)
  const controller = new AbortController()
  const waiting = team.wait.execute({}, team.context(controller.signal))
  await setTimeout(100)
  controller.abort()
  await assert.rejects(waiting, { name: "AbortError" })
})

test("only a headless run gives main the wait; elsewhere the team wakes it", async (t) => {
  const repo = await repository(t)
  const options = buildConfig(teamRegistry(), "/tmp/registry.json", repo.directory).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  assert.equal(options.headless, undefined)
  const hooks = await teamEventPlugin({ directory: repo.directory, client: { session: {} } }, options)
  t.after(() => hooks.dispose?.())
  assert.equal(hooks.tool.workflow_team_wait, undefined)
  assert.ok(hooks.tool.workflow_task_start)
})

// The team acts for a coordinator that handed it the work: one that is idle in the terminal UI, or
// one that waits for it in a headless run. A busy main that is not waiting gets nothing routed
// (test/team-root-review-routing.test.js); one in workflow_team_wait gets its coder's skipped review
// started, as an idle one does, so the merge it waits for can happen.
for (const overlapping of [false, true]) test(`while a headless main waits${overlapping ? " after another wait is cancelled" : ""}, the team starts the review its coder skipped`, { timeout: 120000 }, async (t) => {
  const setup = await reviewTask(t, { request: false })
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-headless-wait-"))
  removeLast(t, folder)
  const filename = path.join(folder, "registry.json")
  await writeFile(filename, JSON.stringify(setup.registry))
  // The runtime reports main busy: its turn runs, in the wait.
  const client = { session: { status: async () => ({ data: { [setup.coordinator.sessionID]: { type: "busy" } } }), promptAsync: async () => ({ data: true }) } }
  const options = buildConfig(setup.registry, filename, setup.workspace, {}, new Set(), { headless: true }).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  await attachSession(setup.store, setup.coordinator.sessionID)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, options)
  const sweep = () => hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
  await sweep()
  assert.equal((await setup.store.task(setup.task.id)).reviewID, null, "a busy main that is not waiting gets nothing routed")
  const controller = new AbortController()
  const waiting = hooks.tool.workflow_team_wait.execute({}, { sessionID: setup.coordinator.sessionID, agent: "nurel", messageID: "msg_1", abort: controller.signal, metadata() {} })
  try {
    await setTimeout(100)
    if (overlapping) {
      const cancelled = new AbortController()
      const other = hooks.tool.workflow_team_wait.execute({}, { sessionID: setup.coordinator.sessionID, agent: "nurel", messageID: "msg_2", abort: cancelled.signal, metadata() {} })
      await setTimeout(100)
      cancelled.abort()
      await assert.rejects(other, { name: "AbortError" })
      assert.equal(await Promise.race([waiting.then(() => "returned"), setTimeout(50, "waiting")]), "waiting", "the first call still waits after the second ends")
    }
    await sweep()
    const task = await setup.store.task(setup.task.id)
    assert.ok(task.reviewID, "the skipped review starts while main waits")
    assert.equal((await setup.store.records("reviews").read(`${task.reviewID}.json`)).reviewer.agent, "code-review")
  } finally {
    // Ended here, before the workspace goes: the waits, the sweeps, then the detached review.
    controller.abort()
    await assert.rejects(waiting, { name: "AbortError" })
    await hooks.dispose?.()
    const task = await setup.store.task(setup.task.id)
    if (task.reviewID) await getReviewRunner(setup.workspace)?.wait(task.reviewID).catch(() => {})
  }
})

test("headless wait and status send main back to a failed integration even after its mail was read", async (t) => {
  const team = await headlessTeam(t)
  const commit = "a".repeat(40)
  const candidate = { commit, tree: "b".repeat(40), writerCommit: "c".repeat(40), ref: `refs/nurel/candidates/${team.task.id}/${commit}`, files: ["app.js"] }
  const task = await [{ state: "waiting-review", candidate }, { state: "reviewing", reviewID: `review-${"d".repeat(32)}` },
    { state: "approved" }, { state: "testing" }, { state: "ready", phase: "ready" }]
    .reduce(async (current, change) => team.repo.store.transition(team.task.id, { revision: (await current).revision, ...change }), team.task)
  for (const status of ["moved", "unsafe", "wrong-branch", "dirty"]) {
    await team.repo.store.records("integration-queue").write(`${task.id}.json`, { version: 1, coordinator: team.coordinator.sessionID,
      taskID: task.id, candidate, target: "main", requestedAt: Date.now(), status, outcome: status, owner: null })
    const result = JSON.parse(await team.status.execute({ task_id: task.id }, team.context()))
    assert.match(result.nextAction, /Merge stopped/)
    const text = await team.wait.execute({}, team.context(AbortSignal.timeout(3000)))
    assert.ok(text.includes(result.nextAction))
  }
})
