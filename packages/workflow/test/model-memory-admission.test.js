import { test } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, realpath, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import liveConfigPlugin from "../src/live-config-plugin.js"
import { setMainModel } from "../src/agent-admin.js"
import { loadRegistry, saveRegistry } from "../src/registry.js"
import { removeLast } from "./fixtures/remove-last.js"

// Actual admission, adapter and registry code; only the runtime's session message list is a fixture.
// The runtime's model memory (model.json) is saved as its terminal UI saves it, and NurelCode never
// reads it: a turn routes its model and never changes main. No Native process or provider is needed.
async function setup(t) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-memory-admission-")))
  removeLast(t, workspace)
  const registry = path.join(workspace, "registry.json")
  await saveRegistry(registry, { version: 1, main: "lan/a", providers: { lan: {
    kind: "openai-compatible", baseURL: "http://memory-admission.invalid/v1", models: {
      a: { id: "model-a", tools: true, offered: true }, b: { id: "model-b", tools: true, offered: true }, c: { id: "model-c", tools: true, offered: true },
    },
  } }, specialists: {} })
  const state = path.join(workspace, "state")
  await mkdir(state)
  const sessions = new Map()
  const client = { tui: { showToast: async () => ({}) }, session: { messages: async (request) => ({ data: sessions.get(request.path.id) ?? [], response: { headers: new Headers() } }) } }
  const hooks = await liveConfigPlugin({ directory: workspace, client }, {
    workspace, registry, roster: { coordinator: {}, specialists: [] }, defaults: { nurel: "lan/a" }, switchable: ["lan/a", "lan/b", "lan/c"],
  })
  t.after(() => hooks.dispose())
  return {
    registry, workspace,
    async pick(models, variant = {}) {
      const file = path.join(state, "model.json")
      await writeFile(file, JSON.stringify({ recent: models.map((reference) => ({ providerID: "lan", modelID: reference.split("/")[1] })), favorite: [], variant }))
      return (await stat(file)).mtimeMs
    },
    async turn(reference) {
      const model = { providerID: "lan", modelID: reference.split("/")[1] }
      const sessionID = "ses_private_memory"
      const message = { id: `msg_${randomUUID().replaceAll("-", "")}`, sessionID, role: "user", agent: "nurel", model }
      const output = { message, parts: [] }
      await hooks["chat.message"]({ sessionID, agent: "nurel", model, messageID: message.id }, output)
      // The session then holds main's reply on the model the turn ran on, as the runtime lists it.
      sessions.set(sessionID, [...sessions.get(sessionID) ?? [], { info: { role: "assistant", agent: "nurel", ...output.message.model, time: { created: Date.now() } }, parts: [] }])
      await setTimeout(5)
      return `${output.message.model.providerID}/${output.message.model.modelID}`
    },
  }
}

for (const scenario of [
  { name: "unchanged memory", rewrite: false },
  { name: "a variant re-save", rewrite: true },
]) test(`a newer explicit main choice survives ${scenario.name}`, async (t) => {
  const f = await setup(t)
  const originalSave = await f.pick(["lan/b", "lan/a"])
  await setTimeout(20)
  await setMainModel(f.registry, f.workspace, "lan/a", "lan/a")
  const chosen = (await stat(f.registry)).mtimeMs
  assert.ok(originalSave < chosen, "the model-memory selection predates the explicit choice")
  await setTimeout(20)
  if (scenario.rewrite) assert.ok(await f.pick(["lan/b", "lan/a"], { "lan/b": "high" }) > chosen, "only the variant is saved after the explicit choice")
  const saved = await readFile(f.registry, "utf8")
  assert.equal(await f.turn("lan/b"), "lan/b", "the allowed one-turn model still runs")
  assert.equal(await readFile(f.registry, "utf8"), saved, "a variant save is not a newer model choice and cannot replace shared main")
})

test("a recent-model cycle back to a former main runs the requested model for that turn", async (t) => {
  const f = await setup(t)
  assert.equal(await f.turn("lan/a"), "lan/a", "the former main has actually answered before main is changed")
  await setTimeout(20)
  await f.pick(["lan/b", "lan/a"])
  await setMainModel(f.registry, f.workspace, "lan/b", "lan/a")
  assert.equal(await f.turn("lan/b"), "lan/b")
  assert.equal((await loadRegistry(f.registry, f.workspace)).main, "lan/b")
  assert.equal(await f.turn("lan/b"), "lan/b")
  assert.equal(await f.turn("lan/c"), "lan/c", "an independent lane remains usable")
  const saved = await readFile(f.registry, "utf8")
  // Native's recent-model cycle changes its current model without saving model.json.
  assert.equal(await f.turn("lan/a"), "lan/a", "the deliberate cycle is not an old-session restore")
  assert.equal(await readFile(f.registry, "utf8"), saved, "the one-turn cycle does not rewrite shared main")
})
