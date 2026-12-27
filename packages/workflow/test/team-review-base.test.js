import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { readReview, reviewIdentity } from "../src/team-review-record.js"
import { createReviewAdmissions } from "../src/team-review-admission.js"
import { createReviewChecks } from "../src/team-review-checks.js"
import { createReviewWorktree } from "../src/team-review-worktree.js"
import { runBoundedCommand } from "../src/team-command.js"
import { createReviewExecution } from "../src/team-review-execution.js"
import { bindReviewInput } from "../src/team-review-input.js"
import { createTeamScheduler } from "../src/team-transport.js"
import { effectiveTaskBase } from "../src/team-base.js"
import { runGit } from "../src/team-worktree.js"
import { reviewTask } from "./fixtures/review-task.js"

const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const object = async (directory) => ({ commit: (await runGit(directory, ["rev-parse", "HEAD"])).toString().trim(), tree: (await runGit(directory, ["rev-parse", "HEAD^{tree}"])).toString().trim() })

// Root-authored receipts around actual private Git rebases. These test review
// consumption and the receipt/metadata crash window, not publisher authority.
async function fixture(t) {
  const setup = await reviewTask(t)
  const advance = async ({ publish = true } = {}) => {
    const task = await setup.store.task(setup.task.id)
    const fromBase = await effectiveTaskBase(setup.workspace, task)
    const sequence = fromBase.sequence + 1
    const writerBefore = await object(task.worktree)
    await writeFile(path.join(setup.workspace, `parallel-${sequence}.txt`), `Other coder ${sequence}\n`)
    await setup.git(["add", `parallel-${sequence}.txt`])
    await setup.git(["commit", "-qm", `parallel ${sequence}`])
    const target = { ...await object(setup.workspace), branch: await setup.git(["symbolic-ref", "--short", "HEAD"]) }
    await runGit(task.worktree, ["-c", "core.editor=true", "rebase", "--onto", target.commit, fromBase.commit])
    const payload = { version: 1, id: `${task.id}-${sequence}`, phase: "rebased", operationID: `rebase-${randomUUID().replaceAll("-", "")}`,
      taskID: task.id, snapshotDigest: task.snapshotDigest, sequence, target,
      fromBase: { commit: fromBase.commit, tree: fromBase.tree, receiptID: fromBase.receiptID }, toBase: { commit: target.commit, tree: target.tree },
      priorCandidate: task.candidate, priorReviewID: task.reviewID ?? setup.review.id, verdictDigest: hash({ fixture: "opaque prior verdict" }), checkDigest: hash({ fixture: "opaque prior check" }),
      writerBefore, writerAfter: await object(task.worktree), writeEpoch: task.writeEpoch, publishedAt: Date.now() }
    const receipt = { ...payload, digest: hash(payload) }
    const save = () => setup.store.withStoreLock(() => setup.store.records("rebases").publish(`${receipt.id}.json`, receipt))
    if (publish) await save()
    return { receipt, save }
  }
  const clear = async (candidate) => {
    let task = await setup.store.task(setup.task.id)
    task = await setup.store.transition(task.id, { revision: task.revision, state: "waiting-review", candidate: null })
    return setup.store.transition(task.id, { revision: task.revision, state: "waiting-review", candidate })
  }
  const candidate = async (receipt) => {
    const commit = await setup.git(["commit-tree", receipt.writerAfter.tree, "-p", receipt.toBase.commit, "-m", "fixture rebased candidate"])
    const ref = `refs/nurel/candidates/${setup.task.id}/${commit}`
    await setup.git(["update-ref", ref, commit])
    return { commit, tree: receipt.writerAfter.tree, writerCommit: receipt.writerAfter.commit, ref, files: ["src/api/app.js"] }
  }
  return { ...setup, advance, clear, candidate }
}

test("a published base receipt immediately invalidates an old active review before metadata changes", async (t) => {
  const setup = await fixture(t)
  await readReview(setup.store, setup.review.id)
  const before = await setup.store.task(setup.task.id)
  await setup.advance()
  assert.deepEqual(await setup.store.task(setup.task.id), before, "Crash window: task still has the old candidate/review pointers")
  await assert.rejects(readReview(setup.store, setup.review.id), /effective.*base|base.*changed/i)
  assert.equal((await readReview(setup.store, setup.review.id, { active: false })).review.id, setup.review.id)
  await assert.rejects(setup.admissions.request(setup.coordinator, { taskID: setup.task.id, reviewer: "code-review" }), /effective.*base|base.*changed/i)
  assert.equal((await setup.store.task(setup.task.id)).counters.reviewRounds, before.counters.reviewRounds)
})

test("a fresh exact rebased review captures its receipt and keeps historical reviews readable", async (t) => {
  const setup = await fixture(t)
  const original = await setup.store.task(setup.task.id)
  const { receipt } = await setup.advance()
  const next = await setup.candidate(receipt)
  await setup.clear(next)
  const review = await setup.admissions.request(setup.coordinator, { taskID: setup.task.id, reviewer: "code-review" })
  assert.equal(review.version, 2)
  assert.equal(review.baseReceiptID, receipt.id)
  assert.deepEqual(review.base, receipt.toBase)
  assert.equal(review.identityHash, reviewIdentity(review))
  await createReviewWorktree(setup.workspace, review)
  assert.equal((await readReview(setup.store, review.id)).review.id, review.id)
  assert.equal((await readReview(setup.store, setup.review.id, { active: false })).review.id, setup.review.id)
  const task = await setup.store.task(setup.task.id)
  assert.deepEqual(task.snapshot, original.snapshot)
  assert.equal(task.baseCommit, original.baseCommit)
  assert.equal(task.baseTree, original.baseTree)
  assert.equal(task.deadlineAt, original.deadlineAt)
  assert.equal(task.counters.modelRequests, original.counters.modelRequests)
  assert.equal(task.counters.toolCalls, original.counters.toolCalls)
  await setup.advance()
  await assert.rejects(readReview(setup.store, review.id), /effective.*base|base.*changed/i)
  assert.equal((await readReview(setup.store, review.id, { active: false })).review.baseReceiptID, receipt.id)
})

test("a pinned candidate on the old parent cannot obtain a review on the new effective base", async (t) => {
  const setup = await fixture(t)
  await setup.advance()
  await setup.clear(setup.task.candidate)
  const before = await setup.store.task(setup.task.id)
  await assert.rejects(setup.admissions.request(setup.coordinator, { taskID: setup.task.id, reviewer: "code-review" }), /candidate.*base|parent/i)
  assert.deepEqual(await setup.store.task(setup.task.id), before)
  assert.equal((await setup.store.records("reviews").list()).length, 1)
})

test("receipt publication during reviewer discovery cannot charge a stale-base admission", async (t) => {
  const setup = await fixture(t)
  const pending = await setup.advance({ publish: false })
  await setup.clear(setup.task.candidate)
  const before = await setup.store.task(setup.task.id)
  const admissions = createReviewAdmissions({ store: setup.store, readRegistry: async () => {
    await pending.save()
    return setup.registry
  } })
  await assert.rejects(admissions.request(setup.coordinator, { taskID: setup.task.id, reviewer: "code-review" }), /base.*changed|candidate.*base/i)
  assert.deepEqual(await setup.store.task(setup.task.id), before)
  assert.equal((await setup.store.records("reviews").list()).length, 1)
})

test("cached broker checks cannot remain green after the task's effective base changes", async (t) => {
  const setup = await fixture(t)
  await setup.state("reviewing")
  await setup.state("approved")
  const checks = createReviewChecks({ store: setup.store })
  const green = await checks.execute(setup.review.id, "test")
  assert.equal(green.status, "passed")
  assert.equal(green.version, 2)
  assert.equal(green.baseReceiptID, null)
  assert.equal(green.reviewHash, setup.review.identityHash)
  await setup.advance()
  await assert.rejects(checks.execute(setup.review.id, "test"), /effective.*base|base.*changed/i)
  assert.deepEqual(await setup.store.records(`review-checks/${setup.review.id}`).read("test.json"), green)
})

test("legacy assignment-base review identity stays readable but cannot hide a receipt field", async (t) => {
  const setup = await fixture(t)
  const { baseReceiptID, identityHash, ...payload } = setup.review
  payload.version = 1
  const legacy = { ...payload, identityHash: reviewIdentity(payload) }
  const records = setup.store.records("reviews")
  await records.write(`${legacy.id}.json`, legacy)
  assert.equal((await readReview(setup.store, legacy.id)).review.version, 1)
  const { receipt } = await setup.advance()
  await assert.rejects(readReview(setup.store, legacy.id), /effective.*base|base.*changed/i)
  assert.equal((await readReview(setup.store, legacy.id, { active: false })).review.identityHash, legacy.identityHash)
  await records.write(`${legacy.id}.json`, { ...legacy, baseReceiptID: receipt.id })
  await assert.rejects(readReview(setup.store, legacy.id, { active: false }), /base receipt identity/)
})

test("new review identity requires and hashes its captured receipt field", async (t) => {
  const setup = await fixture(t)
  assert.equal(setup.review.version, 2)
  assert.equal(setup.review.baseReceiptID, null)
  const records = setup.store.records("reviews")
  const { baseReceiptID, ...missing } = setup.review
  await records.write(`${missing.id}.json`, { ...missing, identityHash: reviewIdentity(missing) })
  await assert.rejects(readReview(setup.store, missing.id), /base receipt identity/)
  await records.write(`${missing.id}.json`, { ...setup.review, baseReceiptID: `${setup.task.id}-1` })
  await assert.rejects(readReview(setup.store, missing.id), /Damaged immutable/)
})

test("prepared review configuration cannot cross an effective-base change in the same write epoch", async (t) => {
  const setup = await fixture(t)
  await setup.clear(setup.task.candidate)
  const input = { taskID: setup.task.id, reviewer: "code-review" }
  const prepared = await setup.admissions.preflight(setup.coordinator, input)
  const { receipt } = await setup.advance()
  await setup.clear(await setup.candidate(receipt))
  const before = await setup.store.task(setup.task.id)
  assert.equal(before.writeEpoch, prepared.writeEpoch)
  await assert.rejects(setup.admissions.request(setup.coordinator, { ...input, prepared }), /preflight/)
  assert.deepEqual(await setup.store.task(setup.task.id), before)
})

test("a real check finishing after receipt publication is retained as invalidated evidence", async (t) => {
  const setup = await fixture(t)
  await setup.state("reviewing")
  await setup.state("approved")
  const checks = createReviewChecks({ store: setup.store, run: async (input) => {
    const result = await runBoundedCommand(input)
    await setup.advance()
    return result
  } })
  await assert.rejects(checks.execute(setup.review.id, "test"), /effective.*base|base.*changed/i)
  const check = await setup.store.records(`review-checks/${setup.review.id}`).read("test.json")
  assert.equal(check.status, "invalidated")
  assert.equal(check.result.code, 0)
  assert.equal(check.verifiedAfter, undefined)
})

test("rebased review checks verify actual base ancestry before launching commands", async (t) => {
  const setup = await fixture(t)
  const { receipt } = await setup.advance()
  await setup.clear(await setup.candidate(receipt))
  const review = await setup.admissions.request(setup.coordinator, { taskID: setup.task.id, reviewer: "code-review" })
  await createReviewWorktree(setup.workspace, review)
  await setup.state("reviewing")
  await setup.state("approved")
  await setup.git(["update-ref", `refs/heads/${receipt.target.branch}`, setup.task.baseCommit])
  let started = false
  await assert.rejects(createReviewChecks({ store: setup.store, run: async () => { started = true } }).execute(review.id, "test"), /ancestry/)
  assert.equal(started, false)
  assert.equal(await setup.store.records(`review-checks/${review.id}`).read("test.json"), undefined)
})

test("changing captured review identity during a successful command cannot publish green", async (t) => {
  const setup = await fixture(t)
  await setup.state("reviewing")
  await setup.state("approved")
  const checks = createReviewChecks({ store: setup.store, run: async (input) => {
    const result = await runBoundedCommand(input)
    const { baseReceiptID, ...legacy } = setup.review
    legacy.version = 1
    await setup.store.records("reviews").write(`${legacy.id}.json`, { ...legacy, identityHash: reviewIdentity(legacy) })
    return result
  } })
  await assert.rejects(checks.execute(setup.review.id, "test"), /admission changed/)
  const check = await setup.store.records(`review-checks/${setup.review.id}`).read("test.json")
  assert.equal(check.status, "invalidated")
  assert.equal(check.result.code, 0)
  assert.equal(check.verifiedAfter, undefined)
})

test("reviewer registration refuses the old base during the receipt/metadata crash window", async (t) => {
  const setup = await fixture(t)
  await setup.advance()
  await assert.rejects(setup.store.registerReviewer({ sessionID: "ses_stale", directory: setup.review.directory, agent: "code-review" }), /effective.*base|base.*changed/i)
  assert.equal((await setup.store.records("reviews").read(`${setup.review.id}.json`)).sessionID, null)
  await assert.rejects(setup.store.actor({ sessionID: "ses_stale", directory: setup.review.directory }))
})

test("already admitted reviewer jobs and granted leases cannot dispatch after base publication", async (t) => {
  const setup = await fixture(t)
  const execution = createReviewExecution(setup.store)
  const claim = await execution.acquire(setup.review.id)
  t.after(() => execution.release(claim.ticket, { interrupted: true }).catch(() => {}))
  await setup.state("reviewing")
  const creation = await execution.beginCreation(claim.ticket)
  await execution.confirmSession(claim.ticket, { ...creation.intent, id: "ses_review" })
  await setup.store.registerReviewer({ sessionID: "ses_review", directory: setup.review.directory, agent: "code-review" })
  const input = await execution.admit(claim.ticket, { text: "Review exact candidate", system: "Frozen review system", planNotes: false })
  await execution.dispatch(claim.ticket)
  const actor = await setup.store.actor({ sessionID: "ses_review", directory: setup.review.directory })
  const bound = await bindReviewInput({ store: setup.store, reviewRunner: execution, directory: actor.directory },
    { sessionID: actor.sessionID, agent: actor.agent, model: input.payload.model },
    { message: { role: "user", id: "msg_review", sessionID: actor.sessionID }, parts: input.payload.parts })
  const scheduler = await createTeamScheduler({ workspace: setup.workspace, configuredLanes: [{ main: true, reference: "lan/main",
    provider: { baseURL: "http://coordinator.invalid/v1" }, model: { slot: 0 } }] })
  const ticket = await scheduler.acquire({ actor, modelReference: actor.snapshot.model.reference, messageID: "msg_review", signal: t.signal })
  t.after(() => scheduler.finish(ticket, { outcome: "not-dispatched" }).catch(() => {}))
  const before = await setup.store.reviewerJobs(actor.sessionID)
  await setup.advance()
  await assert.rejects(setup.store.admitReviewerJob({ sessionID: actor.sessionID, messageID: "msg_review", deadlineAt: bound.deadlineAt }), /effective.*base|base.*changed/i)
  await assert.rejects(scheduler.dispatch(ticket), /Invalid generation job record/)
  assert.deepEqual((await scheduler.inspect(ticket.lane)).leases, [], "Unsent stale-base permit is released")
  assert.deepEqual(await setup.store.reviewerJobs(actor.sessionID), before)
})
