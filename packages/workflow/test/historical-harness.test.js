import { test } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"
import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { CAPABILITIES, RUNTIME } from "../src/engine/index.js"
import { historicalHarness } from "./fixtures/historical-harness.js"
import compactionInput from "./fixtures/compaction-input.js"
import { removeLast } from "./fixtures/remove-last.js"

test("an upgrade producer uses the actual selected harness functions and profile", async () => {
  const selected = await historicalHarness(fileURLToPath(new URL("../", import.meta.url)), RUNTIME.version)
  assert.equal(selected.buildConfig, buildConfig)
  assert.equal(selected.privateEnvironment, privateEnvironment)
  assert.equal(selected.capabilities, CAPABILITIES)
})

test("the historical harness must be explicit and pin the runtime it will produce data on", async () => {
  await assert.rejects(historicalHarness(undefined, "1.4.3"), /NURELCODE_TEST_LEGACY_WORKFLOW/)
  await assert.rejects(historicalHarness(fileURLToPath(new URL("../", import.meta.url)), "1.4.3"), /not 1\.4\.3/)
})

test("the migration observer records legacy headers and retains the current message identifier", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-migration-observer-"))
  removeLast(t, directory)
  const trace = path.join(directory, "headers.jsonl")
  const hooks = await compactionInput({ directory, client: { session: { messages: async () => ({ data: [] }) } } }, { trace })
  const legacy = { sessionID: "ses_old", agent: "compaction", model: { id: "fixture", providerID: "lan" } }
  await hooks["chat.headers"](legacy)
  await hooks["chat.headers"]({ ...legacy, sessionID: "ses_current", message: { id: "msg_current" } })
  const records = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)
  assert.deepEqual(records.map((entry) => [entry.sessionID, entry.agent, entry.messageID]), [["ses_old", "compaction", undefined], ["ses_current", "compaction", "msg_current"]])
})
