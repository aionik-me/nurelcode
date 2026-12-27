import { test } from "node:test"
import assert from "node:assert/strict"
import { rebaseTask } from "./fixtures/rebase-task.js"
import { freezeTask, updateTeam } from "../src/team-config.js"
import { validateRegistry } from "../src/registry.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { createTaskRebases } from "../src/team-rebase.js"
import { createReviewChecks } from "../src/team-review-checks.js"
import { createTaskFixes } from "../src/team-fixes.js"
import { createIntegrationWorker, enqueueIntegration } from "../src/team-integration-queue.js"
import { commandResult } from "./fixtures/command-result.js"
import { chmod, lstat, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { approvalPatchID } from "../src/team-approval.js"
import { gitBinary } from "../src/git-binary.js"
import path from "node:path"
import { createHash } from "node:crypto"
import { scriptedRepair } from "./fixtures/conflict-repair-task.js"
import { removeLast } from "./fixtures/remove-last.js"

test("a clean identical rebase carries approval and tests the new candidate without another native review", async (t) => {
  const setup = await rebaseTask(t, { reviewRounds: 1, rebaseReview: "changed" })
  const before = await setup.store.task(setup.task.id)
  const original = await setup.store.records("reviews").read(`${setup.review.id}.json`)
  await setup.advance()
  const operation = await setup.run((await setup.prepare()).id)
  const rebased = await setup.store.task(setup.task.id)
  assert.equal(operation.phase, "done")
  assert.equal(rebased.state, "approved", "an identical clean patch retains its content approval")
  assert.match(rebased.approvalID, /^approval-[a-f0-9]{32}$/)
  assert.equal(rebased.reviewID, null, "no native verdict is fabricated for the new candidate")
  assert.equal(rebased.counters.reviewRounds, before.counters.reviewRounds)
  assert.equal(rebased.deadlineAt, before.deadlineAt)
  assert.equal((await setup.store.records("reviews").list()).length, 1)
  assert.deepEqual(await setup.store.records("reviews").read(`${setup.review.id}.json`), original)
  const { readTaskApproval } = await import("../src/team-approval.js")
  const carried = await readTaskApproval(setup.store, rebased, { tests: false })
  assert.equal(carried.review.id, setup.review.id)
  assert.equal(carried.subject.id, rebased.approvalID)
  assert.equal(carried.subject.kind, "carry")
  const ready = await setup.publisher.finishApproval(setup.coordinator, setup.task.id)
  assert.equal(ready.state, "ready")
  const approved = await readTaskApproval(setup.store, ready)
  assert.equal(approved.checks.test.version, 3)
  assert.equal(approved.checks.test.approvalID, rebased.approvalID)
  assert.deepEqual(approved.checks.test.candidate, ready.candidate)
  assert.equal(approved.checks.test.status, "passed")
})

// A patch identity git never finishes (here patch-id fails; a stall ends the same way at its bound)
// threw inside the rebase's candidate publication, so its journal stayed open and was retried for
// good. Without the identity nothing carries: the rebased candidate waits for a fresh review.
test("a clean rebase whose approval patch identity cannot be computed publishes its candidate for a fresh review", async (t) => {
  const setup = await rebaseTask(t, { reviewRounds: 1, rebaseReview: "changed" })
  const before = await setup.store.task(setup.task.id)
  const approval = await Promise.all(["reviews", "review-verdicts", "review-inputs"].map((folder) => setup.store.records(folder).read(`${setup.review.id}.json`)))
  await setup.advance()
  const prepared = await setup.prepare()
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-approval-patch-")))
  removeLast(t, folder)
  const fake = path.join(folder, "git")
  await writeFile(fake, `#!/bin/sh\ncase " $* " in *" patch-id "*) echo "fatal: patch-id was stopped" >&2; exit 128;; esac\nexec ${JSON.stringify(gitBinary())} "$@"\n`)
  await chmod(fake, 0o755)
  const prior = process.env.NUREL_GIT
  process.env.NUREL_GIT = fake
  t.after(() => prior === undefined ? delete process.env.NUREL_GIT : process.env.NUREL_GIT = prior)
  const operation = await setup.run(prepared.id)
  assert.equal(operation.phase, "done")
  assert.equal(operation.approvalID, undefined)
  assert.match(operation.detail, /^Approval did not carry: Git did not compute its patch identity \(Git could not identify the approval patch \(diff [^)]*, patch-id 128[^)]*\): fatal: patch-id was stopped\)$/,
    "the journal keeps the exact failure")
  assert.deepEqual(await Promise.all(["reviews", "review-verdicts", "review-inputs"].map((folder) => setup.store.records(folder).read(`${setup.review.id}.json`))), approval, "the old approval stays as it was")
  const rebased = await setup.store.task(setup.task.id)
  assert.deepEqual([rebased.state, rebased.reviewID, rebased.approvalID ?? null], ["waiting-review", null, null])
  assert.deepEqual(rebased.candidate, operation.candidate)
  assert.equal(rebased.counters.reviewRounds, before.counters.reviewRounds, "no review round was spent")
  assert.equal((await setup.store.records("approval-carries").list()).length, 0)
})

test("always policy deliberately requests another native review after a clean rebase", async (t) => {
  const setup = await rebaseTask(t, { rebaseReview: "always" })
  await setup.advance()
  await setup.run((await setup.prepare()).id)
  const current = await setup.store.task(setup.task.id)
  assert.equal(current.state, "waiting-review")
  assert.equal(current.approvalID ?? null, null)
  assert.equal(current.counters.reviewRounds, 1)
})

test("rebase review policy is validated and frozen with changed as the default", () => {
  const registry = teamRegistry()
  assert.equal(freezeTask(registry, "glm-coder").team.rebaseReview, "changed")
  const changed = updateTeam(registry, { "rebase-review": "always" })
  validateRegistry(changed)
  const frozen = freezeTask(changed, "glm-coder")
  assert.equal(frozen.team.rebaseReview, "always")
  const reset = updateTeam(changed, { "rebase-review": "default" })
  validateRegistry(reset)
  assert.equal(freezeTask(reset, "glm-coder").team.rebaseReview, "changed")
  assert.equal(frozen.team.rebaseReview, "always")
  assert.throws(() => validateRegistry(updateTeam(registry, { "rebase-review": "never" })), /rebaseReview/)
})

test("a second clean rebase retains the full original approval chain and fresh test evidence", async (t) => {
  const setup = await rebaseTask(t, { reviewRounds: 1, rebaseReview: "changed" })
  await setup.advance()
  await setup.run((await setup.prepare()).id)
  const first = await setup.publisher.finishApproval(setup.coordinator, setup.task.id)
  await writeFile(path.join(setup.workspace, "parallel.txt"), "Another independent change\n")
  await setup.git(["add", "parallel.txt"])
  await setup.git(["commit", "-qm", "next merge"])
  await setup.run((await setup.prepare()).id)
  const second = await setup.publisher.finishApproval(setup.coordinator, setup.task.id)
  assert.equal(second.state, "ready")
  assert.notEqual(second.approvalID, first.approvalID)
  assert.equal(second.counters.reviewRounds, 1)
  const { readTaskApproval } = await import("../src/team-approval.js")
  const source = await readTaskApproval(setup.store, second)
  assert.equal(source.approval.sourceApprovalID, first.approvalID)
  assert.equal(source.review.id, setup.review.id)
  assert.equal(source.checks.test.approvalID, second.approvalID)
})

test("a failed carried test prepares one exact repair without spending a rejection or fabricating a verdict", async (t) => {
  const setup = await rebaseTask(t, { reviewRounds: 1, rebaseReview: "changed" })
  await setup.advance()
  await setup.run((await setup.prepare()).id)
  const before = await setup.store.task(setup.task.id)
  let runs = 0
  const publisher = createTaskRebases({ store: setup.store, broker: setup.broker,
    checks: createReviewChecks({ store: setup.store, run: async () => { runs++; return commandResult(1) } }) })
  const fixing = await publisher.finishApproval(setup.coordinator, setup.task.id)
  assert.equal(fixing.state, "fixing")
  assert.equal(runs, 2, "only the E3 single retry is allowed")
  assert.equal(fixing.approvalID, null)
  assert.equal(fixing.reviewID, null)
  assert.equal(fixing.deadlineAt, before.deadlineAt)
  assert.deepEqual(fixing.counters, before.counters)
  const intent = await createTaskFixes({ store: setup.store }).inspect(fixing.id)
  assert.equal(intent.payload.approvalID, before.approvalID)
  assert.equal(intent.payload.reviewID, setup.review.id)
  assert.equal(intent.payload.system, "Original system")
  assert.equal((await setup.store.records("review-verdicts").list()).length, 1)
  assert.equal((await setup.store.records("fix-intents").list()).length, 1)
})

test("an unknown carried test keeps the candidate and command gate quarantined", async (t) => {
  const setup = await rebaseTask(t, { rebaseReview: "changed" })
  await setup.advance()
  await setup.run((await setup.prepare()).id)
  const before = await setup.store.task(setup.task.id)
  const publisher = createTaskRebases({ store: setup.store, broker: setup.broker,
    checks: createReviewChecks({ store: setup.store, run: async () => { throw new Error("Completion unknown") } }) })
  await assert.rejects(publisher.finishApproval(setup.coordinator, setup.task.id), /Completion unknown/)
  const current = await setup.store.task(setup.task.id)
  assert.equal(current.state, "testing")
  assert.deepEqual(current.candidate, before.candidate)
  assert.equal((await setup.store.records("fix-intents").list()).length, 0)
  const gates = await setup.store.records("test-gates").read("active.json")
  assert.equal(gates.claims.length, 1)
  assert.equal(gates.claims[0].state, "unknown")
  await assert.rejects(enqueueIntegration(setup.store, setup.coordinator, current.id), /only a reviewed/)
})

test("a failed carried setup prepares an exact coder repair instead of automatically rerunning setup", async (t) => {
  const setup = await rebaseTask(t, { rebaseReview: "changed", setupCommand: "node --version" })
  await setup.advance()
  await setup.run((await setup.prepare()).id)
  const approved = await setup.store.task(setup.task.id)
  let runs = 0
  const publisher = createTaskRebases({ store: setup.store, broker: setup.broker,
    checks: createReviewChecks({ store: setup.store, run: async () => { runs++; return commandResult(1) } }) })
  const first = await publisher.finishApproval(setup.coordinator, setup.task.id).then((task) => ({ task }), (error) => ({ error }))
  if (first.error) await publisher.finishApproval(setup.coordinator, setup.task.id).catch(() => undefined)
  assert.equal(runs, 1, "setup is never automatically retried")
  assert.equal(first.task?.state, "fixing")
  const intent = await createTaskFixes({ store: setup.store }).inspect(setup.task.id)
  assert.equal(intent.payload.source, "setup")
  assert.equal(intent.payload.approvalID, approved.approvalID)
  assert.equal(intent.payload.reviewID, setup.review.id)
  assert.equal(intent.payload.system, "Original system")
  assert.equal(first.task.deadlineAt, approved.deadlineAt)
  assert.deepEqual(first.task.counters, approved.counters)
})

test("the integration worker requeues a carried candidate after fresh checks and merges on its next sweep", async (t) => {
  const setup = await rebaseTask(t, { rebaseReview: "changed" })
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  await setup.advance()
  let reviews = 0
  const worker = createIntegrationWorker(setup.store, { settled: setup.broker.verifySettled, rebases: setup.publisher,
    cleanup: setup.broker.cleanup, drainMs: 0, review: async () => { reviews++; throw new Error("No native review expected") } })
  await worker.drain()
  const current = await setup.store.task(setup.task.id)
  assert.equal(current.state, "ready")
  const pending = await setup.store.records("integration-queue").read(`${current.id}.json`)
  assert.equal(pending.status, "queued")
  assert.deepEqual(pending.candidate, current.candidate)
  assert.equal(reviews, 0)
  await worker.drain()
  assert.equal((await setup.store.task(current.id)).state, "merged")
  assert.equal(await readFile(path.join(setup.workspace, "src/api/app.js"), "utf8"), "candidate\n")
  for (const directory of [setup.task.worktree, setup.review.directory, path.join(setup.workspace, ".nurel/reviews", current.approvalID)])
    await assert.rejects(lstat(directory), { code: "ENOENT" })
  assert.equal((await setup.store.records("cleanup").read(`${current.id}.json`)).status, "done")
})

test("old attempt-budget blocks recover without granting a new deadline or starting native work", async (t) => {
  const setup = await rebaseTask(t, { reviewRounds: 1, rebaseReview: "changed" })
  await setup.advance()
  const request = await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  const before = await setup.store.task(setup.task.id)
  await setup.store.transition(before.id, { revision: before.revision, state: "integrating", phase: "integrating" })
  await setup.store.records("integration-queue").write(`${before.id}.json`, { ...request, status: "blocked",
    reason: "review-rounds-exhausted", outcome: "moved", detail: "Legacy attempt allowance exhausted" })
  const worker = createIntegrationWorker(setup.store, { settled: async () => assert.fail("recovery only; no native or merge work"), rebases: setup.publisher })
  await worker.drain()
  const queue = await setup.store.records("integration-queue").read(`${before.id}.json`)
  const after = await setup.store.task(before.id)
  assert.equal(queue.status, "queued")
  assert.equal(after.state, "ready")
  assert.equal(after.deadlineAt, before.deadlineAt)
  assert.deepEqual(after.counters, before.counters)
  assert.deepEqual(after.candidate, before.candidate)
  assert.equal((await setup.store.records("rebase-operations").list()).length, 0)
})

test("verbatim approval patch identities preserve whitespace semantics", async (t) => {
  const setup = await rebaseTask(t)
  const { approvalPatchID } = await import("../src/team-approval.js")
  const original = await approvalPatchID(setup.workspace, setup.task.baseCommit, setup.task.candidate.commit)
  await writeFile(path.join(setup.workspace, "src/api/app.js"), "candidate \n")
  await setup.git(["add", "src/api/app.js"])
  await setup.git(["commit", "-qm", "whitespace matters"])
  const changed = await approvalPatchID(setup.workspace, setup.task.baseCommit, await setup.git(["rev-parse", "HEAD"]))
  assert.notEqual(changed, original)
})

test("a queued rebase keeps its captured target after the coordinator changes branches", async (t) => {
  const setup = await rebaseTask(t, { rebaseReview: "changed" })
  const branch = await setup.git(["symbolic-ref", "--short", "HEAD"])
  await setup.git(["branch", "other", setup.task.baseCommit])
  await setup.advance()
  const captured = await setup.git(["rev-parse", "HEAD"])
  await setup.git(["checkout", "-q", "other"])
  const operation = await setup.publisher.prepare(setup.coordinator, setup.task.id, { target: branch })
  assert.equal(operation.core.target.branch, branch)
  assert.equal(operation.core.target.commit, captured)
  await assert.rejects(setup.publisher.prepare(setup.coordinator, setup.task.id, { target: "other" }), /captured queue target/)
  assert.equal((await setup.run(operation.id)).phase, "done")
})

test("an approval receipt published before its task pointer is adopted exactly once", async (t) => {
  const setup = await rebaseTask(t, { rebaseReview: "changed" })
  await setup.advance()
  const operation = await setup.prepare()
  let interrupted = false
  const store = { ...setup.store, records(folder) {
    const records = setup.store.records(folder)
    if (folder !== "approval-carries") return records
    return { ...records, async publish(name, record) {
      await records.publish(name, record)
      if (!interrupted) { interrupted = true; throw new Error("Crash after carrier publication") }
    } }
  } }
  await assert.rejects(createTaskRebases({ store, broker: setup.broker }).run(setup.coordinator, operation.id), /Crash after carrier publication/)
  assert.equal((await setup.store.task(setup.task.id)).state, "integrating")
  const [original] = await setup.store.records("approval-carries").list()
  const receipt = await setup.store.records("approval-carries").read(original)
  const result = await setup.run(operation.id)
  assert.equal(result.phase, "done")
  assert.equal((await setup.store.task(setup.task.id)).approvalID, receipt.id)
  assert.deepEqual(await setup.store.records("approval-carries").read(original), receipt)
  assert.equal((await setup.store.records("approval-carries").list()).length, 1)
})

test("a carried task that needs conflict repair gets a fresh content review afterward", async (t) => {
  const setup = await rebaseTask(t, { rebaseReview: "changed", reviewRounds: 1 })
  await setup.advance()
  await setup.run((await setup.prepare()).id)
  await setup.publisher.finishApproval(setup.coordinator, setup.task.id)
  await setup.advance({ conflict: true })
  const operation = await setup.run((await setup.prepare()).id)
  assert.equal(operation.phase, "conflict")
  const calls = scriptedRepair({ ...setup, operation }, { content: "resolved\n", suffix: "_carry" })
  await setup.publisher.prepareRepair(setup.coordinator, operation.id)
  assert.equal((await setup.broker.startConflict(setup.coordinator, operation.id)).started, true)
  const result = await setup.broker.wait(setup.task.id)
  assert.ok(!result?.error, result?.error)
  assert.equal((await setup.publisher.finishRepair(setup.coordinator, operation.id)).phase, "done")
  const current = await setup.store.task(setup.task.id)
  assert.equal(current.state, "waiting-review")
  assert.equal(current.approvalID, null)
  assert.equal(current.reviewID, null)
  assert.equal(current.counters.reviewRounds, 1)
  assert.equal(calls.length, 1)
  assert.equal((await setup.store.records("approval-carries").list()).length, 1)
})

test("a clean rebase with changed patch context requires another review", async (t) => {
  const lines = Array.from({ length: 20 }, (_, index) => `line ${index}\n`)
  const candidate = [...lines]
  candidate[10] = "candidate change\n"
  const setup = await rebaseTask(t, { rebaseReview: "changed", baseText: lines.join(""), candidateText: candidate.join("") })
  const target = [...lines]
  target[7] = "another coder change\n"
  await writeFile(path.join(setup.workspace, "src/api/app.js"), target.join(""))
  await setup.git(["add", "src/api/app.js"])
  await setup.git(["commit", "-qm", "nearby independent change"])
  const operation = await setup.run((await setup.prepare()).id)
  assert.equal(operation.phase, "done", "this is a clean Git rebase")
  assert.equal((await setup.store.task(setup.task.id)).state, "waiting-review")
  assert.equal((await setup.store.records("approval-carries").list()).length, 0)
})

test("pending carried tests recover a published repair without rerunning commands or admitting a reviewer", async (t) => {
  const setup = await rebaseTask(t, { rebaseReview: "changed" })
  const request = await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  await setup.advance()
  await setup.run((await setup.prepare()).id)
  const approved = await setup.store.task(setup.task.id)
  let runs = 0
  const publisher = createTaskRebases({ store: setup.store, broker: setup.broker,
    checks: createReviewChecks({ store: setup.store, run: async () => { runs++; return commandResult(1) } }) })
  await publisher.finishApproval(setup.coordinator, setup.task.id)
  await setup.store.records("integration-queue").write(`${setup.task.id}.json`, { ...request,
    status: "approval-testing", approvalID: approved.approvalID, outcome: "moved" })
  const worker = createIntegrationWorker(setup.store, { settled: async () => assert.fail("repair recovery must not merge"), rebases: publisher })
  await worker.drain()
  assert.equal((await setup.store.records("integration-queue").read(`${setup.task.id}.json`)).status, "rebased")
  assert.equal(runs, 2)
  assert.equal((await setup.store.records("fix-intents").list()).length, 1)
  assert.equal((await setup.store.records("reviews").list()).length, 1)
})

// A real queue entry kept "Stopped and will retry" for a task main had cancelled, rewritten on every
// sweep for six days: carried checks were resumed for a task whose approval had ended with it.
test("carried checks pending for a task that has since ended settle their entry once instead of retrying every sweep", async (t) => {
  const setup = await rebaseTask(t, { rebaseReview: "changed" })
  const request = await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  await setup.advance()
  await setup.run((await setup.prepare()).id)
  const approved = await setup.store.task(setup.task.id)
  await setup.store.records("integration-queue").write(`${setup.task.id}.json`, { ...request,
    status: "approval-testing", approvalID: approved.approvalID, outcome: "moved" })
  await setup.broker.cancel(setup.coordinator, setup.task.id, { reason: "the integration was stuck" })
  const worker = createIntegrationWorker(setup.store, { settled: async () => assert.fail("an ended task never merges"), rebases: setup.publisher })
  await worker.drain()
  const settled = await setup.store.records("integration-queue").read(`${setup.task.id}.json`)
  assert.deepEqual([settled.status, settled.outcome], ["stale", "moved"])
  assert.match(settled.detail, /^The task is cancelled, so its carried approval ended with it/)
  await worker.drain()
  assert.equal((await setup.store.records("integration-queue").read(`${setup.task.id}.json`)).updatedAt, settled.updatedAt, "a later sweep leaves it alone")
})

test("carried approval refuses altered original checks and resigned false provenance", async (t) => {
  const setup = await rebaseTask(t, { rebaseReview: "changed" })
  await setup.advance()
  await setup.run((await setup.prepare()).id)
  const current = await setup.store.task(setup.task.id)
  const { readTaskApproval } = await import("../src/team-approval.js")
  const records = setup.store.records("approval-carries")
  const original = await records.read(`${current.approvalID}.json`)
  for (const change of [{ sourceHash: "0".repeat(64) }, { sourceApprovalID: original.id },
    { patch: { ...original.patch, algorithm: "git-patch-id-stable" } }, { sourceReviewID: `review-${"0".repeat(32)}` }]) {
    const { digest, ...payload } = { ...original, ...change }
    await records.write(`${original.id}.json`, { ...payload, digest: createHash("sha256").update(JSON.stringify(payload)).digest("hex") })
    await assert.rejects(readTaskApproval(setup.store, current, { tests: false }), /approval|identity|rebase|review/i)
  }
  await records.write(`${original.id}.json`, original)
  const checks = setup.store.records(`review-checks/${setup.review.id}`)
  const check = await checks.read("test.json")
  await checks.write("test.json", { ...check, finishedAt: check.finishedAt + 1 })
  await assert.rejects(readTaskApproval(setup.store, current, { tests: false }), /source evidence changed/)
})

// A git that writes its diff, or reads the patch, and then never ends (ignoring SIGTERM): the
// patch identity rejects at its bound with both processes killed, never holding its rebase.
for (const stalled of ["diff", "patch-id"]) test(`a stalled git ${stalled} is stopped at the approval patch bound with both processes killed`, { timeout: 20000 }, async (t) => {
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-approval-bound-")))
  removeLast(t, folder)
  const log = path.join(folder, "processes.jsonl")
  const fake = path.join(folder, "git")
  await writeFile(fake, `#!${process.execPath}
const { appendFileSync } = require("node:fs")
const mode = process.argv.includes("patch-id") ? "patch-id" : "diff"
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, mode }) + "\\n")
process.on("SIGTERM", () => {})
const hold = () => setInterval(() => {}, 1000)
if (mode === "diff") {
  process.stdout.write("diff --git a/model.glb b/model.glb\\nnew file mode 100644\\nGIT binary patch\\nliteral 3\\nKcmZ?d00001\\n\\n")
  if (${JSON.stringify(stalled)} === "diff") hold()
} else {
  process.stdin.resume()
  process.stdin.on("end", () => { if (${JSON.stringify(stalled)} === "patch-id") hold(); else process.stdout.write("${"1".repeat(40)} ${"0".repeat(40)}\\n") })
}
`)
  await chmod(fake, 0o755)
  const prior = process.env.NUREL_GIT
  process.env.NUREL_GIT = fake
  t.after(() => prior === undefined ? delete process.env.NUREL_GIT : process.env.NUREL_GIT = prior)
  const started = Date.now()
  await assert.rejects(approvalPatchID(folder, "a".repeat(40), "b".repeat(40), { limitMs: 1000 }),
    /^Error: Git did not finish the approval patch identity within 1 s \(1 s plus 1 s per MiB of its \d+-byte diff\); both git processes were stopped$/)
  assert.ok(Date.now() - started < 5000, "rejected at its bound")
  const children = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  assert.deepEqual(children.map((child) => child.mode).sort(), ["diff", "patch-id"])
  for (const child of children) assert.throws(() => process.kill(child.pid, 0), { code: "ESRCH" }, `${child.mode} was killed and reaped`)
})

test("a carried Godot approval recovers an invalidated video UID and tests again before going ready", async (t) => {
  const scratch = await mkdtemp(path.join(tmpdir(), "nurel-video-"))
  removeLast(t, scratch)
  const marker = path.join(scratch, "retry")
  const setup = await rebaseTask(t, { godot: true, rebaseReview: "changed", setupCommand: "node --version",
    candidateFiles: { "intro.ogv": "video" },
    testCommand: `case "$PWD" in */approval-*) if test -f "${marker}"; then echo uid://codv1lis00yjx; else echo manual; fi > src/api/intro.ogv.uid ;; esac` })
  await setup.advance()
  await setup.run((await setup.prepare()).id)
  const finish = () => setup.publisher.finishApproval(setup.coordinator, setup.task.id)
  await assert.rejects(finish(), /intro.ogv.uid/)
  const task = await setup.store.task(setup.task.id)
  const folder = setup.store.records(`review-checks/${task.approvalID}`)
  const invalid = await folder.read("test.json")
  assert.equal(invalid.status, "invalidated")
  const uid = path.join(invalid.directory, "src/api/intro.ogv.uid")
  await assert.rejects(finish(), /intro.ogv.uid/, "manual metadata is preserved")
  await writeFile(uid, "uid://codv1lis00yjx\n")
  await writeFile(marker, "retry")
  // Match the output an older gate left, then require fresh evidence before merging.
  assert.equal((await finish()).state, "ready")
  const checked = await folder.read("test.json")
  assert.equal(checked.status, "passed")
  assert.ok(checked.finishedAt > invalid.finishedAt)
  await assert.rejects(lstat(uid), { code: "ENOENT" })
  await writeFile(uid, "uid://codv1lis00yjx\n")
  const { verifyReviewWorktree } = await import("../src/team-review-worktree.js")
  const { readTaskApproval } = await import("../src/team-approval.js")
  const approval = await readTaskApproval(setup.store, await setup.store.task(task.id))
  await assert.rejects(verifyReviewWorktree(setup.workspace, approval.subject), /intro.ogv.uid/, "passing evidence never authorizes cleanup")
})
