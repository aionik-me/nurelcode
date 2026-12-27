import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import path from "node:path"
import { once } from "node:events"
import { readFile, readdir, rm, writeFile } from "node:fs/promises"
import { setTimeout } from "node:timers/promises"
import { claimTool, integrate, openIntegration, recoverIntegration, releaseTool } from "../src/team-integrate.js"
import { createIntegrationWorker, enqueueIntegration } from "../src/team-integration-queue.js"
import { repository } from "./fixtures/team-repo.js"
import { readyTask } from "./fixtures/ready-task.js"
import { rebaseTask } from "./fixtures/rebase-task.js"
import { createTaskRebases } from "../src/team-rebase.js"
import { taskRebaseOperations } from "../src/team-rebase-record.js"
import { scriptedRepair } from "./fixtures/conflict-repair-task.js"
import { readTeamView, teamTaskLabel, teamTaskSummary } from "../src/team-view.js"

// The coder has finished and released its last turn (production asks the broker).
const settled = async () => {}

// Waits for check to hold. The ceiling only ends a wait that will never succeed: a worker in another
// process, under load, took over the 5 s once given it to start and reach its drain. A wait on a
// process ends as soon as that process does (ended: its exit), not at the ceiling.
async function until(check, ended) {
  const deadline = Date.now() + 60000
  const exit = { code: undefined }
  ended?.then((code) => { exit.code = code })
  while (!await check()) {
    if (exit.code !== undefined) throw new Error(`The integration worker exited (${exit.code}) before the handshake`)
    if (Date.now() >= deadline) throw new Error("Integration handshake timed out")
    await setTimeout(5)
  }
}

// A coordinator's task, reviewed and tested, whose candidate changes src/app.js.


test("only the owning coordinator can queue a ready task, once per candidate, into the branch it is on", async (t) => {
  const { repo, coordinator, task } = await readyTask(t)
  await assert.rejects(enqueueIntegration(repo.store, { sessionID: "ses_coder", directory: task.worktree }, task.id), /Unknown|actor|coordinator/)
  await repo.store.registerCoordinator({ sessionID: "ses_other", directory: repo.directory })
  await assert.rejects(enqueueIntegration(repo.store, { sessionID: "ses_other", directory: repo.directory }, task.id), /different coordinator/)
  const first = await enqueueIntegration(repo.store, coordinator, task.id)
  assert.deepEqual([first.status, first.target, first.candidate], ["queued", "main", task.candidate])
  assert.deepEqual(await enqueueIntegration(repo.store, coordinator, task.id), first, "a repeated request coalesces")
  repo.git(["checkout", "-q", "--detach"])
  await repo.store.records("integration-queue").write(`${task.id}.json`, { ...first, status: "moved" })
  await assert.rejects(enqueueIntegration(repo.store, coordinator, task.id), /detached HEAD/)
})

// symbolic-ref --short names the branch heads/main when a tag is also called main, and every merge into
// refs/heads/heads/main was refused as the wrong branch.
test("a tag named like the checked-out branch does not change the target", async (t) => {
  const { repo, coordinator, task, candidate } = await readyTask(t)
  repo.git(["tag", "main"])
  assert.equal((await enqueueIntegration(repo.store, coordinator, task.id)).target, "main")
  assert.equal((await createIntegrationWorker(repo.store, { settled }).drain()).at(-1)?.status, "merged")
  assert.equal(repo.git(["rev-parse", "refs/heads/main"]), candidate.commit)
})

test("the worker merges a queued ready task into its branch and ends the task merged", async (t) => {
  const { repo, coordinator, task, candidate } = await readyTask(t)
  await enqueueIntegration(repo.store, coordinator, task.id)
  const [result] = await createIntegrationWorker(repo.store, { settled }).drain()
  assert.equal(result.status, "merged", result.detail)
  assert.equal(repo.git(["rev-parse", "refs/heads/main"]), candidate.commit)
  assert.equal((await repo.store.task(task.id)).state, "merged")
  assert.deepEqual(await createIntegrationWorker(repo.store, { settled }).drain(), [], "nothing is left queued")
})

test("a refused attempt changes nothing, returns the task to ready and says why; a busy checkout is retried", async (t) => {
  const { repo, coordinator, task, base, candidate } = await readyTask(t)
  const worker = createIntegrationWorker(repo.store, { settled, drainMs: 100 })
  const claim = await claimTool(repo.store, { sessionID: "ses_coord", callID: "call_edit", tool: "edit" })
  await enqueueIntegration(repo.store, coordinator, task.id)
  const [busy] = await worker.drain()
  assert.deepEqual([busy.status, busy.outcome], ["queued", "busy"])
  assert.equal((await repo.store.task(task.id)).state, "ready")
  assert.equal(repo.git(["rev-parse", "refs/heads/main"]), base.commit)
  await releaseTool(repo.store, claim.token)
  const elsewhere = repo.commit(base.commit, { "src/other.js": "other\n" })
  repo.git(["update-ref", "refs/heads/main", elsewhere.commit])
  repo.git(["reset", "-q", "--hard", elsewhere.commit])
  const [moved] = await worker.drain()
  assert.deepEqual([moved.status, moved.outcome], ["moved", "moved"])
  const after = await repo.store.task(task.id)
  assert.deepEqual([after.state, after.candidate], ["ready", candidate])
  assert.match(after.lastError, /Integration moved/)
  assert.equal(repo.git(["rev-parse", "refs/heads/main"]), elsewhere.commit)
})

// An attempt that threw before it opened an integration settled as "nothing was changed", dropping why.
test("an attempt that stops before opening an integration says why, and is retried once that can help", async (t) => {
  const { repo, coordinator, task, candidate } = await readyTask(t)
  const claim = `${"d".repeat(32)}.json`
  await repo.store.records("integrations/claims").write(claim, { version: 1, token: "damaged" })
  await enqueueIntegration(repo.store, coordinator, task.id)
  const worker = createIntegrationWorker(repo.store, { settled })
  const [stopped] = await worker.drain()
  assert.equal(stopped.status, "queued", stopped.detail)
  assert.match(stopped.detail, /Damaged tool claim .*remove it, then integrate again/)
  assert.equal((await repo.store.task(task.id)).state, "ready")
  await rm(path.join(repo.store.directory, "integrations", "claims", claim))
  assert.equal((await worker.drain()).at(-1)?.status, "merged")
  assert.equal(repo.git(["rev-parse", "refs/heads/main"]), candidate.commit)
})

test("a request whose task left ready or changed candidate is stale and integrates nothing", async (t) => {
  const { repo, coordinator, task, base } = await readyTask(t)
  await enqueueIntegration(repo.store, coordinator, task.id)
  const current = await repo.store.task(task.id)
  await repo.store.transition(task.id, { revision: current.revision, state: "waiting-review" })
  const [stale] = await createIntegrationWorker(repo.store, { settled }).drain()
  assert.equal(stale.status, "stale")
  assert.equal(repo.git(["rev-parse", "refs/heads/main"]), base.commit)
})

// The task's claim and its request's were two writes: a failure between them left the task integrating
// under a queued request, which the next sweep marked stale, and nothing ever read stale again.
test("a task left integrating under a stale request with its candidate is requeued and merges", async (t) => {
  const { repo, coordinator, task, candidate } = await readyTask(t)
  await enqueueIntegration(repo.store, coordinator, task.id)
  const current = await repo.store.task(task.id)
  await repo.store.transition(task.id, { revision: current.revision, state: "integrating", phase: "integrating" })
  const worker = createIntegrationWorker(repo.store, { settled })
  const [stale] = await worker.drain()
  assert.equal(stale.status, "stale")
  const results = await worker.drain()
  assert.equal(results.at(-1).status, "merged", JSON.stringify(results))
  assert.equal(repo.git(["rev-parse", "refs/heads/main"]), candidate.commit)
  assert.equal((await repo.store.task(task.id)).state, "merged")
})

test("a stale request is left alone when its task moved on or holds another candidate", async (t) => {
  const { repo, coordinator, task, base } = await readyTask(t)
  const request = await enqueueIntegration(repo.store, coordinator, task.id)
  const current = await repo.store.task(task.id)
  await repo.store.transition(task.id, { revision: current.revision, state: "waiting-review" })
  await repo.store.records("integration-queue").write(`${task.id}.json`, { ...request, status: "stale" })
  assert.deepEqual(await createIntegrationWorker(repo.store, { settled }).drain(), [])
  assert.equal((await repo.store.records("integration-queue").read(`${task.id}.json`)).status, "stale")
  assert.equal((await repo.store.task(task.id)).state, "waiting-review")
  assert.equal(repo.git(["rev-parse", "refs/heads/main"]), base.commit)
})

test("a worker needs the coder's settlement check, and waits while the coder has not settled", async (t) => {
  const { repo, coordinator, task, base } = await readyTask(t)
  assert.throws(() => createIntegrationWorker(repo.store), /settlement check/)
  await enqueueIntegration(repo.store, coordinator, task.id)
  const [waiting] = await createIntegrationWorker(repo.store, { settled: async () => { throw new Error("coder still answering") } }).drain()
  assert.deepEqual([waiting.status, (await repo.store.task(task.id)).state], ["queued", "ready"])
  assert.match(waiting.detail, /coder still answering/)
  assert.equal(repo.git(["rev-parse", "refs/heads/main"]), base.commit)
  let calls = 0
  // Settled when claimed, but not any more at the mutation boundary after the drain.
  const [refused] = await createIntegrationWorker(repo.store, { settled: async () => { if (calls++) throw new Error("new coder turn") } }).drain()
  assert.deepEqual([refused.status, (await repo.store.task(task.id)).state], ["refused", "ready"])
  assert.equal(repo.git(["rev-parse", "refs/heads/main"]), base.commit)
})

test("an approved, tested task merges past its time limit; one still needing checks ends timed out, and main hears what to do", async (t) => {
  const { notifyTaskFailure } = await import("../src/team-reminders.js")
  const { readInbox } = await import("../src/team-mail.js")
  const ended = async (repo, coordinator, wait, task) => {
    const after = await repo.store.task(task.id)
    assert.deepEqual([after.state, after.phase], ["timed-out", "ended"], wait.name)
    assert.match(after.lastError, wait.reason)
    assert.match(after.lastError, /Task time limit reached: .* Next: start a new task with workflow_task_start continue_from: "task-[a-f0-9]{32}"/)
    await notifyTaskFailure(repo.store, after)
    const told = (await readInbox(repo.store, await repo.store.actor(coordinator))).messages.filter((message) => message.body.includes(after.lastError.slice(0, 200)))
    assert.equal(told.length, 1, "main hears it once")
    assert.match(told[0].body, /it has ended, so start a replacement with workflow_task_start continue_from/)
    return after
  }
  const waits = [
    { name: "a ready task", status: "queued" },
    { name: "a ready task whose target moved", status: "queued", moved: true, reason: /^main moved since its candidate was approved and tested: catching up needs a rebase with fresh checks, which its time limit no longer allows\. / },
    { name: "a carried approval with checks to run", status: "approval-testing", reason: /^Task time limit reached: / },
  ]
  for (const wait of waits) {
    const { repo, coordinator, task, base, candidate } = await readyTask(t, undefined, { timeoutMs: 1000 })
    const queued = await enqueueIntegration(repo.store, coordinator, task.id)
    if (wait.status !== "queued") await repo.store.records("integration-queue").write(`${task.id}.json`, { ...queued, status: wait.status, outcome: "moved" })
    const target = wait.moved ? repo.commit(base.commit, { "src/other.js": "other\n" }) : base
    if (wait.moved) {
      repo.git(["update-ref", "refs/heads/main", target.commit])
      repo.git(["reset", "-q", "--hard", target.commit])
    }
    await setTimeout(Math.max(0, task.deadlineAt - Date.now()) + 20)
    const worker = createIntegrationWorker(repo.store, { settled, rebases: createTaskRebases({ store: repo.store, broker: { verifySettled: settled } }) })
    const results = await worker.drain()
    if (!wait.reason) {
      assert.equal(results.at(-1)?.status, "merged", results.at(-1)?.detail)
      assert.equal(repo.git(["rev-parse", "refs/heads/main"]), candidate.commit, "it merged past its limit")
      assert.equal((await repo.store.task(task.id)).state, "merged")
      continue
    }
    const after = await ended(repo, coordinator, wait, task)
    assert.deepEqual([results.at(-1).status, results.at(-1).detail], ["stale", after.lastError], "its request settles with the same words")
    assert.equal(repo.git(["rev-parse", "refs/heads/main"]), target.commit, "nothing merged")
    assert.deepEqual(await worker.drain(), [], "nothing is left to retry")
  }
})

// The same through the real broker: past the limit the original coder's settlement and the task's
// carried approval no longer refuse it, so a ready task whose approval was carried before its limit
// passed merges after it.
test("a ready task with a carried approval merges past its time limit through the broker's settlement", { timeout: 240000 }, async (t) => {
  // Its approval is carried and checked well within the limit, which then passes while it waits.
  const setup = await rebaseTask(t, { reviewRounds: 1, rebaseReview: "changed", taskTimeoutMs: 60000 })
  const target = await setup.git(["symbolic-ref", "HEAD"])
  await setup.advance()
  await setup.run((await setup.prepare()).id)
  const ready = await setup.publisher.finishApproval(setup.coordinator, setup.task.id)
  assert.deepEqual([ready.state, Boolean(ready.approvalID)], ["ready", true], "its approval was carried and its fresh checks passed in time")
  await setTimeout(Math.max(0, ready.deadlineAt - Date.now()) + 20)
  assert.ok(await setup.broker.verifySettled(setup.coordinator, setup.task.id), "the coder's settlement is no limit's to refuse")
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  const results = await createIntegrationWorker(setup.store, { settled: (identity, taskID) => setup.broker.verifySettled(identity, taskID), rebases: setup.publisher }).drain()
  assert.equal(results.at(-1)?.status, "merged", results.at(-1)?.detail)
  assert.equal((await setup.store.task(setup.task.id)).state, "merged")
  assert.equal(await setup.git(["rev-parse", target]), ready.candidate.commit)
})

test("a cancel during the drain withdraws the merge; once the merge has started, a cancel is refused", async (t) => {
  const { repo, coordinator, task, base } = await readyTask(t)
  const claim = await claimTool(repo.store, { sessionID: coordinator.sessionID, callID: "call_hold", tool: "edit" })
  await enqueueIntegration(repo.store, coordinator, task.id)
  const draining = createIntegrationWorker(repo.store, { settled, drainMs: 5000 }).drain()
  try {
    await until(async () => (await openIntegration(repo.store))?.phase === "draining")
    const current = await repo.store.task(task.id)
    await repo.store.transition(task.id, { revision: current.revision, state: "cancelled", phase: "ended" })
    await releaseTool(repo.store, claim.token)
    const [withdrawn] = await draining
    assert.deepEqual([withdrawn.status, (await repo.store.task(task.id)).state], ["stale", "cancelled"])
    assert.equal(repo.git(["rev-parse", "refs/heads/main"]), base.commit, "the cancelled task never reached the target")
    assert.equal(await openIntegration(repo.store), undefined)
  } finally {
    // A failed readiness/assertion must settle this writer before repository teardown.
    try { await releaseTool(repo.store, claim.token) } finally { await draining }
  }

  const second = await readyTask(t)
  let attempted
  const claimed = await second.repo.store.transition(second.task.id, { revision: second.task.revision, state: "integrating", phase: "integrating" })
  const merged = await integrate(second.repo.store, { taskID: second.task.id, target: "main", base: second.base, candidate: second.candidate }, {
    afterPhase: async (phase) => {
      if (phase !== "intent") return
      attempted = await second.repo.store.transition(second.task.id, { revision: claimed.revision, state: "cancelled", phase: "ended" }).then(() => "cancelled", (error) => error.message)
    },
  })
  assert.match(attempted, /being merged into main; it ends only with that merge's outcome/)
  assert.equal(merged.outcome, "merged")
})

test("a failure after the checkout changed is settled by proven recovery, or left integrating and unknown, never ready", async (t) => {
  for (const tamper of [false, true]) {
    const { repo, coordinator, task, base, candidate } = await readyTask(t)
    let injected = false
    const store = { ...repo.store, records(folder) {
      const records = repo.store.records(folder)
      if (folder !== "integrations") return records
      return { ...records, async write(name, value) {
        if (!injected && name === "current.json" && value.intent?.phase === "tree-updated") {
          injected = true
          // Someone also edits the merged file, so the checkout matches neither side.
          if (tamper) await writeFile(`${repo.directory}/src/app.js`, "export const app = 4\n")
          throw new Error("Injected journal failure after read-tree")
        }
        return records.write(name, value)
      } }
    } }
    await enqueueIntegration(store, coordinator, task.id)
    const [result] = await createIntegrationWorker(store, { settled }).drain()
    assert.equal(injected, true)
    if (!tamper) {
      // The checkout holds exactly the candidate tree, so recovery finishes the ref.
      assert.deepEqual([result.status, (await repo.store.task(task.id)).state], ["merged", "merged"])
      assert.equal(repo.git(["rev-parse", "refs/heads/main"]), candidate.commit)
      continue
    }
    assert.equal(result.status, "unknown")
    assert.equal((await repo.store.task(task.id)).state, "integrating")
    assert.equal(repo.git(["rev-parse", "refs/heads/main"]), base.commit)
    assert.equal((await openIntegration(repo.store)).phase, "unknown", "the open intent keeps main-checkout tools closed until the user reconciles")
  }
})

// A merge held unknown waited for the user's reconcile, then for nothing: the sweep revisited only
// held private rebases, so the task stayed integrating and main kept hearing that nothing had merged.
test("a merge held unknown settles from the user's reconcile: merged where Git shows the candidate, retried where it shows the base", async (t) => {
  for (const restore of ["candidate", "base"]) {
    const { repo, coordinator, task, base, candidate } = await readyTask(t)
    let injected = false
    const store = { ...repo.store, records(folder) {
      const records = repo.store.records(folder)
      if (folder !== "integrations") return records
      return { ...records, async write(name, value) {
        if (!injected && name === "current.json" && value.intent?.phase === "tree-updated") {
          injected = true
          await writeFile(`${repo.directory}/src/app.js`, "export const app = 4\n")
          throw new Error("Injected journal failure after read-tree")
        }
        return records.write(name, value)
      } }
    } }
    await enqueueIntegration(store, coordinator, task.id)
    const [held] = await createIntegrationWorker(store, { settled }).drain()
    assert.equal(held.status, "unknown")
    // The user inspects the checkout, puts back one side, and reconciles.
    if (restore === "candidate") repo.git(["checkout", "--", "src/app.js"])
    if (restore === "base") repo.git(["reset", "-q", "--hard", base.commit])
    assert.equal((await recoverIntegration(repo.store, { explicit: true })).outcome, restore === "candidate" ? "merged" : "aborted")
    const worker = createIntegrationWorker(repo.store, { settled })
    const results = await worker.drain()
    if (restore === "candidate") {
      assert.equal(results.at(-1)?.status, "merged", JSON.stringify(results))
      assert.equal((await repo.store.task(task.id)).state, "merged")
      assert.equal(repo.git(["rev-parse", "refs/heads/main"]), candidate.commit)
      continue
    }
    assert.equal(results.at(-1)?.status, "aborted", JSON.stringify(results))
    assert.equal((await repo.store.task(task.id)).state, "ready")
    assert.equal((await enqueueIntegration(repo.store, coordinator, task.id)).status, "queued", "the approved work can be requested again")
    assert.equal((await worker.drain()).at(-1)?.status, "merged")
    assert.equal(repo.git(["rev-parse", "refs/heads/main"]), candidate.commit)
  }
})

// A stopped worker's merge whose recovery met the merge lock held for a moment was marked unknown at once.
test("a stopped worker's merge waits briefly for the merge lock before it is held unknown", async (t) => {
  const { repo, coordinator, task, candidate } = await readyTask(t)
  await enqueueIntegration(repo.store, coordinator, task.id)
  const queue = repo.store.records("integration-queue")
  const request = await queue.read(`${task.id}.json`)
  const current = await repo.store.task(task.id)
  await repo.store.transition(task.id, { revision: current.revision, state: "integrating", phase: "integrating" })
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
  await once(child, "close")
  await queue.write(`${task.id}.json`, { ...request, status: "running", owner: { pid: child.pid }, startedAt: Date.now() })
  // The stopped worker's intent changed the files; Git shows them at the candidate.
  const intent = { version: 1, id: `int-${"c".repeat(32)}`, taskID: task.id, target: "main", old: { commit: (await repo.store.task(task.id)).baseCommit, tree: (await repo.store.task(task.id)).baseTree },
    new: candidate, phase: "intent", detail: null, createdAt: Date.now(), deadlineAt: Date.now() + 60000 }
  await repo.store.records("integrations").write("current.json", { version: 1, intent })
  repo.git(["read-tree", "-m", "-u", intent.old.commit, candidate.commit])
  const { withLock } = await import("../src/lock.js")
  const held = Promise.withResolvers()
  const holding = withLock(path.join(repo.store.directory, "locks", "integration.lock"), async () => { held.resolve(); await setTimeout(300) })
  await held.promise
  const results = await createIntegrationWorker(repo.store, { settled }).drain()
  await holding
  assert.equal(results.at(-1)?.status, "merged", JSON.stringify(results))
  assert.equal((await repo.store.task(task.id)).state, "merged")
})

test("a killed worker's request is settled from its integration's recorded outcome", { timeout: 180000 }, async (t) => {
  const { repo, coordinator, task } = await readyTask(t)
  const claim = await claimTool(repo.store, { sessionID: coordinator.sessionID, callID: "call_hold_crash", tool: "edit" })
  await enqueueIntegration(repo.store, coordinator, task.id)
  const modules = ["team-store.js", "team-integration-queue.js"].map((name) => new URL(`../src/${name}`, import.meta.url).href)
  const script = `const { teamStore } = await import(${JSON.stringify(modules[0])}); const { createIntegrationWorker } = await import(${JSON.stringify(modules[1])}); await createIntegrationWorker(await teamStore(process.argv[1]), { settled: async () => {}, drainMs: 60000 }).drain()`
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, repo.directory], { stdio: ["ignore", "ignore", "inherit"] })
  // Observe errors immediately, and always reap only this fixture's child before cleanup.
  const exited = once(child, "close").then(() => undefined, (error) => error)
  try {
    await until(async () => (await openIntegration(repo.store))?.phase === "draining", once(child, "close").then(([code, signal]) => code ?? signal, () => "an error"))
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    const error = await exited
    await releaseTool(repo.store, claim.token)
    if (error) throw error
  }
  assert.equal((await repo.store.records("integration-queue").read(`${task.id}.json`)).status, "running")
  assert.equal((await recoverIntegration(repo.store)).outcome, "aborted")
  const [recovered] = await createIntegrationWorker(repo.store, { settled }).drain()
  assert.equal(recovered.outcome, "aborted")
  assert.equal((await repo.store.task(task.id)).state, "ready", "the task leaves integrating once its integration is known to have changed nothing")
  const [merged] = await createIntegrationWorker(repo.store, { settled }).drain().then(async () => {
    await enqueueIntegration(repo.store, coordinator, task.id)
    return createIntegrationWorker(repo.store, { settled }).drain()
  })
  assert.equal(merged.status, "merged")
})

test("a moved target hands the claimed task to the private rebase, which returns it to review", async (t) => {
  const { repo, coordinator, task, base } = await readyTask(t)
  const elsewhere = repo.commit(base.commit, { "src/other.js": "other\n" })
  repo.git(["update-ref", "refs/heads/main", elsewhere.commit])
  repo.git(["reset", "-q", "--hard", elsewhere.commit])
  const calls = []
  const rebases = {
    async prepare(identity, taskID) { calls.push(["prepare", identity.sessionID, taskID, (await repo.store.task(taskID)).state]); return { id: "op_1" } },
    async run(identity, id) {
      calls.push(["run", id])
      const current = await repo.store.task(task.id)
      return repo.store.transition(task.id, { revision: current.revision, state: "waiting-review", phase: "waiting-review" })
    },
  }
  await enqueueIntegration(repo.store, coordinator, task.id)
  const [rebased] = await createIntegrationWorker(repo.store, { settled, rebases }).drain()
  assert.deepEqual(calls, [["prepare", coordinator.sessionID, task.id, "integrating"], ["run", "op_1"]], "the rebase runs on the still-claimed task after the moved intent closed")
  assert.deepEqual([rebased.status, (await repo.store.task(task.id)).state], ["rebased", "waiting-review"])
  assert.equal(await openIntegration(repo.store), undefined)
  assert.equal(repo.git(["rev-parse", "refs/heads/main"]), elsewhere.commit)
})

test("an approved attempt at a one-rejection limit can rebase and request a fresh review without renewing bounds", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t, { reviewRounds: 1 })
  await setup.advance()
  const before = await setup.store.task(setup.task.id)
  const main = await setup.git(["rev-parse", "HEAD"])
  const request = await enqueueIntegration(setup.store, setup.coordinator, before.id)
  const options = { settled: setup.broker.verifySettled, rebases: setup.publisher, drainMs: 0 }
  const [rebased] = await createIntegrationWorker(setup.store, options).drain()
  assert.deepEqual([rebased.status, rebased.outcome], ["rebased", "moved"])
  assert.match(rebased.detail, /fresh review/)
  assert.equal(rebased.requestedAt, request.requestedAt)
  const after = await setup.store.task(before.id)
  assert.equal(after.state, "waiting-review")
  assert.equal(after.lastError, null)
  for (const key of ["snapshotDigest", "snapshot", "deadlineAt", "counters", "writeEpoch", "sessionID"])
    assert.deepEqual(after[key], before[key], key)
  assert.equal(await setup.git(["rev-parse", "HEAD"]), main)
  assert.notEqual(after.candidate.commit, before.candidate.commit)
  assert.equal(after.reviewID, null)
  assert.equal((await taskRebaseOperations(setup.store, before.id))[0].phase, "done")
  assert.equal((await setup.store.records("reviews").list()).length, 1)
  await assert.rejects(enqueueIntegration(setup.store, setup.coordinator, before.id), /only a reviewed/)
  assert.deepEqual(await createIntegrationWorker(setup.store, options).drain(), [], "a forced fresh review still must be requested explicitly")
  const view = await readTeamView(setup.store, { sessionID: setup.coordinator.sessionID })
  assert.equal(view.tasks[0].integration.status, "rebased")
  assert.match(teamTaskLabel(view.tasks[0]), / · waiting-review/)
  assert.match(teamTaskSummary(view.tasks[0]), / · waiting-review/)
})

test("a legacy moved attempt-budget request is requeued without another integration attempt", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t, { reviewRounds: 1 })
  await setup.advance()
  const before = await setup.store.task(setup.task.id)
  const request = await enqueueIntegration(setup.store, setup.coordinator, before.id)
  await setup.store.records("integration-queue").write(`${before.id}.json`, { ...request, status: "moved", outcome: "moved", detail: "Rebase requires ready approval and room for a fresh review" })
  const [queued] = await createIntegrationWorker(setup.store, { settled: async () => { assert.fail("must not attempt another merge") }, rebases: setup.publisher }).drain()
  assert.equal(queued.status, "queued")
  assert.equal((await setup.store.task(before.id)).lastError, null)
  assert.deepEqual((await setup.store.task(before.id)).counters, before.counters)
  assert.deepEqual(await taskRebaseOperations(setup.store, before.id), [])
})

test("legacy blocked publication recovers its still-integrating task under content accounting without replay", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t, { reviewRounds: 1 })
  await setup.advance()
  const before = await setup.store.task(setup.task.id)
  const request = await enqueueIntegration(setup.store, setup.coordinator, before.id)
  await setup.store.transition(before.id, { revision: before.revision, state: "integrating", phase: "integrating" })
  await setup.store.records("integration-queue").write(`${before.id}.json`, { ...request,
    status: "blocked", outcome: "moved", reason: "review-rounds-exhausted", detail: "Legacy frozen review rounds exhausted" })
  assert.equal((await setup.store.task(before.id)).state, "integrating")
  const recovered = await createIntegrationWorker(setup.store, { settled: async () => { assert.fail("must not replay integration") }, rebases: setup.publisher }).drain()
  assert.equal(recovered[0].status, "queued")
  const after = await setup.store.task(before.id)
  assert.equal(after.state, "ready")
  assert.equal(after.lastError, null)
  assert.deepEqual(after.candidate, before.candidate)
  assert.deepEqual(after.counters, before.counters)
  assert.equal(after.deadlineAt, before.deadlineAt)
})

test("a rebase conflict goes back to the same coder, then the resolved candidate gets a fresh review from the prior reviewer", async (t) => {
  const setup = await rebaseTask(t)
  await setup.advance({ conflict: true })
  const reviews = []
  const worker = createIntegrationWorker(setup.store, { settled: setup.broker.verifySettled, rebases: setup.publisher,
    conflicts: { start: setup.broker.startConflict, settled: setup.broker.verifyConflictSettled },
    review: async (identity, input) => { reviews.push([identity.sessionID, input]); return { reviewID: "review-fresh" } }, drainMs: 0 })
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  assert.equal((await worker.drain())[0].status, "rebase-conflict", "the moved target conflicted in the private rebase")
  const calls = scriptedRepair(setup)
  const [repairing] = await worker.drain()
  assert.deepEqual([repairing.status, (await setup.store.task(setup.task.id)).state], ["repairing", "fixing"])
  assert.ok(!(await setup.broker.wait(setup.task.id))?.error)
  assert.equal(calls.length, 1, "the original coder session received the repair")
  const [rebased] = await worker.drain()
  assert.equal(rebased.status, "rebased", rebased.detail)
  assert.match(rebased.detail, /fresh review review-fresh by /)
  assert.deepEqual(reviews, [[setup.coordinator.sessionID, { taskID: setup.task.id, reviewer: setup.review.reviewer.agent }]])
  const task = await setup.store.task(setup.task.id)
  assert.equal(task.state, "waiting-review")
  assert.notDeepEqual(task.candidate, setup.task.candidate, "the resolved candidate is new work")
  assert.deepEqual(await worker.drain(), [], "a settled request is not touched again")
})

test("a root reload between durable repair admission and intent acknowledgment keeps the healthy repair monitored", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t)
  await setup.advance({ conflict: true })
  const reviews = []
  const options = { settled: setup.broker.verifySettled, rebases: setup.publisher,
    conflicts: { start: setup.broker.startConflict, settled: setup.broker.verifyConflictSettled },
    review: async (identity, input) => { reviews.push(input); return { reviewID: "fresh-review" } }, drainMs: 0 }
  const worker = createIntegrationWorker(setup.store, options)
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  assert.equal((await worker.drain())[0].status, "rebase-conflict")
  const calls = scriptedRepair(setup)
  const before = await setup.store.task(setup.task.id)
  const release = Promise.withResolvers()
  const original = setup.broker.runner.admit
  let admitted = false
  setup.broker.runner.admit = async (...args) => {
    const result = await original(...args)
    if (result.payload.kind === "conflict") { admitted = true; await release.promise }
    return result
  }
  try {
    assert.equal((await worker.drain())[0].status, "repairing")
    await until(() => admitted)
    const reloaded = createIntegrationWorker(setup.store, options)
    const pending = (await reloaded.drain())[0]
    assert.equal(pending.status, "repairing", "a pending admission is not an unknown execution or a reason to abandon monitoring")
    assert.equal(calls.length, 0, "the original input is not replayed before acknowledgment")
    assert.equal(reviews.length, 0, "an unfinished repair cannot request review")
    release.resolve()
    assert.equal((await setup.broker.wait(setup.task.id))?.error, undefined)
    const rebased = (await reloaded.drain())[0]
    assert.equal(rebased.status, "rebased", rebased.detail)
    assert.equal(calls.length, 1)
    assert.deepEqual(reviews, [{ taskID: setup.task.id, reviewer: setup.review.reviewer.agent }])
    const after = await setup.store.task(setup.task.id)
    assert.equal(after.deadlineAt, before.deadlineAt)
    assert.equal(after.snapshotDigest, before.snapshotDigest)
    assert.equal(after.state, "waiting-review")
  } finally {
    release.resolve()
    setup.broker.runner.admit = original
    await setup.broker.wait(setup.task.id)
  }
})

test("a request whose recovery throws keeps its status and error without stopping the sweep", async (t) => {
  // An already-applied change: the private rebase finds nothing to merge and supersedes.
  let running
  const setup = await rebaseTask(t, { afterPhase: async (phase) => {
    if (phase !== "superseding") return
    running = await setup.store.records("integration-queue").read(`${setup.task.id}.json`)
    throw new Error("stop at superseding")
  } })
  await writeFile(path.join(setup.workspace, "src/api/app.js"), await readFile(path.join(setup.task.worktree, "src/api/app.js")))
  await setup.git(["add", "src/api/app.js"])
  await setup.git(["commit", "-qm", "already applied"])
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  await createIntegrationWorker(setup.store, { settled: setup.broker.verifySettled, rebases: setup.publisher }).drain()
  // The worker that started it is gone, and its journal no longer proves an empty result.
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
  await once(child, "close")
  await setup.store.records("integration-queue").write(`${setup.task.id}.json`, { ...running, owner: { ...running.owner, pid: child.pid } })
  const [journal] = await taskRebaseOperations(setup.store, setup.task.id)
  await setup.store.records("rebase-operations").write(`${journal.id}.json`, { ...journal, writerAfter: { ...journal.writerAfter, tree: setup.task.baseTree } })
  const [result] = await createIntegrationWorker(setup.store, { settled: setup.broker.verifySettled, rebases: createTaskRebases({ store: setup.store, broker: setup.broker }) }).drain()
  assert.equal(result.status, "running", "an unproven recovery never invents an outcome")
  assert.match(result.detail, /^Stopped and will retry: .*exact target tree/)
})

test("a rebased candidate whose publication stopped after the task moved is finished and reviewed by its prior reviewer", async (t) => {
  // One loss right after the task moved to waiting-review, before the journal says done.
  let injected = false
  const setup = await rebaseTask(t, { wrap: (store) => ({ ...store, withStoreLock: (work) => store.withStoreLock((tx) => work({ ...tx, transition: async (id, change) => {
    const result = await tx.transition(id, change)
    if (change.state === "waiting-review" && !injected) { injected = true; throw new Error("Loss after candidate metadata publication") }
    return result
  } })) }) })
  await setup.advance()
  const reviews = []
  const worker = createIntegrationWorker(setup.store, { settled: setup.broker.verifySettled, rebases: setup.publisher,
    review: async (identity, input) => { reviews.push(input); return { reviewID: (await setup.admissions.request(identity, input)).id } } })
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  const [first] = await worker.drain()
  assert.ok(injected)
  const [operation] = await taskRebaseOperations(setup.store, setup.task.id)
  assert.equal((await setup.store.task(setup.task.id)).state, "waiting-review")
  const [second] = await worker.drain()
  const finished = (await taskRebaseOperations(setup.store, setup.task.id)).find((item) => item.id === operation.id)
  assert.equal(finished.phase, "done", `first sweep ${first.status}: ${first.detail}`)
  assert.equal((second ?? first).status, "rebased")
  assert.deepEqual(reviews, [{ taskID: setup.task.id, reviewer: setup.review.reviewer.agent }])
  assert.ok((await setup.store.task(setup.task.id)).reviewID, "the fresh review started")
})

test("replaying settled merges acquires no new store write locks", async (t) => {
  const { repo, coordinator, task } = await readyTask(t)
  await enqueueIntegration(repo.store, coordinator, task.id)
  const worker = createIntegrationWorker(repo.store, { settled })
  assert.equal((await worker.drain()).at(-1)?.status, "merged")
  const generations = () => readdir(path.join(repo.store.directory, "locks")).then((names) => names.filter((name) => name.startsWith("store.lock.")).sort())
  const before = await generations()
  assert.ok(before.length)
  for (let round = 0; round < 3; round++) await worker.drain()
  assert.deepEqual(await generations(), before)
})
