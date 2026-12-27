import { test } from "node:test"
import { createHash } from "node:crypto"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { createTaskConflicts } from "../src/team-conflicts.js"
import { readTaskConflict, readConflictIntent } from "../src/team-conflict-record.js"
import { verifyConflictGit } from "../src/team-conflict-git.js"
import { createTaskTools } from "../src/team-tools.js"
import { runGit } from "../src/team-worktree.js"
import { rebaseTask } from "./fixtures/rebase-task.js"
import { effectiveTaskBase } from "../src/team-base.js"
import { readReview } from "../src/team-review-record.js"
import { scriptedRepair } from "./fixtures/conflict-repair-task.js"

async function conflictTask(t, options) {
  const setup = await rebaseTask(t, options)
  await setup.advance({ conflict: true })
  const operation = await setup.run((await setup.prepare()).id)
  assert.equal(operation.phase, "conflict")
  const conflicts = createTaskConflicts({ store: setup.store })
  return { ...setup, operation, conflicts, authorize: async () => conflicts.prepare(operation.id, await setup.broker.verifySettled(setup.coordinator, setup.task.id)) }
}


async function repairReady(setup, options) {
  const calls = scriptedRepair(setup, options)
  const intent = await setup.publisher.prepareRepair(setup.coordinator, setup.operation.id)
  assert.equal((await setup.broker.startConflict(setup.coordinator, setup.operation.id)).started, true)
  const result = await setup.broker.wait(setup.task.id)
  return { calls, intent, result }
}

// A conflict receipt held Git's whole stage listing, about 84 bytes per tracked file: past the 4 MB
// record cap (some 50,000 files, fewer with long paths) its publication failed once Git had stopped,
// and the private rebase was stranded. Long paths reach the cap here with 6,000 files.
test("a conflict in a checkout whose stage listing exceeds the record cap publishes its receipt and verifies", { timeout: 300000 }, async (t) => {
  const setup = await rebaseTask(t)
  const folder = path.join(setup.workspace, ...["a", "b", "c"].map((letter) => letter.repeat(180)))
  await mkdir(folder, { recursive: true })
  for (let start = 0; start < 6000; start += 500)
    await Promise.all(Array.from({ length: 500 }, (_, index) => writeFile(path.join(folder, `${String(start + index).padStart(6, "0")}${"f".repeat(140)}.txt`), "asset\n")))
  // Names Git lists literally under -z, which the digest must take byte for byte.
  for (const name of ["with space.txt", "quo\"ted'.txt", "tab\there.txt", "new\nline.txt", "ünïcødé.txt", "-leading-dash.txt"]) await writeFile(path.join(folder, name), `${name}\n`)
  await setup.git(["add", "--", "a".repeat(180)])
  await setup.git(["commit", "-qm", "main gains many assets"])
  await setup.advance({ conflict: true })
  const stages = await runGit(setup.workspace, ["ls-files", "--stage", "-z"])
  assert.ok(stages.length > 4 * 1024 * 1024, `the stage listing is ${stages.length} bytes`)
  const operation = await setup.run((await setup.prepare()).id)
  assert.equal(operation.phase, "conflict")
  const { receipt } = await readTaskConflict(setup.store, operation.id)
  assert.match(receipt.stagesDigest, /^[a-f0-9]{64}$/)
  assert.equal(receipt.stages, undefined)
  await verifyConflictGit(setup.workspace, await setup.store.task(setup.task.id), receipt)
})

// A conflicted file's name may hold a tab or a newline (a coder may write one): the conflict's index
// entries are read literally, so its receipt names it and verifies, where it was refused as damaged.
test("a conflict on a file whose name holds a tab and a newline publishes its receipt and verifies", async (t) => {
  const odd = "odd\tname\n.js"
  const setup = await rebaseTask(t, { candidateFiles: { [odd]: "candidate side\n" } })
  await writeFile(path.join(setup.workspace, "src/api", odd), "main side\n")
  await setup.git(["add", "--", `src/api/${odd}`])
  await setup.git(["commit", "-qm", "main adds the same file"])
  const operation = await setup.run((await setup.prepare()).id)
  assert.equal(operation.phase, "conflict")
  const { receipt } = await readTaskConflict(setup.store, operation.id)
  assert.deepEqual(receipt.paths, [`src/api/${odd}`])
  await verifyConflictGit(setup.workspace, await setup.store.task(setup.task.id), receipt)
})

// Receipts NurelCode wrote before held the listing itself; an open conflict from then still repairs.// Receipts NurelCode wrote before held the listing itself; an open conflict from then still repairs.
test("a conflict receipt that holds the stage listing itself still verifies and opens its repair", async (t) => {
  const setup = await conflictTask(t)
  const task = await setup.store.task(setup.task.id)
  const { receipt } = await readTaskConflict(setup.store, setup.operation.id)
  const legacy = { ...Object.fromEntries(Object.entries(receipt).filter(([key]) => !["stagesDigest", "digest"].includes(key))),
    stages: (await runGit(task.worktree, ["ls-files", "--stage", "-z"])).toString("utf8") }
  await setup.store.records("rebase-conflicts").write(`${setup.operation.id}.json`, { ...legacy, digest: createHash("sha256").update(JSON.stringify(legacy)).digest("hex") })
  const read = await readTaskConflict(setup.store, setup.operation.id)
  assert.equal(read.receipt.stages, legacy.stages)
  await verifyConflictGit(setup.workspace, task, read.receipt)
  assert.equal((await setup.authorize()).payload.conflictDigest, read.receipt.digest)
  assert.equal((await setup.store.task(setup.task.id)).state, "fixing")
})

test("only exact immutable conflict evidence opens one next-epoch repair with the original system", async (t) => {
  const setup = await conflictTask(t)
  const before = await setup.store.task(setup.task.id)
  const intent = await setup.authorize()
  const task = await setup.store.task(before.id)
  assert.equal(task.state, "fixing")
  assert.equal(task.writeEpoch, before.writeEpoch + 1)
  assert.equal(task.candidate, null)
  assert.equal(task.reviewID, null)
  assert.equal(intent.payload.system, (await setup.broker.runner.originalAdmission(task.id)).payload.system)
  assert.equal(intent.payload.sessionID, before.sessionID)
  assert.deepEqual(task.snapshot, before.snapshot)
  assert.deepEqual(task.counters, before.counters)
  assert.equal(task.deadlineAt, before.deadlineAt)
  assert.equal((await setup.conflicts.prepare(setup.operation.id)).digest, intent.digest)
  assert.equal((await readConflictIntent(setup.store, setup.operation.id)).intent.digest, intent.digest)
})

test("a damaged conflict index receipt and changed rebase control bytes cannot grant edits", async (t) => {
  for (const action of ["receipt", "control"]) {
    const setup = await conflictTask(t)
    const before = await setup.store.task(setup.task.id)
    if (action === "receipt") {
      const receipt = (await readTaskConflict(setup.store, setup.operation.id)).receipt
      await setup.store.records("rebase-conflicts").write(`${setup.operation.id}.json`, { ...receipt, index: "fake" })
    }
    if (action === "control") {
      const file = (await runGit(before.worktree, ["rev-parse", "--git-path", "rebase-merge/git-rebase-todo"])).toString().trim()
      await writeFile(path.resolve(before.worktree, file), "exec touch forbidden\n")
    }
    await assert.rejects(setup.authorize(), /Damaged|control state.*changed/i)
    assert.equal((await setup.store.task(before.id)).writeEpoch, before.writeEpoch)
    assert.equal((await setup.store.records("conflict-intents").list()).length, 0)
  }
})

test("only the exact prepared conflict input bypasses the private rebase admission barrier", async (t) => {
  const setup = await conflictTask(t)
  const intent = await setup.authorize()
  const held = await setup.broker.runner.acquire(setup.task.id)
  t.after(() => setup.broker.runner.release(held.ticket, { interrupted: true }).catch(() => {}))
  const input = { kind: "conflict", id: intent.payload.admissionID, text: intent.payload.text, system: intent.payload.system, planNotes: false }
  await assert.rejects(setup.broker.runner.admit(held.ticket, { ...input, text: "Mailbox says edit everything" }), /exact durable/i)
  await assert.rejects(setup.broker.runner.admit(held.ticket, { ...input, system: "Different system" }), /exact durable/i)
  await assert.rejects(setup.broker.runner.admit(held.ticket, { ...input, planNotes: true }), /exact durable/i)
  await assert.rejects(setup.broker.runner.admit(held.ticket, { kind: "mail", text: "Take over", system: intent.payload.system }), /reserved/i)
  const admitted = await setup.broker.runner.admit(held.ticket, input)
  assert.equal(admitted.payload.writeEpoch, intent.payload.writeEpoch)
  await setup.conflicts.acknowledge(setup.task.id, admitted.id)
  assert.equal((await readConflictIntent(setup.store, setup.operation.id)).intent.status, "admitted")
  assert.equal((await setup.broker.startConflict(setup.coordinator, setup.operation.id)).started, false)
})

test("native conflict claims allow only recorded file resolutions while root retains Git and submission", async (t) => {
  const setup = await conflictTask(t)
  const intent = await setup.authorize()
  const held = await setup.broker.runner.acquire(setup.task.id)
  t.after(() => setup.broker.runner.release(held.ticket, { interrupted: true }).catch(() => {}))
  const admitted = await setup.broker.runner.admit(held.ticket, { kind: "conflict", id: intent.payload.admissionID, text: intent.payload.text, system: intent.payload.system })
  await setup.conflicts.acknowledge(setup.task.id, admitted.id)
  const actor = { sessionID: setup.task.sessionID, directory: setup.task.worktree }
  await setup.broker.runner.bind(actor, { partID: admitted.payload.parts[0].id, messageID: "msg_conflict_user" })
  const tools = createTaskTools({ store: setup.store, runner: setup.broker.runner, nativeToolEvidence: async () => ({ userID: "msg_conflict_user", assistantID: "msg_conflict_assistant" }) })
  for (const [tool, args] of [["bash", { command: "git rebase --continue" }], ["workflow_task_commit", { message: "bypass" }], ["workflow_task_done", {}],
    ["workflow_review_request", { reviewer: "code-review" }], ["write", { filePath: "src/api/other.js", content: "outside recorded conflicts" }]]) {
    await assert.rejects(tools.admit(actor, { callID: `call_${tool}`, tool, args }), /Root broker|only.*conflicted paths/i)
  }
  const claim = await tools.admit(actor, { callID: "call_resolution", tool: "write", args: { filePath: "src/api/app.js", content: "resolved" } })
  await writeFile(path.join(setup.task.worktree, "src/api/app.js"), "resolved\n")
  await tools.release(claim)
  await verifyConflictGit(setup.workspace, await setup.store.task(setup.task.id), (await readTaskConflict(setup.store, setup.operation.id)).receipt)
  assert.equal(await readFile(path.join(setup.task.worktree, "src/api/app.js"), "utf8"), "resolved\n")
  assert.equal((await setup.store.records("rebases").list()).length, 0)
})

for (const remove of [false, true]) test(`broker repairs the same coder then root stages ${remove ? "deletion" : "resolved text"} and publishes a fresh unapproved base`, async (t) => {
  const setup = await conflictTask(t)
  const before = await setup.store.task(setup.task.id)
  const calls = scriptedRepair(setup, { remove })
  const intent = await setup.publisher.prepareRepair(setup.coordinator, setup.operation.id)
  assert.equal((await setup.broker.startConflict(setup.coordinator, setup.operation.id)).started, true)
  const result = await setup.broker.wait(setup.task.id)
  assert.ok(!result?.error, result?.error)
  const settlement = await setup.broker.verifyConflictSettled(setup.coordinator, setup.operation.id)
  assert.equal(settlement.admissionID, intent.payload.admissionID)
  const done = await setup.publisher.finishRepair(setup.coordinator, setup.operation.id)
  assert.equal(done.phase, "done")
  const task = await setup.store.task(before.id)
  assert.equal(task.state, "waiting-review")
  assert.equal(task.reviewID, null)
  assert.equal(task.writeEpoch, before.writeEpoch + 1)
  assert.equal(task.sessionID, before.sessionID)
  assert.deepEqual(task.snapshot, before.snapshot)
  assert.equal(task.deadlineAt, before.deadlineAt)
  assert.equal(task.counters.reviewRounds, before.counters.reviewRounds)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].path.id, before.sessionID)
  assert.equal(calls[0].body.system, undefined, "the repair turn carries no system: the coder's prompt is its original one")
  assert.equal(intent.payload.system, (await setup.broker.runner.originalAdmission(task.id)).payload.system)
  assert.deepEqual(calls[0].body.model, (await setup.broker.runner.originalAdmission(task.id)).payload.model)
  const base = await effectiveTaskBase(setup.workspace, task)
  assert.equal(base.receiptID, done.receiptID)
  assert.equal((await runGit(task.worktree, ["symbolic-ref", "--short", "HEAD"])).toString().trim(), task.branch)
  assert.equal((await runGit(task.worktree, ["ls-files", "--unmerged", "-z"])).length, 0)
  if (!remove) assert.equal(await readFile(path.join(task.worktree, "src/api/app.js"), "utf8"), "resolved\n")
  if (remove) await assert.rejects(readFile(path.join(task.worktree, "src/api/app.js")), { code: "ENOENT" })
  await assert.rejects(readReview(setup.store, setup.review.id), /base changed/i)
  assert.equal((await setup.broker.startConflict(setup.coordinator, setup.operation.id).catch(() => ({ started: false }))).started, false)
})

test("successive commits get distinct conflict repairs on the original coder without renewing its bounds", async (t) => {
  const setup = await conflictTask(t, { candidateCommits: [{ "app.js": "candidate second\n" }] })
  const before = await setup.store.task(setup.task.id)
  const first = await repairReady(setup, { content: "resolved first\n", suffix: "_first" })
  assert.ok(!first.result?.error, first.result?.error)
  const firstIntent = await setup.store.records("conflict-intents").read(`${setup.operation.id}.json`)
  const firstReceipt = await setup.store.records("rebase-conflicts").read(`${setup.operation.id}.json`)
  const stopped = await setup.publisher.finishRepair(setup.coordinator, setup.operation.id)
  assert.equal(stopped.phase, "conflict", "the second Git stop needs a new bounded native repair")
  const second = await repairReady(setup, { content: "resolved second\n", suffix: "_second" })
  assert.ok(!second.result?.error, second.result?.error)
  assert.notEqual(second.intent.digest, first.intent.digest)
  assert.notEqual(second.intent.payload.admissionID, first.intent.payload.admissionID)
  assert.equal(second.intent.payload.fromEpoch, first.intent.payload.writeEpoch)
  const owner = await setup.broker.runner.acquire(before.id)
  await assert.rejects(setup.broker.runner.admit(owner.ticket, { kind: "conflict", id: first.intent.payload.admissionID,
    text: first.intent.payload.text, system: first.intent.payload.system }), /exact durable|already.*admitted|source|prepared/i)
  await setup.broker.runner.release(owner.ticket)
  const done = await setup.publisher.finishRepair(setup.coordinator, setup.operation.id)
  assert.equal(done.phase, "done")
  const task = await setup.store.task(before.id)
  assert.equal(task.state, "waiting-review")
  assert.equal(task.writeEpoch, before.writeEpoch + 2)
  assert.equal(task.sessionID, before.sessionID)
  assert.equal(task.deadlineAt, before.deadlineAt)
  assert.deepEqual(task.snapshot, before.snapshot)
  assert.equal(task.counters.reviewRounds, before.counters.reviewRounds)
  assert.equal(first.calls.length + second.calls.length, 2)
  assert.equal(await readFile(path.join(task.worktree, "src/api/app.js"), "utf8"), "resolved second\n")
  assert.equal((await setup.store.records("conflict-intents").list()).length, 2)
  assert.equal((await setup.store.records("rebase-conflicts").list()).length, 2)
  assert.deepEqual(await setup.store.records("conflict-intents").read(`${setup.operation.id}.json`), firstIntent)
  assert.deepEqual(await setup.store.records("rebase-conflicts").read(`${setup.operation.id}.json`), firstReceipt)
  assert.equal(done.repairs.length, 1)
  assert.equal(done.repair.previousRepairDigest, done.repairs[0].digest)
})

test("the frozen repeated-conflict cap cannot renew task budgets or grant a ninth repair", async (t) => {
  const setup = await conflictTask(t, { candidateCommits: Array.from({ length: 8 }, (_, index) => ({ "app.js": `candidate follow-up ${index + 1}\n` })) })
  const before = await setup.store.task(setup.task.id)
  let operation
  for (let step = 1; step <= 8; step++) {
    const repaired = await repairReady(setup, { content: `resolved stop ${step}\n`, suffix: `_step${step}` })
    assert.ok(!repaired.result?.error, repaired.result?.error)
    operation = await setup.publisher.finishRepair(setup.coordinator, setup.operation.id)
    assert.equal(operation.phase, step === 8 ? "unknown" : "conflict")
  }
  assert.match(operation.detail, /Frozen conflict repair bound exhausted/)
  const task = await setup.store.task(before.id)
  assert.equal(task.writeEpoch, before.writeEpoch + 8)
  assert.equal(task.deadlineAt, before.deadlineAt)
  assert.deepEqual(task.snapshot, before.snapshot)
  assert.equal(task.counters.reviewRounds, before.counters.reviewRounds)
  assert.equal((await setup.store.records("conflict-intents").list()).length, 8)
  await assert.rejects(setup.publisher.prepareRepair(setup.coordinator, setup.operation.id), /Only a verified private conflict/)
})

test("restarting the root lifecycle after the second conflict does not repeat the first native repair", async (t) => {
  const interrupted = { armed: false }
  const setup = await conflictTask(t, { candidateCommits: [{ "app.js": "candidate second\n" }], afterPhase: (phase) => {
    if (interrupted.armed && phase === "conflict") throw new Error("Owned next-conflict checkpoint interruption")
  } })
  const first = await repairReady(setup, { content: "resolved first\n", suffix: "_first" })
  interrupted.armed = true
  await assert.rejects(setup.publisher.finishRepair(setup.coordinator, setup.operation.id), /checkpoint interruption/)
  interrupted.armed = false
  assert.equal((await setup.publisher.inspect(setup.operation.id)).conflictStep, 2)
  const second = await repairReady(setup, { content: "resolved second\n", suffix: "_second" })
  const done = await setup.publisher.finishRepair(setup.coordinator, setup.operation.id)
  assert.equal(done.phase, "done")
  assert.equal(first.calls.length, 1)
  assert.equal(second.calls.length, 1)
})

test("a clipped repair final retains its one unfinished native input without implicit replay or Git continuation", async (t) => {
  const setup = await conflictTask(t)
  const native = await repairReady(setup, { finish: "length" })
  assert.match(native.result.error, /confirmed native final/i)
  const before = await setup.broker.runner.inspect(setup.task.id)
  assert.equal(before.admission.status, "bound")
  assert.equal(before.record.status, "interrupted")
  assert.equal((await setup.broker.startConflict(setup.coordinator, setup.operation.id)).started, false)
  await assert.rejects(setup.publisher.finishRepair(setup.coordinator, setup.operation.id), /final differs|not settled/i)
  assert.equal(native.calls.length, 1)
  assert.equal((await setup.store.records("rebases").list()).length, 0)
  assert.equal((await setup.publisher.inspect(setup.operation.id)).phase, "conflict")
})

for (const action of ["cancel", "index", "outside", "markers", "target"]) test(`conflict continuation refuses ${action} before staging its resolution`, async (t) => {
  const setup = await conflictTask(t)
  const native = await repairReady(setup, action === "markers" ? { content: "<<<<<<< ours\nnot resolved\n=======\nother\n>>>>>>> theirs\n" } : undefined)
  assert.ok(!native.result?.error, native.result?.error)
  if (action === "cancel") await setup.broker.cancel(setup.coordinator, setup.task.id)
  if (action === "index") await runGit(setup.task.worktree, ["add", "src/api/app.js"])
  if (action === "outside") await writeFile(path.join(setup.task.worktree, "src/api/other.js"), "unrecorded\n")
  if (action === "target") await setup.git(["reset", "--hard", setup.task.baseCommit])
  const index = (await runGit(setup.task.worktree, ["ls-files", "--stage", "-z"])).toString("utf8")
  if (action === "markers") assert.equal((await setup.publisher.finishRepair(setup.coordinator, setup.operation.id)).phase, "conflict")
  if (action !== "markers") await assert.rejects(setup.publisher.finishRepair(setup.coordinator, setup.operation.id), /no longer owns|index.*changed|unrecorded path|ancestry changed/i)
  assert.equal((await runGit(setup.task.worktree, ["ls-files", "--stage", "-z"])).toString("utf8"), index)
  assert.equal((await setup.store.records("rebases").list()).length, 0)
  assert.equal(native.calls.length, 1)
})

for (const boundary of ["repair-verified", "continuing", "git-verified", "base-published", "candidate-published"]) test(`conflict recovery at ${boundary} preserves authority and never replays native repair`, async (t) => {
  let crashed = false
  const setup = await conflictTask(t, { afterPhase: (phase) => {
    if (!crashed && phase === boundary) { crashed = true; throw new Error(`Stop at ${boundary}`) }
  } })
  const native = await repairReady(setup)
  assert.ok(!native.result?.error, native.result?.error)
  await assert.rejects(setup.publisher.finishRepair(setup.coordinator, setup.operation.id), /Stop at/)
  assert.equal((await setup.publisher.inspect(setup.operation.id)).phase, boundary)
  const recovered = await setup.run(setup.operation.id)
  assert.equal(recovered.phase, boundary === "continuing" ? "unknown" : "done")
  assert.equal(native.calls.length, 1)
  assert.equal((await setup.store.records("rebases").list()).length, boundary === "continuing" ? 0 : 1)
})
