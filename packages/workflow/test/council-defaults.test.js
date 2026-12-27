import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { loadRegistry, saveRegistry, updateRegistry } from "../src/registry.js"
import { newRegistry, addEndpoint } from "../src/endpoint-setup.js"
import { buildConfig } from "../src/config.js"
import { councilMembers } from "../src/council-config.js"
import { DEFAULT_COUNCIL, pickCouncilModels, proposeCouncil, seedDefaultCouncil, withDefaultCouncil, withProposedCouncil } from "../src/council-defaults.js"
import { reachableEffort } from "../src/effort-policy.js"
import { withEnabled } from "../src/agent-admin.js"
import { updateAgent } from "../src/agents.js"
import { gatewayRegistry, changed } from "./fixtures/nurel-gateway.js"
import { removeLast } from "./fixtures/remove-last.js"

test("max asks each model for the most it takes: its highest level up to max, or its default without levels", () => {
  assert.deepEqual([reachableEffort({ levels: ["low", "high", "max"] }, "max"), reachableEffort({ levels: ["off", "low", "medium", "high"] }, "max"),
    reachableEffort({ levels: ["off", "high", "max"] }, "medium"), reachableEffort(undefined, "max"), reachableEffort({ levels: ["low", "high"] }, "default")],
    ["max", "high", "default", "default", "default"])
  // Reproduced: xhigh on a model whose top is high gave its default, and max skipped xhigh.
  assert.deepEqual([reachableEffort({ levels: ["low", "medium", "high"] }, "xhigh"), reachableEffort({ levels: ["low", "high", "xhigh"] }, "max"),
    reachableEffort({ levels: ["minimal", "high"] }, "low"), reachableEffort({ levels: ["none", "high"] }, "low"), reachableEffort({ levels: ["low", "high"] }, "turbo")],
    ["high", "xhigh", "minimal", "default", "default"])
})

test("default members spread over servers, then models: fitting thinking models first, main's last, the inventor on an ideation model", () => {
  const main = { key: "a", id: "main-35b", host: "A", thinking: true, main: true }
  const huge = { key: "b", id: "huge-125b", host: "A", thinking: true, parameters: 125 }
  const small = { key: "c", id: "gemma-8b", host: "A", thinking: true, parameters: 8 }
  const coder = { key: "d", id: "coder-30b", host: "B", thinking: true, parameters: 30 }
  assert.deepEqual(pickCouncilModels([main, huge, small, coder]).map((pick) => pick.id), ["coder-30b", "gemma-8b", "main-35b"])
  const muse = { ...huge, strengths: ["ideation"] }
  assert.deepEqual(pickCouncilModels([main, muse, small, coder]).map((pick) => pick.id), ["coder-30b", "gemma-8b", "huge-125b"], "the ideation model is kept for the inventor")
  assert.deepEqual(pickCouncilModels([main]).map((pick) => pick.id), ["main-35b", "main-35b", "main-35b"], "one model is shared by all three")
  assert.deepEqual(pickCouncilModels([main, { ...main, key: "a2" }, coder]).map((pick) => pick.id), ["coder-30b", "main-35b", "coder-30b"], "the same weights under two names count once")
  assert.deepEqual(pickCouncilModels([]), [])
})

test("the same model served by several servers seats the members on different servers", () => {
  const on = (host) => ({ key: `${host}/qwen`, id: "qwen-32b", host, thinking: true, parameters: 32 })
  assert.deepEqual(pickCouncilModels([on("A"), on("B"), on("C")]).map((pick) => pick.host), ["A", "B", "C"])
  assert.deepEqual(pickCouncilModels([on("A"), on("B")]).map((pick) => pick.host).toSorted(), ["A", "A", "B"], "two servers for three members")
})

test("the default council stays off the team's models while others can serve: a reviewer's or coder's model, the weights under another name, a gateway's @coder and @reviewer", () => {
  const ids = (picks) => picks.map((pick) => pick.id)
  const review = { key: "r", id: "review-30b", host: "A", thinking: true, parameters: 30, strengths: ["review", "council"], team: 2 }
  const twin = { key: "t", id: "twin-30b", host: "B", thinking: true, parameters: 30, team: 1 }
  const free = [{ key: "f1", id: "free-27b", host: "A", thinking: true, parameters: 27 }, { key: "f2", id: "free-14b", host: "A", thinking: true, parameters: 14 }]
  const main = { key: "m", id: "main-35b", host: "B", thinking: true, main: true }
  assert.deepEqual(ids(pickCouncilModels([review, twin, ...free, main])), ["free-27b", "main-35b", "free-14b"], "a free model before the team's, even one tagged for the council")
  assert.deepEqual(ids(pickCouncilModels([review, twin, main])), ["main-35b", "main-35b", "main-35b"], "members share main's model rather than move onto the team's")
  assert.deepEqual(ids(pickCouncilModels([review, twin])), ["twin-30b", "twin-30b", "twin-30b"], "with nothing else, the same weights under another name before the team's own")
  assert.deepEqual(ids(pickCouncilModels([review])), ["review-30b", "review-30b", "review-30b"], "and the team's own model when it is all there is")
  const muse = { key: "i", id: "muse-12b", host: "A", thinking: true, parameters: 12, strengths: ["ideation"], team: 2 }
  assert.deepEqual(ids(pickCouncilModels([muse, ...free, main])), ["free-27b", "main-35b", "free-14b"], "a member's preferred strength never pulls it onto the team's model")
  assert.deepEqual(ids(pickCouncilModels([{ ...muse, team: 0 }, ...free, main])), ["free-27b", "main-35b", "muse-12b"])
  // A gateway alone: @main, never @coder or @reviewer while it can serve.
  const role = (name, team, extra) => ({ key: `nurel/${name}`, id: `@${name}`, host: "G", team, ...extra })
  assert.deepEqual(ids(pickCouncilModels([role("main", 1, { main: true }), role("coder", 2), role("reviewer", 2)])), ["@main", "@main", "@main"])
})

// A new install: main on an Ollama server that serves more models than setup registered.
const OLLAMA = {
  "qwen3.6:35b": { capabilities: ["completion", "tools", "thinking"], details: { parameter_size: "36.0B" } },
  "gemma4:31b": { capabilities: ["completion", "tools", "thinking", "vision"], details: { parameter_size: "31.3B" } },
  "glm-4.7-flash:latest": { capabilities: ["completion", "tools", "thinking"], details: { parameter_size: "29.9B" } },
  "qwen3.5:122b": { capabilities: ["completion", "tools", "thinking"], details: { parameter_size: "125.1B" } },
  "nomic-embed-text:latest": { capabilities: ["embedding"], details: { parameter_size: "137M" } },
}
const ollama = async (url, init) => {
  const { host, pathname } = new URL(url)
  if (host === "ollama.test:11434" && pathname === "/api/tags") return Response.json({ models: Object.keys(OLLAMA).map((name) => ({ name })) })
  if (host === "ollama.test:11434" && pathname === "/api/show") return Response.json(OLLAMA[JSON.parse(init.body).model])
  throw new TypeError("fetch failed")
}

async function install(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-council-defaults-"))
  removeLast(t, directory)
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, addEndpoint(await newRegistry(), { provider: { kind: "ollama", baseURL: "http://ollama.test:11434/v1" }, models: [{ id: "qwen3.6:35b" }], main: "qwen3.6:35b" }).registry)
  return filename
}

test("a launch without a council seeds the three members on different models at max effort, once; a council the user emptied stays empty", async (t) => {
  const filename = await install(t)
  assert.equal((await loadRegistry(filename)).council, undefined)
  await seedDefaultCouncil({ filename, env: {}, transport: ollama })
  const registry = await loadRegistry(filename)
  const members = councilMembers(registry)
  assert.deepEqual(members.map((member) => [member.name, member.enabled, member.effort, member.start]), DEFAULT_COUNCIL.map((member) => [member.name, true, "max", "cold"]))
  const models = members.map((member) => resolveId(registry, member.model))
  assert.equal(new Set(models).size, 3, `three different models: ${models.join(", ")}`)
  assert.ok(!models.includes("qwen3.5:122b") && !models.includes("nomic-embed-text:latest"), "neither an oversized model nor an embedder")
  assert.ok(members.every((member) => member.description.length > 100), "each member has a real persona")
  buildConfig(registry, filename, path.dirname(filename), {})
  assert.equal(await seedDefaultCouncil({ filename, env: {}, transport: ollama }), undefined, "seeded once")
  await updateRegistry(filename, (current) => ({ ...current, council: { ...current.council, members: {} } }), { machine: true })
  assert.equal(await seedDefaultCouncil({ filename, env: {}, transport: ollama }), undefined)
  assert.deepEqual((await loadRegistry(filename)).council.members, {}, "an emptied council stays empty")
})

test("a server that does not answer still gets a council, on main's model; a member named like an agent is renamed", async (t) => {
  const filename = await install(t)
  await updateRegistry(filename, (current) => ({ ...current, specialists: { ...current.specialists, skeptic: { kind: "agent", enabled: false, model: null, description: "An agent the user made" } } }), { machine: true })
  await seedDefaultCouncil({ filename, env: {}, transport: async () => { throw new TypeError("fetch failed") } })
  const registry = await loadRegistry(filename)
  assert.deepEqual(councilMembers(registry).map((member) => [member.name, member.model]), [["skeptic-council", registry.main], ["pragmatist", registry.main], ["inventor", registry.main]])
  assert.throws(() => withDefaultCouncil(registry, ["unknown/model", registry.main, registry.main]), /unknown model/)
})

const resolveId = (registry, reference) => registry.providers[reference.split("/")[0]].models[reference.split("/")[1]].id

test("on a gateway the default council takes plain models, not @coder, @reviewer or the aliases answering them", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-council-gateway-"))
  removeLast(t, directory)
  const filename = path.join(directory, "workflow.json")
  // @main on qwen36 (pennyroyal is down), coders on @coder (qwen36), code review on @reviewer (ornith).
  await saveRegistry(filename, await gatewayRegistry(changed({ pennyroyal: { state: "offline" } })))
  const registry = await seedDefaultCouncil({ filename, env: {}, transport: async () => { throw new TypeError("no other server") } })
  const models = councilMembers(registry).map((member) => member.model)
  assert.deepEqual(models, ["nurel/pr-262k", "nurel/pr-524k", "nurel/qwen36-a"], "three plain aliases, none the team's")
  assert.ok(councilMembers(registry).every((member) => member.effort === "max"))
  buildConfig(registry, filename, directory, { NUREL_CONNECT_KEY: "placeholder" })
})

test("with code review on a model tagged for review, the default council goes elsewhere; fewer picks seat fewer members", async (t) => {
  const filename = await install(t)
  await updateRegistry(filename, async (current) => {
    const added = addEndpoint(current, { provider: { kind: "ollama", baseURL: "http://ollama.test:11434/v1" }, models: [{ id: "glm-4.7-flash:latest" }] })
    const tagged = { ...added.registry, providers: { ...added.registry.providers, ollama: { ...added.registry.providers.ollama,
      models: { ...added.registry.providers.ollama.models, "glm-4-7-flash": { ...added.registry.providers.ollama.models["glm-4-7-flash"], strengths: ["review"] } } } } }
    return withEnabled(await updateAgent(tagged, "code-review", { model: "ollama/glm-4-7-flash" }), "code-review", true)
  }, { machine: true })
  const registry = await loadRegistry(filename)
  const picks = await proposeCouncil(registry, {}, ollama)
  assert.ok(!picks.some((pick) => pick.id === "glm-4.7-flash:latest"), `the reviewer's model is left to it: ${picks.map((pick) => pick.id).join(", ")}`)
  assert.deepEqual(councilMembers(withProposedCouncil(registry, picks.slice(0, 2))).map((member) => member.name), DEFAULT_COUNCIL.slice(0, 2).map((member) => member.name))
  assert.deepEqual(withProposedCouncil(registry, []).council.members, {}, "no picks, no members: a council chosen empty")
})
