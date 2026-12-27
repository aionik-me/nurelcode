import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { compileFunction } from "node:vm"
import { applyCriterionChange, assessGoal, loadGoal, recordEvidence, setUserGoal, undoCriterionChange } from "../src/goal.js"
import { goalStateReader } from "../src/ui/goal-state.js"
import { removeLast } from "./fixtures/remove-last.js"

async function project(t) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-goal-state-")))
  removeLast(t, workspace)
  await setUserGoal(workspace, "The fixture responds", "ses_fixture")
  await applyCriterionChange(workspace, { action: "add", payload: { text: "The fixture renders" }, reason: "Fixture setup", by: "nurel" })
  const state = { summaries: [], reviews: [] }
  const observe = (extra = {}) => {
    const reader = goalStateReader({ workspace, onSummary: (summary) => state.summaries.push(summary), onReview: (review) => state.reviews.push(review), ...extra })
    t.after(() => reader.dispose())
    return reader
  }
  return { workspace, state, observe,
    read: () => loadGoal(workspace).then((ledger) => assessGoal(workspace, ledger)),
    level: (payload) => applyCriterionChange(workspace, { action: "level", payload, reason: "Set by the user", by: "user" }) }
}

test("confirmed goal, criterion, inheritance and undo choices refresh without waiting for the next poll", async (t) => {
  const current = await project(t)
  await recordEvidence(current.workspace, { criterion: "C1", kind: "check", outcome: "pass", command: "fixture check", summary: "Passed", files: [], source: "attested", by: "nurel" })
  const before = await loadGoal(current.workspace)
  const reader = current.observe()
  await reader.refresh()
  await current.level({ finish: "polish" })
  await reader.changed()
  await current.level({ criterion: "C1", finish: "ship" })
  await reader.changed()
  const inherited = await current.level({ criterion: "C1", finish: null })
  await reader.changed()
  await undoCriterionChange(current.workspace, inherited.id, { by: "user" })
  await reader.changed()
  assert.deepEqual(current.state.summaries.map((summary) => summary.goal.finish), ["Finish: Solid", "Finish: Polish", "Finish: Polish · C1 Ship", "Finish: Polish", "Finish: Polish · C1 Ship"])
  assert.deepEqual((await loadGoal(current.workspace)).criteria[0].evidence, before.criteria[0].evidence)
  assert.ok(current.state.summaries.every((summary) => summary.met === 1))
})

test("a confirmed choice supersedes an outstanding summary read, coalescing changes without overlapping reads", async (t) => {
  const current = await project(t)
  await current.level({ criterion: "C1", finish: "ship" })
  const entered = Promise.withResolvers()
  const held = Promise.withResolvers()
  t.after(() => held.resolve())
  const state = { reads: 0, active: 0, maximum: 0 }
  const reader = current.observe({ read: async () => {
    state.reads += 1
    state.active += 1
    state.maximum = Math.max(state.maximum, state.active)
    try {
      const assessed = await current.read()
      if (state.reads === 2) { entered.resolve(); await held.promise }
      return assessed
    } finally { state.active -= 1 }
  } })
  await reader.refresh()
  const pending = reader.refresh()
  await entered.promise
  await current.level({ criterion: "C1", finish: null })
  assert.equal(reader.changed(), pending)
  assert.equal(reader.changed(), pending)
  Array.from({ length: 20 }, () => assert.equal(reader.refresh(), pending))
  held.resolve()
  await pending
  assert.deepEqual(current.state.summaries.map((summary) => summary.goal.finish), ["Finish: Solid · C1 Ship", "Finish: Solid"])
  assert.equal(state.reads, 3, "one fresh read follows the superseded read")
  assert.equal(state.maximum, 1)
})

test("another choice during the queued fresh read publishes only the newest goal level", async (t) => {
  const current = await project(t)
  const entered = [Promise.withResolvers(), Promise.withResolvers()]
  const held = [Promise.withResolvers(), Promise.withResolvers()]
  t.after(() => held.forEach((read) => read.resolve()))
  const state = { reads: 0 }
  const reader = current.observe({ read: async () => {
    const index = state.reads++
    const assessed = await current.read()
    if (index < 2) { entered[index].resolve(); await held[index].promise }
    return assessed
  } })
  const pending = reader.refresh()
  await entered[0].promise
  await current.level({ finish: "polish" })
  reader.changed()
  held[0].resolve()
  await entered[1].promise
  await current.level({ finish: "ship" })
  reader.changed()
  held[1].resolve()
  await pending
  assert.equal(state.reads, 3)
  assert.deepEqual(current.state.summaries.map((summary) => summary.goal.finish), ["Finish: Ship"])
})

test("ordinary polls join a slow read without invalidating it or queuing more filesystem work", async (t) => {
  const current = await project(t)
  const entered = Promise.withResolvers()
  const held = Promise.withResolvers()
  t.after(() => held.resolve())
  const state = { reads: 0 }
  const reader = current.observe({ read: async () => {
    state.reads += 1
    const assessed = await current.read()
    entered.resolve()
    await held.promise
    return assessed
  } })
  const pending = reader.refresh()
  await entered.promise
  Array.from({ length: 100 }, () => assert.equal(reader.refresh(), pending))
  held.resolve()
  await pending
  assert.equal(state.reads, 1)
  assert.deepEqual(current.state.summaries.map((summary) => summary.goal.finish), ["Finish: Solid"])
  await reader.refresh()
  assert.equal(current.state.summaries.length, 1, "unchanged summaries do not redraw")
})

test("disposal does not wait for an unanswered read and suppresses its queued refresh and late publication", async (t) => {
  const current = await project(t)
  const entered = Promise.withResolvers()
  const held = Promise.withResolvers()
  t.after(() => held.resolve())
  const state = { reads: 0 }
  const reader = current.observe({ read: async () => {
    state.reads += 1
    const assessed = await current.read()
    entered.resolve()
    await held.promise
    return assessed
  } })
  const pending = reader.refresh()
  await entered.promise
  reader.changed()
  assert.equal(reader.dispose(), undefined)
  await reader.changed()
  await reader.refresh()
  held.resolve()
  await pending
  assert.equal(state.reads, 1)
  assert.deepEqual(current.state.summaries, [])
  assert.deepEqual(current.state.reviews, [])
})

test("read failures are shown, recover on a later change, and respect the UI's disposed flag", async (t) => {
  const current = await project(t)
  const state = { fail: true, active: true, reads: 0 }
  const reader = current.observe({ active: () => state.active, read: async () => {
    state.reads += 1
    if (state.fail) throw new Error("Fixture summary read failed")
    return current.read()
  } })
  await reader.refresh()
  assert.deepEqual(current.state.summaries, [{ error: "Fixture summary read failed" }])
  state.fail = false
  await reader.changed()
  assert.equal(current.state.summaries.at(-1).goal.finish, "Finish: Solid")
  state.active = false
  await reader.changed()
  await reader.refresh()
  assert.equal(state.reads, 2)
})

test("an older read's failure cannot replace the summary of a choice confirmed while it was pending", async (t) => {
  const current = await project(t)
  const entered = Promise.withResolvers()
  const held = Promise.withResolvers()
  t.after(() => held.resolve())
  const state = { reads: 0 }
  const reader = current.observe({ read: async () => {
    state.reads += 1
    if (state.reads > 1) return current.read()
    entered.resolve()
    await held.promise
    throw new Error("Older fixture read failed")
  } })
  const pending = reader.refresh()
  await entered.promise
  await current.level({ finish: "polish" })
  reader.changed()
  held.resolve()
  await pending
  assert.equal(state.reads, 2)
  assert.deepEqual(current.state.summaries.map((summary) => summary.goal?.finish ?? summary.error), ["Finish: Polish"])
})

test("a change between a read's publication and its promise cleanup is included in that refresh", async (t) => {
  const current = await project(t)
  const before = await current.read()
  await current.level({ finish: "polish" })
  const state = { reads: 0 }
  const reader = current.observe({ read: async () => ++state.reads === 1 ? before : current.read(),
    onSummary: (summary) => {
      current.state.summaries.push(summary)
      if (state.reads === 1) queueMicrotask(() => reader.changed())
    } })
  await reader.refresh()
  assert.equal(state.reads, 2)
  assert.deepEqual(current.state.summaries.map((summary) => summary.goal.finish), ["Finish: Solid", "Finish: Polish"])
})

test("the actual finish-choice success callback requests the current summary before the next timer", async (t) => {
  const current = await project(t)
  const reader = current.observe()
  await reader.refresh()
  const ui = await readFile(new URL("../src/tui-app.jsx", import.meta.url), "utf8")
  const source = ui.slice(ui.indexOf('      const applied = (where, met) =>'), ui.indexOf('      const failed = (error) => toast(error.message, "error")'))
  assert.ok(source.startsWith('      const applied = (where, met) =>'))
  const state = { closed: 0, toasts: [], pending: [] }
  // Evaluate the production callback itself: the surrounding JSX needs a terminal, this callback does not.
  const applied = compileFunction(`${source}\nreturn applied`, ["rt", "toast", "goalReader"])(
    { dialog: { close() { state.closed += 1 } } }, (message) => state.toasts.push(message),
    { changed() { const pending = reader.changed(); state.pending.push(pending); return pending } })
  applied("/goal")(await current.level({ finish: "polish" }))
  assert.equal(state.pending.length, 1, "a successful choice must schedule its summary without waiting for the periodic timer")
  await state.pending[0]
  assert.equal(current.state.summaries.at(-1).goal.finish, "Finish: Polish")
  assert.equal(state.closed, 1)
  assert.match(state.toasts[0], /undo in \/goal/)
})

test("a workspace without a goal ledger is polled without making .nurel, and picks the goal up once one is set", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-goal-state-")))
  removeLast(t, workspace)
  const summaries = []
  const reader = goalStateReader({ workspace, onSummary: (summary) => summaries.push(summary), onReview: () => {} })
  t.after(() => reader.dispose())
  await reader.refresh()
  await reader.refresh()
  assert.equal(summaries.length, 1, "an unchanged summary is published once")
  assert.equal(summaries[0].goal, null)
  assert.equal(await readFile(path.join(workspace, ".nurel", ".gitignore"), "utf8").catch((error) => error.code), "ENOENT", "the poll leaves the folder as it was")
  await setUserGoal(workspace, "The fixture responds", "ses_fixture")
  await reader.refresh()
  assert.match(summaries.at(-1).goal.statement ?? JSON.stringify(summaries.at(-1).goal), /fixture responds/)
})
