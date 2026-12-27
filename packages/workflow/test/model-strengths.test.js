import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { mkdtemp, readFile, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { validateRegistry, saveRegistry, loadRegistry } from "../src/registry.js"
import { setStrengths, updateAgent } from "../src/agents.js"
import { renderTeam, teamRoster, diffRoster, rosterNotice } from "../src/team-config.js"
import { renderCouncil } from "../src/council-config.js"
import { buildConfig } from "../src/config.js"
import { workflowRoster } from "../src/status.js"
import { agentDetailView } from "../src/ui/detail-model.js"
import { removeLast } from "./fixtures/remove-last.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
const cli = new URL("../src/cli.js", import.meta.url).pathname

// The user's review port: Ornith on .45, with two agents and a council member on it, and a
// council member on main's model.
function ornith() {
  const data = structuredClone(example)
  data.providers.lan.models.glm.id = "glm-5.3"
  data.providers["gpu45-review"] = { kind: "openai-compatible", baseURL: "http://192.168.231.26:8081/v1", models: {
    reviewer: { id: "ornith", name: "Ornith on .45", tools: true, context: 262144, contextMode: "manual" } } }
  data.specialists["code-review"] = { ...data.specialists["code-review"], enabled: true, background: true, model: "gpu45-review/reviewer", description: "Adversarial review of correctness" }
  data.specialists.discover = { kind: "agent", enabled: true, model: "gpu45-review/reviewer", description: "Discovery on Ornith: investigates a question across the codebase", steps: 32 }
  data.council = { members: {
    ornith: { enabled: true, description: "Independent reviewer on a different model (Ornith on the .45 node)", model: "gpu45-review/reviewer" },
    skeptic: { enabled: true, description: "Skeptical verifier", model: "lan/glm" },
  } }
  return validateRegistry(data)
}

test("model strengths validate as at most 8 distinct short lowercase tags", () => {
  const tagged = (strengths) => {
    const data = ornith()
    data.providers["gpu45-review"].models.reviewer.strengths = strengths
    return data
  }
  assert.deepEqual(validateRegistry(tagged(["council", "ideation", "long-context-2"])).providers["gpu45-review"].models.reviewer.strengths, ["council", "ideation", "long-context-2"])
  for (const strengths of [Array.from({ length: 9 }, (_, index) => `tag-${index}`), ["Council"], ["two words"], ["council", "council"], [""], ["a".repeat(33)], "council", [3]])
    assert.throws(() => validateRegistry(tagged(strengths)), /Invalid strengths for gpu45-review\/reviewer/, JSON.stringify(strengths))
})

test("model strengths sets, shows and clears a model's tags, backing up the registry first", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-strengths-cli-"))
  removeLast(t, directory)
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, ornith())
  const before = await readFile(filename, "utf8")
  const run = (...args) => promisify(execFile)(process.execPath, [cli, "--registry", filename, ...args], { timeout: 15000 })
  const strengths = async () => (await loadRegistry(filename)).providers["gpu45-review"].models.reviewer.strengths
  assert.match((await run("model", "strengths", "-h")).stdout, /"good for: council, ideation"/)
  assert.equal((await run("model", "strengths", "gpu45-review/reviewer", "--show")).stdout, "gpu45-review/reviewer: no strengths set\n")

  const set = await run("model", "strengths", "gpu45-review/reviewer", "council", "Ideation")
  assert.match(set.stdout, /^gpu45-review\/reviewer is good for: council, ideation\. Restart the workflow session to apply\.\nBackup of the previous registry: .+\n$/)
  assert.deepEqual(await strengths(), ["council", "ideation"])
  const backups = await readdir(path.join(directory, "backups"))
  assert.equal(backups.length, 1)
  assert.match(backups[0], /^workflow-before-model-strengths-\d{8}-\d{6}-\d{3}\.json$/, "named like model sync's backups")
  assert.equal(await readFile(path.join(directory, "backups", backups[0]), "utf8"), before, "the backup is the registry the change read")
  assert.equal((await run("model", "strengths", "gpu45-review/reviewer", "--show")).stdout, "gpu45-review/reviewer: council, ideation\n")

  await assert.rejects(run("model", "strengths", "gpu45-review/reviewer", "bad tag!"), /Invalid strengths for gpu45-review\/reviewer/)
  await assert.rejects(run("model", "strengths", "gpu45-review/nothing", "council"), /Unknown model alias: gpu45-review\/nothing/)
  await assert.rejects(run("model", "strengths", "gpu45-review/reviewer", "council", "--show"), /--show/)
  await assert.rejects(run("model", "vision", "lan/glm", "--show"), /--show applies to model strengths/)
  assert.deepEqual(await strengths(), ["council", "ideation"], "a refused change leaves the tags")

  assert.match((await run("model", "strengths", "gpu45-review/reviewer")).stdout, /^Cleared the strengths of gpu45-review\/reviewer\./)
  assert.equal(await strengths(), undefined)
  assert.equal((await readdir(path.join(directory, "backups"))).length, 2)
})

test("main reads what a model is good for beside its agents and council members", () => {
  const plain = ornith()
  const registry = setStrengths(plain, "gpu45-review/reviewer", ["council", "ideation"])
  assert.equal(renderTeam(registry).find((line) => line.startsWith("- discover:")),
    "- discover: reviewer · gpu45-review/reviewer on 192.168.231.26:8081 (shares its server with code-review; they run one at a time) · Discovery on Ornith: investigates a question across the codebase · good for: council, ideation")
  assert.deepEqual(renderCouncil(registry), ["Council members: ornith (good for: council, ideation), skeptic; pass members to ask only some of them."])
  // A roster without strengths keeps its shape, so its digest and main's prompt are unchanged.
  assert.ok(teamRoster(plain).every((entry) => !Object.hasOwn(entry, "strengths")))
  assert.deepEqual(renderCouncil(plain), [])
  // A running main learns of a change from its next roster note.
  assert.match(rosterNotice(2, diffRoster(teamRoster(plain), teamRoster(registry))), /changed code-review \(strengths\) to reviewer · .+ · good for: council, ideation;/)

  const config = buildConfig(registry, "/tmp/workflow.json", "/tmp", {})
  const prompt = config.agent.nurel.prompt.split("\n")
  assert.ok(prompt.includes("When choosing council members, discovery or ideation helpers, prefer those whose model is tagged good for that kind of work."))
  assert.ok(prompt.includes(renderCouncil(registry)[0]))
  assert.equal(config.agent.discover.description, "Discovery on Ornith: investigates a question across the codebase · good for: council, ideation", "the runtime's task tool lists agents by description")
  const untagged = buildConfig(plain, "/tmp/workflow.json", "/tmp", {})
  assert.doesNotMatch(untagged.agent.nurel.prompt, /good for|tagged|Council members:/)
  assert.equal(untagged.agent.discover.description, "Discovery on Ornith: investigates a question across the codebase")

  const card = agentDetailView({ item: { ...workflowRoster(registry).specialists.find((item) => item.id === "discover"), status: "enabled" } })
  assert.deepEqual(card.sections.find((item) => item.key === "settings").rows.find((row) => row.label === "good for"), { kind: "pair", label: "good for", value: "council, ideation", tone: "text" })
})

test("an agent moved to another model by id keeps strengths only for a version of the same model", async () => {
  const tagged = ornith()
  tagged.providers["gpu45-review"].models.reviewer.strengths = ["council", "ideation"]
  const moved = (registry) => { const reference = registry.specialists.discover.model.split("/"); return registry.providers[reference[0]].models[reference[1]] }
  assert.equal(moved(await updateAgent(structuredClone(tagged), "discover", { "model-id": "qwen36" })).strengths, undefined)
  assert.deepEqual(moved(await updateAgent(structuredClone(tagged), "discover", { "model-id": "ornith-1.5" })).strengths, ["council", "ideation"])
})
