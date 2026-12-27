import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { saveRegistry, loadRegistry, updateRegistry, validateRegistry } from "../src/registry.js"
import { agentAdmin, createAgent, createCouncilMember, setCouncilMember, removeCouncilMember, setCouncilSettings } from "../src/agent-admin.js"
import { removeLast } from "./fixtures/remove-last.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))

async function registryFile(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-council-admin-"))
  removeLast(t, directory)
  const filename = path.join(directory, "workflow.json")
  const registry = structuredClone(example)
  registry.providers.ollama.models.second = { id: "second-model", tools: true }
  registry.providers.ollama.models.third = { id: "third-model", tools: true }
  await saveRegistry(filename, registry)
  return filename
}

test("the council screen adds, edits and removes members, comparing each edit with what it showed", async (t) => {
  const filename = await registryFile(t)
  await createCouncilMember(filename, path.dirname(filename), { name: "skeptic", model: "lan/glm", description: "Skeptical verifier", effort: "high", avatar: "owl", forkContext: true })
  await createCouncilMember(filename, path.dirname(filename), { name: "glimmer", model: "ollama/second", description: "Second opinion" })
  const shown = (await agentAdmin(filename, path.dirname(filename))).council
  assert.deepEqual(shown.map((member) => [member.name, member.start]), [["skeptic", "fork"], ["glimmer", "cold"]])
  assert.ok(shown.every((member) => member.destination && member.modelName && member.revision), "each row says where its model runs")
  const glimmer = shown.find((member) => member.name === "glimmer")
  await setCouncilMember(filename, path.dirname(filename), "glimmer", { effort: "max", spendCap: 1 }, glimmer.revision)
  await assert.rejects(setCouncilMember(filename, path.dirname(filename), "glimmer", { effort: "low" }, glimmer.revision), /changed while this screen was open/)
  await setCouncilMember(filename, path.dirname(filename), "glimmer", { spendCap: null })
  assert.deepEqual((await loadRegistry(filename, path.dirname(filename))).council.members.glimmer, { enabled: true, description: "Second opinion", model: "ollama/second", forkContext: false, effort: "max" })
  await assert.rejects(setCouncilMember(filename, path.dirname(filename), "skeptic", { model: "ollama/second" }), /can fork main's context only on main's model lan\/glm/)
  await setCouncilMember(filename, path.dirname(filename), "skeptic", { model: "ollama/second", forkContext: false })
  await assert.rejects(setCouncilMember(filename, path.dirname(filename), "glimmer", { forkContext: true }), /only on main's model/)
  await assert.rejects(setCouncilMember(filename, path.dirname(filename), "missing", { enabled: false }), /Unknown council member: missing/)
  await removeCouncilMember(filename, path.dirname(filename), "skeptic")
  assert.deepEqual(Object.keys((await loadRegistry(filename, path.dirname(filename))).council.members), ["glimmer"])
  await setCouncilSettings(filename, path.dirname(filename), { postsPerMember: 5, planReview: true })
  await assert.rejects(setCouncilSettings(filename, path.dirname(filename), { postsPerMember: 50 }), /use 1-30/)
  assert.deepEqual((await agentAdmin(filename, path.dirname(filename))).councilSettings.postsPerMember, 5)
})

test("council members and agents never share a name", async (t) => {
  const filename = await registryFile(t)
  await assert.rejects(createCouncilMember(filename, path.dirname(filename), { name: "code-review", model: "lan/glm", description: "x" }), /already exists/)
  await assert.rejects(createCouncilMember(filename, path.dirname(filename), { name: "Bad Name", model: "lan/glm", description: "x" }), /cannot be a council member name/)
  await createCouncilMember(filename, path.dirname(filename), { name: "skeptic", model: "lan/glm", description: "Skeptical verifier" })
  await assert.rejects(createAgent(filename, path.dirname(filename), { name: "skeptic", model: "lan/glm", description: "x", role: "reviewer" }), /already exists/)
})

test("after main moves, a forked member can still be disabled or described, but moving it needs main's model or the fork off", async (t) => {
  const filename = await registryFile(t)
  await createCouncilMember(filename, path.dirname(filename), { name: "skeptic", model: "lan/glm", description: "Skeptical verifier", forkContext: true })
  await updateRegistry(filename, (current) => validateRegistry({ ...current, main: "ollama/second" }), { workspace: path.dirname(filename) })
  await setCouncilMember(filename, path.dirname(filename), "skeptic", { enabled: false })
  await setCouncilMember(filename, path.dirname(filename), "skeptic", { description: "Still skeptical" })
  await setCouncilMember(filename, path.dirname(filename), "skeptic", { model: "lan/glm", forkContext: true, enabled: true }, undefined)
  assert.deepEqual((await loadRegistry(filename, path.dirname(filename))).council.members.skeptic, { enabled: true, description: "Still skeptical", model: "lan/glm", forkContext: true })
  await assert.rejects(setCouncilMember(filename, path.dirname(filename), "skeptic", { model: "ollama/third" }), /can fork main's context only on main's model ollama\/second/)
  await setCouncilMember(filename, path.dirname(filename), "skeptic", { model: "ollama/second" })
  assert.equal((await agentAdmin(filename, path.dirname(filename))).council[0].start, "fork")
})

test("a new member keeps its spend cap and color, validated with the rest", async (t) => {
  const filename = await registryFile(t)
  await createCouncilMember(filename, path.dirname(filename), { name: "sage", model: "ollama/second", description: "Frontier second opinion", spendCap: 0.5, color: "#12ab34" })
  assert.deepEqual((await loadRegistry(filename, path.dirname(filename))).council.members.sage, { enabled: true, description: "Frontier second opinion", model: "ollama/second", color: "#12ab34", forkContext: false, spendCap: 0.5 })
  await assert.rejects(createCouncilMember(filename, path.dirname(filename), { name: "spender", model: "ollama/second", description: "x", spendCap: -1 }), /Invalid spendCap for council member spender/)
  await assert.rejects(createCouncilMember(filename, path.dirname(filename), { name: "painter", model: "ollama/second", description: "x", color: "pink" }), /Invalid color for council member painter/)
})

test("council settings compare with what the screen showed, and a stale edit changes nothing", async (t) => {
  const filename = await registryFile(t)
  const shown = await agentAdmin(filename, path.dirname(filename))
  assert.equal(shown.councilSettingsRevision, "{}")
  await setCouncilSettings(filename, path.dirname(filename), { postsPerMember: 5 }, shown.councilSettingsRevision)
  const before = await readFile(filename, "utf8")
  await assert.rejects(setCouncilSettings(filename, path.dirname(filename), { postsPerMember: 6 }, shown.councilSettingsRevision), /Council settings changed while this screen was open; reopen it and retry/)
  assert.equal(await readFile(filename, "utf8"), before, "the refused edit leaves the file byte-identical")
  const current = await agentAdmin(filename, path.dirname(filename))
  assert.equal(current.councilSettingsRevision, JSON.stringify({ postsPerMember: 5 }))
  await setCouncilSettings(filename, path.dirname(filename), { postsPerMember: 6 }, current.councilSettingsRevision)
  assert.equal((await agentAdmin(filename, path.dirname(filename))).councilSettings.postsPerMember, 6)
})
