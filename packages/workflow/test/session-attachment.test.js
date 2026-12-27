import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { attachmentPublisher } from "../src/ui/session-attachment.js"
import { liveAttachments } from "../src/team-attach.js"
import { teamStore } from "../src/team-store.js"

async function view(t) {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-attachment-publisher-"))
  const store = await teamStore(workspace)
  const state = { sessionID: "ses_a", text: "", writes: 0, active: 0, maximum: 0, fail: false, hold: undefined, storeReads: 0, lookup: undefined, parent: undefined, release: undefined }
  const observed = { ...store, records(name) {
    const records = store.records(name)
    if (name !== "attached") return records
    return { ...records, async write(file, value) {
      state.writes += 1
      state.active += 1
      state.maximum = Math.max(state.maximum, state.active)
      try {
        await state.hold?.()
        if (state.fail) { state.fail = false; throw new Error("owned attachment write failure") }
        return await records.write(file, value)
      } finally { state.active -= 1 }
    } }
  } }
  const publisher = attachmentPublisher({ current: () => state.sessionID, main: async (id) => state.parent ? state.parent(id) : id,
    store: () => { state.storeReads += 1; return state.lookup ? state.lookup() : observed },
    draft: () => Boolean(state.text.trim()), shown: () => {} })
  t.after(async () => { state.release?.(); await publisher.dispose(); await rm(workspace, { recursive: true, force: true }) })
  return { state, publisher, records: () => liveAttachments(store), observed }
}

test("draft transitions publish while unchanged edits do no extra writes", async (t) => {
  const current = await view(t)
  await current.publisher.refresh()
  current.state.text = "first word"
  await current.publisher.changed()
  assert.equal((await current.records())[0].drafting, true)
  current.state.text += " and more"
  await current.publisher.changed()
  assert.equal(current.state.writes, 2)
  current.state.text = ""
  await current.publisher.changed()
  assert.equal((await current.records())[0].drafting, undefined)
  await current.publisher.refresh()
  assert.equal(current.state.writes, 4, "the heartbeat still renews an unchanged attachment")
})

test("a route changed during a store lookup never publishes the old session", async (t) => {
  const current = await view(t)
  const entered = Promise.withResolvers()
  const lookup = Promise.withResolvers()
  current.state.release = () => lookup.resolve(current.observed)
  current.state.lookup = () => { entered.resolve(); return lookup.promise }
  const pending = current.publisher.refresh()
  await entered.promise
  current.state.sessionID = "ses_b"
  current.publisher.refresh()
  lookup.resolve(current.observed)
  await pending
  assert.equal((await current.records())[0].sessionID, "ses_b")
  assert.equal(current.state.writes, 1, "the stale lookup caused no write")
})

test("an unsuccessful write stays eligible for retry even with an unchanged draft", async (t) => {
  const current = await view(t)
  current.state.fail = true
  await current.publisher.refresh()
  assert.deepEqual(await current.records(), [])
  await current.publisher.changed()
  assert.equal(current.state.writes, 2)
  assert.equal((await current.records())[0].sessionID, "ses_a")
})

test("disposal removes a write already in flight and cannot be followed by another refresh", async (t) => {
  const current = await view(t)
  const entered = Promise.withResolvers()
  const write = Promise.withResolvers()
  current.state.release = () => write.resolve()
  current.state.hold = () => { entered.resolve(); return write.promise }
  const pending = current.publisher.refresh()
  await entered.promise
  const closed = current.publisher.dispose()
  write.resolve()
  await pending
  await closed
  await current.publisher.refresh()
  await current.publisher.changed()
  assert.deepEqual(await current.records(), [])
  assert.equal(current.state.writes, 1)
})

test("disposal removes its attachment without waiting for an unfinished store lookup", async (t) => {
  const current = await view(t)
  await current.publisher.refresh()
  const entered = Promise.withResolvers()
  const lookup = Promise.withResolvers()
  current.state.release = () => lookup.resolve(current.observed)
  current.state.lookup = () => { entered.resolve(); return lookup.promise }
  current.state.sessionID = "ses_b"
  const pending = current.publisher.refresh()
  await entered.promise
  const closed = current.publisher.dispose()
  assert.equal(await Promise.race([closed.then(() => true), setTimeout(250, false)]), true,
    "a read-only lookup must not hold the UI cleanup ahead of the team exit request")
  assert.deepEqual(await current.records(), [])
  lookup.resolve(current.observed)
  await pending
  assert.deepEqual(await current.records(), [], "the late lookup cannot publish after cleanup")
})

test("disposal before the first store lookup finishes starts no second lookup", async (t) => {
  const current = await view(t)
  const entered = Promise.withResolvers()
  const lookup = Promise.withResolvers()
  current.state.release = () => lookup.resolve(current.observed)
  current.state.lookup = () => { entered.resolve(); return lookup.promise }
  const pending = current.publisher.refresh()
  await entered.promise
  const closed = current.publisher.dispose()
  assert.equal(await Promise.race([closed.then(() => true), setTimeout(250, false)]), true,
    "no attachment has been published, so cleanup needs no store lookup")
  assert.equal(current.state.storeReads, 1)
  lookup.resolve(current.observed)
  await pending
  assert.equal(current.state.writes, 0)
})

test("an unanswered session metadata read cannot delay disposal or publish when it answers", async (t) => {
  const current = await view(t)
  await current.publisher.refresh()
  const entered = Promise.withResolvers()
  const parent = Promise.withResolvers()
  current.state.release = () => parent.resolve("ses_b")
  current.state.parent = () => { entered.resolve(); return parent.promise }
  current.state.sessionID = "ses_b"
  const pending = current.publisher.refresh()
  await entered.promise
  const closed = current.publisher.dispose()
  assert.equal(await Promise.race([closed.then(() => true), setTimeout(250, false)]), true)
  assert.deepEqual(await current.records(), [])
  parent.resolve("ses_b")
  await pending
  assert.deepEqual(await current.records(), [])
  assert.equal(current.state.writes, 1)
})

test("a missing team store does not cause filesystem work on unchanged draft polls", async (t) => {
  const current = await view(t)
  current.state.lookup = () => { throw new Error("owned store unavailable") }
  await current.publisher.refresh()
  current.state.lookup = () => undefined
  await current.publisher.changed()
  for (const _ of Array.from({ length: 10 })) await current.publisher.changed()
  assert.equal(current.state.storeReads, 2)
  current.state.text = "draft"
  await current.publisher.changed()
  for (const _ of Array.from({ length: 10 })) await current.publisher.changed()
  assert.equal(current.state.storeReads, 3)
  assert.equal(current.state.writes, 0)
})

test("overlapping draft refreshes coalesce behind a write and preserve the latest transition", async (t) => {
  const current = await view(t)
  const entered = Promise.withResolvers()
  const write = Promise.withResolvers()
  current.state.release = () => write.resolve()
  current.state.hold = () => { current.state.hold = undefined; entered.resolve(); return write.promise }
  const pending = current.publisher.refresh()
  await entered.promise
  current.state.text = "draft"
  const first = current.publisher.changed()
  current.state.text += " still drafting"
  const second = current.publisher.changed()
  write.resolve()
  await Promise.all([pending, first, second])
  assert.equal(current.state.maximum, 1)
  assert.equal(current.state.writes, 2)
  assert.equal((await current.records())[0].drafting, true)
})
