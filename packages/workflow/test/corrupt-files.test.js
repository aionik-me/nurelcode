import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { initBridge, readState } from "../src/bridge.js"
import { liveFiles, readRunning } from "../src/live-config.js"
import { useConnectCache } from "../src/nurel-connect.js"
import { removeLast } from "./fixtures/remove-last.js"

// .then(JSON.parse, fallback) caught a failed read but not a corrupt or empty file: these threw on
// every launch or tick (an unhandled rejection in the terminal UI on each running.json change, a
// bridge pass, every later save of the Nurel Connect cache).
async function folder(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-corrupt-")))
  removeLast(t, directory)
  return directory
}

test("a running.json that is empty or not JSON reads as not there yet", async (t) => {
  const live = await folder(t)
  for (const text of ["", "{\"roster\": ", "\u0000\u0000"]) {
    await writeFile(liveFiles(live).running, text)
    assert.equal(await readRunning(live), undefined, JSON.stringify(text))
  }
})

test("a corrupt Nurel Connect cache gives nothing, as a missing one does", async (t) => {
  const file = path.join(await folder(t), "connect.json")
  await writeFile(file, "{\"version\": 1, \"documents\": {")
  await useConnectCache(file)
})

test("a corrupt bridge state starts the bridge afresh rather than failing every pass", async (t) => {
  const root = await folder(t)
  const workspace = path.join(root, "project")
  const settings = await initBridge(workspace, { exchange: path.join(root, "collab"), peers: ["claude"] })
  await mkdir(path.join(workspace, ".nurel"), { recursive: true })
  await writeFile(path.join(workspace, ".nurel", "bridge-state.json"), "")
  const state = await readState(workspace, settings)
  assert.deepEqual([state.version, state.exchange, state.open, state.links], [1, settings.exchange, [], {}])
})
