import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import productionPlugin from "../src/production-plugin.js"
import { annotateAction, createAction, readAction } from "../src/production-records.js"
import { saveRegistry } from "../src/registry.js"
import { useRuntime } from "../src/engine/index.js"
import { teamRegistry } from "./fixtures/team-registry.js"

test("production review polling recovers unavailable watch setup, runs once across instances, and stops on disposal", async (t) => {
  useRuntime("1.19.4")
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-production-poll-")))
  const state = { hooks: [], disposed: false, created: 0, prompted: 0, fail: false }
  t.after(async () => {
    if (!state.disposed) await Promise.all(state.hooks.map((hooks) => hooks.dispose()))
    await rm(workspace, { recursive: true, force: true })
  })
  const registry = path.join(workspace, "registry.json")
  await saveRegistry(registry, teamRegistry())
  const actions = path.join(workspace, ".nurel/production/actions")
  await mkdir(path.dirname(actions), { recursive: true })
  // A real setup error on every user ID, including root; no global watcher is disabled or mocked.
  await writeFile(actions, "not a directory", { mode: 0o600 })
  await writeFile(path.join(path.dirname(actions), "open.json"), JSON.stringify({ version: 1, ids: [] }))
  await assert.rejects(mkdir(actions, { recursive: true }), (error) => ["EEXIST", "ENOTDIR"].includes(error.code))
  const client = { tui: { showToast: async () => {} }, session: {
    create: async () => ({ data: { id: `ses_review_${++state.created}` } }),
    prompt: async () => {
      state.prompted++
      if (state.fail) throw new Error("Fixture review failed")
      return { data: { parts: [{ type: "text", text: "Advisory only.\nVERDICT: deny" }] } }
    },
  } }
  state.hooks.push(await productionPlugin({ directory: workspace, client }, { workspace, registry }))
  state.hooks.push(await productionPlugin({ directory: workspace, client }, { workspace, registry }))
  await setTimeout(300)
  await rm(actions)
  await mkdir(actions)
  await setTimeout(200)
  const request = async (callID) => {
    const record = await createAction(workspace, { kind: "command", requester: { role: "main", sessionID: "ses_main", callID },
      coordinator: "ses_main", action: { command: "private-fixture-step", cwd: workspace },
      risk: { level: "production", category: "deploy", reason: "Private advisory fixture" }, binding: "fixture", policy: "fixture" })
    await annotateAction(workspace, record.id, { review: { state: "requested", by: "user", at: Date.now() } })
    return record.id
  }
  const settled = async (id) => {
    const deadline = Date.now() + 10000
    while (!["done", "failed"].includes((await readAction(workspace, id)).review.state) && Date.now() < deadline) await setTimeout(50)
    return readAction(workspace, id)
  }
  const first = await settled(await request("call_first"))
  assert.deepEqual([first.state, first.review.state, first.review.verdict?.approve, state.created, state.prompted], ["pending", "done", false, 1, 1], "repairing the directory lets exactly one instance take the review; it remains advisory")
  await setTimeout(3200)
  assert.equal(state.prompted, 1, "a done review is never repeated")
  state.fail = true
  const failed = await settled(await request("call_failed"))
  assert.equal(failed.review.state, "failed")
  assert.equal(state.prompted, 2)
  await setTimeout(3200)
  assert.equal(state.prompted, 2, "a failed review is terminal")
  await Promise.all(state.hooks.map((hooks) => hooks.dispose()))
  state.disposed = true
  const after = await request("call_after_disposal")
  await setTimeout(3500)
  assert.equal((await readAction(workspace, after)).review.state, "requested")
  assert.equal(state.prompted, 2, "disposed instances start no new reviews")
})
