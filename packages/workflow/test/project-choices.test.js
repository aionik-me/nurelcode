import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"
import { setTimeout } from "node:timers/promises"
import { CHOICES, applyChoices, choiceUsers, keptChoices, loadRegistry, projectChoices, projectKey, projectReader, saveRegistry, splitChoices, updateRegistry, validateRegistry, watchRegistry } from "../src/registry.js"
import { selectModel, selectAgent, updateAgent } from "../src/agents.js"
import { withEnabled } from "../src/agent-admin.js"
import { freezeTask } from "../src/team-config.js"
import { gatewayFor } from "../src/connect-roles.js"
import { removeLast } from "./fixtures/remove-last.js"

// Two servers' chat models, a reviewer, a disabled chat agent and a council member: every kind of choice.
function shared() {
  return validateRegistry({
    version: 1,
    main: "lan/glm",
    effort: { nurel: "high" },
    providers: {
      lan: { kind: "openai-compatible", baseURL: "http://192.168.231.21:8080/v1", models: { glm: { id: "glm", tools: true }, qwen: { id: "qwen", tools: true }, zeta: { id: "zeta", tools: true } } },
      ollama: { kind: "ollama", baseURL: "http://127.0.0.1:11434/v1", models: { coder: { id: "coder:latest", tools: true } } },
    },
    specialists: {
      review: { kind: "agent", enabled: true, model: "ollama/coder", description: "Reviews", steps: 32 },
      chat: { kind: "agent", role: "primary", enabled: false, model: "lan/qwen", description: "Talks", steps: 32 },
    },
    council: { members: { skeptic: { enabled: true, description: "Doubts", model: "lan/glm", effort: "high" } } },
  })
}

// A project's view of registry, as updateRegistry reads one.
function view(registry, workspace = "/a") {
  const key = projectKey(workspace)
  const entry = registry.projects?.[key] ?? {}
  return { workspace, key, shared: registry, entry, ...applyChoices(registry, entry) }
}

const keep = (registry, entries) => validateRegistry({ ...registry, projects: Object.fromEntries(Object.entries(entries).map(([workspace, entry]) => [projectKey(workspace), { workspace, ...entry }])) })

test("choices are main, the selected agent, effort, and each agent's and council member's model and effort", () => {
  assert.deepEqual(CHOICES.map((choice) => choice.path), ["main", "defaultAgent", "effort.ROLE", "specialists.AGENT.model", "council.members.MEMBER.model", "council.members.MEMBER.effort"])
})

test("each project's choices are kept in the registry under its folder's key", () => {
  assert.match(projectKey("/Users/me/Coding/foo"), /^[0-9a-f]{16}$/)
  assert.equal(projectKey("/Users/me/Coding/foo"), projectKey("/Users/me/Coding/foo"))
  assert.notEqual(projectKey("/Users/me/Coding/bar"), projectKey("/Users/me/Coding/foo"))
  assert.throws(() => validateRegistry({ ...shared(), projects: { nothex: { workspace: "/a" } } }), /Invalid project key nothex/)
  assert.throws(() => validateRegistry({ ...shared(), projects: { [projectKey("/a")]: { workspace: "/a", providers: {} } } }), /takes only workspace and the project's choices/)
  assert.throws(() => validateRegistry({ ...shared(), projects: { [projectKey("/a")]: { main: "lan/glm" } } }), /needs the absolute path of its project folder/)
  assert.throws(() => validateRegistry({ ...shared(), projects: { [projectKey("/a")]: { workspace: "/a", specialists: { review: { model: 3 } } } } }), /Invalid choices in projects/)
  // A choice naming what is no longer set up stays saved: only its shape is checked.
  assert.doesNotThrow(() => keep(shared(), { "/a": { main: "lan/removed", specialists: { gone: { model: "x/y" } } } }))
})

test("a project's choices lay over the shared defaults, and no other project's", () => {
  const registry = keep(shared(), { "/a": { main: "lan/qwen", effort: { nurel: "default", review: "low" }, specialists: { review: { model: "lan/qwen" }, gone: { model: "lan/glm" } },
    council: { members: { skeptic: { model: "ollama/coder", effort: "default" } } } }, "/b": { main: "lan/zeta" } })
  const result = applyChoices(registry, registry.projects[projectKey("/a")])
  assert.deepEqual(result.problems, [])
  assert.equal(result.registry.main, "lan/qwen")
  assert.equal(result.registry.projects, undefined, "a project's view holds no project's choices")
  assert.deepEqual(result.registry.effort, { review: "low" }, "default means no level, even where the shared registry sets one")
  assert.equal(result.registry.specialists.review.model, "lan/qwen")
  assert.equal(result.registry.specialists.gone, undefined, "a choice for an agent the registry lacks is left out")
  assert.deepEqual(result.registry.council.members.skeptic, { enabled: true, description: "Doubts", model: "ollama/coder" })
  assert.deepEqual(result.applied.map((entry) => entry.key).sort(), ["council.members.skeptic.effort", "council.members.skeptic.model", "effort.nurel", "effort.review", "main", "specialists.review.model"])
  // A project without choices sees the shared defaults.
  assert.deepEqual(applyChoices(registry, {}).registry, shared())
})

test("a renamed model is followed, a removed one falls back to the default with a notice, and a choice that does not fit is left out", () => {
  const registry = shared()
  registry.providers.lan.models["qwen-2"] = { ...registry.providers.lan.models.qwen, formerly: ["qwen"] }
  delete registry.providers.lan.models.qwen
  registry.specialists.chat.model = "lan/qwen-2"
  const renamed = applyChoices(validateRegistry(registry), { main: "lan/qwen", specialists: { review: { model: "ollama/removed" } } })
  assert.equal(renamed.registry.main, "lan/qwen-2", "a rename is followed")
  assert.equal(renamed.registry.specialists.review.model, "ollama/coder", "a removed model falls back to the default")
  assert.deepEqual(renamed.problems, ["review's model for this project, ollama/removed, is no longer set up; it uses the default, ollama/coder, until you choose again"])
  // The selected agent must be an enabled chat agent: chat is off, so that choice alone is left out.
  const unfit = applyChoices(shared(), { main: "lan/qwen", defaultAgent: "chat" })
  assert.equal(unfit.registry.main, "lan/qwen")
  assert.equal(unfit.registry.defaultAgent, undefined)
  assert.equal(unfit.problems.length, 1)
  assert.match(unfit.problems[0], /^The selected agent for this project, chat, cannot be used now \(defaultAgent must be nurel or an enabled native agent/)
  assert.deepEqual(unfit.applied.map((entry) => entry.key), ["main"])
})

test("an ambiguous formerly name falls back with a notice independently of alias insertion order", () => {
  const results = [["first", "second"], ["second", "first"]].map((order) => {
    const registry = validateRegistry({ version: 1, main: "fixture/default", providers: { fixture: {
      kind: "openai-compatible", baseURL: "http://127.0.0.1:1/v1", models: {
        default: { id: "fixture-default", tools: true },
        ...Object.fromEntries(order.map((alias) => [alias, { id: `fixture-${alias}`, tools: true, formerly: ["old"] }])),
      },
    } }, specialists: {} })
    const view = applyChoices(registry, { main: "fixture/old" })
    return { main: view.registry.main, notices: view.problems.length }
  })
  assert.deepEqual(results, [{ main: "fixture/default", notices: 1 }, { main: "fixture/default", notices: 1 }])
})

test("a change splits into the project's choices and the shared registry, and leaves other projects' choices as saved", () => {
  const scope = { workspace: "/a" }
  const others = keep(shared(), { "/b": { main: "lan/zeta" } })
  // Main's model is this project's; the shared defaults and B's choices stay.
  const picked = splitChoices(view(others), { ...applyChoices(others, {}).registry, main: "lan/qwen" }, scope)
  assert.deepEqual(picked.entry, { main: "lan/qwen" })
  assert.deepEqual(picked.shared, keep(shared(), { "/b": { main: "lan/zeta" }, "/a": { main: "lan/qwen" } }))
  // Choosing the default again leaves no entry; effort back to default where the shared registry sets one keeps "default".
  const back = view(keep(shared(), { "/a": { main: "lan/qwen", effort: { review: "low" } } }))
  const reset = structuredClone(back.registry)
  reset.main = "lan/glm"
  delete reset.effort
  assert.deepEqual(splitChoices(back, reset, scope).entry, { effort: { nurel: "default" } })
  // Definitions are shared; an agent the shared registry lacks takes its model there.
  const added = { ...shared(), providers: { ...shared().providers, extra: { kind: "ollama", baseURL: "http://127.0.0.1:11435/v1", models: { m: { id: "m", tools: true } } } },
    specialists: { ...shared().specialists, helper: { kind: "agent", enabled: true, model: "extra/m", description: "Helps", steps: 32 } } }
  const definitions = splitChoices(view(keep(shared(), { "/a": { main: "lan/qwen" } })), { ...added, main: "lan/qwen" }, scope)
  assert.deepEqual(definitions.shared, keep(added, { "/a": { main: "lan/qwen" } }))
  // defaults makes a choice the shared default, even one the project had made already, and clears it here.
  const chosen = view(keep(shared(), { "/a": { main: "lan/qwen", specialists: { review: { model: "lan/qwen" } } } }))
  const defaulted = splitChoices(chosen, structuredClone(chosen.registry), { ...scope, defaults: ["main"] })
  assert.equal(defaulted.shared.main, "lan/qwen")
  assert.deepEqual(defaulted.entry, { specialists: { review: { model: "lan/qwen" } } })
  // An entry left with no choice goes from projects, and projects goes with its last entry.
  assert.equal(splitChoices(view(keep(shared(), { "/a": { main: "lan/qwen" } })), shared(), scope).shared.projects, undefined)
})

test("an unchanged choice keeps its entry: on its model's new name, or as saved when it cannot be used", () => {
  const registry = shared()
  registry.providers.lan.models["qwen-2"] = { ...registry.providers.lan.models.qwen, formerly: ["qwen"] }
  delete registry.providers.lan.models.qwen
  registry.specialists.chat.model = "lan/qwen-2"
  const base = keep(registry, { "/a": { main: "lan/qwen", specialists: { review: { model: "ollama/removed" } } } })
  const project = view(base)
  const split = splitChoices(project, { ...structuredClone(project.registry), effort: { nurel: "low" } }, { workspace: "/a" })
  assert.deepEqual(split.entry, { main: "lan/qwen-2", effort: { nurel: "low" }, specialists: { review: { model: "ollama/removed" } } })
  assert.equal(split.shared.main, "lan/glm")
})

test("a definition change the defaults cannot keep up with makes the change's own choices the defaults, and never the project's earlier ones", () => {
  // The project earlier chose qwen for main, and now removes the agent selected by default: its choice of nurel
  // becomes the default, its main stays its own.
  const registry = keep(validateRegistry({ ...shared(), defaultAgent: "review" }), { "/a": { main: "lan/qwen" } })
  const project = view(registry)
  const after = structuredClone(project.registry)
  delete after.specialists.review
  delete after.defaultAgent
  const split = splitChoices(project, validateRegistry(after), { workspace: "/a" })
  assert.deepEqual([split.shared.defaultAgent, split.shared.main, split.entry], [undefined, "lan/glm", { main: "lan/qwen" }])
})

test("a change that would leave the defaults unusable even with its own choices is refused, saying how to choose them first", async (t) => {
  const { filename, a } = await projects(t)
  await updateRegistry(filename, (current) => selectModel(current, "lan/qwen"), { workspace: a })
  const before = await readFile(filename, "utf8")
  // The project, on qwen by its own earlier choice, removes glm, which the default main and the council
  // member are on, moving only the member: its earlier main never becomes the default.
  const removal = (current) => {
    const next = structuredClone(current)
    next.council.members.skeptic.model = "lan/qwen"
    delete next.providers.lan.models.glm
    return next
  }
  await assert.rejects(updateRegistry(filename, removal, { workspace: a }),
    /^Error: Unknown model alias: lan\/glm, for every project without a choice of its own\. Choose their defaults first \(nurelcode model select, agent select, agent update --model or effort set, each with --default\), then make this change$/)
  assert.equal(await readFile(filename, "utf8"), before)
  // With main chosen as the default first, the removal goes ahead.
  await updateRegistry(filename, (current) => selectModel(current, "lan/qwen"), { workspace: a, defaults: ["main"] })
  await updateRegistry(filename, removal, { workspace: a })
  const saved = await loadRegistry(filename)
  assert.deepEqual([saved.main, saved.council.members.skeptic.model, saved.projects], ["lan/qwen", "lan/qwen", undefined])
})

test("removing an agent takes every project's choices for it, so one added again under its name starts on the default", async (t) => {
  const { filename, a, b } = await projects(t)
  await updateRegistry(filename, (current) => validateRegistry({ ...current, specialists: { ...current.specialists, review: { ...current.specialists.review, model: "lan/zeta" } } }), { workspace: b })
  await updateRegistry(filename, (current) => validateRegistry({ ...current, effort: { ...current.effort, review: "low" } }), { workspace: b })
  await updateRegistry(filename, (current) => {
    delete current.specialists.review
    return validateRegistry(current)
  }, { workspace: a })
  assert.equal((await loadRegistry(filename)).projects, undefined, "B had no other choice")
  await updateRegistry(filename, (current) => validateRegistry({ ...current, specialists: { ...current.specialists, review: { kind: "agent", enabled: true, model: "ollama/coder", description: "Reviews", steps: 32 } } }), { workspace: a })
  assert.equal((await loadRegistry(filename, b)).specialists.review.model, "ollama/coder")
})

test("a model another project chose that this project removes is that project's to choose again: it uses the default and says so", async (t) => {
  const { filename, a, b } = await projects(t)
  await updateRegistry(filename, (current) => selectModel(current, "lan/zeta"), { workspace: b })
  await updateRegistry(filename, (current) => {
    delete current.providers.lan.models.zeta
    return validateRegistry(current)
  }, { workspace: a })
  assert.equal((await loadRegistry(filename, b)).main, "lan/glm")
  assert.deepEqual((await projectChoices(filename, b)).problems, ["Main's model for this project, lan/zeta, is no longer set up; it uses the default, lan/glm, until you choose again"])
})

test("choiceUsers names every model a choice in force is on: the defaults and every project's", () => {
  const registry = keep(shared(), { "/a": { main: "lan/qwen" }, "/b": { specialists: { review: { model: "lan/zeta" } }, council: { members: { skeptic: { effort: "low" } } } } })
  assert.deepEqual(choiceUsers(registry).map((use) => [use.reference, use.key, use.project]), [
    ["lan/glm", "main", undefined], ["ollama/coder", "specialists.review.model", undefined], ["lan/qwen", "specialists.chat.model", undefined], ["lan/glm", "council.members.skeptic.model", undefined],
    ["lan/qwen", "main", projectKey("/a")], ["lan/zeta", "specialists.review.model", projectKey("/b")]])
})

// A shared registry and two project folders, A and B, in a temporary folder.
async function projects(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-project-choices-")))
  removeLast(t, directory)
  const filename = path.join(directory, "settings", "workflow.json")
  const [a, b] = ["a", "b"].map((name) => path.join(directory, name))
  await Promise.all([a, b].map((folder) => mkdir(folder)))
  await saveRegistry(filename, shared())
  return { filename, a, b }
}

test("a project reads the shared registry with its own choices, and another project does not see them", async (t) => {
  const { filename, a, b } = await projects(t)
  const seenByB = JSON.stringify(await loadRegistry(filename, b))
  const updated = await updateRegistry(filename, (current) => selectModel(current, "lan/qwen"), { workspace: a })
  assert.equal(updated.main, "lan/qwen")
  assert.equal(updated.projects, undefined, "the project's view comes back")
  assert.equal((await loadRegistry(filename, a)).main, "lan/qwen")
  assert.equal(JSON.stringify(await loadRegistry(filename, b)), seenByB, "B's view reads exactly as before")
  const saved = await loadRegistry(filename)
  assert.equal(saved.main, "lan/glm", "the default stays")
  assert.deepEqual(saved.projects, { [projectKey(a)]: { workspace: a, main: "lan/qwen" } })
  // A definition is shared: a provider added in A is there for B, whose main stays.
  await updateRegistry(filename, (current) => validateRegistry({ ...current, providers: { ...current.providers, extra: { kind: "ollama", baseURL: "http://127.0.0.1:11435/v1", models: { m: { id: "m", tools: true } } } } }), { workspace: a })
  assert.ok((await loadRegistry(filename, b)).providers.extra)
  assert.deepEqual([(await loadRegistry(filename, a)).main, (await loadRegistry(filename, b)).main], ["lan/qwen", "lan/glm"])
  // Choosing the default again removes the project's entry.
  await updateRegistry(filename, (current) => selectModel(current, "lan/glm"), { workspace: a })
  assert.equal((await loadRegistry(filename)).projects, undefined)
})

test("a refused change leaves the registry as it was, byte for byte", async (t) => {
  const { filename, a } = await projects(t)
  await updateRegistry(filename, (current) => selectModel(current, "lan/qwen"), { workspace: a })
  const before = await readFile(filename, "utf8")
  await assert.rejects(updateRegistry(filename, () => { throw new Error("refused by the change") }, { workspace: a }), /refused by the change/)
  // The project's view must validate too: an unknown model as main is refused.
  await assert.rejects(updateRegistry(filename, (current) => ({ ...current, main: "lan/missing" }), { workspace: a }), /Unknown model alias: lan\/missing/)
  assert.equal(await readFile(filename, "utf8"), before)
})

test("--default makes the choice every project's default and clears this project's own, and another project keeps its own", async (t) => {
  for (const [label, chosen] of [["another model", "lan/zeta"], ["the shared default already", "lan/glm"], ["this project's own already", "lan/qwen"]]) {
    const { filename, a, b } = await projects(t)
    await updateRegistry(filename, (current) => selectModel(current, "lan/qwen"), { workspace: a })
    await updateRegistry(filename, (current) => selectModel(current, "ollama/coder"), { workspace: b })
    await updateRegistry(filename, (current) => selectModel(current, chosen), { workspace: a, defaults: ["main"] })
    const saved = await loadRegistry(filename)
    assert.equal(saved.main, chosen, `${label}: the default`)
    assert.equal(saved.projects[projectKey(a)], undefined, `${label}: A follows the default`)
    assert.deepEqual([(await loadRegistry(filename, a)).main, (await loadRegistry(filename, b)).main], [chosen, "ollama/coder"], `${label}: B keeps its own`)
  }
})

test("a change that would leave another project's choice unusable is refused, saying where", async (t) => {
  const { filename, a, b } = await projects(t)
  await updateRegistry(filename, (current) => withEnabled(current, "chat", true), { workspace: a })
  await updateRegistry(filename, (current) => selectAgent(current, "chat"), { workspace: b })
  const before = await readFile(filename, "utf8")
  await assert.rejects(updateRegistry(filename, (current) => withEnabled(current, "chat", false), { workspace: a }),
    { message: `${b} chose chat as the selected agent, which this change would leave unusable there; change that choice in ${b} first (nurelcode --workspace ${b} list shows its choices)` })
  assert.equal(await readFile(filename, "utf8"), before)
  // Once B chooses otherwise, A turns chat off.
  await updateRegistry(filename, (current) => selectAgent(current, "nurel"), { workspace: b })
  await updateRegistry(filename, (current) => withEnabled(current, "chat", false), { workspace: a })
  assert.equal((await loadRegistry(filename, b)).specialists.chat.enabled, false)
})

test("a choice that cannot apply is said and the default used, and stays saved while others are made", async (t) => {
  const { filename, a } = await projects(t)
  await saveRegistry(filename, keep(shared(), { [a]: { main: "lan/removed", specialists: { review: { model: "lan/qwen" } } } }))
  assert.deepEqual([(await loadRegistry(filename, a)).main, (await loadRegistry(filename, a)).specialists.review.model], ["lan/glm", "lan/qwen"])
  assert.deepEqual(await projectChoices(filename, a).then((choices) => [choices.own, choices.problems]),
    [["specialists.review.model"], ["Main's model for this project, lan/removed, is no longer set up; it uses the default, lan/glm, until you choose again"]])
  await updateRegistry(filename, (current) => validateRegistry({ ...current, effort: { nurel: "low" } }), { workspace: a })
  assert.equal((await loadRegistry(filename)).projects[projectKey(a)].main, "lan/removed")
})

test("a project's reader and watcher follow its own choices, its first included, and never another project's", async (t) => {
  const { filename, a, b } = await projects(t)
  const readers = { a: projectReader(filename, a), b: projectReader(filename, b) }
  const seen = { a: [], b: [] }
  const stops = [watchRegistry(filename, a, (registry) => seen.a.push(registry.main), { interval: 20 }), watchRegistry(filename, b, (registry) => seen.b.push(registry.main), { interval: 20 })]
  t.after(() => stops.forEach((stop) => stop()))
  const first = JSON.stringify(await readers.b())
  await setTimeout(150)
  assert.deepEqual(seen, { a: ["lan/glm"], b: ["lan/glm"] }, "each watcher starts with the registry as it is")
  await updateRegistry(filename, (current) => selectModel(current, "lan/qwen"), { workspace: a })
  await setTimeout(250)
  assert.equal((await readers.a()).main, "lan/qwen")
  assert.equal(JSON.stringify(await readers.b()), first, "B's view reads exactly as before")
  assert.deepEqual(seen, { a: ["lan/glm", "lan/qwen"], b: ["lan/glm"] }, "A's first choice reaches A's watcher alone")
})

test("a coder's task frozen in a project keeps the model that project chose when it started", async (t) => {
  const { filename, a, b } = await projects(t)
  await saveRegistry(filename, validateRegistry({ ...shared(), specialists: { ...shared().specialists,
    coder: { kind: "agent", role: "coder", enabled: true, model: "ollama/coder", description: "Codes", profile: "General implementation and tests", steps: 40 } } }))
  await updateRegistry(filename, (current) => validateRegistry({ ...current, specialists: { ...current.specialists, coder: { ...current.specialists.coder, model: "lan/qwen" } } }), { workspace: a })
  const frozen = freezeTask(await loadRegistry(filename, a), "coder")
  assert.equal(frozen.model.reference, "lan/qwen", "A's coder runs on A's choice")
  assert.equal(freezeTask(await loadRegistry(filename, b), "coder").model.reference, "ollama/coder", "B's on the default")
  await updateRegistry(filename, (current) => validateRegistry({ ...current, specialists: { ...current.specialists, coder: { ...current.specialists.coder, model: "lan/zeta" } } }), { workspace: a })
  assert.equal(frozen.model.reference, "lan/qwen", "a task started before keeps its model")
  assert.equal(freezeTask(await loadRegistry(filename, a), "coder").model.reference, "lan/zeta", "the next task takes the new one")
})

test("the gateway a project's role choices go to follows that project's main", async (t) => {
  const { filename, a, b } = await projects(t)
  const gateway = (host) => ({ kind: "nurel", baseURL: `http://${host}:8088/v1`, apiKeyEnv: "NUREL_CONNECT_KEY", models: { main: { id: "@main", tools: true, gateway: { role: "main", state: "ready", streams: 1 } } } })
  await saveRegistry(filename, validateRegistry({ ...shared(), main: "first/main", providers: { ...shared().providers, first: gateway("first"), second: gateway("second") } }))
  await updateRegistry(filename, (current) => selectModel(current, "second/main"), { workspace: b })
  assert.deepEqual([gatewayFor(await loadRegistry(filename, a))[0], gatewayFor(await loadRegistry(filename, b))[0]], ["first", "second"])
})

// A failed write leaves the registry's bytes as they were, also when the change added a definition
// together with a choice: the defaults and every project's choices go out in one write or not at all.
test("a refused change that adds a server and chooses with it leaves the registry's bytes as they were", async (t) => {
  const { filename, a, b } = await projects(t)
  await updateRegistry(filename, (current) => selectAgent(withEnabled(current, "chat", true), "nurel"), { workspace: a })
  await updateRegistry(filename, (current) => selectAgent(current, "chat"), { workspace: b })
  const before = await readFile(filename, "utf8")
  const extra = { kind: "ollama", baseURL: "http://127.0.0.1:11435/v1", models: { plain: { id: "plain" }, tooled: { id: "tooled", tools: true } } }
  // The project's own view would not launch: main on a model without tool calls.
  await assert.rejects(updateRegistry(filename, (current) => selectModel({ ...current, providers: { ...current.providers, extra } }, "extra/plain"), { workspace: a }), /chat and tools/)
  // Another project's choice would not apply: B's selected agent turned off with it.
  await assert.rejects(updateRegistry(filename, (current) => withEnabled(selectModel({ ...current, providers: { ...current.providers, extra } }, "extra/tooled"), "chat", false), { workspace: a }), new RegExp(`^Error: ${b} chose chat`))
  // The change itself fails after it edited what it was given.
  await assert.rejects(updateRegistry(filename, (current) => {
    current.providers.extra = extra
    current.main = "extra/tooled"
    throw new Error("failed halfway")
  }, { workspace: a }), /failed halfway/)
  assert.equal(await readFile(filename, "utf8"), before)
})

// Choices live in the registry they were made on: two registries never share a project's choices.
test("two registries named with --registry in one folder keep their own choices for the same project", async (t) => {
  const { filename, a } = await projects(t)
  const other = path.join(path.dirname(filename), "other.json")
  await saveRegistry(other, shared())
  const untouched = await readFile(other, "utf8")
  await updateRegistry(filename, (current) => selectModel(current, "lan/qwen"), { workspace: a })
  assert.deepEqual([(await loadRegistry(filename, a)).main, (await loadRegistry(other, a)).main], ["lan/qwen", "lan/glm"])
  assert.equal(await readFile(other, "utf8"), untouched)
  await updateRegistry(other, (current) => selectModel(current, "lan/zeta"), { workspace: a })
  assert.deepEqual([(await loadRegistry(filename, a)).main, (await loadRegistry(other, a)).main], ["lan/qwen", "lan/zeta"])
})

// A llama.cpp server of four slots: main pinned on 0, a coder on slot 2 by default; with main unpinned
// the coder is off, as an unpinned main leaves no slot of its own to a coder.
function slotted({ pinned = true } = {}) {
  const glm = { id: "glm", tools: true, context: 131072, contextMode: "manual" }
  return validateRegistry({ ...shared(), main: "lan/glm",
    providers: { ...shared().providers, lan: { kind: "openai-compatible", contextSource: "llama.cpp", baseURL: "http://192.168.231.21:8080/v1", parallelSlots: 4, models: {
      glm: { ...glm, ...pinned ? { slot: 0 } : {} }, "glm-slot-1": { ...glm, slot: 1 }, "glm-slot-2": { ...glm, slot: 2 }, qwen: { id: "qwen", tools: true }, zeta: { id: "zeta", tools: true } } } },
    specialists: { ...shared().specialists, coder: { kind: "agent", role: "coder", enabled: pinned, model: "lan/glm-slot-2", description: "Codes", profile: "General implementation and tests", steps: 40 },
      check: { kind: "agent", enabled: true, background: true, model: "ollama/coder", description: "Checks", steps: 32 } } })
}

test("an agent's new upstream model renames its alias in place when nothing else is on it", async (t) => {
  const { filename, a, b } = await projects(t)
  await updateRegistry(filename, (current) => updateAgent(current, "review", { "model-id": "coder-2:latest" }), { workspace: a })
  const [saved, inA, inB] = [await loadRegistry(filename), await loadRegistry(filename, a), await loadRegistry(filename, b)]
  assert.equal(saved.providers.ollama.models.coder.id, "coder-2:latest")
  assert.deepEqual([inA.specialists.review.model, inB.specialists.review.model, saved.projects], ["ollama/coder", "ollama/coder", undefined])
})

test("an agent's new upstream model in one project gets an alias of its own while another choice is on the old one", async (t) => {
  const { filename, a, b } = await projects(t)
  await updateRegistry(filename, (current) => selectModel(current, "ollama/coder"), { workspace: b })
  await updateRegistry(filename, (current) => updateAgent(current, "review", { "model-id": "coder-2:latest" }), { workspace: a })
  const [saved, inA, inB] = [await loadRegistry(filename), await loadRegistry(filename, a), await loadRegistry(filename, b)]
  assert.equal(saved.providers.ollama.models.coder.id, "coder:latest", "the alias other choices are on keeps its model")
  assert.equal(inA.specialists.review.model, "ollama/review-model")
  assert.equal(inA.providers.ollama.models["review-model"].id, "coder-2:latest")
  assert.deepEqual([inB.main, inB.specialists.review.model], ["ollama/coder", "ollama/coder"], "B's routing stays")
})

test("an agent placed in one project takes a slot no other project's agent runs on, and main is pinned without moving another's alias", async (t) => {
  const { filename, a, b } = await projects(t)
  await saveRegistry(filename, slotted())
  await updateRegistry(filename, (current) => updateAgent(current, "coder", { model: "lan/glm-slot-1" }), { workspace: b })
  await updateRegistry(filename, (current) => updateAgent(current, "check", { model: "lan/glm" }), { workspace: a })
  assert.equal((await loadRegistry(filename, a)).specialists.check.model, "lan/glm-slot-3", "slot 1 is free in A but B's coder runs there")
  // Main unpinned on a server where an agent needs a lane of its own: pinned in place when no other choice
  // is on its alias, else on an alias of A's own, leaving B's main as it runs.
  await saveRegistry(filename, slotted({ pinned: false }))
  await updateRegistry(filename, (current) => updateAgent(current, "check", { model: "lan/glm-slot-1" }), { workspace: a })
  assert.deepEqual([(await loadRegistry(filename)).providers.lan.models.glm.slot, (await loadRegistry(filename, a)).main], [0, "lan/glm"])
  // B chose main's model as its own (an entry saved when it was not the default).
  await saveRegistry(filename, keep(slotted({ pinned: false }), { [b]: { main: "lan/glm" } }))
  await updateRegistry(filename, (current) => updateAgent(current, "check", { model: "lan/glm-slot-1" }), { workspace: a })
  const [saved, inA] = [await loadRegistry(filename), await loadRegistry(filename, a)]
  assert.equal(saved.providers.lan.models.glm.slot, undefined, "B's main's alias is not re-pinned")
  assert.equal(inA.main, "lan/glm-slot-0")
  assert.equal(inA.providers.lan.models["glm-slot-0"].slot, 0)
})

// The user's rule: no dead ends. A project folder that is gone holds no one's change up.
test("a deleted project folder's choices neither hold another project's change up nor survive its next write", async (t) => {
  const { filename, a } = await projects(t)
  const gone = path.join(path.dirname(path.dirname(filename)), "gone")
  await mkdir(gone)
  await updateRegistry(filename, (current) => withEnabled(current, "chat", true), { workspace: a })
  await updateRegistry(filename, (current) => selectAgent(current, "chat"), { workspace: gone })
  await rm(gone, { recursive: true })
  await updateRegistry(filename, (current) => withEnabled(current, "chat", false), { workspace: a })
  const saved = await loadRegistry(filename)
  assert.equal(saved.specialists.chat.enabled, false)
  assert.equal(saved.projects, undefined, "the gone folder's entry is left out")
})

test("a machine-wide change of the defaults names the projects that keep their own choice", () => {
  const before = keep(shared(), { "/a": { main: "lan/qwen", specialists: { review: { model: "lan/zeta" } } }, "/b": { effort: { nurel: "low" } } })
  assert.equal(keptChoices(before, { ...before, main: "lan/zeta", specialists: { ...before.specialists, review: { ...before.specialists.review, model: "lan/glm" } } }),
    "/a keeps its own main's model and review's model: the new default is for every other project.")
  assert.equal(keptChoices(before, { ...before, effort: { nurel: "max" } }), "/b keeps its own main's effort: the new default is for every other project.")
  assert.equal(keptChoices(before, { ...before, council: undefined }), undefined, "nothing a project chose changed")
})

test("slots configure says which projects keep their own model for the agent it moves", async (t) => {
  const { filename, a, b } = await projects(t)
  await saveRegistry(filename, keep(slotted(), { [b]: { specialists: { check: { model: "lan/glm-slot-1" } } } }))
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url))
  const { stdout } = await promisify(execFile)(process.execPath, [cli, "--registry", filename, "--workspace", a, "slots", "configure", "--agent", "check", "--agent-slot", "3"])
  assert.match(stdout, /^Configured main slot 0 and check slot 3\./)
  assert.ok(stdout.includes(`\n${b} keeps its own check's model: the new default is for every other project.\n`), stdout)
  assert.deepEqual([(await loadRegistry(filename, a)).specialists.check.model, (await loadRegistry(filename, b)).specialists.check.model], ["lan/check-slot-3", "lan/glm-slot-1"])
})

test("a renamed alias both projects are on counts as in use by both: --model-id in one leaves the other on its upstream model", async (t) => {
  const { filename, a, b } = await projects(t)
  await saveRegistry(filename, { version: 1, main: "fixture/main", providers: { fixture: { kind: "openai-compatible", baseURL: "http://127.0.0.1:1/v1", models: {
    main: { id: "fixture-main", tools: true }, old: { id: "fixture-old-weights", tools: true } } } },
  specialists: { worker: { kind: "agent", enabled: true, model: "fixture/main", description: "Private fixture worker", steps: 32 } } })
  for (const workspace of [a, b]) await updateRegistry(filename, (registry) => updateAgent(registry, "worker", { model: "fixture/old" }), { workspace })
  await updateRegistry(filename, (registry) => {
    registry.providers.fixture.models.renamed = { ...registry.providers.fixture.models.old, formerly: ["old"] }
    delete registry.providers.fixture.models.old
    return registry
  }, { machine: true })
  assert.deepEqual(choiceUsers(await loadRegistry(filename)).filter((use) => use.project).map((use) => [use.reference, use.project]),
    [["fixture/renamed", projectKey(a)], ["fixture/renamed", projectKey(b)]], "each saved choice as the alias it is on now")
  const upstream = async (workspace) => {
    const registry = await loadRegistry(filename, workspace)
    const reference = registry.specialists.worker.model
    return [reference, registry.providers.fixture.models[reference.slice("fixture/".length)].id]
  }
  await updateRegistry(filename, (registry) => updateAgent(registry, "worker", { "model-id": "fixture-new-weights" }), { workspace: a })
  assert.deepEqual(await upstream(b), ["fixture/renamed", "fixture-old-weights"], "B's agent runs what it ran")
  assert.deepEqual(await upstream(a), ["fixture/worker-model", "fixture-new-weights"])
  assert.equal((await loadRegistry(filename)).providers.fixture.models["worker-model"].formerly, undefined, "the copy claims none of the original's old names")
  assert.deepEqual(await upstream(b), ["fixture/renamed", "fixture-old-weights"], "so B's saved fixture/old still has one successor")
  // An edit of the alias's upstream model in place, from A, is refused for B.
  const before = await readFile(filename, "utf8")
  await assert.rejects(updateRegistry(filename, (registry) => {
    registry.providers.fixture.models.renamed.id = "fixture-other-weights"
    return registry
  }, { workspace: a }), { message: `${b} chose fixture/renamed as worker's model, which this change would put on another upstream model there; change that choice in ${b} first (nurelcode --workspace ${b} list shows its choices)` })
  assert.equal(await readFile(filename, "utf8"), before)
})

test("an agent placed in one project prefers a physical slot no other project runs on, under any provider naming the server", async (t) => {
  const { filename, a, b } = await projects(t)
  const model = { id: "fixture-lane", tools: true, context: 131072, contextMode: "manual" }
  const server = { kind: "openai-compatible", contextSource: "llama.cpp", baseURL: "http://127.0.0.1:1/v1", parallelSlots: 4 }
  const fresh = () => saveRegistry(filename, { version: 1, main: "lane/main", providers: {
    lane: { ...server, models: { main: { ...model, slot: 0 }, one: { ...model, slot: 1 }, two: { ...model, slot: 2 } } },
    mirror: { ...server, models: { worker: { ...model, slot: 1 } } },
    aux: { kind: "ollama", baseURL: "http://127.0.0.1:2/v1", models: { helper: { id: "fixture-helper", tools: true } } },
  }, specialists: {
    coder: { kind: "agent", role: "coder", enabled: true, model: "lane/two", description: "Codes", profile: "General implementation and tests", steps: 40 },
    check: { kind: "agent", background: true, enabled: true, model: "aux/helper", description: "Checks", steps: 32 },
  } })
  for (const [chosen, placed] of [["lane/main", "lane/main-slot-3"], ["lane/one", "lane/one-slot-3"]]) {
    await fresh()
    await updateRegistry(filename, (registry) => updateAgent(registry, "coder", { model: "mirror/worker" }), { workspace: b })
    await updateRegistry(filename, (registry) => updateAgent(registry, "check", { model: chosen }), { workspace: a })
    assert.equal((await loadRegistry(filename, a)).specialists.check.model, placed, `${chosen}: slot 1 is B's coder's, through mirror`)
  }
})
