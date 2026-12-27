import { test } from "node:test"
import assert from "node:assert/strict"
import { team } from "./fixtures/team-mail.js"
import { fixtureToolResult } from "./fixtures/native-tool-output.js"
import { sendMail, mailNotice } from "../src/team-mail.js"

for (const count of [1, 9]) test(`native fixture reads structured results with a production ${count}-message notice`, async t => {
  const setup = await team(t)
  await Promise.all(Array.from({ length: count }, (_, index) => sendMail(setup.store, setup.coder, { to: "coordinator", body: `Private fixture message ${index}` })))
  const notice = await mailNotice(setup.store, setup.coordinator, "call_status")
  assert.ok(notice)
  const result = { state: "merged", integration: { cleanup: { status: "done" } } }
  assert.deepEqual(fixtureToolResult(`${JSON.stringify(result)}\n\n${notice}`), result)
})

test("native fixture JSON parsing retains plain results and refuses unrelated or malformed trailers", () => {
  const body = JSON.stringify({ state: "merged", note: "A string containing — read with workflow_inbox" })
  assert.deepEqual(fixtureToolResult(body), JSON.parse(body))
  assert.throws(() => fixtureToolResult(`${body}\n\n[Unexpected output]`), SyntaxError)
  assert.throws(() => fixtureToolResult(`broken\n\n[1 new message from coordinator — read with workflow_inbox]`), SyntaxError)
})
