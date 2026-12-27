import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { hostname } from "node:os"
import { setTimeout } from "node:timers/promises"
import { createReviewChecks, reviewCheckIdentity } from "../src/team-review-checks.js"
import { reviewCheckTask } from "./fixtures/review-check-task.js"
import { TEST_GATE_WAIT, finishTestGate, inspectTestGates, reconcileTestGates, reserveTestGate, resetTestGate, waitForTestGate } from "../src/team-test-gates.js"
import { processGroupGone, runBoundedCommand } from "../src/team-command.js"
import { createGateWatch } from "../src/team-gate-watch.js"
import { readTeamLog } from "../src/team-log.js"
import { reviewTask } from "./fixtures/review-task.js"
import { notifyFlakyTest } from "../src/team-reminders.js"
import { readInbox } from "../src/team-mail.js"
import { rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { processMark } from "../src/lock.js"
import { commandResult } from "./fixtures/command-result.js"

async function queuedOrEntered(setup, entered) {
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    const gate = await setup.store.records("test-gates").read("active.json")
    if (gate?.claims.some((claim) => claim.reviewID === setup.review.id && claim.state === "waiting")) return
    if (await Promise.race([entered.then(() => true), setTimeout(25).then(() => false)])) return
  }
  assert.fail("second check neither queued nor entered its command")
}

test("one failed exact-candidate gate retries once, retains both runs and reuses its flaky pass", async (t) => {
  const setup = await reviewCheckTask(t)
  const calls = []
  const checks = createReviewChecks({ store: setup.store, run: async (input) => {
    calls.push(input)
    return commandResult(calls.length === 1 ? 1 : 0)
  } })
  const checked = await checks.execute(setup.review.id, "test")
  assert.equal(checked.status, "passed")
  assert.equal(checked.flaky, true)
  assert.equal(checked.previousAttempts.length, 1)
  assert.equal(checked.previousAttempts[0].status, "failed")
  assert.equal(checked.previousAttempts[0].result.code, 1)
  assert.deepEqual(checked.previousAttempts[0].candidate, checked.candidate)
  assert.equal(checked.previousAttempts[0].deadlineAt, checked.deadlineAt)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0], calls[1], "retry uses the identical directory, command and original deadline")
  assert.deepEqual(await checks.execute(setup.review.id, "test"), checked)
  assert.equal(calls.length, 2)
})

test("two verified failures exhaust the retry across new check instances", async (t) => {
  const setup = await reviewCheckTask(t)
  const calls = []
  const run = async (input) => { calls.push(input); return commandResult(1) }
  const failed = await createReviewChecks({ store: setup.store, run }).execute(setup.review.id, "test")
  assert.equal(calls.length, 2)
  assert.equal(failed.status, "failed")
  assert.equal(failed.flaky, false)
  assert.equal(failed.previousAttempts.length, 1)
  assert.deepEqual(await createReviewChecks({ store: setup.store, run }).execute(setup.review.id, "test"), failed)
  assert.equal(calls.length, 2, "resume cannot grant a third test run")
})

test("independent tasks and check instances share the default workspace test gate", async (t) => {
  const first = await reviewCheckTask(t)
  const second = await reviewCheckTask(t, { workspace: first.workspace, testConcurrency: 2 })
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const calls = []
  const secondEntered = Promise.withResolvers()
  const running = createReviewChecks({ store: first.store, run: async () => {
    calls.push("first")
    entered.resolve()
    await release.promise
    return commandResult()
  } }).execute(first.review.id, "test")
  await entered.promise
  const waiting = createReviewChecks({ store: second.store, run: async () => { calls.push("second"); secondEntered.resolve(); return commandResult() } }).execute(second.review.id, "test")
  try {
    await queuedOrEntered(second, secondEntered.promise)
    assert.deepEqual(calls, ["first"], "a second exact candidate waits before command dispatch")
    assert.equal(await second.folder.read("test.json"), undefined, "waiting is not recorded as a launched shell")
  } finally {
    release.resolve()
    await Promise.allSettled([running, waiting])
  }
  assert.equal((await running).status, "passed")
  assert.equal((await waiting).status, "passed")
  assert.deepEqual(calls, ["first", "second"])
})

test("a configured workspace cap of two permits two independent tests", async (t) => {
  const first = await reviewCheckTask(t, { testConcurrency: 2 })
  const second = await reviewCheckTask(t, { workspace: first.workspace, testConcurrency: 2 })
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const calls = []
  const run = async () => { calls.push(1); if (calls.length === 2) entered.resolve(); await release.promise; return commandResult() }
  const operations = [first, second].map((setup) => createReviewChecks({ store: setup.store, run }).execute(setup.review.id, "test"))
  const timeout = new AbortController()
  try { await Promise.race([entered.promise, setTimeout(10000, undefined, { signal: timeout.signal }).then(() => assert.fail("second gate never admitted"))]) }
  finally { timeout.abort(); release.resolve(); await Promise.allSettled(operations) }
  assert.equal(calls.length, 2)
  assert.ok((await Promise.all(operations)).every((record) => record.status === "passed"))
})

test("unknown command cleanup keeps workspace capacity and an aborted waiter never launches", async (t) => {
  const first = await reviewCheckTask(t)
  const second = await reviewCheckTask(t, { workspace: first.workspace })
  let calls = 0
  await assert.rejects(createReviewChecks({ store: first.store, run: async () => {
    calls++
    throw Object.assign(new Error("owned group cleanup unknown"), { code: "NUREL_COMMAND_CLEANUP_UNKNOWN", processGroupPID: 123 })
  } }).execute(first.review.id, "test"), /cleanup unknown/)
  const controller = new AbortController()
  const entered = Promise.withResolvers()
  const waiting = createReviewChecks({ store: second.store, run: async () => { calls++; entered.resolve(); return commandResult() } }).execute(second.review.id, "test", { signal: controller.signal })
  const stopped = assert.rejects(waiting, /wait cancelled/)
  void stopped.catch(() => {})
  await queuedOrEntered(second, entered.promise)
  controller.abort(new Error("wait cancelled"))
  await stopped
  assert.equal(calls, 1)
  assert.equal(await second.folder.read("test.json"), undefined)
  assert.equal((await second.store.task(second.task.id)).deadlineAt, second.task.deadlineAt)
})

test("unknown outcomes are never automatically retried", async (t) => {
  const setup = await reviewCheckTask(t)
  let calls = 0
  const checks = createReviewChecks({ store: setup.store, run: async () => { calls++; throw new Error("lost command completion") } })
  await assert.rejects(checks.execute(setup.review.id, "test"), /lost command completion/)
  await assert.rejects(checks.execute(setup.review.id, "test"), /unconfirmed/)
  assert.equal(calls, 1)
  assert.equal((await setup.folder.read("test.json")).status, "unknown")
})

test("a stopped command whose checkout changed frees capacity without retrying or granting a pass", async (t) => {
  const first = await reviewCheckTask(t)
  const second = await reviewCheckTask(t, { workspace: first.workspace })
  let calls = 0
  await assert.rejects(createReviewChecks({ store: first.store, run: async () => {
    calls++
    await writeFile(path.join(first.review.directory, "src/api/app.js"), "changed while running\n")
    return commandResult(1)
  } }).execute(first.review.id, "test"), /changed/)
  assert.equal(calls, 1)
  assert.equal((await first.folder.read("test.json")).status, "invalidated")
  assert.equal((await createReviewChecks({ store: second.store, run: async () => { calls++; return commandResult() } }).execute(second.review.id, "test")).status, "passed")
  assert.equal(calls, 2)
})

test("an explicit unknown gate reset frees capacity without retrying its command or creating test evidence", async (t) => {
  const first = await reviewCheckTask(t)
  const second = await reviewCheckTask(t, { workspace: first.workspace })
  await assert.rejects(createReviewChecks({ store: first.store, run: async () => { throw new Error("lost completion") } }).execute(first.review.id, "test"), /lost completion/)
  const [claim] = await inspectTestGates(first.store)
  assert.equal(claim.state, "unknown")
  assert.throws(() => resetTestGate(first.store, { id: claim.id }), /assume-stopped/)
  const before = await first.folder.read("test.json")
  const reset = await resetTestGate(first.store, { id: claim.id, assumeStopped: true })
  assert.equal(reset.commandCompletionVerified, false)
  assert.deepEqual(await resetTestGate(first.store, { id: claim.id, assumeStopped: true }), reset)
  assert.deepEqual(await first.folder.read("test.json"), before)
  assert.deepEqual(await inspectTestGates(first.store), [])
  assert.equal((await createReviewChecks({ store: second.store, run: async () => commandResult() }).execute(second.review.id, "test")).status, "passed")
})

test("an operator reset fences an old command's eventual success", async (t) => {
  const setup = await reviewCheckTask(t)
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const running = createReviewChecks({ store: setup.store, run: async () => { entered.resolve(); await release.promise; return commandResult() } }).execute(setup.review.id, "test")
  const stopped = assert.rejects(running, /reset by an operator/)
  await entered.promise
  const [claim] = await inspectTestGates(setup.store)
  await resetTestGate(setup.store, { id: claim.id, assumeStopped: true })
  release.resolve()
  await stopped
  assert.equal((await setup.folder.read("test.json")).status, "invalidated")
})

test("a flaky pass produces one durable coordinator notice and retains the original allowance", async (t) => {
  const setup = await reviewTask(t)
  const task = await setup.store.task(setup.task.id)
  if (task.state === "waiting-review") await setup.state("reviewing")
  await setup.state("approved")
  await setup.state("testing")
  let calls = 0
  const checked = await createReviewChecks({ store: setup.store, run: async () => commandResult(++calls === 1 ? 1 : 0) }).execute(setup.review.id, "test")
  assert.equal(checked.flaky, true)
  await setup.state("ready")
  const ready = await setup.store.task(setup.task.id)
  const sent = await notifyFlakyTest(setup.store, ready)
  assert.ok(sent.id)
  assert.equal(await notifyFlakyTest(setup.store, ready), undefined)
  const inbox = await readInbox(setup.store, await setup.store.actor(setup.coordinator))
  const notices = inbox.messages.filter((message) => /flaky test gate/.test(message.body))
  assert.equal(notices.length, 1)
  assert.match(notices[0].body, /first broker test failed.*one retry passed/)
  assert.ok(notices[0].body.includes(ready.candidate.commit))
  assert.equal(ready.deadlineAt, task.deadlineAt)
  assert.deepEqual(ready.counters, task.counters)
})

test("retry history is validated before a cached pass can be reused", async (t) => {
  const setup = await reviewCheckTask(t)
  let calls = 0
  const checks = createReviewChecks({ store: setup.store, run: async () => commandResult(++calls === 1 ? 1 : 0) })
  await checks.execute(setup.review.id, "test")
  const record = await setup.folder.read("test.json")
  record.previousAttempts[0].candidate = { ...record.candidate, commit: record.base.commit }
  await setup.folder.write("test.json", record)
  await assert.rejects(checks.execute(setup.review.id, "test"), /Damaged exact-candidate/)
  assert.equal(calls, 2)
})

test("workspace test admission also holds across an independently opened Node process", async (t) => {
  const first = await reviewCheckTask(t)
  const second = await reviewCheckTask(t, { workspace: first.workspace })
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const running = createReviewChecks({ store: first.store, run: async () => { entered.resolve(); await release.promise; return commandResult() } }).execute(first.review.id, "test")
  await entered.promise
  const childEntered = Promise.withResolvers()
  const source = `import { teamStore } from ${JSON.stringify(new URL("../src/team-store.js", import.meta.url).href)};
    import { createReviewChecks } from ${JSON.stringify(new URL("../src/team-review-checks.js", import.meta.url).href)};
    const store = await teamStore(process.argv[1]);
    const checks = createReviewChecks({ store, run: async () => {
      process.stdout.write('entered\\n'); await new Promise(resolve => process.stdin.once('data', resolve));
      process.stdin.pause(); return ${JSON.stringify(commandResult())};
    }});
    await checks.execute(process.argv[2], 'test');`
  const child = spawn(process.execPath, ["--input-type=module", "-e", source, first.workspace, second.review.id], { stdio: ["pipe", "pipe", "pipe"] })
  const output = { stdout: "", stderr: "" }
  child.stdout.on("data", (chunk) => { output.stdout += chunk; if (output.stdout.includes("entered")) childEntered.resolve() })
  child.stderr.on("data", (chunk) => { output.stderr += chunk })
  const ended = new Promise((resolve, reject) => { child.on("error", reject); child.on("close", resolve) })
  try {
    await queuedOrEntered(second, childEntered.promise)
    assert.equal(output.stdout, "", "the other process cannot dispatch while this workspace's gate is held")
  } finally {
    release.resolve()
    await running
    child.stdin.end("finish\n")
  }
  assert.equal(await ended, 0, output.stderr)
  assert.match(output.stdout, /entered/)
  assert.equal((await second.folder.read("test.json")).status, "passed")
})

test("a completed receipt arriving while a check waits withdraws its unused gate claim", async (t) => {
  const setup = await reviewCheckTask(t)
  const receipt = await createReviewChecks({ store: setup.store, run: async () => commandResult() }).execute(setup.review.id, "test")
  // Reproduce delayed visibility/publication of an already completed exact check.
  await rm(path.join(setup.store.directory, "review-checks", setup.review.id, "test.json"))
  const blocker = await reviewCheckTask(t, { workspace: setup.workspace })
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const running = createReviewChecks({ store: blocker.store, run: async () => { entered.resolve(); await release.promise; return commandResult() } }).execute(blocker.review.id, "test")
  await entered.promise
  const waiting = createReviewChecks({ store: setup.store, run: async () => assert.fail("completed command was replayed") }).execute(setup.review.id, "test")
  try {
    await queuedOrEntered(setup, new Promise(() => {}))
    await setup.folder.write("test.json", receipt)
    assert.deepEqual(await waiting, receipt)
    assert.equal((await inspectTestGates(setup.store)).some((claim) => claim.reviewID === setup.review.id), false)
  } finally {
    release.resolve()
    await Promise.allSettled([running, waiting])
  }
})

test("a waiter whose process died never holds the queue head", async (t) => {
  const setup = await reviewCheckTask(t)
  const dead = await new Promise((resolve) => { const child = spawn(process.execPath, ["-e", ""]); child.on("exit", () => resolve(child.pid)) })
  const stale = { id: "a".repeat(32), reviewID: `review-${"a".repeat(32)}`, taskID: `task-${"a".repeat(32)}`, identityHash: "a".repeat(64),
    state: "waiting", limit: 1, ownerPID: dead, requestedAt: 1, deadlineAt: Date.now() + 3600000 }
  await setup.store.records("test-gates").write("active.json", { version: 1, claims: [stale] })
  const calls = []
  const checked = await createReviewChecks({ store: setup.store, run: async () => { calls.push(1); return commandResult() } }).execute(setup.review.id, "test")
  assert.equal(checked.status, "passed")
  assert.equal(calls.length, 1)
  assert.deepEqual(await inspectTestGates(setup.store), [])
})

const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const deadPID = () => new Promise((resolve) => { const child = spawn(process.execPath, ["-e", ""]); child.on("exit", () => resolve(child.pid)) })

async function until(condition, what) {
  for (const deadline = Date.now() + 20000; Date.now() < deadline; await setTimeout(25)) {
    const value = await condition()
    if (value) return value
  }
  assert.fail(`timed out waiting until ${what}`)
}

test("a waiting claim nobody asks for leaves the head of the line once unseen for the timeout, though its owner lives", async (t) => {
  const setup = await reviewCheckTask(t)
  const now = Date.now()
  const waiting = (n, fields) => ({ id: n.repeat(32), reviewID: `review-${n.repeat(32)}`, taskID: `task-${n.repeat(32)}`, identityHash: n.repeat(64),
    state: "waiting", limit: 1, ownerPID: process.pid, deadlineAt: now + 3600000, ...fields })
  // Owners alive and task deadlines an hour away: either claim used to hold the head for that hour.
  const legacy = waiting("a", { requestedAt: now - 60000 })
  const abandoned = waiting("b", { requestedAt: now - 50000, seenAt: now - TEST_GATE_WAIT.staleMs + 2000 })
  await setup.store.records("test-gates").write("active.json", { version: 1, claims: [legacy, abandoned] })
  const calls = []
  const checked = createReviewChecks({ store: setup.store, run: async () => { calls.push(Date.now()); return commandResult() } })
    .execute(setup.review.id, "test", { signal: AbortSignal.timeout(TEST_GATE_WAIT.staleMs / 2) })
  void checked.catch(() => {})
  const line = await until(async () => {
    const claims = await inspectTestGates(setup.store)
    return claims.some((claim) => claim.reviewID === setup.review.id) && claims
  }, "the check waits in line")
  assert.deepEqual(line.map((claim) => claim.id).slice(0, 1), [abandoned.id], "an older NurelCode's claim, requested over the timeout ago, is gone at once")
  assert.equal(line.length, 2)
  const mine = line.find((claim) => claim.reviewID === setup.review.id)
  assert.equal(mine.host, hostname())
  assert.ok(Number.isSafeInteger(mine.seenAt))
  assert.equal((await checked).status, "passed")
  assert.equal(calls.length, 1)
  assert.ok(calls[0] >= abandoned.seenAt + TEST_GATE_WAIT.staleMs, "the abandoned head is dropped only once unseen for the timeout")
  assert.deepEqual(await inspectTestGates(setup.store), [])
})

test("a check asking again under a new gate id supersedes its own older waiting claim, never a running or unknown one", async (t) => {
  const setup = await reviewCheckTask(t)
  const task = await setup.store.task(setup.task.id)
  const identityHash = hash(reviewCheckIdentity(task, setup.review, "test"))
  // Left behind by an earlier try of this same check whose cleanup did not finish; its owner (this
  // process) lives and it was seen just now, so only superseding frees the line in time.
  const left = { id: "c".repeat(32), reviewID: setup.review.id, taskID: task.id, identityHash, state: "waiting", limit: 1, ownerPID: process.pid,
    requestedAt: Date.now() - 5000, seenAt: Date.now(), deadlineAt: task.deadlineAt }
  await setup.store.records("test-gates").write("active.json", { version: 1, claims: [left] })
  const calls = []
  const checked = await createReviewChecks({ store: setup.store, run: async () => { calls.push(1); return commandResult() } })
    .execute(setup.review.id, "test", { signal: AbortSignal.timeout(TEST_GATE_WAIT.staleMs / 3) })
  assert.equal(checked.status, "passed")
  assert.equal(calls.length, 1)
  assert.deepEqual(await inspectTestGates(setup.store), [])
  const reserve = (claim) => setup.store.withStoreLock(() => reserveTestGate(setup.store, claim))
  const unknown = { ...left, id: "d".repeat(32), state: "unknown", requestedAt: Date.now() - 7000 }
  const other = { ...left, id: "e".repeat(32), reviewID: `review-${"e".repeat(32)}`, identityHash: "e".repeat(64), requestedAt: Date.now() - 6000 }
  await setup.store.records("test-gates").write("active.json", { version: 1, claims: [unknown, left, other] })
  const newer = { ...left, id: "f".repeat(32), requestedAt: Date.now() }
  assert.equal(await reserve(newer), false, "the unknown claim still holds the gate")
  assert.deepEqual((await inspectTestGates(setup.store)).map((claim) => claim.id), [unknown.id, other.id, newer.id])
  assert.equal(await reserve(left), false)
  assert.deepEqual((await inspectTestGates(setup.store)).map((claim) => claim.id).sort(), [unknown.id, other.id, newer.id, left.id].sort(),
    "an older claim asking again takes its place back without displacing the newer one")
})

test("waiters pause longer while the head stays, start over when it changes, and a finish here wakes the head at once", async (t) => {
  const setup = await reviewCheckTask(t)
  const claim = (n, offset) => ({ id: n.repeat(32), reviewID: `review-${n.repeat(32)}`, taskID: `task-${n.repeat(32)}`, identityHash: n.repeat(64),
    limit: 1, ownerPID: process.pid, requestedAt: Date.now() + offset, deadlineAt: Date.now() + 3600000 })
  const [running, head, behind] = [claim("1", 0), claim("2", 1), claim("3", 2)]
  const reserve = (item) => setup.store.withStoreLock(() => reserveTestGate(setup.store, item))
  const pause = async (item) => {
    const started = performance.now()
    await waitForTestGate(item.id, { until: Date.now() + 60000 })
    return performance.now() - started
  }
  assert.equal(await reserve(running), true)
  assert.equal(await reserve(head), false)
  assert.equal(await reserve(behind), false)
  const backOff = async (item) => {
    const pauses = []
    for (let turn = 0; turn < 5; turn++) {
      pauses.push(await pause(item))
      assert.equal(await reserve(item), false)
    }
    return pauses
  }
  const [heads, behinds] = await Promise.all([backOff(head), backOff(behind)])
  for (const pauses of [heads, behinds]) pauses.forEach((ms, turn) => assert.ok(ms >= Math.min(TEST_GATE_WAIT.maxMs, TEST_GATE_WAIT.minMs * 2 ** turn) - 5, `pause ${turn}: ${ms} ms`))
  // Both now pause 1.6 s. A finish in this process ends the head's pause at once.
  const woken = pause(head)
  await setTimeout(50)
  await setup.store.withStoreLock(() => finishTestGate(setup.store, running.id, { stopped: true }))
  assert.ok(await woken < TEST_GATE_WAIT.maxMs / 2, "the head is woken, not left to its 1.6 s pause")
  assert.equal(await reserve(head), true)
  // The head changed for the one behind (now first in line itself): its pause starts over.
  assert.equal(await reserve(behind), false)
  assert.ok(await pause(behind) < TEST_GATE_WAIT.maxMs / 2)
  await setup.store.withStoreLock(() => finishTestGate(setup.store, head.id, { stopped: true }))
  assert.equal(await reserve(behind), true)
  await setup.store.withStoreLock(() => finishTestGate(setup.store, behind.id, { stopped: true }))
  // An aborted pause ends with its caller's reason.
  const controller = new AbortController()
  const aborted = assert.rejects(waitForTestGate(head.id, { until: Date.now() + 60000, signal: controller.signal }), /stop waiting/)
  controller.abort(new Error("stop waiting"))
  await aborted
})

// A NurelCode process of its own starts this check's gate test (a real command, through
// runBoundedCommand) and is killed mid-run, as a restart kills it. Resolves to the running check
// record once it names its command's process group; the command itself is left running.
async function vanishedRun(t, setup, { failFirst = false } = {}) {
  const module = (name) => JSON.stringify(new URL(`../src/${name}`, import.meta.url).href)
  const source = `import { teamStore } from ${module("team-store.js")};
    import { createReviewChecks } from ${module("team-review-checks.js")};
    import { runBoundedCommand } from ${module("team-command.js")};
    const store = await teamStore(process.argv[1]);
    let calls = 0;
    await createReviewChecks({ store, run: async (input, observers) => ++calls === 1 && process.argv[3] === "fail-first"
      ? ${JSON.stringify(commandResult(1))} : runBoundedCommand(input, observers) }).execute(process.argv[2], "test");`
  const child = spawn(process.execPath, ["--input-type=module", "-e", source, setup.workspace, setup.review.id, failFirst ? "fail-first" : "pass"], { stdio: "ignore" })
  const exited = new Promise((resolve) => child.on("exit", resolve))
  t.after(() => child.kill("SIGKILL"))
  const check = await until(async () => {
    const record = await setup.folder.read("test.json").catch(() => undefined)
    return record?.status === "running" && Number.isSafeInteger(record.processGroupPID) && record
  }, "the gate test's command started")
  t.after(() => { try { process.kill(-check.processGroupPID, "SIGKILL") } catch {} })
  child.kill("SIGKILL")
  await exited
  return { check, ownerPID: child.pid }
}

async function stopGroup(pid) {
  process.kill(-pid, "SIGKILL")
  await until(() => processGroupGone(pid), `process group ${pid} is gone`)
}

// The kill: a NurelCode process killed mid-test left its detached command running and the gate held
// until an operator's reset --assume-stopped, for every task. The command's leader start is recorded
// with its group, so the reconcile that sees the owner gone stops that exact group and frees the gate.
test("a run whose process ended while its command still runs has that command stopped, and the gate frees itself", async (t) => {
  const setup = await reviewCheckTask(t, { command: "sleep 60" })
  const { check, ownerPID } = await vanishedRun(t, setup)
  assert.ok(Number.isSafeInteger(check.processGroupStart), "the command leader's start is recorded with its group")
  assert.equal(await processGroupGone(check.processGroupPID), false)
  const outcome = await reconcileTestGates(setup.store)
  assert.equal(await processGroupGone(check.processGroupPID), true, "the orphaned command was stopped")
  assert.deepEqual([outcome.reconciled.length, outcome.stranded.length], [1, 0])
  assert.deepEqual({ ...outcome.reconciled[0].evidence, at: 0 }, { host: hostname(), ownerPID, owner: "ESRCH", processGroupPID: check.processGroupPID, processGroup: "killed", at: 0 })
  assert.match(outcome.reconciled[0].detail, /stopped the command's process group/)
  assert.deepEqual(await inspectTestGates(setup.store), [])
  assert.equal(await setup.folder.read("test.json"), undefined, "the first attempt starts over")
})

test("an orphaned group whose leader's start differs from the record, or was never recorded, is never signalled", async (t) => {
  for (const change of [{ processGroupStart: 1000 }, { processGroupStart: undefined }]) {
    const setup = await reviewCheckTask(t, { command: "sleep 60" })
    const { check } = await vanishedRun(t, setup)
    await setup.folder.write("test.json", { ...check, ...change })
    const outcome = await reconcileTestGates(setup.store)
    assert.equal(await processGroupGone(check.processGroupPID), false, JSON.stringify(change))
    assert.equal(outcome.stranded.length, 1)
    assert.match(outcome.stranded[0].reason, change.processGroupStart ? /no longer the command that started it/ : /names no start for the command/)
    assert.deepEqual((await inspectTestGates(setup.store)).map((item) => item.id), [check.id])
    await stopGroup(check.processGroupPID)
  }
})

test("a run whose process ended stays while its command's group lives, then reconciles itself and its task tests again", async (t) => {
  const setup = await reviewCheckTask(t, { command: "sleep 60" })
  const vanished = await vanishedRun(t, setup)
  const ownerPID = vanished.ownerPID
  // As an older NurelCode recorded it: the group's leader start is unknown, so it cannot be stopped.
  const check = Object.fromEntries(Object.entries(vanished.check).filter(([key]) => key !== "processGroupStart"))
  await setup.folder.write("test.json", check)
  assert.equal(check.host, hostname())
  assert.equal(check.ownerPID, ownerPID)
  const [claim] = await inspectTestGates(setup.store)
  assert.deepEqual([claim.id, claim.state, claim.ownerPID, claim.host], [check.id, "running", ownerPID, hostname()])
  const watch = createGateWatch({ store: setup.store })
  // The owner is gone, but its command still runs: nothing is assumed.
  await watch.reconcile()
  assert.deepEqual((await inspectTestGates(setup.store)).map((item) => item.id), [check.id])
  assert.deepEqual(await setup.folder.read("test.json"), check)
  assert.equal(await setup.store.records("test-gate-resets").read(`${check.id}.json`), undefined)
  const [notice] = (await setup.store.records("gate-watch").list()).filter((name) => name !== "latest.json")
  assert.equal(notice, `${check.id}-owner-gone.json`)
  assert.match((await setup.store.records("gate-watch").read(notice)).body, new RegExp(`process group ${check.processGroupPID} still answers`))
  await stopGroup(check.processGroupPID)
  await watch.reconcile()
  assert.deepEqual(await inspectTestGates(setup.store), [])
  const receipt = await setup.store.records("test-gate-resets").read(`${check.id}.json`)
  assert.equal(receipt.status, "owner-gone")
  assert.equal(receipt.commandCompletionVerified, true)
  assert.deepEqual(receipt.claim, claim)
  assert.deepEqual(receipt.check, check, "the vanished attempt is kept with its receipt")
  assert.deepEqual({ ...receipt.evidence, at: 0 }, { host: hostname(), ownerPID, owner: "ESRCH", processGroupPID: check.processGroupPID, processGroup: "ESRCH", at: 0 })
  assert.equal(await setup.folder.read("test.json"), undefined, "the first attempt starts over")
  const log = (await readTeamLog(setup.store.directory)).filter((entry) => entry.type === "note" && entry.from === "root" && /freed the gate test/.test(entry.detail))
  assert.equal(log.length, 1)
  await watch.reconcile()
  assert.equal((await readTeamLog(setup.store.directory)).filter((entry) => /freed the gate test/.test(entry.detail ?? "")).length, 1)
  // The task's resumed review runs its check again: a fresh first attempt, not a failure.
  const calls = []
  const checked = await createReviewChecks({ store: setup.store, run: async (input) => { calls.push(input); return commandResult() } }).execute(setup.review.id, "test")
  assert.equal(checked.status, "passed")
  assert.equal(checked.flaky, false)
  assert.deepEqual(checked.previousAttempts, [])
  assert.equal(calls.length, 1)
  assert.deepEqual(await inspectTestGates(setup.store), [])
})

test("a retry whose process ended runs again after the same verified failure, keeping the one retry", async (t) => {
  const setup = await reviewCheckTask(t, { command: "sleep 60" })
  const { check } = await vanishedRun(t, setup, { failFirst: true })
  assert.equal(check.previousAttempts.length, 1)
  assert.equal(check.previousAttempts[0].result.code, 1)
  await stopGroup(check.processGroupPID)
  await createGateWatch({ store: setup.store }).reconcile()
  assert.deepEqual(await inspectTestGates(setup.store), [])
  const restored = await setup.folder.read("test.json")
  assert.deepEqual(restored, { ...check.previousAttempts[0], previousAttempts: [] }, "the check is back at its verified failure")
  const calls = []
  const checks = createReviewChecks({ store: setup.store, run: async (input) => { calls.push(input); return commandResult() } })
  const checked = await checks.execute(setup.review.id, "test")
  assert.equal(checked.status, "passed")
  assert.equal(checked.flaky, true)
  assert.deepEqual(checked.previousAttempts, [check.previousAttempts[0]])
  assert.equal(calls.length, 1, "only the retry runs")
  assert.deepEqual(await checks.execute(setup.review.id, "test"), checked)
  assert.equal(calls.length, 1)
})

test("a dead owner's run that cannot be proven stopped stays, and main is told once with the reset that frees it", async (t) => {
  const setup = await reviewCheckTask(t)
  const task = await setup.store.task(setup.task.id)
  const identity = reviewCheckIdentity(task, setup.review, "test")
  const ownerPID = await deadPID()
  const startedAt = Date.now() - 3 * 3600000
  const id = randomUUID().replaceAll("-", "")
  // As an older NurelCode left it: no process group recorded for the command.
  const claim = { id, reviewID: setup.review.id, taskID: task.id, identityHash: hash(identity), state: "running", limit: 1, ownerPID, requestedAt: startedAt, deadlineAt: task.deadlineAt }
  const check = { ...identity, identityHash: hash(identity), id, status: "running", ownerPID, startedAt, deadlineAt: task.deadlineAt, previousAttempts: [], flaky: false }
  await setup.store.records("test-gates").write("active.json", { version: 1, claims: [claim] })
  await setup.folder.write("test.json", check)
  const watch = createGateWatch({ store: setup.store })
  await Promise.all([watch.reconcile(), watch.reconcile()])
  await createGateWatch({ store: setup.store }).reconcile()
  const notices = async () => (await setup.store.records("gate-watch").list()).filter((name) => name !== "latest.json")
  assert.deepEqual(await notices(), [`${id}-owner-gone.json`])
  assert.deepEqual(await inspectTestGates(setup.store), [claim])
  assert.deepEqual(await setup.folder.read("test.json"), check)
  assert.equal(await setup.store.records("test-gate-resets").read(`${id}.json`), undefined)
  const notice = await setup.store.records("gate-watch").read(`${id}-owner-gone.json`)
  assert.equal(notice.kind, "owner-gone")
  assert.equal(notice.title, "Merge gate stuck")
  assert.match(notice.body, new RegExp(`recorded NurelCode owner \\(pid ${ownerPID}\\) has ended`))
  assert.match(notice.body, /names no process group for the command/)
  assert.ok(notice.body.includes(`\`nurelcode team reconcile --test-gate ${id} --assume-stopped\``))
  assert.ok(notice.body.includes(`start a replacement from its branch ${task.branch}`))
  // Mailed once; the slow-run watch does not tell the same run again, though it has held the gate for hours.
  assert.deepEqual([...await watch.check({ attached: () => true })], ["ses_main"])
  assert.deepEqual([...await watch.check({ attached: () => true })], [])
  assert.deepEqual([...await createGateWatch({ store: setup.store }).check({ attached: () => true })], [])
  assert.deepEqual(await notices(), [`${id}-owner-gone.json`])
  const mail = (await readInbox(setup.store, await setup.store.actor(task.coordinator))).messages
  assert.equal(mail.length, 1)
  assert.equal(mail[0].body, notice.body)
  // The named reset frees the gate as before, without a result.
  await resetTestGate(setup.store, { id, assumeStopped: true })
  assert.deepEqual(await inspectTestGates(setup.store), [])
  assert.deepEqual(await setup.folder.read("test.json"), check)
})

test("gate owner identity: the real check producer stamps its gate claim", async (t) => {
  const setup = await reviewCheckTask(t)
  assert.ok(processMark().boot && processMark().machine, "the fixture needs boot and machine identity")
  const checked = await createReviewChecks({ store: setup.store, run: async (input, observers) => {
    const [claim] = await inspectTestGates(setup.store)
    assert.equal(claim.host, hostname())
    assert.equal(claim.ownerPID, process.pid)
    for (const [key, value] of Object.entries(processMark())) assert.equal(claim[key], value)
    return runBoundedCommand(input, observers)
  } }).execute(setup.review.id, "test")
  assert.equal(checked.status, "passed")
  assert.deepEqual(await inspectTestGates(setup.store), [])
})

test("gate owner identity: a prior-boot waiting claim cannot be kept by a reused live pid", async (t) => {
  const setup = await reviewCheckTask(t)
  const queued = await waitingOwner(setup, { ownerPID: process.pid, host: hostname(), ...processMark(), boot: `prior-${processMark().boot}`.slice(0, 64) })
  assert.equal(await setup.store.withStoreLock(() => reserveTestGate(setup.store, queued.next, { ready: false })), true)
  assert.deepEqual((await inspectTestGates(setup.store)).map((claim) => claim.id), [queued.next.id])
  assert.equal(process.kill(process.pid, 0), true)
})

test("gate owner identity: foreign and malformed-machine waiters stay ahead when their pid is absent here", async (t) => {
  const setup = await reviewCheckTask(t)
  const foreign = processMark().machine === "f".repeat(32) ? "e".repeat(32) : "f".repeat(32)
  for (const machine of [foreign, "damaged-machine"]) {
    const queued = await waitingOwner(setup, { ownerPID: await deadPID(), host: hostname(), ...processMark(), machine })
    assert.equal(await setup.store.withStoreLock(() => reserveTestGate(setup.store, queued.next, { ready: false })), false)
    assert.deepEqual((await inspectTestGates(setup.store)).map((claim) => claim.id), [queued.head.id, queued.next.id])
  }
})

test("gate owner identity: legacy and unknown-boot live waiters retain their place", async (t) => {
  const setup = await reviewCheckTask(t)
  for (const owner of [{ ownerPID: process.pid, host: hostname() }, { ownerPID: process.pid, host: hostname(), machine: processMark().machine, boot: "?" }]) {
    const queued = await waitingOwner(setup, owner)
    assert.equal(await setup.store.withStoreLock(() => reserveTestGate(setup.store, queued.next, { ready: false })), false)
    assert.deepEqual((await inspectTestGates(setup.store)).map((claim) => claim.id), [queued.head.id, queued.next.id])
  }
})

test("gate owner identity: a changed owner identity cannot free its surviving command", async (t) => {
  // Without its leader's start the surviving command cannot be stopped (killOrphanGroup), only held.
  const run = await reusedOwnerRun(t, { groupStart: false })
  const outcome = await reconcileTestGates(run.setup.store)
  assert.deepEqual(await inspectTestGates(run.setup.store), [run.claim])
  assert.deepEqual(await run.setup.folder.read("test.json"), run.check)
  assert.equal(await run.setup.store.records("test-gate-resets").read(`${run.claim.id}.json`), undefined)
  assert.equal(await processGroupGone(run.check.processGroupPID), false)
  if (!Number.isSafeInteger(processMark().start)) return assert.equal(outcome.stranded.length, 0, "unknown start identity stays held")
  assert.equal(outcome.stranded.length, 1)
  assert.match(outcome.stranded[0].reason, /process group .* still answers/)
  await createGateWatch({ store: run.setup.store }).reconcile()
  const notice = await run.setup.store.records("gate-watch").read(`${run.claim.id}-owner-gone.json`)
  assert.match(notice.body, new RegExp(`recorded NurelCode owner \\(pid ${process.pid}\\) has ended`))
  assert.equal(process.kill(process.pid, 0), true)
})

test("gate owner identity: a legacy claim borrows its exact check mark after the command group ends", async (t) => {
  const run = await reusedOwnerRun(t, { legacy: true })
  await stopGroup(run.check.processGroupPID)
  const outcome = await reconcileTestGates(run.setup.store)
  if (!Number.isSafeInteger(processMark().start)) {
    assert.equal(outcome.reconciled.length, 0)
    return assert.deepEqual(await inspectTestGates(run.setup.store), [run.claim])
  }
  assert.equal(outcome.reconciled.length, 1)
  const receipt = outcome.reconciled[0]
  assert.deepEqual(receipt.claim, run.claim)
  assert.deepEqual(receipt.check, run.check)
  assert.deepEqual([receipt.evidence.owner, receipt.evidence.processGroup], ["identity-changed", "ESRCH"])
  assert.equal(receipt.commandCompletionVerified, true)
  assert.equal(await run.setup.folder.read("test.json"), undefined, "the attempt restarts without manufacturing a test result")
  assert.equal(process.kill(process.pid, 0), true)
  assert.deepEqual((await reconcileTestGates(run.setup.store)).reconciled, [])
})

test("gate owner identity: an earlier boot proves the recorded command ended without signalling a reused group", async (t) => {
  const run = await reusedOwnerRun(t, { priorBoot: true })
  const outcome = await reconcileTestGates(run.setup.store)
  assert.equal(outcome.reconciled.length, 1)
  assert.deepEqual([outcome.reconciled[0].evidence.owner, outcome.reconciled[0].evidence.processGroup], ["earlier-boot", "earlier-boot"])
  assert.deepEqual(outcome.reconciled[0].claim, run.claim)
  assert.deepEqual(outcome.reconciled[0].check, run.check)
  assert.equal(await processGroupGone(run.check.processGroupPID), false, "the current boot's unrelated group is untouched")
  assert.equal(process.kill(process.pid, 0), true)
  assert.deepEqual(await inspectTestGates(run.setup.store), [])
})

test("gate owner identity: an older claim with no group record can use its exact check's earlier boot", async (t) => {
  const run = await reusedOwnerRun(t, { priorBoot: true, legacy: true })
  const check = Object.fromEntries(Object.entries(run.check).filter(([key]) => key !== "processGroupPID"))
  await run.setup.folder.write("test.json", check)
  const outcome = await reconcileTestGates(run.setup.store)
  assert.equal(outcome.reconciled.length, 1)
  assert.deepEqual(outcome.reconciled[0].check, check)
  assert.deepEqual([outcome.reconciled[0].evidence.owner, outcome.reconciled[0].evidence.processGroup, outcome.reconciled[0].evidence.processGroupPID], ["earlier-boot", "earlier-boot", null])
  assert.equal(await processGroupGone(run.check.processGroupPID), false)
})

test("gate owner identity: foreign or unknown claim marks cannot borrow a conflicting local check", async (t) => {
  const setup = await reviewCheckTask(t, { command: "sleep 60" })
  const vanished = await vanishedRun(t, setup)
  await stopGroup(vanished.check.processGroupPID)
  const [original] = await inspectTestGates(setup.store)
  const foreign = processMark().machine === "f".repeat(32) ? "e".repeat(32) : "f".repeat(32)
  for (const machine of [foreign, "damaged-machine"]) {
    const claim = { ...original, machine }
    await setup.store.records("test-gates").write("active.json", { version: 1, claims: [claim] })
    assert.deepEqual((await reconcileTestGates(setup.store)).reconciled, [])
    assert.deepEqual(await inspectTestGates(setup.store), [claim])
    assert.deepEqual(await setup.folder.read("test.json"), vanished.check)
  }
})

test("gate owner identity: a legacy claim preserves the host of its matching foreign check", async (t) => {
  const setup = await reviewCheckTask(t, { command: "sleep 60" })
  const vanished = await vanishedRun(t, setup)
  await stopGroup(vanished.check.processGroupPID)
  const [original] = await inspectTestGates(setup.store)
  const claim = Object.fromEntries(Object.entries(original).filter(([key]) => !["host", "boot", "start", "machine"].includes(key)))
  const check = { ...vanished.check, host: "elsewhere.invalid", machine: "0123456789abcdef0123456789abcdef" }
  await setup.store.records("test-gates").write("active.json", { version: 1, claims: [claim] })
  await setup.folder.write("test.json", check)
  const outcome = await reconcileTestGates(setup.store)
  assert.deepEqual(outcome, { reconciled: [], stranded: [] }, "a locally absent pid says nothing of that foreign owner")
  assert.deepEqual(await inspectTestGates(setup.store), [claim])
  assert.deepEqual(await setup.folder.read("test.json"), check)
})

test("gate owner identity: a check from a different owner proves no command completion", async (t) => {
  const setup = await reviewCheckTask(t, { command: "sleep 60" })
  const vanished = await vanishedRun(t, setup)
  await stopGroup(vanished.check.processGroupPID)
  const [original] = await inspectTestGates(setup.store)
  const claim = { ...original, ownerPID: await deadPID() }
  await setup.store.records("test-gates").write("active.json", { version: 1, claims: [claim] })
  const outcome = await reconcileTestGates(setup.store)
  assert.deepEqual(outcome.reconciled, [])
  assert.match(outcome.stranded[0].reason, /same owner/)
  assert.deepEqual(await inspectTestGates(setup.store), [claim])
  assert.deepEqual(await setup.folder.read("test.json"), vanished.check)
})

test("gate owner identity: an unknown boot with no group proof retains the surviving command", async (t) => {
  const setup = await reviewCheckTask(t, { command: "sleep 60" })
  const vanished = await vanishedRun(t, setup)
  const [original] = await inspectTestGates(setup.store)
  const claim = { ...original, boot: "?" }
  const check = { ...Object.fromEntries(Object.entries(vanished.check).filter(([key]) => key !== "processGroupPID")), boot: "?" }
  await setup.store.records("test-gates").write("active.json", { version: 1, claims: [claim] })
  await setup.folder.write("test.json", check)
  const outcome = await reconcileTestGates(setup.store)
  assert.deepEqual(outcome.reconciled, [])
  assert.match(outcome.stranded[0].reason, /names no process group/)
  assert.deepEqual(await inspectTestGates(setup.store), [claim])
  assert.deepEqual(await setup.folder.read("test.json"), check)
  assert.equal(await processGroupGone(vanished.check.processGroupPID), false)
})

test("gate owner identity: a command check that changes before the store lock stays retained", async (t) => {
  const setup = await reviewCheckTask(t, { command: "sleep 60" })
  const vanished = await vanishedRun(t, setup)
  await stopGroup(vanished.check.processGroupPID)
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" })
  const closed = once(child, "close")
  t.after(async () => { child.kill("SIGTERM"); await closed })
  await once(child, "spawn")
  const changed = { ...vanished.check, processGroupPID: child.pid }
  const outcome = await reconcileTestGates({ ...setup.store, withStoreLock: async (action) => {
    await setup.folder.write("test.json", changed)
    return setup.store.withStoreLock(action)
  } })
  assert.deepEqual(outcome.reconciled, [])
  assert.deepEqual(await setup.folder.read("test.json"), changed)
  assert.equal((await inspectTestGates(setup.store)).length, 1)
  assert.equal(await processGroupGone(child.pid), false)
  assert.equal(await setup.store.records("test-gate-resets").read(`${vanished.check.id}.json`), undefined)
})

test("gate owner identity: a claim that changes before the store lock stays retained", async (t) => {
  const setup = await reviewCheckTask(t, { command: "sleep 60" })
  const vanished = await vanishedRun(t, setup)
  await stopGroup(vanished.check.processGroupPID)
  const [original] = await inspectTestGates(setup.store)
  const changed = { ...original, ownerPID: process.pid, host: hostname(), ...processMark() }
  const outcome = await reconcileTestGates({ ...setup.store, withStoreLock: async (action) => {
    await setup.store.records("test-gates").write("active.json", { version: 1, claims: [changed] })
    return setup.store.withStoreLock(action)
  } })
  assert.deepEqual(outcome.reconciled, [])
  assert.deepEqual(await inspectTestGates(setup.store), [changed])
  assert.deepEqual(await setup.folder.read("test.json"), vanished.check)
  assert.equal(await setup.store.records("test-gate-resets").read(`${vanished.check.id}.json`), undefined)
})

async function waitingOwner(setup, owner) {
  assert.ok(processMark().boot && processMark().machine, "the fixture needs boot and machine identity")
  const head = { id: randomUUID().replaceAll("-", ""), reviewID: `review-${randomUUID().replaceAll("-", "")}`, taskID: setup.task.id,
    identityHash: "a".repeat(64), state: "waiting", limit: 1, requestedAt: Date.now() - 1000, seenAt: Date.now(), deadlineAt: setup.task.deadlineAt, ...owner }
  const next = { id: randomUUID().replaceAll("-", ""), reviewID: setup.review.id, taskID: setup.task.id,
    identityHash: "b".repeat(64), limit: 1, requestedAt: Date.now(), deadlineAt: setup.task.deadlineAt, ownerPID: process.pid, host: hostname(), ...processMark() }
  await setup.store.records("test-gates").write("active.json", { version: 1, claims: [head] })
  return { head, next }
}

async function reusedOwnerRun(t, { legacy = false, priorBoot = false, groupStart = true } = {}) {
  const setup = await reviewCheckTask(t, { command: "sleep 60" })
  const vanished = await vanishedRun(t, setup)
  const [original] = await inspectTestGates(setup.store)
  assert.ok(processMark().boot && processMark().machine, "the fixture needs boot and machine identity")
  const mark = { ...processMark(), start: (processMark().start ?? 0) + 1, boot: priorBoot ? `prior-${processMark().boot}`.slice(0, 64) : processMark().boot }
  const claim = { ...Object.fromEntries(Object.entries(original).filter(([key]) => !["boot", "start", "started", "machine"].includes(key))),
    ownerPID: process.pid, host: hostname(), ...(legacy ? {} : mark) }
  const check = { ...Object.fromEntries(Object.entries(vanished.check).filter(([key]) => groupStart || key !== "processGroupStart")), ownerPID: process.pid, host: hostname(), ...mark }
  await setup.store.records("test-gates").write("active.json", { version: 1, claims: [claim] })
  await setup.folder.write("test.json", check)
  return { setup, claim, check }
}
