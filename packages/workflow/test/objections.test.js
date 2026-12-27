import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { teamStore } from "../src/team-store.js"
import { fileObjection, resolveObjection, acknowledgeObjection, listObjections, objectionLine, pruneObjections } from "../src/objections.js"
import { removeLast } from "./fixtures/remove-last.js"

async function store(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-objections-")))
  removeLast(t, directory)
  return teamStore(directory)
}
const main = { sessionID: "ses_main", agent: "nurel" }

test("main fixes or overrules each objection with a reason; overruled ones stay listed until the user acknowledges them", async (t) => {
  const team = await store(t)
  const loads = await fileObjection(team, { consultation: "council-1", member: "skeptic", text: "The game never loads in a browser", severity: "high", evidence: ["app_view 47213: blank canvas, console: Uncaught TypeError"] })
  const tests = await fileObjection(team, { consultation: "council-1", member: "glimmer", text: "Collision tests only cover one wall" })
  assert.match(loads.id, /^obj-[a-f0-9]{8}$/)
  assert.equal(tests.severity, "medium")
  assert.deepEqual((await listObjections(team, { listed: true })).map((item) => item.id), [loads.id, tests.id])
  const fixed = await resolveObjection(team, loads.id, { action: "fixed", reason: "Task 7 fixed the import path; app_view now draws the board", by: main })
  assert.equal(fixed.status, "fixed")
  await assert.rejects(resolveObjection(team, loads.id, { action: "overruled", reason: "Changed my mind about it", by: main }), /already fixed/)
  await assert.rejects(resolveObjection(team, tests.id, { action: "overruled", reason: "no", by: main }), /reason must be 10-2000/)
  await assert.rejects(resolveObjection(team, tests.id, { action: "ignored", reason: "Not worth the time now", by: main }), /fixed or overruled/)
  await resolveObjection(team, tests.id, { action: "overruled", reason: "Walls share one collision function, covered by its unit test", by: main })
  assert.deepEqual((await listObjections(team, { listed: true })).map((item) => [item.id, item.status]), [[tests.id, "overruled"]])
  assert.match(objectionLine((await listObjections(team, { listed: true }))[0]), /medium from glimmer: Collision tests only cover one wall \(overruled: Walls share one collision function/)
  await assert.rejects(acknowledgeObjection(team, loads.id), /Only an overruled objection/)
  await acknowledgeObjection(team, tests.id)
  await acknowledgeObjection(team, tests.id)
  assert.deepEqual(await listObjections(team, { listed: true }), [])
  assert.equal((await listObjections(team)).length, 2, "the full ledger keeps every objection")
})

test("an overruled objection can still be fixed later, keeping the overruling reply in its history; every other change of a resolved one is refused", async (t) => {
  const team = await store(t)
  const objection = await fileObjection(team, { consultation: "council-1", member: "skeptic", text: "The game never loads in a browser", severity: "high" })
  const overruled = await resolveObjection(team, objection.id, { action: "overruled", reason: "It loads in every browser we test", by: main })
  await assert.rejects(resolveObjection(team, objection.id, { action: "overruled", reason: "Still does not apply here", by: main }), /already overruled/)
  await assert.rejects(resolveObjection(team, objection.id, { action: "dismissed", reason: "Not worth the time now", by: main }), /fixed or overruled/)
  const fixed = await resolveObjection(team, objection.id, { action: "fixed", reason: "Safari failed after all; task 9 fixed the module path", by: main })
  assert.equal(fixed.status, "fixed")
  assert.deepEqual(fixed.response, { ...fixed.response, action: "fixed", reason: "Safari failed after all; task 9 fixed the module path", by: main })
  assert.deepEqual(fixed.history, [overruled.response], "the earlier overruling reply is kept")
  assert.deepEqual(await listObjections(team, { listed: true }), [], "a fixed objection is no longer listed")
  assert.deepEqual((await listObjections(team))[0].history, [overruled.response])
  await assert.rejects(resolveObjection(team, objection.id, { action: "fixed", reason: "Fixed once more in task 10", by: main }), /already fixed/)
  await assert.rejects(resolveObjection(team, objection.id, { action: "overruled", reason: "Changed my mind about it", by: main }), /already fixed/)
})

test("malformed objections and unknown ids are refused", async (t) => {
  const team = await store(t)
  await assert.rejects(fileObjection(team, { consultation: "", member: "skeptic", text: "x" }), /consultation id/)
  await assert.rejects(fileObjection(team, { consultation: "council-1", member: "Bad", text: "x" }), /member's name/)
  await assert.rejects(fileObjection(team, { consultation: "council-1", member: "skeptic", text: "" }), /objection must be 1-2000/)
  await assert.rejects(fileObjection(team, { consultation: "council-1", member: "skeptic", text: "x", severity: "fatal" }), /Unknown severity fatal/)
  await assert.rejects(fileObjection(team, { consultation: "council-1", member: "skeptic", text: "x", evidence: "log" }), /evidence is up to 20 entries of at most 4000 characters/)
  // The report tool's own limits (objectionEntry), so a report it took is never refused here.
  assert.equal((await fileObjection(team, { consultation: "council-1", member: "skeptic", text: "x", evidence: Array(20).fill("e".repeat(4000)) })).evidence.length, 20)
  await assert.rejects(fileObjection(team, { consultation: "council-1", member: "skeptic", text: "x", evidence: Array(21).fill("e") }), /up to 20 entries/)
  await assert.rejects(fileObjection(team, { consultation: "council-1", member: "skeptic", text: "x", evidence: ["e".repeat(4001)] }), /up to 20 entries/)
  await assert.rejects(resolveObjection(team, "obj-00000000", { action: "fixed", reason: "Fixed in task three today", by: main }), /Unknown objection obj-00000000/)
  await assert.rejects(resolveObjection(team, "../escape", { action: "fixed", reason: "Fixed in task three today", by: main }), /Unknown objection/)
})

test("a damaged objection record stops the listing instead of being shown", async (t) => {
  const team = await store(t)
  const objection = await fileObjection(team, { consultation: "council-1", member: "skeptic", text: "The game never loads in a browser", severity: "high" })
  const file = path.join(team.directory, "objections", `${objection.id}.json`)
  for (const damage of [{ text: ["The game never loads"] }, { status: "pending" }, { severity: "fatal" }, { id: "obj-00000000" }, { seq: "1" }, { status: "overruled" }]) {
    await writeFile(file, JSON.stringify({ ...objection, ...damage }))
    await assert.rejects(listObjections(team), new RegExp(`Damaged objection record ${objection.id}`), JSON.stringify(damage))
  }
  // A caller that must not stop on it leaves it out and is told which it was.
  const kept = await fileObjection(team, { consultation: "council-1", member: "glimmer", text: "Collision tests only cover one wall" })
  const damaged = []
  assert.deepEqual((await listObjections(team, { damaged: (id) => damaged.push(id) })).map((item) => item.id), [kept.id])
  assert.deepEqual(damaged, [objection.id])
})

test("objections dealt with long ago are pruned; open and unacknowledged ones stay, and a new one still files after the newest", async (t) => {
  const team = await store(t)
  const day = 24 * 60 * 60 * 1000
  const file = (text) => fileObjection(team, { consultation: "council-1", member: "skeptic", text })
  const fixed = await file("Fixed long ago")
  const acknowledged = await file("Overruled and seen long ago")
  const unseen = await file("Overruled, never seen")
  const open = await file("Still open")
  const recent = await file("Fixed last week")
  await resolveObjection(team, fixed.id, { action: "fixed", reason: "Walls collide since task three", by: main })
  await resolveObjection(team, acknowledged.id, { action: "overruled", reason: "Phones are out of scope for now", by: main })
  await acknowledgeObjection(team, acknowledged.id)
  await resolveObjection(team, unseen.id, { action: "overruled", reason: "Scores are not saved by design", by: main })
  await resolveObjection(team, recent.id, { action: "fixed", reason: "Fixed in the last merge today", by: main })
  // Written as it would be that long ago.
  for (const id of [fixed.id, acknowledged.id, unseen.id]) await team.withStoreLock(async (transaction) => {
    const record = await transaction.readRecord(`objections/${id}.json`)
    await transaction.writeRecord(`objections/${id}.json`, { ...record, response: { ...record.response, at: Date.now() - 61 * day }, ...record.acknowledgedAt ? { acknowledgedAt: Date.now() - 61 * day } : {} })
  })
  assert.deepEqual((await pruneObjections(team)).toSorted(), [fixed.id, acknowledged.id].toSorted())
  assert.deepEqual((await listObjections(team)).map((item) => item.id), [unseen.id, open.id, recent.id])
  assert.equal((await file("Filed after the pruning")).seq, recent.seq + 1, "seq is the filing order, not the count")
})

test("objections filed in the same millisecond list in the order they were filed", async (t) => {
  const team = await store(t)
  const filed = []
  for (const index of Array.from({ length: 20 }, (_, index) => index))
    filed.push((await fileObjection(team, { consultation: "council-1", member: "skeptic", text: `Finding ${index}` })).id)
  const listed = await listObjections(team)
  assert.deepEqual(listed.map((item) => item.id), filed)
  assert.deepEqual(listed.map((item) => item.seq), filed.map((_, index) => index + 1))
})

test("an objection filed under a given id is filed once: the same objection again returns the record, different content is refused", async (t) => {
  const team = await store(t)
  const objection = { id: "obj-0a1b2c3d", consultation: "council-0a1b2c3d", member: "skeptic", text: "The game never loads in a browser ", severity: "high", evidence: ["app_view: blank canvas"] }
  const [first, racing] = await Promise.all([fileObjection(team, objection), fileObjection(team, objection)])
  assert.equal(first.id, "obj-0a1b2c3d")
  assert.deepEqual(racing, first, "two filings at once keep one record")
  assert.deepEqual(await fileObjection(team, { ...objection, text: "The game never loads in a browser" }), first, "the stored text is trimmed, so a retry matches it")
  assert.equal((await listObjections(team)).length, 1)
  await assert.rejects(fileObjection(team, { ...objection, text: "Collision tests only cover one wall" }), /Objection obj-0a1b2c3d exists with different content/)
  await assert.rejects(fileObjection(team, { ...objection, member: "glimmer" }), /exists with different content/)
  await assert.rejects(fileObjection(team, { ...objection, id: "obj-NOTHEX1" }), /Invalid objection id obj-NOTHEX1/)
  const next = await fileObjection(team, { consultation: "council-0a1b2c3d", member: "glimmer", text: "Second finding" })
  assert.equal(next.seq, 2, "a filing without an id still gets the next number")
})
