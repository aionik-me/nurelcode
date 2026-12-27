import { test } from "node:test"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { rebaseTask } from "./fixtures/rebase-task.js"
import { multiReviewTasks } from "./fixtures/multi-review-tasks.js"
import { commandResult } from "./fixtures/command-result.js"
import { createIntegrationWorker, enqueueIntegration } from "../src/team-integration-queue.js"
import { taskRebaseOperations, openTaskRebase } from "../src/team-rebase-record.js"
import { attachSession } from "../src/team-attach.js"
import { buildConfig } from "../src/config.js"
import { teamEventPlugin } from "./fixtures/session-events.js"
import { readTeamView, taskStateLabel } from "../src/team-view.js"
import { makeGateEnvironment, makeGateRefreshClaim } from "../src/team-gate-environment.js"
import { mailStatus, readInbox, sendMail } from "../src/team-mail.js"
import { notifyBlockedIntegration } from "../src/team-reminders.js"
import { runGit } from "../src/team-worktree.js"

for (const failedPhase of ["prepared", "git-verified"]) test(`queue must preserve the private rebase reservation after ${failedPhase} publication fails`, async (t) => {
  const setup = await rebaseTask(t, { afterPhase: async (phase) => {
    if (phase === failedPhase) throw new Error(`Injected failure after private ${failedPhase} reservation`)
  } })
  await setup.advance()
  const task = await setup.store.task(setup.task.id)
  const head = await setup.git(["rev-parse", "HEAD"])
  const writer = (await runGit(task.worktree, ["rev-parse", "HEAD"])).toString()
  await enqueueIntegration(setup.store, setup.coordinator, task.id)
  const [result] = await createIntegrationWorker(setup.store, {
    settled: (identity, taskID) => setup.broker.verifySettled(identity, taskID), rebases: setup.publisher,
  }).drain()
  const open = (await taskRebaseOperations(setup.store, task.id)).filter(openTaskRebase)
  assert.equal(open.length, 1)
  assert.equal(open[0].phase, failedPhase, "actual root publisher persisted its reservation before throwing")
  assert.equal(await setup.git(["rev-parse", "HEAD"]), head)
  const after = (await runGit(task.worktree, ["rev-parse", "HEAD"])).toString()
  if (failedPhase === "git-verified") assert.notEqual(after, writer, "the private writer was actually rebased before the error")
  if (failedPhase === "prepared") assert.equal(after, writer, "prepared reservation has not yet changed private Git")
  assert.equal((await setup.store.task(task.id)).state, "integrating", "an open private journal must not become dispatchable ready work")
  assert.equal(result.status, "unknown")
})

// Rendered images and exported models make binary patches far above the 8 MB a buffered git read
// holds; the carried approval's patch identity must still be computed exactly.
test("a candidate whose binary patch exceeds 8 MB rebases onto a moved main, keeps its approval and merges", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t, { rebaseReview: "changed", runCheck: async () => commandResult(),
    candidateCommits: [{ "hangar.glb": randomBytes(9 * 1024 * 1024) }] })
  await setup.advance()
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  const worker = createIntegrationWorker(setup.store, { settled: (identity, taskID) => setup.broker.verifySettled(identity, taskID), rebases: setup.publisher })
  const [carried] = await worker.drain()
  assert.equal(carried.status, "queued", carried.detail)
  assert.match(carried.detail, /approval retained and fresh checks passed/)
  const [merged] = await worker.drain()
  assert.equal(merged.status, "merged", merged.detail)
  const task = await setup.store.task(setup.task.id)
  assert.equal(task.state, "merged")
  assert.ok(task.approvalID, "the reviewed approval carried to the rebased candidate")
  assert.match((await setup.store.records("merge-notices").read(`${task.id}.json`)).body, /audit meshSources.*Reuse the models.*actual keys, camera-relative travel and visible front/)
  assert.equal(await setup.git(["rev-parse", "HEAD"]), task.candidate.commit)
  assert.equal((await taskRebaseOperations(setup.store, task.id)).filter(openTaskRebase).length, 0)
})

// The live case: the private rebase published its candidate, then stopped with an error; main
// fast-forwarded to that candidate's ref by hand. Git proves the merge, so the task is merged
// (never merged again), main hears it, and the next ready task merges.
test("a held rebase whose candidate main fast-forwarded to by hand is recorded merged and the queue moves on", { timeout: 120000 }, async (t) => {
  const failure = { injected: false }
  const setup = await multiReviewTasks(t, { count: 2, rebaseReview: "changed", afterPhase: async (phase) => {
    if (phase !== "candidate-published" || failure.injected) return
    failure.injected = true
    throw new Error("stdout maxBuffer length exceeded")
  } })
  const [held, next] = setup.tasks
  await writeFile(path.join(setup.workspace, "main-change.txt"), "Main's own change\n")
  await setup.git(["add", "main-change.txt"])
  await setup.git(["commit", "-qm", "main moves on"])
  await enqueueIntegration(setup.store, setup.coordinator, held.id)
  const settled = (identity, taskID) => setup.broker.verifySettled(identity, taskID)
  const worker = createIntegrationWorker(setup.store, { rebases: setup.rebases, settled })
  const [stopped] = await worker.drain()
  assert.equal(stopped.status, "unknown", stopped.detail)
  assert.match(stopped.detail, /private rebase candidate-published: stdout maxBuffer length exceeded/)
  const [operation] = (await taskRebaseOperations(setup.store, held.id)).filter(openTaskRebase)
  assert.equal(operation.phase, "candidate-published")
  await setup.git(["merge", "-q", "--ff-only", operation.candidate.ref])
  assert.equal(await setup.git(["rev-parse", "HEAD"]), operation.candidate.commit)
  await enqueueIntegration(setup.store, setup.coordinator, next.id)
  for (let sweep = 0; sweep < 3 && (await setup.store.task(next.id)).state !== "merged"; sweep++) await worker.drain()
  const merged = await setup.store.task(held.id)
  const request = await setup.store.records("integration-queue").read(`${held.id}.json`)
  assert.equal(merged.state, "merged")
  assert.deepEqual(merged.candidate, operation.candidate, "the task records the candidate that landed")
  assert.deepEqual([request.status, request.outcome, request.candidate], ["merged", "merged", operation.candidate], request.detail)
  const receipt = await setup.store.records("integrations").read(`${request.intentID}.json`)
  assert.deepEqual([receipt.phase, receipt.outcome, receipt.new.commit, receipt.old.commit], ["done", "merged", operation.candidate.commit, operation.core.target.commit])
  const journal = (await taskRebaseOperations(setup.store, held.id)).find((item) => item.id === operation.id)
  assert.deepEqual([journal.phase, journal.outcome], ["abandoned", "landed"])
  const inbox = await readInbox(setup.store, await setup.store.actor(setup.coordinator))
  assert.ok(inbox.messages.some((message) => message.body.includes(`task ${held.id}`) && message.body.includes(`merged into main at ${operation.candidate.commit}`)))
  const after = await setup.store.task(next.id)
  assert.equal(after.state, "merged", "the next ready task merged once the held one was settled")
  assert.equal(await setup.git(["rev-parse", "HEAD"]), after.candidate.commit)
  assert.equal(await setup.git(["rev-list", "--parents", "-n", "1", after.candidate.commit]), `${after.candidate.commit} ${operation.candidate.commit}`)
  assert.doesNotMatch(await setup.git(["log", "-g", "--format=%gs", "main"]), new RegExp(`nurel: integrate ${held.id}`), "the landed task was never merged a second time")
})

test("main hears of a held private rebase only once NurelCode's own resumes keep failing, and what to check", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t, { rebaseReview: "changed", runCheck: async () => commandResult(), afterPhase: async (phase) => {
    if (phase === "candidate-published") throw new Error("Injected stop after candidate publication")
  } })
  await setup.advance()
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  const [held] = await createIntegrationWorker(setup.store, { settled: (identity, taskID) => setup.broker.verifySettled(identity, taskID), rebases: setup.publisher }).drain()
  assert.equal(held.status, "unknown", held.detail)
  const coordinator = await setup.store.actor(setup.coordinator)
  await notifyBlockedIntegration(setup.store, held)
  assert.equal((await mailStatus(setup.store, coordinator)).unread, 0, "a stop NurelCode resumes by itself does not wake main")
  const failing = { ...held, resume: { attempts: 3, at: Date.now() + 60000 } }
  await setup.store.records("integration-queue").write(`${setup.task.id}.json`, failing)
  await notifyBlockedIntegration(setup.store, failing)
  const [notice] = (await readInbox(setup.store, coordinator)).messages
  assert.match(notice.body, new RegExp(`private rebase of task ${setup.task.id} onto main keeps stopping at its candidate-published step\\. NurelCode resumed it 3 times`))
  assert.match(notice.body, new RegExp(`workflow_task_status ${setup.task.id} shows the latest error`))
  assert.doesNotMatch(notice.body, /reconcile Git, runtime and inference ownership|Injected stop/)
})

test("a held rebase publication with nothing on main resumes by itself and merges", { timeout: 120000 }, async (t) => {
  const failure = { injected: false }
  const setup = await rebaseTask(t, { rebaseReview: "changed", runCheck: async () => commandResult(), afterPhase: async (phase) => {
    if (phase !== "candidate-published" || failure.injected) return
    failure.injected = true
    throw new Error("Injected stop after candidate publication")
  } })
  await setup.advance()
  const head = await setup.git(["rev-parse", "HEAD"])
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  const worker = createIntegrationWorker(setup.store, { settled: (identity, taskID) => setup.broker.verifySettled(identity, taskID), rebases: setup.publisher })
  const [stopped] = await worker.drain()
  assert.equal(stopped.status, "unknown", stopped.detail)
  assert.equal(await setup.git(["rev-parse", "HEAD"]), head)
  const [resumed] = await worker.drain()
  assert.equal(resumed.status, "queued", resumed.detail)
  assert.match(resumed.detail, /^Resumed the private rebase stopped at candidate-published/)
  const [merged] = await worker.drain()
  assert.equal(merged.status, "merged", merged.detail)
  const task = await setup.store.task(setup.task.id)
  assert.equal(await setup.git(["rev-parse", "HEAD"]), task.candidate.commit)
  assert.ok((await taskRebaseOperations(setup.store, task.id)).every((operation) => operation.phase === "done"))
})

// The process that ran a private rebase stopped while its Git ran on and finished: the journal says
// rebasing, and only Git can tell how it ended. Git visibly finished (no rebase in progress, the branch
// moved onto the target), so the queue's next look carries it on, as cleanup keeps such a rebase.
test("a private rebase whose Git finished after its process stopped goes on from what Git shows, and merges", { timeout: 120000 }, async (t) => {
  const lost = { once: false }
  const setup = await rebaseTask(t, { rebaseReview: "changed", runCheck: async () => commandResult(), afterPhase: async (phase) => {
    if (phase !== "rebasing" || lost.once) return
    lost.once = true
    throw new Error("Process lost during Git")
  } })
  await setup.advance()
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  const worker = createIntegrationWorker(setup.store, { settled: (identity, taskID) => setup.broker.verifySettled(identity, taskID), rebases: setup.publisher })
  const [stopped] = await worker.drain()
  assert.equal(stopped.status, "unknown", stopped.detail)
  const [operation] = (await taskRebaseOperations(setup.store, setup.task.id)).filter(openTaskRebase)
  assert.equal(operation.phase, "rebasing")
  // The Git the stopped process started runs on to its end.
  await runGit(setup.task.worktree, ["rebase", "--merge", "--onto", operation.core.target.commit, operation.core.fromBase.commit, setup.task.branch])
  const [resumed] = await worker.drain()
  assert.equal(resumed.status, "queued", resumed.detail)
  const journal = (await taskRebaseOperations(setup.store, setup.task.id)).find((item) => item.id === operation.id)
  assert.equal(journal.phase, "done")
  const [merged] = await worker.drain()
  assert.equal(merged.status, "merged", merged.detail)
  assert.equal(await setup.git(["rev-parse", "HEAD"]), (await setup.store.task(setup.task.id)).candidate.commit)
})

test("a private rebase stopped inside Git that Git did not finish stays held after one look, never replayed", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t, { afterPhase: async (phase) => { if (phase === "rebasing") throw new Error("Process lost during Git") } })
  await setup.advance()
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  const worker = createIntegrationWorker(setup.store, { settled: (identity, taskID) => setup.broker.verifySettled(identity, taskID), rebases: setup.publisher })
  const [stopped] = await worker.drain()
  const writer = (await runGit(setup.task.worktree, ["rev-parse", "HEAD"])).toString().trim()
  assert.equal(stopped.status, "unknown", stopped.detail)
  const [looked] = await worker.drain()
  assert.equal(looked.status, "unknown", looked.detail)
  const [operation] = (await taskRebaseOperations(setup.store, setup.task.id)).filter(openTaskRebase)
  assert.equal(operation.phase, "unknown")
  assert.deepEqual(await worker.drain(), [], "held: nothing looks again")
  assert.equal((await runGit(setup.task.worktree, ["rev-parse", "HEAD"])).toString().trim(), writer, "Git was never run again")
})

for (const mode of ["always", "changed"]) test(`a legacy checkout hold requeues once under ${mode} review and preserves the merge gates`, async (t) => {
  const setup = await rebaseTask(t, {
    merge: "auto", rebaseReview: mode,
    testCommand: "node -e \"if (!require('node:fs').existsSync('parallel.txt')) require('node:fs').writeFileSync('texture.webp','ok')\"",
    async beforeChecks({ store, task, review }) {
      const environment = makeGateEnvironment({ task, subject: review, revision: 1,
        previous: { setup: null, artifacts: [] }, adopted: { setup: null, artifacts: ["texture.webp"] }, source: { testingHash: null } })
      await store.records("gate-environments").write(`${review.id}.json`, environment)
      const claim = makeGateRefreshClaim({ taskID: task.id, subjectID: review.id, environmentDigest: environment.digest })
      await store.records("gate-refresh-claims").write(`${review.id}.json`, { ...claim, status: "launched", recreated: true })
    },
  })
  await setup.advance()
  const id = setup.task.id
  const queue = setup.store.records("integration-queue")
  const enqueue = (retry) => enqueueIntegration(setup.store, setup.coordinator, id, { retry })
  const original = await enqueue()
  const retry = { ...original, status: "moved", outcome: "moved" }
  await queue.write(`${id}.json`, retry)
  const task = await setup.store.task(id)
  await setup.store.transition(id, { revision: task.revision, state: "ready", phase: "ready",
    lastError: "Integration moved and rebase failed: Review checkout changed or contains hidden files (untracked texture.webp)" })
  assert.equal(await enqueue({ ...retry, target: "other" }), undefined)
  assert.equal(await enqueue({ ...retry, requestedAt: retry.requestedAt - 1 }), undefined)
  if (mode === "changed") {
    const options = buildConfig(setup.registry, path.join(setup.workspace, "registry.json"), setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
    const hooks = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
    t.after(() => hooks.dispose())
    const idle = () => hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
    await idle()
    assert.deepEqual(await queue.read(`${id}.json`), retry, "the detached team waits")
    const actor = await setup.store.actor(setup.coordinator)
    assert.equal((await mailStatus(setup.store, actor)).unread, 0, "do not leave a stale alarm before automatic recovery")
    await attachSession(setup.store, setup.coordinator.sessionID)
    await idle()
    await idle()
    const after = await setup.store.task(id)
    assert.equal(after.state, "merged", JSON.stringify(await queue.read(`${id}.json`)))
    assert.notEqual(after.candidate.commit, original.candidate.commit)
    assert.equal(await setup.git(["rev-parse", "HEAD"]), after.candidate.commit)
    assert.equal((await setup.store.records(`review-checks/${after.approvalID}`).read("test.json")).status, "passed")
    return
  }
  const results = await Promise.all([enqueue(retry), enqueue(retry)])
  assert.deepEqual(results.filter(Boolean).map((result) => result.status), ["queued"])
  const worker = createIntegrationWorker(setup.store, { settled: setup.broker.verifySettled, rebases: setup.publisher })
  await worker.drain()
  assert.equal((await setup.store.task(id)).state, "waiting-review")
})

test("failed rebase wakes main once, refuses impossible orders and keeps informational mail", async (t) => {
  const setup = await rebaseTask(t, { merge: "auto" })
  await setup.advance()
  const id = setup.task.id
  await writeFile(path.join(setup.review.directory, "unexpected.js"), "unrelated")
  await enqueueIntegration(setup.store, setup.coordinator, id)
  const worker = createIntegrationWorker(setup.store, { settled: setup.broker.verifySettled, rebases: setup.publisher })
  await worker.drain()
  const request = await setup.store.records("integration-queue").read(`${id}.json`)
  assert.equal(request.status, "moved")
  assert.equal(await enqueueIntegration(setup.store, setup.coordinator, id, { retry: request }), undefined)
  const task = await setup.store.task(id)
  const actor = await setup.store.actor(setup.coordinator)
  const coder = await setup.store.actor({ sessionID: task.sessionID, directory: task.worktree })
  const view = await readTeamView(setup.store, { sessionID: actor.sessionID })
  assert.equal(taskStateLabel(view.tasks[0]), "blocked")
  const before = await mailStatus(setup.store, coder)
  for (const intent of ["request", "question", "handoff"]) {
    await assert.rejects(sendMail(setup.store, actor, { to: intent === "request" ? task.agent : id, intent, urgent: true, body: "Please resubmit" }),
      /Message not sent.*frozen.*workflow_task_status/)
  }
  assert.deepEqual(await mailStatus(setup.store, coder), before)
  const saved = await sendMail(setup.store, actor, { to: id, intent: "update", urgent: true, body: "Main advanced" }, { wake: setup.broker.wake })
  assert.equal(saved.wake.queued, false)
  assert.equal((await mailStatus(setup.store, coder)).unread, before.unread + 1)
  const first = await notifyBlockedIntegration(setup.store, request)
  assert.ok(first.id)
  assert.equal((await notifyBlockedIntegration(setup.store, request)).id, first.id)
  const page = await readInbox(setup.store, actor)
  assert.equal(page.messages.filter((item) => item.body.includes("Merge stopped")).length, 1)
  assert.match(page.messages.find((item) => item.id === first.id).body, /competing explanations/)
  await enqueueIntegration(setup.store, setup.coordinator, id)
  assert.equal((await setup.store.task(id)).state, "ready")
})
