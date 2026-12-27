import { test } from "node:test"
import assert from "node:assert/strict"
import { setTimeout } from "node:timers/promises"
import { teamEventPlugin } from "./fixtures/session-events.js"
import { buildConfig } from "../src/config.js"
import { rebaseTask } from "./fixtures/rebase-task.js"

for (const [kind, response] of [
  ["SDK error", { error: { message: "status unavailable" } }],
  ["SDK error with data", { error: { message: "status unavailable" }, data: {} }],
  ["null data", { data: null }],
  ["array data", { data: [] }],
  ["null coordinator status", { data: { ses_coord: null } }],
  ["busy coordinator control", { data: { ses_coord: { type: "busy" } } }],
]) test(`auto integration cannot infer coordinator idle from ${kind}`, async (t) => {
  const setup = await rebaseTask(t)
  const main = await setup.git(["rev-parse", "HEAD"])
  const options = buildConfig(setup.registry, "/tmp/unused-status-probe-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  // The broker retains its original valid native-final client. Only the root's
  // separate coordinator-status observation fails here.
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: { session: { status: async () => response } } }, options)
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_review" } } })
  assert.equal((await setup.store.task(setup.task.id)).state, "ready", "unknown or busy coordinator status must not authorize automatic enqueue")
  assert.equal((await setup.store.records("integration-queue").list()).length, 0)
  assert.equal(await setup.git(["rev-parse", "HEAD"]), main)
})

test("a hung coordinator-status observation cannot hold the native idle event indefinitely", async (t) => {
  const setup = await rebaseTask(t)
  const options = buildConfig(setup.registry, "/tmp/unused-status-probe-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  let signal
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: { session: { status: async (args) => {
    signal = args.signal
    return new Promise(() => {})
  } } } }, options)
  const returned = await Promise.race([
    hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_review" } } }).then(() => true),
    setTimeout(3500, false),
  ])
  assert.equal(returned, true, "a never-answering status lookup requires a bounded observation")
  assert.equal(signal?.aborted, true, "the SDK also receives cancellation at the observation deadline")
  assert.equal((await setup.store.task(setup.task.id)).state, "ready")
  assert.equal((await setup.store.records("integration-queue").list()).length, 0)
})
