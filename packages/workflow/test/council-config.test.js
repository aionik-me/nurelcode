import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { validateRegistry } from "../src/registry.js"
import { councilMembers, councilSettings, councilWarnings, councilNameProblem, COUNCIL_DEFAULTS } from "../src/council-config.js"
import { keyNotes } from "../src/config.js"
import { configureSlots } from "../src/slots.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))

// The example's main is lan/glm. A second local model and a keyed cloud model give the
// council a cold member and a cloud member.
function registryWith(council) {
  const registry = structuredClone(example)
  registry.providers.ollama.models.second = { id: "second-model", tools: true }
  registry.providers.ollama.models.plain = { id: "plain-model" }
  registry.providers.openrouter.models.sage = { id: "vendor/sage", tools: true }
  return { ...registry, council }
}

const members = () => ({
  skeptic: { enabled: true, description: "Skeptical verifier: assume it is broken until shown otherwise", model: "lan/glm", effort: "high", avatar: "owl", forkContext: true },
  glimmer: { enabled: true, description: "Independent reviewer on a different model", model: "ollama/second", avatar: "fox" },
  sage: { enabled: false, description: "Frontier second opinion", model: "openrouter/sage", effort: "high", spendCap: 0.5 },
})

test("a council of forked, cold and cloud members validates and lists in the user's order", () => {
  const registry = validateRegistry(registryWith({ members: members(), settings: { postsPerMember: 4, completionCheck: true } }))
  const listed = councilMembers(registry)
  assert.deepEqual(listed.map((member) => [member.name, member.start, member.effort]), [["skeptic", "fork", "high"], ["glimmer", "cold", "default"], ["sage", "cold", "high"]])
  assert.equal(listed[2].spendCap, 0.5)
  assert.equal(listed[1].forkContext, false)
  assert.deepEqual(councilSettings(registry), { ...COUNCIL_DEFAULTS, postsPerMember: 4 })
  assert.deepEqual(councilMembers(validateRegistry(registryWith(undefined))), [], "no council configured means no members")
})

test("each malformed council field is refused with a reason that names it", () => {
  const cases = [
    [{ members: [] }, /council.members must map/],
    [{ members: {}, extra: 1 }, /council must be an object with members and settings/],
    [{ members: { "Bad Name": members().glimmer } }, /Invalid council member name/],
    [{ members: { "code-review": members().glimmer } }, /same name as an agent/],
    [{ members: { nurel: members().glimmer } }, /same name as an agent/],
    [{ members: { glimmer: { ...members().glimmer, enabled: "yes" } } }, /boolean enabled/],
    [{ members: { glimmer: { ...members().glimmer, description: "" } } }, /description \(its persona\) of 1-4000/],
    [{ members: { glimmer: { ...members().glimmer, model: "ollama/missing" } } }, /unknown model ollama\/missing/],
    [{ members: { glimmer: { ...members().glimmer, model: "ollama/plain" } } }, /needs a chat model with tool calling; ollama\/plain has none/],
    [{ members: { glimmer: { ...members().glimmer, effort: "extreme" } } }, /Invalid effort for council member glimmer/],
    [{ members: { glimmer: { ...members().glimmer, avatar: "Owl Face" } } }, /Invalid avatar/],
    [{ members: { glimmer: { ...members().glimmer, avatarChosen: "yes" } } }, /Invalid avatarChosen/],
    [{ members: { glimmer: { ...members().glimmer, avatarChosen: false } } }, /Invalid avatarChosen/],
    [{ members: { skeptic: { ...members().skeptic, avatar: undefined, avatarChosen: true } } }, /Invalid avatarChosen/],
    [{ members: { glimmer: { ...members().glimmer, color: "pink" } } }, /Invalid color/],
    [{ members: { glimmer: { ...members().glimmer, forkContext: "yes" } } }, /Invalid forkContext/],
    [{ members: { glimmer: { ...members().glimmer, spendCap: -1 } } }, /Invalid spendCap/],
    [{ members: { glimmer: { ...members().glimmer, voice: "deep" } } }, /Unknown field voice/],
    [{ members: {}, settings: { postsPerMember: 0 } }, /postsPerMember; use 1-30/],
    [{ members: {}, settings: { stepsPerTurn: 1000 } }, /stepsPerTurn; use 4-200/],
    [{ members: {}, settings: { planReview: "on" } }, /planReview; use true or false/],
    [{ members: {}, settings: { dailySpendCap: 0 } }, /dailySpendCap/],
    [{ members: {}, settings: { quorum: 2 } }, /Unknown council setting quorum/],
  ]
  for (const [council, pattern] of cases) assert.throws(() => validateRegistry(registryWith(council)), pattern, JSON.stringify(council))
  assert.equal(validateRegistry(registryWith({ members: {}, settings: { dailySpendCap: null } })).council.settings.dailySpendCap, null)
})

test("a fork away from main's model starts cold with a launch warning, and a missing key makes a member sit out", () => {
  const council = members()
  council.glimmer.forkContext = true
  council.sage.enabled = true
  const registry = validateRegistry(registryWith({ members: council }))
  assert.equal(councilMembers(registry).find((member) => member.name === "glimmer").start, "cold")
  const warnings = councilWarnings(registry)
  assert.ok(warnings.some((line) => /glimmer can fork main's context only on lan\/glm; it starts cold on ollama\/second/.test(line)), warnings.join("\n"))
  assert.ok(keyNotes(registry, {}).some((note) => /^OPENROUTER_API_KEY is not set on this machine: .*council member sage/.test(note.text)), JSON.stringify(keyNotes(registry, {})))
  assert.deepEqual(keyNotes(registry, { OPENROUTER_API_KEY: "set" }), [])
})

test("the council settings the terminal offers are the ones that do something, in the ranges the registry takes", async () => {
  const ui = await readFile(new URL("../src/tui-app.jsx", import.meta.url), "utf8")
  const help = await readFile(new URL("../src/help.js", import.meta.url), "utf8")
  // Plan review was designed (docs, the registry's setting) but never built: nothing reads it.
  assert.doesNotMatch(ui, /\["planReview"/)
  assert.doesNotMatch(help, /plan review/i)
  const posts = ui.match(/\["postsPerMember", "Posts per member", "[^"]*?(\d+)-(\d+)"\]/)
  assert.deepEqual(posts.slice(1).map(Number), [1, 30])
  const settings = (postsPerMember) => ({ ...example, council: { members: {}, settings: { postsPerMember } } })
  assert.equal(councilSettings(validateRegistry(settings(30))).postsPerMember, 30)
  assert.throws(() => validateRegistry(settings(31)), /postsPerMember; use 1-30/)
  assert.equal(councilSettings(validateRegistry({ ...example, council: { members: {}, settings: { planReview: true } } })).planReview, true, "a registry that saved it still loads")
})

test("council names never collide with agents, main or each other", () => {
  const registry = validateRegistry(registryWith({ members: members() }))
  assert.match(councilNameProblem("code-review", registry), /already exists/)
  assert.match(councilNameProblem("nurel", registry), /already exists/)
  assert.match(councilNameProblem("skeptic", registry), /already exists/)
  assert.match(councilNameProblem("Night Owl", registry), /cannot be a council member name/)
  assert.equal(councilNameProblem("night-owl", registry), undefined)
})

test("a council member never takes a llama.cpp slot an enabled coder or reviewer works in", () => {
  const base = registryWith(undefined)
  base.providers.lan.models.glm.id = "/weights/glm.gguf"
  const slotted = configureSlots(base, "code-review", { slots: "3" })
  assert.equal(slotted.specialists["code-review"].model, "lan/code-review-slot-1")
  slotted.providers.lan.models["other-slot-1"] = { ...slotted.providers.lan.models["code-review-slot-1"], name: "other" }
  for (const model of ["lan/code-review-slot-1", "lan/other-slot-1"])
    assert.throws(() => validateRegistry({ ...slotted, council: { members: { glimmer: { ...members().glimmer, model } } } }),
      /Council member glimmer uses slot 1 on 192\.168\.231\.21:8080, which code-review works in; choose another model for the member/, model)
  const off = structuredClone(slotted)
  off.specialists["code-review"].enabled = false
  assert.equal(validateRegistry({ ...off, council: { members: { glimmer: { ...members().glimmer, model: "lan/code-review-slot-1" } } } }).council.members.glimmer.model, "lan/code-review-slot-1",
    "a disabled agent's slot is free for a member")
  assert.doesNotThrow(() => validateRegistry({ ...slotted, council: { members: { skeptic: members().skeptic } } }), "a member on main's own slot shares main's cache, not a worker's")
})

test("a disabled council member holds no worker slot, and cannot be enabled onto one a worker uses", () => {
  const base = registryWith(undefined)
  base.providers.lan.models.glm.id = "/weights/glm.gguf"
  const slotted = configureSlots(base, "code-review", { slots: "3" })
  const resting = { ...members().glimmer, model: "lan/code-review-slot-1", enabled: false }
  assert.equal(validateRegistry({ ...slotted, council: { members: { glimmer: resting } } }).specialists["code-review"].enabled, true)
  assert.throws(() => validateRegistry({ ...slotted, council: { members: { glimmer: { ...resting, enabled: true } } } }),
    /Council member glimmer uses slot 1 on 192\.168\.231\.21:8080, which code-review works in/)
})
