import { test } from "node:test"
import assert from "node:assert/strict"
import { sendMail, readInbox } from "../src/team-mail.js"
import { threadMail } from "../src/ui/thread-mail.js"
import { team } from "./fixtures/team-mail.js"

test("expanded mail belongs to the selected thread and reopening reads history without consuming it", async (t) => {
  const { store, coder, coordinator } = await team(t)
  const entries = []
  for (let index = 0; index < 22; index++) {
    const sent = await sendMail(store, coder, { to: "coordinator", body: String(index).padEnd(3000, "x") })
    entries.push({ id: sent.to + "/" + sent.id, truncated: true })
  }
  let shown
  const select = threadMail(async () => store, (bodies) => { shown = bodies })
  await select(entries)
  assert.equal(Object.keys(shown).length, 22)
  const last = entries.at(-1)
  assert.equal(shown[last.id], "21".padEnd(3000, "x"))
  await select([last])
  assert.deepEqual(Object.keys(shown), [last.id])
  await select()
  assert.deepEqual(shown, {})
  await select([entries[0]])
  assert.equal(shown[entries[0].id], "0".padEnd(3000, "x"))
  assert.equal((await readInbox(store, coordinator, { limit: 30, consume: false })).messages.length, 22)
})

test("a late mailbox read cannot repopulate a closed conversation", async (t) => {
  const { store, coder } = await team(t)
  const sent = await sendMail(store, coder, { to: "coordinator", body: "private".repeat(400) })
  const published = []
  const select = threadMail(async () => store, (bodies) => published.push(bodies))
  const pending = select([{ id: sent.to + "/" + sent.id, truncated: true }])
  await Promise.resolve()
  await select()
  await pending
  assert.deepEqual(published, [])
})
