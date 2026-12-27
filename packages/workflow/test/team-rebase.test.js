import { test } from "node:test"
import assert from "node:assert/strict"
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { alive } from "../src/lock.js"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"
import { tmpdir } from "node:os"
import path from "node:path"
import { makeGateEnvironment, makeGateRefreshClaim } from "../src/team-gate-environment.js"
import { createTaskRebases } from "../src/team-rebase.js"
import { readReview } from "../src/team-review-record.js"
import { effectiveTaskBase } from "../src/team-base.js"
import { runGit } from "../src/team-worktree.js"
import { rebaseTask } from "./fixtures/rebase-task.js"
import { resumableRebase } from "../src/team-rebase-record.js"
import { teamStore } from "../src/team-store.js"
import { integrate } from "../src/team-integrate.js"
import { removeLast } from "./fixtures/remove-last.js"

const execute = promisify(execFile)

async function priorProcess(t, live = false) {
  const child = spawn(process.execPath, ["-e", live ? "setTimeout(() => {}, 30000)" : ""], { stdio: "ignore" })
  const closed = once(child, "close")
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await closed })
  await once(child, "spawn")
  if (!live) await closed
  assert.equal(alive(child.pid), live)
  return { child, closed, pid: child.pid }
}

async function historicalOwners(setup, pid) {
  for (const [kind, id] of [["runners", setup.task.id], ["review-runners", setup.review.id]]) {
    const record = await setup.store.records(kind).read(`${id}.json`)
    await setup.store.records(kind).write(`${id}.json`, { ...record, pid })
  }
}

test("dead completed coder and reviewer rebase read-only with fresh native proof and unchanged allowances", async (t) => {
  const setup = await rebaseTask(t)
  const prior = await priorProcess(t)
  await historicalOwners(setup, prior.pid)
  await setup.advance()
  const before = await setup.store.task(setup.task.id)
  const owner = await setup.store.records("runners").read(`${setup.task.id}.json`)
  const reviewer = await setup.store.records("review-runners").read(`${setup.review.id}.json`)
  const reads = []
  const messages = setup.client.session.messages
  setup.client.session.messages = async (args) => { reads.push(args.path.id); return messages(args) }
  const operation = await setup.prepare()
  const done = await setup.run(operation.id)
  assert.equal(done.phase, "done")
  assert.equal((await setup.store.task(before.id)).state, "waiting-review")
  assert.deepEqual(await setup.store.records("runners").read(`${setup.task.id}.json`), owner)
  assert.deepEqual(await setup.store.records("review-runners").read(`${setup.review.id}.json`), reviewer)
  const after = await setup.store.task(before.id)
  for (const key of ["counters", "snapshot", "snapshotDigest", "deadlineAt", "sessionID", "writeEpoch"]) assert.deepEqual(after[key], before[key])
  assert.equal(reads.filter((id) => id === "ses_review").length, 2, "reviewer is freshly observed both before reservation and Git")
})

test("another live reviewer cannot be treated as historical completion", async (t) => {
  const setup = await rebaseTask(t)
  const prior = await priorProcess(t, true)
  const reviewer = await setup.store.records("review-runners").read(`${setup.review.id}.json`)
  await setup.store.records("review-runners").write(`${setup.review.id}.json`, { ...reviewer, pid: prior.pid })
  await setup.advance()
  let calls = 0
  setup.client.session.status = async () => { calls++; return { data: {} } }
  await assert.rejects(setup.prepare(), /reviewer has not settled/i)
  assert.equal(calls, 0)
  assert.equal((await setup.store.records("rebase-operations").list()).length, 0)
  prior.child.kill()
  await prior.closed
  assert.equal((await setup.run((await setup.prepare()).id)).phase, "done")
})

test("historical reviewer must have its exact idle final without pending tools", async (t) => {
  const setup = await rebaseTask(t)
  await historicalOwners(setup, (await priorProcess(t)).pid)
  await setup.advance()
  const messages = setup.client.session.messages
  for (const failure of ["busy", "null-status", "foreign-final", "pending-tool"]) {
    setup.client.session.status = async () => ({ data: failure === "busy" ? { ses_review: { type: "busy" } } : failure === "null-status" ? { ses_review: null } : {} })
    setup.client.session.messages = async (args) => {
      const response = await messages(args)
      if (args.path.id === "ses_review") {
        if (failure === "foreign-final") response.data[0].info.id = "msg_other_final"
        if (failure === "pending-tool") response.data[0].parts.push({ type: "tool", state: { status: "running" } })
      }
      return response
    }
    await assert.rejects(setup.prepare(), /reviewer engine is not idle/i)
    assert.equal((await setup.store.records("rebase-operations").list()).length, 0)
  }
})

test("historical reviewer owner changing during SDK observation refuses the reservation", async (t) => {
  const setup = await rebaseTask(t)
  await historicalOwners(setup, (await priorProcess(t)).pid)
  await setup.advance()
  setup.client.session.status = async () => {
    const owner = await setup.store.records("review-runners").read(`${setup.review.id}.json`)
    await setup.store.records("review-runners").write(`${setup.review.id}.json`, { ...owner, nativeStop: { status: "unconfirmed", detail: "New stop became uncertain", at: Date.now() } })
    return { data: {} }
  }
  await assert.rejects(setup.prepare(), /settlement changed/i)
  assert.equal((await setup.store.records("rebase-operations").list()).length, 0)
})


test("a merge driver configuration name containing equals is refused before private Git can execute it", async (t) => {
  const setup = await rebaseTask(t)
  await setup.advance({ conflict: true })
  const sentinel = path.join(setup.workspace, "merge-driver-executed")
  await writeFile(path.join(setup.workspace, ".git/info/attributes"), "src/api/app.js merge=a=b\n")
  await setup.git(["config", "merge.a=b.driver", `touch '${sentinel.replaceAll("'", "'\\''")}'; true`])
  const operation = await setup.prepare()
  const outcome = await setup.run(operation.id).catch((error) => error)
  await assert.rejects(stat(sentinel), { code: "ENOENT" })
  assert.match(outcome.message, /^Automatic rebase cannot turn off Git configuration merge\.a=b\.driver: /)
  assert.equal((await setup.publisher.inspect(operation.id)).phase, "prepared")
  assert.equal((await setup.store.records("rebases").list()).length, 0)
})


test("root publisher freezes one operation, advances the validated base and demands fresh review", async (t) => {
  const setup = await rebaseTask(t)
  await setup.advance()
  const before = await setup.store.task(setup.task.id)
  const operation = await setup.prepare()
  assert.equal((await setup.prepare()).id, operation.id)
  assert.equal((await setup.store.task(before.id)).state, "integrating")
  const done = await setup.run(operation.id)
  assert.equal(done.phase, "done")
  const task = await setup.store.task(before.id)
  assert.equal(task.state, "waiting-review")
  assert.equal(task.reviewID, null)
  for (const field of ["baseCommit", "baseTree", "snapshotDigest", "snapshot", "sessionID", "deadlineAt", "writeEpoch", "counters"]) assert.deepEqual(task[field], before[field])
  const base = await effectiveTaskBase(setup.workspace, task)
  assert.equal(base.receiptID, done.receiptID)
  assert.equal(await setup.git(["rev-list", "--parents", "-n", "1", task.candidate.commit]), `${task.candidate.commit} ${base.commit}`)
  assert.equal(await setup.git(["show", `refs/nurel/rebases/${operation.id}/writer-before:src/api/app.js`]), "candidate")
  assert.equal(await setup.git(["show", `refs/nurel/rebases/${operation.id}/writer-after:parallel.txt`]), "Other coder's main change")
  assert.equal(await setup.git(["show", "HEAD:src/api/app.js"]), "base")
  await assert.rejects(readReview(setup.store, setup.review.id), /base changed/i)
  assert.equal((await readReview(setup.store, setup.review.id, { active: false })).review.id, setup.review.id)
})

test("a tag named like the checked-out branch does not change the rebase target", async (t) => {
  const setup = await rebaseTask(t)
  await setup.advance()
  const branch = (await setup.git(["symbolic-ref", "HEAD"])).replace(/^refs\/heads\//, "")
  await setup.git(["tag", branch])
  assert.equal((await setup.prepare()).core.target.branch, branch)
})

test("ready metadata cannot rebase an unfinished native coder or a rejected review", async (t) => {
  for (const options of [{ complete: false }, { approved: false }]) {
    const setup = await rebaseTask(t, options)
    await setup.advance()
    const head = (await runGit(setup.task.worktree, ["rev-parse", "HEAD"])).toString()
    await assert.rejects(setup.prepare(), /not settled|approved native review/i)
    assert.equal((await setup.store.records("rebase-operations").list()).length, 0)
    assert.equal((await runGit(setup.task.worktree, ["rev-parse", "HEAD"])).toString(), head)
  }
})

test("damaged exact-candidate test evidence refuses before rebase admission", async (t) => {
  const setup = await rebaseTask(t)
  await setup.advance()
  await setup.store.records(`review-checks/${setup.review.id}`).write("test.json", { ...setup.check, verifiedAfter: false })
  await assert.rejects(setup.prepare(), /verified exact-candidate checks|damaged exact-candidate command evidence/i)
  assert.equal((await setup.store.records("rebase-operations").list()).length, 0)
})

test("unfinished rebase reserves coder input until the private Git operation is done", async (t) => {
  const setup = await rebaseTask(t)
  await setup.advance()
  const operation = await setup.prepare()
  const held = await setup.broker.runner.acquire(setup.task.id)
  await assert.rejects(setup.broker.runner.admit(held.ticket, { kind: "finalize", text: "Another input", system: "Original system" }), /reserved.*unfinished rebase/i)
  await setup.broker.runner.release(held.ticket)
  assert.equal((await setup.run(operation.id)).phase, "done")
})

test("a new native admission after SDK settlement cannot publish a stale rebase reservation", async (t) => {
  const setup = await rebaseTask(t)
  await setup.advance()
  let ticket
  t.after(() => ticket && setup.broker.runner.release(ticket, { interrupted: true }).catch(() => {}))
  const publisher = createTaskRebases({ store: setup.store, broker: { async verifySettled(identity, taskID) {
    const observation = await setup.broker.verifySettled(identity, taskID)
    ticket = (await setup.broker.runner.acquire(taskID)).ticket
    await setup.broker.runner.admit(ticket, { kind: "finalize", text: "A new native input raced the publisher", system: "Original system" })
    return observation
  } } })
  await assert.rejects(publisher.prepare(setup.coordinator, setup.task.id), /native source changed/i)
  assert.equal((await setup.store.task(setup.task.id)).state, "ready")
  assert.equal((await setup.store.records("rebase-operations").list()).length, 0)
})

test("an actual open main integration refuses private rebase admission", async (t) => {
  const setup = await rebaseTask(t)
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const merging = integrate(setup.store, { taskID: setup.task.id, target: await setup.git(["symbolic-ref", "--short", "HEAD"]),
    base: { commit: setup.task.baseCommit, tree: setup.task.baseTree }, candidate: setup.task.candidate }, { afterPhase: async (phase) => {
      if (phase === "draining") { entered.resolve(); await release.promise }
    } })
  await entered.promise
  try {
    await setup.advance()
    await assert.rejects(setup.prepare(), /open main integration/i)
    assert.equal((await setup.store.records("rebase-operations").list()).length, 0)
  } finally { release.resolve(); await merging }
})

test("cancellation and target force movement before private Git retain the original writer", async (t) => {
  for (const action of ["cancel", "force"]) {
    const setup = await rebaseTask(t)
    await setup.advance()
    const operation = await setup.prepare()
    if (action === "cancel") await setup.state("cancelled")
    if (action === "force") await setup.git(["reset", "--hard", setup.task.baseCommit])
    await assert.rejects(setup.run(operation.id), /state.*changed|ancestry/i)
    assert.equal((await runGit(setup.task.worktree, ["rev-parse", "HEAD"])).toString().trim(), operation.core.writerBefore.commit)
    assert.equal((await setup.store.records("rebases").list()).length, 0)
  }
})

for (const boundary of ["prepared", "git-verified", "base-published", "candidate-published"]) test(`rebase adopts its durable ${boundary} journal after an interrupted publication`, async (t) => {
  let fail = true
  const setup = await rebaseTask(t, { afterPhase: (phase) => {
    if (fail && phase === boundary) { fail = false; throw new Error(`Crash at ${boundary}`) }
  } })
  await setup.advance()
  let operation
  if (boundary === "prepared") {
    await assert.rejects(setup.prepare(), /Crash at/)
    operation = await setup.publisher.inspect((await setup.store.records("rebase-operations").list())[0].slice(0, -5))
  }
  if (boundary !== "prepared") {
    operation = await setup.prepare()
    await assert.rejects(setup.run(operation.id), /Crash at/)
  }
  if (boundary === "base-published" || boundary === "candidate-published") await assert.rejects(readReview(setup.store, setup.review.id), /base changed/i)
  const done = await setup.run(operation.id)
  assert.equal(done.phase, "done")
  assert.equal((await setup.store.records("rebases").list()).length, 1)
  assert.equal((await setup.store.records("rebase-operations").list()).length, 1)
  assert.equal((await setup.store.task(setup.task.id)).state, "waiting-review")
})

test("receipt publication before its journal phase is recovered without restoring old approval", async (t) => {
  let fail = true
  const setup = await rebaseTask(t, { wrap: (store) => ({ ...store, records(folder) {
    const records = store.records(folder)
    if (folder !== "rebases") return records
    return { ...records, async publish(name, value) {
      await records.publish(name, value)
      if (fail) { fail = false; throw new Error("Crash after immutable receipt write") }
    } }
  } }) })
  await setup.advance()
  const operation = await setup.prepare()
  await assert.rejects(setup.run(operation.id), /Crash after immutable/)
  assert.equal((await setup.publisher.inspect(operation.id)).phase, "git-verified")
  await assert.rejects(readReview(setup.store, setup.review.id), /base changed/i)
  assert.equal((await setup.run(operation.id)).phase, "done")
})

test("metadata publication before its done journal phase is adopted exactly once", async (t) => {
  let fail = true
  const setup = await rebaseTask(t, { wrap: (store) => ({ ...store, withStoreLock: (action) => store.withStoreLock((tx) => action({ ...tx, async transition(id, change) {
    const task = await tx.transition(id, change)
    if (fail && change.state === "waiting-review") { fail = false; throw new Error("Crash after candidate metadata write") }
    return task
  } })) }) })
  await setup.advance()
  const operation = await setup.prepare()
  await assert.rejects(setup.run(operation.id), /Crash after candidate metadata/)
  const before = await setup.store.task(setup.task.id)
  assert.equal(before.state, "waiting-review")
  assert.equal((await setup.run(operation.id)).phase, "done")
  assert.deepEqual(await setup.store.task(setup.task.id), before)
})

test("recovery preserves a newer review and repair epoch after candidate metadata was published", async (t) => {
  let fail = true
  const setup = await rebaseTask(t, { wrap: (store) => ({ ...store, withStoreLock: (action) => store.withStoreLock((tx) => action({ ...tx, async transition(id, change) {
    const task = await tx.transition(id, change)
    if (fail && change.state === "waiting-review") { fail = false; throw new Error("Crash after candidate metadata") }
    return task
  } })) }) })
  await setup.advance()
  const operation = await setup.prepare()
  await assert.rejects(setup.run(operation.id), /Crash after candidate/)
  const review = await setup.admissions.request(setup.coordinator, { taskID: setup.task.id, reviewer: "code-review" })
  assert.equal(review.baseReceiptID, `${setup.task.id}-1`)
  await setup.state("fixing")
  await writeFile(path.join(setup.task.worktree, "src/api/app.js"), "Newer repair in progress\n")
  const before = await setup.store.task(setup.task.id)
  assert.equal((await setup.run(operation.id)).phase, "done")
  assert.deepEqual(await setup.store.task(setup.task.id), before)
  assert.equal((await readFile(path.join(setup.task.worktree, "src/api/app.js"), "utf8")), "Newer repair in progress\n")
})

test("an in-flight Git crash stays unknown and is never automatically replayed", async (t) => {
  const setup = await rebaseTask(t, { afterPhase: (phase) => { if (phase === "rebasing") throw new Error("Process lost during Git") } })
  await setup.advance()
  const operation = await setup.prepare()
  await assert.rejects(setup.run(operation.id), /Process lost/)
  assert.equal((await setup.run(operation.id)).phase, "unknown")
  assert.equal((await runGit(setup.task.worktree, ["rev-parse", "HEAD"])).toString().trim(), operation.core.writerBefore.commit)
  assert.equal((await setup.store.records("rebases").list()).length, 0)
})

// a sample project: the coder's leftover headless browser wrote its profile into the checkout while the rebase
// ran. Git finished, the check after it refused the checkout, and the journal stayed at rebasing: held
// as stopped inside Git, so main cancelled the approved task and started its work again.
test("a rebase whose Git finished records that first, so a checkout written meanwhile holds a step that resumes", async (t) => {
  const stray = () => path.join(setup.task.worktree, ".look-scratch", "Local State")
  const setup = await rebaseTask(t, { afterPhase: async (phase) => {
    if (phase !== "rebasing") return
    await mkdir(path.dirname(stray()), { recursive: true })
    await writeFile(stray(), "a leftover process writes here\n")
  } })
  await setup.advance()
  const operation = await setup.prepare()
  await assert.rejects(setup.run(operation.id), /not clean on its registered branch: 1 path changed or untracked .*\.look-scratch\/Local State/)
  const held = await setup.publisher.inspect(operation.id)
  assert.equal(held.phase, "git-verified", "Git's finished rebase is the journal's")
  assert.ok(resumableRebase(held), "the integration queue resumes it by itself")
  assert.equal(held.writerAfter.commit, (await runGit(setup.task.worktree, ["rev-parse", `refs/heads/${setup.task.branch}`])).toString().trim())
  await assert.rejects(setup.run(operation.id), /not clean on its registered branch/, "still held while the file is there")
  await rm(path.dirname(stray()), { recursive: true })
  const done = await setup.run(operation.id)
  assert.equal(done.phase, "done")
  assert.equal((await setup.store.task(setup.task.id)).state, "waiting-review")
  assert.equal(await setup.git(["rev-parse", `refs/nurel/rebases/${operation.id}/writer-after`]), held.writerAfter.commit)
})

test("actual Git conflicts publish separate literal evidence and never advance effective base", async (t) => {
  const setup = await rebaseTask(t)
  await setup.advance({ conflict: true })
  const operation = await setup.prepare()
  const conflicted = await setup.run(operation.id)
  assert.equal(conflicted.phase, "conflict")
  const receipt = await setup.store.records("rebase-conflicts").read(`${operation.id}.json`)
  assert.deepEqual(receipt.paths, ["src/api/app.js"])
  assert.equal(receipt.gitState.onto, operation.core.target.commit)
  assert.equal(receipt.gitState["orig-head"], operation.core.writerBefore.commit)
  assert.equal((await effectiveTaskBase(setup.workspace, await setup.store.task(setup.task.id))).receiptID, null)
  assert.deepEqual(await setup.run(operation.id), conflicted)
  assert.equal((await setup.store.records("rebases").list()).length, 0)
})

test("broker Git disables project hooks and external merge drivers without refusing inactive global filters", async (t) => {
  const setup = await rebaseTask(t)
  await setup.advance()
  const folder = path.join(setup.workspace, ".nurel/fixture-hooks")
  await mkdir(folder)
  const hook = path.join(folder, "pre-rebase")
  await writeFile(hook, "#!/bin/sh\nexit 73\n")
  await chmod(hook, 0o755)
  await setup.git(["config", "core.hooksPath", folder])
  assert.equal((await setup.run((await setup.prepare()).id)).phase, "done")
  const other = await rebaseTask(t)
  await other.advance({ conflict: true })
  await writeFile(path.join(other.workspace, ".gitattributes"), "src/api/app.js merge=fixture\n")
  await other.git(["add", ".gitattributes"])
  await other.git(["commit", "-qm", "configure fixture driver"])
  const sentinel = path.join(other.workspace, "driver-executed")
  await other.git(["config", "merge.fixture.driver", `touch ${sentinel}`])
  assert.equal((await other.run((await other.prepare()).id)).phase, "conflict")
  await assert.rejects(stat(sentinel), { code: "ENOENT" })
})

// Git runs an external filter (Git LFS configures one) for a file it covers whenever it reads or
// writes it, even in status or write-tree when they rewrite the index. The refusal names the filter,
// a file and the user's way on, and no filter runs before it.
test("an active external filter refuses by name before preflight can execute its project command", async (t) => {
  const setup = await rebaseTask(t, { candidateFiles: { "extra.js": "extra\n" } })
  await setup.advance()
  const sentinel = path.join(setup.workspace, "filter-executed")
  await writeFile(path.join(setup.workspace, ".git/info/attributes"), "src/api/*.js filter=fixture\n")
  await setup.git(["config", "filter.fixture.clean", `touch ${sentinel}; cat`])
  await assert.rejects(setup.prepare(), { code: "NUREL_EXTERNAL_FILTER", message: `Automatic rebase runs no project Git filter, but src/api/app.js is under filter "fixture", like 1 other tracked file, which Git runs whenever it reads or writes such a file (Git LFS is such a filter), so the rebase stopped before anything ran. The user can merge branch ${setup.task.branch} by hand, where their Git applies the filter.` })
  await assert.rejects(stat(sentinel), { code: "ENOENT" })
  assert.equal((await setup.store.records("rebase-operations").list()).length, 0)
})

// Git's -c cannot name a configuration key holding "=", so such a filter or merge driver could not be
// turned off: the rebase names it and stops before its Git runs.
test("a filter configuration the rebase cannot turn off is refused by name before Git runs", async (t) => {
  const setup = await rebaseTask(t)
  await setup.advance()
  const sentinel = path.join(setup.workspace, "filter-executed")
  await setup.git(["config", "filter.odd=name.clean", `touch ${sentinel}; cat`])
  const prepared = await setup.prepare()
  await assert.rejects(setup.run(prepared.id), { code: "NUREL_EXTERNAL_FILTER", message: `Automatic rebase cannot turn off Git configuration filter.odd=name.clean: Git's -c cannot name a key holding "=", so its filter or merge driver could run, and the rebase stopped before anything ran. The user can rename that configuration, or merge branch ${setup.task.branch} by hand.` })
  assert.equal((await setup.publisher.inspect(prepared.id)).phase, "prepared", "no private Git ran")
  await assert.rejects(stat(sentinel), { code: "ENOENT" })
})

// The worker builds a whole reviewed task with many git processes, like the crash workers below.
test("filter preflight ignores an inherited unrelated Git index before reading actual attributes", { timeout: 120000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-rebase-filter-"))
  removeLast(t, directory)
  await execute(process.execPath, [fileURLToPath(new URL("./fixtures/rebase-filter-worker.js", import.meta.url))], {
    timeout: 100000, env: { ...process.env, GIT_INDEX_FILE: path.join(directory, "unrelated-index") },
  })
})

for (const boundary of ["git-verified", "base-published", "candidate-published"]) test(`actual process exit at ${boundary} recovers without native replay`, { timeout: 120000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-rebase-crash-"))
  removeLast(t, directory)
  const evidence = path.join(directory, "worker.json")
  await assert.rejects(execute(process.execPath, [fileURLToPath(new URL("./fixtures/rebase-crash-worker.js", import.meta.url)), boundary, evidence], { timeout: 100000 }), { code: 73 })
  const record = JSON.parse(await readFile(evidence, "utf8"))
  removeLast(t, record.workspace)
  const store = await teamStore(record.workspace)
  const publisher = createTaskRebases({ store, broker: { verifySettled: () => assert.fail("Crash recovery attempted new native work") } })
  const before = await publisher.inspect(record.operationID)
  assert.equal(before.phase, boundary)
  assert.notEqual(before.owner.pid, process.pid)
  const done = await publisher.run(record.coordinator, record.operationID)
  assert.equal(done.phase, "done")
  assert.equal(done.owner.pid, process.pid)
  assert.equal((await store.task(record.taskID)).state, "waiting-review")
  assert.equal((await store.records("rebases").list()).length, 1)
})

test("rebase checks the approved checkout with its refreshed artifacts but still refuses unrelated files", async (t) => {
  const setup = await rebaseTask(t, {
    testCommand: "node -e \"require('node:fs').writeFileSync('texture.webp','ok')\"",
    async beforeChecks({ store, task, review }) {
      const environment = makeGateEnvironment({ task, subject: review, revision: 1,
        previous: { setup: null, artifacts: [] }, adopted: { setup: null, artifacts: ["texture.webp"] }, source: { testingHash: null } })
      await store.records("gate-environments").write(`${review.id}.json`, environment)
      const claim = makeGateRefreshClaim({ taskID: task.id, subjectID: review.id, environmentDigest: environment.digest })
      await store.records("gate-refresh-claims").write(`${review.id}.json`, { ...claim, status: "launched", recreated: true })
    },
  })
  await setup.advance()
  const extra = path.join(setup.review.directory, "unexpected.js")
  await writeFile(extra, "extra")
  await assert.rejects(setup.prepare(), /untracked unexpected.js/)
  await rm(extra)
  assert.equal((await setup.run((await setup.prepare()).id)).phase, "done")
  assert.equal((await setup.store.task(setup.task.id)).state, "waiting-review")
})
