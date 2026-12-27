import { test } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { peer, team } from "./fixtures/team-mail.js"
import { createTaskRunner } from "../src/team-runner.js"
import { createTaskWakes } from "../src/team-wakes.js"
import { mailStatus, mailStatusInTransaction, readInbox, sendMail } from "../src/team-mail.js"
import { readLockDiagnostics } from "../src/lock.js"

test("urgent mail stays queued through review and testing, then becomes eligible for an explicit fixing state", async (t) => {
  const { store, coordinator, task } = await team(t)
  const wakes = createTaskWakes(store)
  await sendMail(store, coordinator, { to: task.id, body: "new acceptance condition", urgent: true })
  await wakes.request(task.id)
  let current = await store.task(task.id)
  const runner = createTaskRunner(store)
  const { ticket } = await runner.acquire(task.id)
  t.after(() => runner.release(ticket).catch(() => {}))
  for (const state of ["waiting-review", "reviewing", "approved", "testing", "tests-failed"]) {
    current = await store.transition(task.id, { revision: current.revision, state })
    assert.equal(await wakes.pending(task.id), null, state)
    assert.equal((await wakes.request(task.id)).queued, true, "suppression never consumes the wake")
    await assert.rejects(runner.admit(ticket, { kind: "mail", text: "too late", system: "Frozen" }), /queued during review/)
  }
  current = await store.transition(task.id, { revision: current.revision, state: "fixing" })
  assert.equal((await wakes.pending(task.id)).through, "000000000001")
})

test("durable wakes coalesce mail without consuming it and acknowledge only the durable input", async (t) => {
  const { store, coordinator, coder, task } = await team(t)
  const wakes = createTaskWakes(store)
  assert.equal(await wakes.pending(task.id), null)
  for (const body of ["one", "two", "three"]) {
    await sendMail(store, coordinator, { to: task.id, body, urgent: true })
    assert.equal((await wakes.request(task.id)).queued, true)
  }
  assert.deepEqual(await mailStatus(store, coder), { through: "000000000003", readThrough: "000000000000", unread: 3 })
  const pending = await createTaskWakes(store).pending(task.id)
  assert.equal(pending.through, "000000000003")
  const runner = createTaskRunner(store)
  const { ticket } = await runner.acquire(task.id)
  t.after(() => runner.release(ticket).catch(() => {}))
  const admission = await runner.admit(ticket, { kind: "mail", text: pending.text, system: "Frozen profile" })
  await wakes.acknowledge(ticket, admission.id)
  assert.equal(await wakes.pending(task.id), null, "crash after acknowledgment resumes the admission instead of resending")
  assert.equal((await mailStatus(store, coder)).unread, 3, "delivery is not mailbox consumption")
  await sendMail(store, coordinator, { to: task.id, body: "four", urgent: true })
  await wakes.request(task.id)
  await wakes.acknowledge(ticket, admission.id)
  assert.equal((await wakes.pending(task.id)).through, "000000000004", "old acknowledgment cannot consume newer mail")
})

test("a crash between runner admission and wake acknowledgment adopts the same mail watermark", async (t) => {
  const { store, coordinator, task } = await team(t)
  const wakes = createTaskWakes(store)
  await sendMail(store, coordinator, { to: task.id, body: "urgent", urgent: true })
  await wakes.request(task.id)
  const runner = createTaskRunner(store)
  const { ticket } = await runner.acquire(task.id)
  t.after(() => runner.release(ticket).catch(() => {}))
  const pending = await wakes.pending(task.id)
  const planned = await runner.admit(ticket, { kind: "mail", text: pending.text, system: "Frozen", planNotes: true })
  await runner.freeze(ticket, planned.id, ["Frozen mailbox notice"])
  await createTaskWakes(store).acknowledge(ticket, planned.id)
  assert.equal(await wakes.pending(task.id), null)
  assert.equal((await runner.inspect(task.id)).admission.id, planned.id)
})

test("mail read during busy work needs no idle wake; malformed state is never reset", async (t) => {
  const { store, coordinator, coder, task } = await team(t)
  const wakes = createTaskWakes(store)
  await sendMail(store, coordinator, { to: task.id, body: "already handled", urgent: true })
  await wakes.request(task.id)
  await readInbox(store, coder)
  assert.equal(await wakes.pending(task.id), null)
  assert.equal((await wakes.request(task.id)).queued, false)
  const records = store.records("wakes")
  const prior = await records.read(`${task.id}.json`)
  await records.write(`${task.id}.json`, { ...prior, admittedThrough: "000000000099" })
  await assert.rejects(wakes.pending(task.id), /Damaged/)
  assert.equal((await records.read(`${task.id}.json`)).admittedThrough, "000000000099")
  await store.records(`mail/${task.id}`).write("cursor.json", { read: "garbage", notified: null })
  await assert.rejects(wakes.request(task.id), /cursor/)
})

test("wake acknowledgment refuses unrelated, forged, or unowned admissions", async (t) => {
  const { store, coordinator, task } = await team(t)
  const wakes = createTaskWakes(store)
  await sendMail(store, coordinator, { to: task.id, body: "pending", urgent: true })
  await wakes.request(task.id)
  const runner = createTaskRunner(store)
  const { ticket } = await runner.acquire(task.id)
  const admission = await runner.admit(ticket, { kind: "task", text: (await wakes.pending(task.id)).text, system: "Frozen" })
  await assert.rejects(wakes.acknowledge(ticket, admission.id), /match/)
  await runner.release(ticket, { interrupted: true })
  await assert.rejects(wakes.acknowledge(ticket, admission.id), /owner|token|claim/)
  assert.ok(await wakes.pending(task.id))
})

// Once, a wake read that met writers read under the store lock, and main's workflow_inbox queued
// behind it timed out naming wakes.pending. A read never holds the lock now: a writer waits for a
// read in progress only briefly, and the read that a writer overlapped reads again.
test("a slow wake read never holds main's inbox, even one that waited behind a long writer", async (t) => {
  const { store, coordinator, coder, task } = await team(t)
  await sendMail(store, coder, { to: "coordinator", body: "status" })
  const release = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const writer = store.withStoreLock(async () => { entered.resolve(); await release.promise }, { operation: "long writer" })
  await entered.promise
  const reading = Promise.withResolvers()
  const stalled = Promise.withResolvers()
  const reads = { count: 0 }
  // The reads wakes.pending makes, the first of them stalled as a slow disk stalls them.
  const slow = store.withStoreLock(async (transaction) => {
    reads.count++
    const current = await transaction.task(task.id)
    const status = await mailStatusInTransaction(store, { role: "coder", taskID: task.id })
    if (reads.count === 1) {
      reading.resolve()
      await stalled.promise
    }
    return { state: current.state, unread: status.unread }
  }, { operation: "wakes.pending", taskID: task.id, readOnly: true })
  // Longer than a read once waited for the writer before it queued for a turn of its own.
  await setTimeout(1200)
  release.resolve()
  await writer
  await reading.promise
  const started = performance.now()
  const inbox = await readInbox(store, coordinator, { limit: 6 })
  const waited = performance.now() - started
  assert.deepEqual(inbox.messages.map((message) => message.body), ["status"])
  assert.ok(waited < 3000, `the inbox waited ${Math.round(waited)} ms for a read in progress`)
  stalled.resolve()
  assert.deepEqual(await slow, { state: "running", unread: 0 })
  assert.equal(reads.count, 2, "the read the inbox overlapped read again")
  assert.notEqual((await readLockDiagnostics(path.join(store.directory, "locks/store.lock"))).current.operation, "wakes.pending")
})

// The traffic runs for a second and a half and until main has read its inbox and the broker asked the
// coders' wakes enough times to have met each other, however long a loaded machine takes to get there.
test("main's inbox reads promptly while the broker sweeps every coder's wakes and the coders write", { timeout: 300000 }, async (t) => {
  const { store, coordinator, coder, task } = await team(t)
  const tasks = [task, (await peer(store, "coder-b")).task, (await peer(store, "coder-c")).task]
  const wakes = createTaskWakes(store)
  const lock = path.join(store.directory, "locks/store.lock")
  const holders = new Set()
  const inbox = { reads: 0, slowest: 0 }
  const pending = { answered: 0 }
  const steps = { slowest: 0 }
  const until = Date.now() + 1500
  const going = () => Date.now() < until || inbox.reads <= 10 || pending.answered <= 30
  await Promise.all([
    // Who held the store lock, generation by generation, and once more after the traffic ends.
    (async () => {
      while (going()) {
        for (const record of (await readLockDiagnostics(lock)).recent) holders.add(record.operation)
        await setTimeout(5)
      }
      for (const record of (await readLockDiagnostics(lock)).recent) holders.add(record.operation)
    })(),
    // Each coder's steps bump its counters under the lock.
    ...tasks.map(async (item) => {
      while (going()) {
        const started = performance.now()
        const current = await store.task(item.id)
        await store.transition(item.id, { revision: current.revision, state: current.state, counters: { toolCalls: current.counters.toolCalls + 1 } })
        steps.slowest = Math.max(steps.slowest, performance.now() - started)
        await setTimeout(5)
      }
    }),
    // Urgent mail to the coders, and the coders' replies to main.
    (async () => {
      while (going()) {
        const item = tasks[inbox.reads % tasks.length]
        await sendMail(store, coordinator, { to: item.id, body: "next", urgent: true })
        await wakes.request(item.id)
        await sendMail(store, coder, { to: "coordinator", body: "done" })
        await setTimeout(20)
      }
    })(),
    // The broker's sweep asks every working coder's pending wake (src/team-reminders.js drainQueuedWakes).
    (async () => {
      while (going()) {
        for (const item of tasks) {
          await wakes.pending(item.id)
          pending.answered++
        }
      }
    })(),
    // Main's workflow_inbox.
    (async () => {
      while (going()) {
        const started = performance.now()
        await readInbox(store, coordinator, { limit: 6 })
        inbox.slowest = Math.max(inbox.slowest, performance.now() - started)
        inbox.reads++
        await setTimeout(10)
      }
    })(),
  ])
  assert.ok(inbox.reads > 10 && pending.answered > 30, JSON.stringify({ inbox, pending }))
  // Prompt: within 3 s or, on a machine so loaded that a coder's own step took longer than 1.5 s,
  // within twice the slowest of those, which wait for the same lock in the same traffic.
  assert.ok(inbox.slowest < Math.max(3000, 2 * steps.slowest), `the slowest inbox read took ${Math.round(inbox.slowest)} ms, a coder's slowest step ${Math.round(steps.slowest)} ms`)
  assert.ok(holders.size > 0)
  assert.ok(!holders.has("wakes.pending"), `wake reads never hold the lock: ${[...holders].join(", ")}`)
})
