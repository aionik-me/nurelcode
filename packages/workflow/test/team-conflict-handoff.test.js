import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { HOST } from "../src/lock.js"
import { rebaseTask } from "./fixtures/rebase-task.js"
import { scriptedRepair } from "./fixtures/conflict-repair-task.js"
import { createIntegrationWorker, enqueueIntegration } from "../src/team-integration-queue.js"

async function endedProcess() {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
  await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve) })
  assert.ok(Number.isSafeInteger(child.pid))
  return child.pid
}

async function conflictTask(t, options) {
  const setup = await rebaseTask(t, options)
  await setup.advance({ conflict: true })
  const operation = await setup.run((await setup.prepare()).id)
  assert.equal(operation.phase, "conflict")
  return { ...setup, operation }
}

async function oldOwner(setup, change = {}) {
  const prior = await setup.store.records("runners").read(`${setup.task.id}.json`)
  const record = { ...prior, pid: await endedProcess(), host: HOST, ...change }
  await setup.store.records("runners").write(`${setup.task.id}.json`, record)
  return record
}

test("a completed dead local coder transfers ownership before a fresh conflict grant, without replay", async (t) => {
  const setup = await conflictTask(t)
  const before = await setup.store.task(setup.task.id)
  const original = await setup.broker.runner.originalAdmission(before.id)
  const core = JSON.stringify((await setup.publisher.inspect(setup.operation.id)).core)
  const prior = await oldOwner(setup)
  await setup.broker.verifySettled(setup.coordinator, before.id)
  assert.deepEqual(await setup.store.records("runners").read(`${before.id}.json`), prior, "ordinary read-only settlement never adopts")
  let prompts = 0
  setup.client.session.prompt = async () => { prompts++; throw new Error("Grant preparation must not dispatch a model") }
  const intent = await setup.publisher.prepareRepair(setup.coordinator, setup.operation.id)
  const owner = await setup.store.records("runners").read(`${before.id}.json`)
  const after = await setup.store.task(before.id)
  assert.equal(owner.pid, process.pid)
  assert.equal(owner.host, HOST)
  assert.notEqual(owner.token, prior.token)
  assert.equal(owner.status, "idle")
  assert.equal(owner.activeAdmissionID, null)
  assert.equal(owner.nextSequence, prior.nextSequence)
  assert.deepEqual(await setup.broker.runner.originalAdmission(before.id), original)
  assert.equal(JSON.stringify((await setup.publisher.inspect(setup.operation.id)).core), core)
  assert.equal(intent.payload.originalAdmissionID, original.id)
  assert.equal(intent.payload.system, original.payload.system)
  assert.equal(after.state, "fixing")
  assert.equal(after.writeEpoch, before.writeEpoch + 1)
  assert.deepEqual(after.snapshot, before.snapshot)
  assert.deepEqual(after.counters, before.counters)
  assert.equal(after.deadlineAt, before.deadlineAt)
  assert.equal(prompts, 0)
})

test("a completed conflict repair can transfer after its driver ends before private continuation", async (t) => {
  const setup = await conflictTask(t)
  const before = await setup.store.task(setup.task.id)
  const calls = scriptedRepair(setup)
  const intent = await setup.publisher.prepareRepair(setup.coordinator, setup.operation.id)
  assert.equal((await setup.broker.startConflict(setup.coordinator, setup.operation.id)).started, true)
  assert.ok(!(await setup.broker.wait(setup.task.id))?.error)
  const input = await setup.broker.runner.latestCompletion(before.id)
  assert.equal(input.id, intent.payload.admissionID)
  const prior = await oldOwner(setup)
  await assert.rejects(setup.broker.verifyConflictSettled(setup.coordinator, setup.operation.id), /immutable admitted input|settled/)
  const done = await setup.publisher.finishRepair(setup.coordinator, setup.operation.id)
  assert.equal(done.phase, "done")
  const after = await setup.store.task(before.id)
  const owner = await setup.store.records("runners").read(`${before.id}.json`)
  assert.equal(owner.pid, process.pid)
  assert.notEqual(owner.token, prior.token)
  assert.equal(owner.status, "idle")
  assert.deepEqual(await setup.broker.runner.latestCompletion(before.id), input)
  assert.equal(after.state, "waiting-review")
  assert.equal(after.reviewID, null)
  assert.equal(after.writeEpoch, before.writeEpoch + 1)
  assert.deepEqual(after.snapshot, before.snapshot)
  assert.equal(after.deadlineAt, before.deadlineAt)
  assert.equal(after.counters.reviewRounds, before.counters.reviewRounds)
  assert.equal(calls.length, 1, "completed repair input is never replayed")
})

for (const kind of ["live-owner", "foreign-owner", "unconfirmed-stop", "stop-only", "unfinished-input"]) test(`closed-owner handoff refuses ${kind}`, async (t) => {
  const setup = await conflictTask(t)
  const before = await setup.store.task(setup.task.id)
  const original = await setup.broker.runner.originalAdmission(before.id)
  const change = {}
  if (kind === "live-owner") {
    const lockModule = new URL("../src/lock.js", import.meta.url).href
    const child = spawn(process.execPath, ["--input-type=module", "-e", `const { processMark } = await import(${JSON.stringify(lockModule)}); process.stdout.write(JSON.stringify(processMark()) + "\\n"); process.stdin.resume()`], { stdio: ["pipe", "pipe", "ignore"] })
    const closed = new Promise((resolve) => child.once("close", resolve))
    t.after(async () => { child.stdin.end(); await closed })
    const mark = await new Promise((resolve, reject) => {
      let buf = ""
      child.once("error", reject)
      child.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8")
        if (buf.includes("\n")) resolve(JSON.parse(buf.slice(0, buf.indexOf("\n"))))
      })
    })
    Object.assign(change, { pid: child.pid, ...mark })
  }
  // Another machine's record names that machine too: on macOS one naming this machine's identity is
  // this machine's under any host name (src/lock.js thisMachine).
  if (kind === "foreign-owner") Object.assign(change, { host: "fixture-foreign.invalid", machine: "f".repeat(32) })
  if (kind === "unconfirmed-stop") change.nativeStop = { status: "unconfirmed", detail: "Fixture unknown native stop", at: Date.now() }
  if (kind === "stop-only") change.stopOnly = true
  if (kind === "unfinished-input") {
    change.status = "interrupted"
    change.activeAdmissionID = original.id
    const { assistantID, completedAt, ...bound } = original
    await setup.store.records(`admissions/${before.id}`).write(`${original.id}.json`, { ...bound, status: "bound" })
  }
  const owner = await oldOwner(setup, change)
  let observations = 0
  setup.client.session.status = async () => { observations++; throw new Error("Unsettled metadata must be rejected first") }
  await assert.rejects(setup.publisher.prepareRepair(setup.coordinator, setup.operation.id), /settled|immutable admitted input|unconfirmed/)
  assert.deepEqual(await setup.store.records("runners").read(`${before.id}.json`), owner)
  assert.deepEqual(await setup.store.task(before.id), before)
  assert.equal((await setup.store.records("conflict-intents").list()).length, 0)
  assert.equal(observations, 0)
})

for (const kind of ["busy", "foreign-final", "pending-tool", "aborted-final"]) test(`closed-owner handoff requires fresh native proof: ${kind}`, async (t) => {
  const setup = await conflictTask(t)
  const before = await setup.store.task(setup.task.id)
  const owner = await oldOwner(setup)
  const messages = setup.client.session.messages
  if (kind === "busy") setup.client.session.status = async () => ({ data: { [before.sessionID]: { type: "busy" } } })
  setup.client.session.messages = async (args) => {
    const result = structuredClone(await messages(args))
    if (kind === "foreign-final") result.data[0].info.id = "msg_foreign_final"
    if (kind === "pending-tool") result.data[0].parts.push({ type: "tool", state: { status: "running" } })
    if (kind === "aborted-final") result.data[0].info.error = { name: "MessageAbortedError" }
    return result
  }
  await assert.rejects(setup.publisher.prepareRepair(setup.coordinator, setup.operation.id), /engine is not idle/)
  assert.deepEqual(await setup.store.records("runners").read(`${before.id}.json`), owner)
  assert.deepEqual(await setup.store.task(before.id), before)
  assert.equal((await setup.store.records("conflict-intents").list()).length, 0)
})

for (const kind of ["changed-token", "expired-proof", "late-claim"]) test(`closed-owner CAS refuses ${kind}`, async (t) => {
  const setup = await conflictTask(t)
  const before = await setup.store.task(setup.task.id)
  await oldOwner(setup)
  const proof = await setup.broker.verifySettled(setup.coordinator, before.id)
  const owner = await setup.store.records("runners").read(`${before.id}.json`)
  if (kind === "changed-token") await setup.store.records("runners").write(`${before.id}.json`, { ...owner, token: randomUUID() })
  if (kind === "expired-proof") proof.checkedAt = Date.now() - 6000
  if (kind === "late-claim") await setup.store.records(`tool-claims/${before.id}`).write("late.json", { status: "running" })
  const expected = await setup.store.records("runners").read(`${before.id}.json`)
  await assert.rejects(setup.broker.runner.adoptCompleted(proof), /changed|unconfirmed|drained/)
  assert.deepEqual(await setup.store.records("runners").read(`${before.id}.json`), expected)
  assert.deepEqual(await setup.store.task(before.id), before)
  assert.equal((await setup.store.records("conflict-intents").list()).length, 0)
})

test("a native change after owner transfer cannot grant edits; a new observation is required", async (t) => {
  const setup = await conflictTask(t)
  const before = await setup.store.task(setup.task.id)
  await oldOwner(setup)
  const original = await setup.broker.runner.originalAdmission(before.id)
  const messages = setup.client.session.messages
  let reads = 0
  setup.client.session.messages = async (args) => {
    const result = structuredClone(await messages(args))
    if (++reads === 2) result.data[0].parts.push({ type: "tool", state: { status: "running" } })
    return result
  }
  await assert.rejects(setup.publisher.prepareRepair(setup.coordinator, setup.operation.id), /engine is not idle/)
  assert.equal((await setup.store.records("runners").read(`${before.id}.json`)).pid, process.pid)
  assert.deepEqual(await setup.store.task(before.id), before)
  assert.deepEqual(await setup.broker.runner.originalAdmission(before.id), original)
  assert.equal((await setup.store.records("conflict-intents").list()).length, 0)
  setup.client.session.messages = messages
  assert.equal((await setup.publisher.prepareRepair(setup.coordinator, setup.operation.id)).status, "prepared")
})

for (const kind of ["unfinished-history", "unlinked-next-input"]) test(`completed-owner transfer refuses contradictory history: ${kind}`, async (t) => {
  const setup = await conflictTask(t)
  const original = await setup.broker.runner.originalAdmission(setup.task.id)
  scriptedRepair(setup)
  await setup.publisher.prepareRepair(setup.coordinator, setup.operation.id)
  await setup.broker.startConflict(setup.coordinator, setup.operation.id)
  assert.ok(!(await setup.broker.wait(setup.task.id))?.error)
  const before = await setup.store.task(setup.task.id)
  const input = await setup.broker.runner.latestCompletion(before.id)
  const owner = await oldOwner(setup)
  if (kind === "unfinished-history") {
    const { assistantID, completedAt, ...bound } = original
    await setup.store.records(`admissions/${before.id}`).write(`${original.id}.json`, { ...bound, status: "bound" })
  }
  if (kind === "unlinked-next-input") {
    const id = `admission-${randomUUID().replaceAll("-", "")}`
    const payload = { ...input.payload, sequence: owner.nextSequence, kind: "mail" }
    await setup.store.records(`admissions/${before.id}`).write(`${id}.json`, { version: 1, id, payload,
      digest: createHash("sha256").update(JSON.stringify(payload)).digest("hex"), status: "admitted", stage: "planning", messageID: null, createdAt: Date.now() })
  }
  await assert.rejects(setup.publisher.finishRepair(setup.coordinator, setup.operation.id), /admission history/)
  assert.deepEqual(await setup.store.records("runners").read(`${before.id}.json`), owner)
  assert.deepEqual(await setup.store.task(before.id), before)
  assert.deepEqual(await setup.broker.runner.latestCompletion(before.id), input)
  assert.equal((await setup.publisher.inspect(setup.operation.id)).phase, "conflict")
})

test("successive conflict grants retain the closed owner's inputs and frozen repair bound", async (t) => {
  const setup = await conflictTask(t, { candidateCommits: [{ "app.js": "candidate second\n" }] })
  const before = await setup.store.task(setup.task.id)
  const first = scriptedRepair(setup, { content: "resolved first\n", suffix: "_first" })
  await setup.publisher.prepareRepair(setup.coordinator, setup.operation.id)
  await setup.broker.startConflict(setup.coordinator, setup.operation.id)
  assert.ok(!(await setup.broker.wait(before.id))?.error)
  assert.equal((await setup.publisher.finishRepair(setup.coordinator, setup.operation.id)).phase, "conflict")
  const previous = await setup.broker.runner.latestCompletion(before.id)
  await oldOwner(setup)
  const second = scriptedRepair(setup, { content: "resolved second\n", suffix: "_second" })
  const intent = await setup.publisher.prepareRepair(setup.coordinator, setup.operation.id)
  assert.equal(intent.payload.fromEpoch, previous.payload.writeEpoch)
  assert.notEqual(intent.payload.admissionID, previous.id)
  assert.deepEqual(await setup.broker.runner.latestCompletion(before.id), previous)
  await setup.broker.startConflict(setup.coordinator, setup.operation.id)
  assert.ok(!(await setup.broker.wait(before.id))?.error)
  assert.equal((await setup.publisher.finishRepair(setup.coordinator, setup.operation.id)).phase, "done")
  const after = await setup.store.task(before.id)
  assert.deepEqual(after.snapshot, before.snapshot)
  assert.equal(after.deadlineAt, before.deadlineAt)
  assert.equal(after.writeEpoch, before.writeEpoch + 2)
  assert.equal(first.length + second.length, 2)
})

for (const stop of ["before-grant", "after-grant", "after-dispatch", "operator-held"]) test(`unknown conflict recovery respects the exact stage: ${stop}`, { timeout: 120000 }, async (t) => {
  const cleanup = []
  const paused = Promise.withResolvers()
  const entered = Promise.withResolvers()
  let setup
  t.after(async () => {
    paused.resolve()
    if (setup) await setup.broker.wait(setup.task.id)
    for (const action of cleanup.reverse()) await action()
  })
  setup = await rebaseTask({ after: (action) => cleanup.push(action) })
  await setup.advance({ conflict: true })
  const before = await setup.store.task(setup.task.id)
  const original = await setup.broker.runner.originalAdmission(before.id)
  const target = await setup.git(["rev-parse", "HEAD"])
  const calls = scriptedRepair(setup)
  const prompt = setup.client.session.prompt
  setup.client.session.prompt = async (args) => {
    const result = await prompt(args)
    entered.resolve()
    if (stop === "after-dispatch") await paused.promise
    return result
  }
  let injected = false
  const reviews = []
  const worker = createIntegrationWorker(setup.store, {
    settled: setup.broker.verifySettled,
    rebases: { ...setup.publisher, prepareRepair: async (...args) => {
      if (!injected && ["before-grant", "operator-held"].includes(stop)) { injected = true; throw new Error("Fixture stopped before conflict grant") }
      const result = await setup.publisher.prepareRepair(...args)
      if (!injected && stop === "after-grant") { injected = true; throw new Error("Fixture stopped after durable conflict grant") }
      return result
    } },
    conflicts: { settled: setup.broker.verifyConflictSettled, start: async (...args) => {
      const result = await setup.broker.startConflict(...args)
      if (!injected && stop === "after-dispatch") { injected = true; throw new Error("Fixture lost the dispatch response") }
      return result
    } },
    review: async (identity, input) => {
      const review = await setup.admissions.request(identity, input)
      reviews.push(review.id)
      return { reviewID: review.id }
    },
  })
  await enqueueIntegration(setup.store, setup.coordinator, before.id)
  await worker.drain()
  assert.equal((await setup.store.records("integration-queue").read(`${before.id}.json`)).status, "rebase-conflict")
  await worker.drain()
  const unknown = await setup.store.records("integration-queue").read(`${before.id}.json`)
  assert.equal(unknown.status, "unknown")
  assert.equal(unknown.outcome, "moved")
  if (stop === "operator-held") {
    await setup.store.records("integration-queue").write(`${before.id}.json`, { ...unknown, reason: "operator-held" })
    await worker.drain()
    assert.equal(calls.length, 0)
    assert.equal((await setup.store.task(before.id)).state, "integrating")
    assert.equal((await setup.store.records("conflict-intents").list()).length, 0)
    assert.equal(await setup.git(["rev-parse", "HEAD"]), target)
    return
  }
  if (stop === "after-dispatch") {
    await entered.promise
    const owner = await setup.store.records("runners").read(`${before.id}.json`)
    const admission = (await setup.broker.runner.inspect(before.id)).admission
    assert.equal(admission.status, "bound")
    await worker.drain()
    await worker.drain()
    assert.equal((await setup.store.records("integration-queue").read(`${before.id}.json`)).status, "unknown")
    assert.deepEqual(await setup.store.records("runners").read(`${before.id}.json`), owner)
    assert.deepEqual((await setup.broker.runner.inspect(before.id)).admission, admission)
    assert.equal(calls.length, 1, "unfinished admitted input is held, never automatically replayed")
    paused.resolve()
    assert.ok(!(await setup.broker.wait(before.id))?.error)
  }
  await oldOwner(setup)
  await worker.drain()
  assert.ok(!(await setup.broker.wait(before.id))?.error)
  await worker.drain()
  await worker.drain()
  const after = await setup.store.task(before.id)
  const queue = await setup.store.records("integration-queue").read(`${before.id}.json`)
  assert.equal(queue.status, "rebased", queue.detail)
  assert.equal(queue.requestedAt, unknown.requestedAt)
  assert.equal(after.state, "waiting-review")
  assert.notEqual(after.reviewID, before.reviewID)
  assert.equal(reviews.length, 1, "the changed candidate gets exactly one new independent review")
  assert.equal(after.writeEpoch, before.writeEpoch + 1)
  assert.deepEqual(after.snapshot, before.snapshot)
  assert.equal(after.deadlineAt, before.deadlineAt)
  assert.equal(after.counters.modelRequests, before.counters.modelRequests)
  assert.equal(after.counters.toolCalls, before.counters.toolCalls + 1)
  assert.equal(after.counters.reviewRounds, before.counters.reviewRounds + 1)
  assert.deepEqual(await setup.broker.runner.originalAdmission(before.id), original)
  assert.equal(calls.length, 1)
  assert.equal(await setup.git(["rev-parse", "HEAD"]), target, "main cannot change until the fresh review and checks pass")
})

for (const { stage, change, failedObservation = false } of [
  ...["grant-proof", "grant-publication", "start-proof", "first-admission", "completed-proof", "completed-publication", "git-continuation"]
    .flatMap((stage) => ["operator-held", "superseded"].map((change) => ({ stage, change }))),
  ...["grant-proof", "completed-proof"].flatMap((stage) => ["operator-held", "resolved"].map((change) => ({ stage, change, failedObservation: true }))),
]) test(`unknown conflict recovery fences ${change} at ${stage}${failedObservation ? " with failed observation" : ""}`, { timeout: 120000 }, async (t) => {
    const cleanup = []
    let setup
    t.after(async () => {
      if (setup) await setup.broker.wait(setup.task.id)
      for (const action of cleanup.reverse()) await action()
    })
    setup = await rebaseTask({ after: (action) => cleanup.push(action) })
    await setup.advance({ conflict: true })
    const calls = scriptedRepair(setup)
    let stopped = false
    const worker = createIntegrationWorker(setup.store, {
      settled: setup.broker.verifySettled,
      rebases: { ...setup.publisher, prepareRepair: async (...args) => {
        if (!stopped) { stopped = true; throw new Error("Fixture stopped before conflict grant") }
        return setup.publisher.prepareRepair(...args)
      } },
      conflicts: { settled: setup.broker.verifyConflictSettled, start: setup.broker.startConflict },
    })
    await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
    await worker.drain()
    await worker.drain()
    const queue = setup.store.records("integration-queue")
    const unknown = await queue.read(`${setup.task.id}.json`)
    assert.equal(unknown.status, "unknown")
    const [operation] = (await setup.store.records("rebase-operations").list())
    const id = operation.replace(/\.json$/, "")
    const completed = ["completed-proof", "completed-publication", "git-continuation"].includes(stage)
    if (completed) {
      await setup.publisher.prepareRepair(setup.coordinator, id)
      await setup.broker.startConflict(setup.coordinator, id)
      assert.ok(!(await setup.broker.wait(setup.task.id))?.error)
    }
    const before = await setup.store.task(setup.task.id)
    const owner = await oldOwner(setup)
    const input = await setup.broker.runner.latestCompletion(before.id)
    const originalCalls = calls.length
    const git = await setup.git(["rev-parse", "HEAD"])
    const changed = { ...unknown, ...(change === "operator-held" ? { reason: "operator-held" }
      : change === "resolved" ? { status: "stale", outcome: "failed", reason: "operator-reconciled" } : { requestedAt: unknown.requestedAt + 1 }) }
    let raced = false
    const race = async () => {
      if (raced) return
      raced = true
      await queue.write(`${before.id}.json`, changed)
    }
    const status = setup.client.session.status
    setup.client.session.status = async (...args) => {
      if (stage === "grant-proof" || stage === "completed-proof"
        || stage === "start-proof" && (await setup.store.task(before.id)).state === "fixing") await race()
      if (failedObservation && raced) return { error: { name: "FixtureObservationFailure", message: "Native observation failed after the queue changed" } }
      return status(...args)
    }
    const admit = setup.broker.runner.admit
    setup.broker.runner.admit = async (...args) => {
      if (stage === "first-admission") await race()
      return admit(...args)
    }
    const verify = setup.broker.verifySettled
    setup.broker.verifySettled = async (...args) => {
      const result = await verify(...args)
      if (stage === "grant-publication") await race()
      return result
    }
    let observations = 0
    const verifyConflict = setup.broker.verifyConflictSettled
    setup.broker.verifyConflictSettled = async (...args) => {
      const result = await verifyConflict(...args)
      observations++
      if (stage === "completed-publication" || stage === "git-continuation" && observations === 2) await race()
      return result
    }
    await worker.drain()
    await setup.broker.wait(before.id)
    const after = await setup.store.task(before.id)
    assert.equal(raced, true)
    assert.equal(calls.length, originalCalls, "a stale queue cannot authorize a new model dispatch")
    assert.equal(after.writeEpoch, before.writeEpoch + (["start-proof", "first-admission"].includes(stage) ? 1 : 0))
    assert.deepEqual(after.snapshot, before.snapshot)
    assert.deepEqual(after.counters, before.counters)
    assert.equal(after.deadlineAt, before.deadlineAt)
    assert.deepEqual(await setup.broker.runner.latestCompletion(before.id), input)
    assert.equal((await setup.store.records(`admissions/${before.id}`).list()).length, completed ? 2 : 1)
    assert.deepEqual(await queue.read(`${before.id}.json`), changed, "stale recovery cannot overwrite the hold or replacement")
    assert.equal(await setup.git(["rev-parse", "HEAD"]), git)
    assert.equal((await setup.publisher.inspect(id)).phase, stage === "git-continuation" ? "repair-verified" : "conflict")
    if (["grant-proof", "completed-proof"].includes(stage)) assert.deepEqual(await setup.store.records("runners").read(`${before.id}.json`), owner)
})
