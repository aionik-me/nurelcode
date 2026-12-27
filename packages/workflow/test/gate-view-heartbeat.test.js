import { test } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { rename, rm, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { gateViewProbe } from "./fixtures/gate-view-probe.js"

// A change the observer misses is published only by its periodic read, 60 s apart in the probe.
async function changed(probe, action) {
  const before = probe.published.length
  await action()
  const until = Date.now() + 30000
  while (probe.published.length === before && Date.now() < until) await setTimeout(10)
  assert.ok(probe.published.length > before, "a real change/error reaches the full view reader")
}

test("waiting gate heartbeats keep liveness without rereading an unchanged full view", async (t) => {
  const probe = await gateViewProbe(t)
  await setTimeout(700)
  const before = probe.readTimes.length
  const beats = []
  for (let repeat = 0; repeat < 6; repeat++) {
    beats.push(Date.now())
    await probe.reserve()
    await setTimeout(350)
  }
  await setTimeout(350)
  assert.equal(probe.readTimes.length, before)
  const gate = await probe.store.records("test-gates").read("active.json")
  assert.ok(gate.claims[0].seenAt >= beats.at(-1), `backend heartbeat remains fresh: the last one began at ${beats.at(-1)}, the claim was seen at ${gate.claims[0].seenAt}`)
  assert.equal(gate.claims[0].state, "waiting")
  assert.equal(new Set(probe.published.map(value => value.digest)).size, 1)
})

test("gate state, order, identity, corruption, recovery and missing files still invalidate", async (t) => {
  const probe = await gateViewProbe(t)
  await setTimeout(350)
  await changed(probe, () => probe.reserve(probe.claim, { ready: true }))
  const second = { ...probe.claim, id: randomUUID().replaceAll("-", ""), reviewID: `review-${randomUUID().replaceAll("-", "")}`, requestedAt: Date.now() }
  await changed(probe, () => probe.reserve(second))
  const records = probe.store.records("test-gates")
  const gate = await records.read("active.json")
  await changed(probe, () => records.write("active.json", { ...gate, claims: [...gate.claims].reverse() }))
  const reordered = await records.read("active.json")
  await changed(probe, () => records.write("active.json", { ...reordered,
    claims: reordered.claims.map((claim, index) => index ? claim : { ...claim, id: randomUUID().replaceAll("-", "") }) }))
  const valid = await records.read("active.json")
  await changed(probe, () => records.write("active.json", { ...valid, claims: valid.claims.map(claim => ({ ...claim, seenAt: "invalid" })) }))
  await changed(probe, () => records.write("active.json", valid))
  const file = path.join(probe.store.directory, "test-gates/active.json")
  await changed(probe, async () => { await writeFile(`${file}.broken`, "{"); await rename(`${file}.broken`, file) })
  await changed(probe, () => records.write("active.json", valid))
  await changed(probe, () => rm(file))
  await changed(probe, () => records.write("active.json", valid))
  const target = path.join(probe.workspace, "outside-gate.json")
  await writeFile(target, JSON.stringify(valid))
  await changed(probe, async () => { await rm(file); await symlink(target, file) })
  await changed(probe, async () => { await rm(file); await records.write("active.json", valid) })
})

test("periodic reconcile stays active and paused/disposed observers do no gate work", async (t) => {
  const periodic = await gateViewProbe(t, { intervalMs: 1000 })
  const until = Date.now() + 10000
  while (periodic.readTimes.length < 2 && Date.now() < until) await setTimeout(10)
  assert.ok(periodic.readTimes.length >= 2, "missed events retain the bounded periodic read")
  await periodic.observer.dispose()
  const probe = await gateViewProbe(t)
  await probe.observer.select(null)
  const before = probe.readTimes.length
  await probe.reserve()
  await setTimeout(400)
  assert.equal(probe.readTimes.length, before)
  await probe.observer.select(probe.coordinator.sessionID)
  await setTimeout(350)
  const resumed = probe.readTimes.length
  await probe.reserve()
  await setTimeout(400)
  assert.equal(probe.readTimes.length, resumed, "resumed heartbeat comparisons start from the selected view")
  await probe.observer.dispose()
  const closed = probe.readTimes.length
  await probe.reserve(probe.claim, { ready: true })
  await setTimeout(400)
  assert.equal(probe.readTimes.length, closed)
})
