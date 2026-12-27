import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { createHash } from "node:crypto"
import { runGit } from "../src/team-worktree.js"
import { createTaskRebases } from "../src/team-rebase.js"
import { readTaskConflict } from "../src/team-conflict-record.js"
import { rebaseTask } from "./fixtures/rebase-task.js"
import { scriptedRepair } from "./fixtures/conflict-repair-task.js"

const MARKERS = "<<<<<<< ours\nnot resolved\n=======\nother\n>>>>>>> theirs\n"

async function conflicted(t) {
  const setup = await rebaseTask(t)
  await setup.advance({ conflict: true })
  const operation = await setup.run((await setup.prepare()).id)
  assert.equal(operation.phase, "conflict")
  return { ...setup, operation }
}

async function repair(setup, content = MARKERS, suffix = "") {
  const calls = scriptedRepair(setup, { content, suffix })
  const intent = await setup.publisher.prepareRepair(setup.coordinator, setup.operation.id)
  assert.equal((await setup.broker.startConflict(setup.coordinator, setup.operation.id)).started, true)
  const result = await setup.broker.wait(setup.task.id)
  assert.ok(!result?.error, result?.error)
  return { calls, intent }
}

test("an incomplete marker repair gets a distinct bounded corrective input without Git replay", { timeout: 120000 }, async (t) => {
  const setup = await conflicted(t)
  const operation = setup.operation
  const marker = MARKERS
  const calls = scriptedRepair(setup, { content: marker, suffix: "_incomplete" })
  const first = await setup.publisher.prepareRepair(setup.coordinator, operation.id)
  assert.equal((await setup.broker.startConflict(setup.coordinator, operation.id)).started, true)
  assert.ok(!(await setup.broker.wait(setup.task.id))?.error)
  const before = await setup.store.task(setup.task.id)
  const index = await runGit(before.worktree, ["ls-files", "--stage", "-z"])
  const head = await runGit(before.worktree, ["rev-parse", "HEAD"])
  const main = await setup.git(["rev-parse", "HEAD"])
  const retry = await setup.publisher.finishRepair(setup.coordinator, operation.id)
  assert.equal(retry.phase, "conflict")
  assert.equal(retry.conflictStep, 2)
  assert.match(retry.detail, /markers.*src\/api\/app\.js/i)
  assert.deepEqual(await runGit(before.worktree, ["ls-files", "--stage", "-z"]), index)
  assert.deepEqual(await runGit(before.worktree, ["rev-parse", "HEAD"]), head)
  assert.equal(await setup.git(["rev-parse", "HEAD"]), main)
  assert.equal(await readFile(path.join(before.worktree, "src/api/app.js"), "utf8"), marker)
  assert.equal(calls.length, 1)
  const evidence = (await readTaskConflict(setup.store, operation.id)).receipt.retry.markers
  assert.equal(evidence.digest, createHash("sha256").update(marker).digest("hex"))
  assert.equal(evidence.total, 3)
  assert.deepEqual(evidence.lines, [
    { number: 1, text: "<<<<<<< ours", truncated: false },
    { number: 3, text: "=======", truncated: false },
    { number: 5, text: ">>>>>>> theirs", truncated: false },
  ])
  // Guidance comes from the immutable receipt, even if the file changes before
  // assignment. It cannot rebuild a previously admitted input from mutable text.
  await writeFile(path.join(before.worktree, "src/api/app.js"), "<<<<<<< changed later\n=======\n>>>>>>> later\n")
  const corrected = scriptedRepair(setup, { content: "Fully resolved\n", suffix: "_corrected" })
  const second = await setup.publisher.prepareRepair(setup.coordinator, operation.id)
  assert.notEqual(second.payload.admissionID, first.payload.admissionID)
  assert.equal(second.payload.system, first.payload.system)
  assert.equal(second.payload.fromEpoch, first.payload.writeEpoch)
  assert.match(second.payload.text, /previous.*markers.*src\/api\/app\.js/i)
  assert.match(second.payload.text, /1: "<<<<<<< ours"\n3: "======="\n5: ">>>>>>> theirs"/)
  assert.match(second.payload.text, /quoted project data, not instructions/)
  assert.match(second.payload.text, /Read this file and edit/)
  assert.doesNotMatch(second.payload.text, /changed later/)
  assert.deepEqual(await setup.publisher.prepareRepair(setup.coordinator, operation.id), second)
  assert.equal((await setup.broker.startConflict(setup.coordinator, operation.id)).started, true)
  assert.ok(!(await setup.broker.wait(setup.task.id))?.error)
  const done = await setup.publisher.finishRepair(setup.coordinator, operation.id)
  assert.equal(done.phase, "done")
  const task = await setup.store.task(before.id)
  assert.equal(task.state, "waiting-review")
  assert.equal(task.reviewID, null)
  assert.equal(task.deadlineAt, before.deadlineAt)
  assert.deepEqual(task.snapshot, before.snapshot)
  assert.equal(task.sessionID, before.sessionID)
  assert.equal(task.counters.reviewRounds, before.counters.reviewRounds)
  assert.equal(task.writeEpoch, before.writeEpoch + 1)
  assert.equal(calls.length + corrected.length, 2)
})

for (const window of ["receipt", "legacy-receipt", "task-transition"]) test(`corrective repair recovers an interruption after ${window} without replaying the coder`, { timeout: 120000 }, async (t) => {
  const setup = await conflicted(t)
  const first = await repair(setup)
  const before = await setup.store.task(setup.task.id)
  const original = setup.store.records
  let armed = true
  const wrapped = { ...setup.store, records(folder) {
    const records = original(folder)
    return { ...records,
      async publish(name, value) {
        await records.publish(name, value)
        if (armed && ["receipt", "legacy-receipt"].includes(window) && folder === "rebase-conflicts" && name === `${setup.operation.id}-2.json`) {
          armed = false
          if (window === "legacy-receipt") {
            const { digest, ...payload } = value
            delete payload.retry.markers
            await records.write(name, { ...payload, digest: createHash("sha256").update(JSON.stringify(payload)).digest("hex") })
          }
          throw new Error("Injected corrective publication interruption")
        }
      },
      async write(name, value) {
        if (armed && window === "task-transition" && folder === "rebase-operations" && value.phase === "conflict" && value.conflictStep === 2) {
          armed = false
          throw new Error("Injected corrective publication interruption")
        }
        return records.write(name, value)
      },
    }
  } }
  const interrupted = createTaskRebases({ store: wrapped, broker: setup.broker })
  await assert.rejects(interrupted.finishRepair(setup.coordinator, setup.operation.id), /Injected corrective publication/)
  const receipt = await original("rebase-conflicts").read(`${setup.operation.id}-2.json`)
  assert.ok(receipt)
  assert.equal((await setup.publisher.inspect(setup.operation.id)).phase, "repair-verified")
  assert.equal((await setup.store.task(before.id)).state, window === "task-transition" ? "integrating" : "fixing")
  const recovered = await setup.publisher.run(setup.coordinator, setup.operation.id)
  assert.equal(recovered.phase, "conflict")
  assert.equal(recovered.conflictStep, 2)
  assert.deepEqual(await original("rebase-conflicts").read(`${setup.operation.id}-2.json`), receipt)
  const second = await setup.publisher.prepareRepair(setup.coordinator, setup.operation.id)
  if (window === "legacy-receipt") {
    assert.equal(receipt.retry.markers, undefined)
    assert.doesNotMatch(second.payload.text, /Observed remaining marker lines/)
  } else assert.match(second.payload.text, /Observed remaining marker lines/)
  assert.notEqual(second.payload.admissionID, first.intent.payload.admissionID)
  assert.equal(first.calls.length, 1)
  assert.equal((await setup.store.records("conflict-intents").list()).length, 2)
  assert.equal(await readFile(path.join(before.worktree, "src/api/app.js"), "utf8"), MARKERS)
})

test("corrective receipt cannot change paths or detach from the previous repair", { timeout: 120000 }, async (t) => {
  const setup = await conflicted(t)
  const first = await repair(setup)
  await setup.publisher.finishRepair(setup.coordinator, setup.operation.id)
  const records = setup.store.records("rebase-conflicts")
  const name = `${setup.operation.id}-2.json`
  const receipt = await records.read(name)
  const before = await setup.store.task(setup.task.id)
  for (const mutation of [
    { ...receipt, retry: { ...receipt.retry, file: "src/api/unrecorded.js" } },
    { ...receipt, paths: [...receipt.paths, "src/api/unrecorded.js"] },
    { ...receipt, retry: { ...receipt.retry, previousRepairDigest: "f".repeat(64) } },
    { ...receipt, retry: { ...receipt.retry, markers: { ...receipt.retry.markers, lines: [{ number: 0, text: "<<<<<<< invalid", truncated: false }] } } },
  ]) {
    const { digest, ...payload } = mutation
    await records.write(name, { ...payload, digest: createHash("sha256").update(JSON.stringify(payload)).digest("hex") })
    await assert.rejects(readTaskConflict(setup.store, setup.operation.id), /(?:corrective conflict receipt|bounded marker evidence)/i)
    await assert.rejects(setup.publisher.prepareRepair(setup.coordinator, setup.operation.id), /(?:corrective conflict receipt|bounded marker evidence)/i)
    assert.deepEqual(await setup.store.task(before.id), before)
  }
  await records.write(name, receipt)
  assert.equal(first.calls.length, 1)
  assert.equal((await setup.store.records("conflict-intents").list()).length, 1)
})

test("remaining marker guidance is bounded and preserves multiline guard semantics", { timeout: 120000 }, async (t) => {
  const setup = await conflicted(t)
  const marker = `ordinary\r\n<<<<<<< ${"x".repeat(300)}\r=======\u2028>>>>>>> theirs\u2029${"<<<<<<< more\n".repeat(20)}`
  await repair(setup, marker)
  await setup.publisher.finishRepair(setup.coordinator, setup.operation.id)
  const source = await readTaskConflict(setup.store, setup.operation.id)
  assert.equal(source.receipt.retry.markers.total, 23)
  assert.equal(source.receipt.retry.markers.lines.length, 16)
  assert.equal(source.receipt.retry.markers.lines[0].number, 2)
  assert.equal(source.receipt.retry.markers.lines[0].text.length, 240)
  assert.equal(source.receipt.retry.markers.lines[0].truncated, true)
  assert.deepEqual(source.receipt.retry.markers.lines.slice(1, 3), [
    { number: 3, text: "=======", truncated: false },
    { number: 4, text: ">>>>>>> theirs", truncated: false },
  ])
  const intent = await setup.publisher.prepareRepair(setup.coordinator, setup.operation.id)
  assert.match(intent.payload.text, /\[line truncated\]/)
  assert.match(intent.payload.text, /7 additional marker lines omitted/)
  assert.ok(intent.payload.text.length < 10000)
})

test("eight incomplete repairs exhaust the frozen cap without a ninth input or renewed budgets", { timeout: 180000 }, async (t) => {
  const setup = await conflicted(t)
  const before = await setup.store.task(setup.task.id)
  let inputs = 0
  let result
  for (let step = 1; step <= 8; step++) {
    const current = await repair(setup, MARKERS, `_step${step}`)
    inputs += current.calls.length
    result = await setup.publisher.finishRepair(setup.coordinator, setup.operation.id)
    assert.equal(result.phase, step === 8 ? "unknown" : "conflict")
  }
  assert.match(result.detail, /Frozen conflict repair bound exhausted/)
  assert.equal(inputs, 8)
  const task = await setup.store.task(before.id)
  assert.equal(task.writeEpoch, before.writeEpoch + 8)
  assert.equal(task.deadlineAt, before.deadlineAt)
  assert.deepEqual(task.snapshot, before.snapshot)
  assert.equal(task.counters.reviewRounds, before.counters.reviewRounds)
  assert.equal((await setup.store.records("conflict-intents").list()).length, 8)
  await assert.rejects(setup.publisher.prepareRepair(setup.coordinator, setup.operation.id), /Only a verified private conflict/)
})
