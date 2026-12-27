import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, open, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { promisify } from "node:util"
import productionPlugin from "../src/production-plugin.js"
import { annotateAction, createAction, readAction } from "../src/production-records.js"
import { saveRegistry } from "../src/registry.js"
import { useRuntime } from "../src/engine/index.js"
import { teamRegistry } from "./fixtures/team-registry.js"

const command = promisify(execFile)

test("an active production review completes after a held index read is released", async (t) => {
  const fixture = await heldReview(t)
  await fixture.release()
  const deadline = Date.now() + 3000
  while ((await fixture.record()).review.state !== "done" && Date.now() < deadline) await setTimeout(25)
  assert.deepEqual([(await fixture.record()).state, (await fixture.record()).review.state, fixture.calls.created, fixture.calls.prompted], ["pending", "done", 1, 1])
})

test("a production review requested by an in-flight index read does not start after disposal", async (t) => {
  const fixture = await heldReview(t)
  await fixture.hooks.dispose()
  await fixture.release()
  await setTimeout(2000)
  assert.equal(fixture.calls.created, 0, "disposal discards results from the earlier index read")
  assert.equal(fixture.calls.prompted, 0)
  assert.deepEqual([(await fixture.record()).state, (await fixture.record()).review.state], ["pending", "requested"])
})

// A real FIFO holds the plugin's initial open.json read. Opening its writer confirms a reader
// opened it; release supplies the actual index and EOF. No fs/timer or global watcher is patched.
async function heldReview(t) {
  useRuntime("1.19.4")
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-production-dispose-")))
  const state = { hooks: undefined, writer: undefined }
  t.after(async () => {
    await state.hooks?.dispose()
    await state.writer?.close().catch(() => undefined)
    await rm(workspace, { recursive: true, force: true })
  })
  const registry = path.join(workspace, "registry.json")
  await saveRegistry(registry, teamRegistry())
  const record = await createAction(workspace, { kind: "command", requester: { role: "main", sessionID: "ses_main", callID: "call_fixture" },
    coordinator: "ses_main", action: { command: "private-fixture-step", cwd: workspace },
    risk: { level: "production", category: "deploy", reason: "Private advisory fixture" }, binding: "fixture", policy: "fixture" })
  await annotateAction(workspace, record.id, { review: { state: "requested", by: "user", at: Date.now() } })
  const index = path.join(workspace, ".nurel/production/open.json")
  const content = await readFile(index)
  await rm(index)
  await command("mkfifo", [index])
  const calls = { created: 0, prompted: 0 }
  const client = { tui: { showToast: async () => {} }, session: {
    create: async () => { calls.created++; return { data: { id: "ses_fixture_review" } } },
    prompt: async () => { calls.prompted++; return { data: { parts: [{ type: "text", text: "Advisory only.\nVERDICT: deny" }] } } },
  } }
  state.hooks = await productionPlugin({ directory: workspace, client }, { workspace, registry })
  state.writer = await open(index, "w")
  return { hooks: state.hooks, calls, record: () => readAction(workspace, record.id),
    release: async () => {
      await state.writer.writeFile(content)
      await state.writer.close()
      await rm(index)
      await writeFile(index, content)
    } }
}
