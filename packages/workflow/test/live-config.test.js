import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import liveConfigPlugin from "../src/live-config-plugin.js"
import { LIVE_VARIABLE, instanceWorking, liveFiles, readRunning, requestReload } from "../src/live-config.js"
import { setMainModel } from "../src/agent-admin.js"
import { loadRegistry, saveRegistry, updateRegistry } from "../src/registry.js"
import { selectModel } from "../src/agents.js"
import { HOST, withLock } from "../src/lock.js"
import { pruneTeamTasks } from "../src/team-cleanup.js"
import { readTeamLog } from "../src/team-log.js"
import { peer, team } from "./fixtures/team-mail.js"
import { removeLast } from "./fixtures/remove-last.js"

const settle = async (done) => { for (let waited = 0; !await done() && waited < 5000; waited += 20) await setTimeout(20) }

// The root Instance of a team workspace whose one running task's record is damaged, every session
// idle, answering reload requests in the folder its launch names. Its registry is one no reload can
// build from, so a reload it serves says that as its problem instead of disposing the Instance.
async function damagedRoot(t) {
  const setup = await team(t)
  const record = path.join(setup.store.directory, "tasks", `${setup.task.id}.json`)
  await writeFile(record, "{broken")
  const live = path.join(setup.workspace, "live")
  await mkdir(live)
  const registry = path.join(setup.workspace, "registry.json")
  await writeFile(registry, JSON.stringify({ version: 2 }))
  const client = { session: { status: async () => ({ data: { ses_coord: { type: "idle" } } }) } }
  // The plugin reads the launch's folder as it starts.
  const previous = process.env[LIVE_VARIABLE]
  process.env[LIVE_VARIABLE] = live
  const hooks = await liveConfigPlugin({ directory: setup.workspace, client }, { workspace: setup.workspace, registry, roster: { coordinator: {}, specialists: [] } })
    .finally(() => { if (previous === undefined) delete process.env[LIVE_VARIABLE]; else process.env[LIVE_VARIABLE] = previous })
  t.after(() => hooks.dispose())
  // Served: its request taken up and the reload built, which says the registry's problem.
  const served = async () => !existsSync(liveFiles(live).reload) && Boolean((await readRunning(live))?.problem?.startsWith(`NurelCode's settings in ${registry} cannot be used: Registry version must be 1.`))
  return { ...setup, record, live, served }
}

// Every ready plugin is offered in every project (src/config.js), so a project that starts to show 3D or
// Godot work, as by its first project.godot, has its tools already: nothing is built again for it.
test("a project's first project.godot builds nothing again: its plugins' tools were offered from the start", async (t) => {
  const setup = await team(t)
  const live = path.join(setup.workspace, "live")
  await mkdir(live)
  const registry = path.join(setup.workspace, "registry.json")
  await writeFile(registry, JSON.stringify({ version: 2 }))
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  const previous = process.env[LIVE_VARIABLE]
  process.env[LIVE_VARIABLE] = live
  const hooks = await liveConfigPlugin({ directory: setup.workspace, client: { session: { status: async () => ({ data: {} }) } } }, { workspace: setup.workspace, registry, roster: { coordinator: {}, specialists: [] } })
    .finally(() => { if (previous === undefined) delete process.env[LIVE_VARIABLE]; else process.env[LIVE_VARIABLE] = previous })
  t.after(() => hooks.dispose())
  // Built again: from the registry as saved, whose problem it then says.
  // The problem names the registry file too (src/registry.js), so its text is matched for the cause.
  const built = async () => (await readRunning(live))?.problem?.includes("Registry version must be 1") === true
  t.mock.timers.tick(30000)
  await setTimeout(1500)
  assert.equal(await built(), false, "nothing changed, nothing is built")
  await writeFile(path.join(setup.workspace, "project.godot"), "config_version=5\n")
  t.mock.timers.tick(30000)
  await setTimeout(1500)
  assert.equal(await built(), false, "its first project.godot builds nothing again")
})

test("a damaged task record lets a requested reload go ahead while no merge or merge gate runs", async (t) => {
  const root = await damagedRoot(t)
  // A damaged council record keeps no reload waiting either: no driver can advance it.
  await mkdir(path.join(root.store.directory, "council/council-0123abcd"), { recursive: true })
  await writeFile(path.join(root.store.directory, "council/council-0123abcd/consultation.json"), "{broken")
  await requestReload(root.live)
  await settle(root.served)
  assert.ok(await root.served(), "the reload request was served, built from the registry as saved")
  assert.equal(await readFile(root.record, "utf8"), "{broken", "the damaged record is left as it is")
})

test("while a merge or its gate runs, a damaged task record keeps the reload waiting and says why; setting the record aside ends the wait", async (t) => {
  const root = await damagedRoot(t)
  const id = root.task.id
  const merge = { held: Promise.withResolvers(), release: Promise.withResolvers() }
  const holding = withLock(path.join(root.store.directory, "locks/integration.lock"), async () => { merge.held.resolve(); await merge.release.promise }, { timeoutMs: 5000 })
  t.after(() => { merge.release.resolve(); return holding })
  await merge.held.promise
  await requestReload(root.live)
  await settle(async () => (await readRunning(root.live))?.problem)
  assert.equal((await readRunning(root.live)).problem, `the task record ${id} cannot be read and a merge or its gate is running that may be that task's. `
    + `They apply once it ends, or once you set the record aside: nurelcode team prune --task ${id}`)
  assert.ok(existsSync(liveFiles(root.live).reload), "the request stays until it can be served")

  // The merge ends while this process's merge gate test runs: the wait goes on and says so.
  await root.store.records("test-gates").write("active.json", { version: 1, claims: [{ id: "c".repeat(32), reviewID: `review-${"d".repeat(32)}`, taskID: id,
    identityHash: "e".repeat(64), state: "running", limit: 1, ownerPID: process.pid, host: HOST, requestedAt: Date.now(), deadlineAt: Date.now() + 60000 }] })
  merge.release.resolve()
  await holding
  await settle(async () => (await readRunning(root.live)).problem.includes("merge gate test"))
  assert.equal((await readRunning(root.live)).problem, `the task record ${id} cannot be read and a merge gate test is running that may be that task's. `
    + `They apply once it ends, or once you set the record aside: nurelcode team prune --task ${id}`)
  assert.ok(existsSync(liveFiles(root.live).reload))

  // The step the report names, as the user takes it.
  const [result] = await pruneTeamTasks(root.store, { taskID: id })
  await settle(root.served)
  assert.ok(await root.served(), "once the record is set aside the reload goes ahead")
  const kept = await readdir(path.join(root.store.directory, "damaged"))
  assert.deepEqual(kept.map((name) => name.replace(/^\d+-/, "")), [`${id}.json`])
  assert.equal(await readFile(path.join(root.store.directory, "damaged", kept[0]), "utf8"), "{broken", "its bytes are kept")
  assert.ok(!existsSync(root.record))
  assert.deepEqual(result, { taskID: id, dryRun: false, status: "set aside",
    detail: `its record could not be read (Corrupt JSON team record ${id}.json); kept as ${path.join(root.store.directory, "damaged", kept[0])}` })
  assert.ok((await readTeamLog(root.store.directory)).some((entry) => entry.type === "note" && entry.from === "user" && entry.task === id
    && entry.detail === `Set aside the task record ${id}.json, which could not be read (Corrupt JSON team record ${id}.json); its bytes are kept as .nurel/team/damaged/${kept[0]}`))
})

test("a damaged task record's reload waits on each sign of a merge or merge gate that a living process holds, and on none that an ended one left", async (t) => {
  const setup = await team(t)
  const id = setup.task.id
  // Admitted before any record is damaged: admission reads every active task.
  const other = await peer(setup.store, "coder-b")
  await writeFile(path.join(setup.store.directory, "tasks", `${id}.json`), "{broken")
  const working = () => instanceWorking({ directory: setup.workspace, client: { session: { status: async () => ({ data: {} }) } } }, setup.workspace)
  const step = `once you set the record aside: nurelcode team prune --task ${id}`
  const gates = setup.store.records("test-gates")
  const claim = (owner) => gates.write("active.json", { version: 1, claims: [{ id: "c".repeat(32), reviewID: `review-${"d".repeat(32)}`, taskID: id,
    identityHash: "e".repeat(64), state: "running", limit: 1, requestedAt: Date.now(), deadlineAt: Date.now() + 60000, ...owner }] })
  const hold = async (name) => {
    const lock = { held: Promise.withResolvers(), release: Promise.withResolvers() }
    const holding = withLock(path.join(setup.store.directory, "locks", name), async () => { lock.held.resolve(); await lock.release.promise })
    t.after(() => { lock.release.resolve(); return holding })
    await lock.held.promise
    return () => { lock.release.resolve(); return holding }
  }
  assert.equal(await working(), false, "nothing holds a merge")
  await claim({ ownerPID: spawnSync(process.execPath, ["-e", ""]).pid, host: HOST })
  assert.equal(await working(), false, "a gate claim that a process which ended left runs nothing")
  await claim({ ownerPID: 1, host: "another-machine" })
  assert.equal(await working(), `the task record ${id} cannot be read and a merge gate test is running that may be that task's. They apply once it ends, or ${step}`,
    "another machine's process is never judged ended from here")
  await gates.remove("active.json")
  // A private rebase, or a carried approval's tests, holds the task's rebase lock.
  const release = await hold(`rebase-${id}.lock`)
  assert.equal(await working(), `the task record ${id} cannot be read and a merge or its gate is running that may be that task's. They apply once it ends, or ${step}`)
  await release()
  assert.equal(await working(), false, "a released lock holds nothing")
  await writeFile(path.join(setup.store.directory, "test-gates/active.json"), "{broken")
  assert.equal(await working(), `the task record ${id} cannot be read, and neither can what would show whether a merge runs (Corrupt JSON team record active.json). They apply ${step}`)
  await gates.remove("active.json")

  // A task whose record reads but whose snapshot is gone is damaged too, yet hides no merge: its state reads.
  await rm(path.join(setup.store.directory, "snapshots", `${other.task.id}.json`))
  await setup.store.setAsideTask(id)
  assert.deepEqual((await setup.store.taskRecords({ activeOnly: true })).damaged.map((item) => [item.name, item.state, item.reason.split(":")[0]]), [[other.task.id, "running", "ENOENT"]])
  await hold("integration.lock")
  assert.equal(await working(), false)
})

// Main on lan/a, lan/b and lan/c offered (this configuration has them), lan/d saved since launch
// (it has not), lan/e a model without tool calls; helper a chat agent on lan/c, code-review a reviewer
// on lan/a.
function chatRegistry() {
  return { version: 1, main: "lan/a", providers: { lan: { kind: "openai-compatible", baseURL: "http://live-config.invalid/v1", models: {
    a: { id: "model-a", tools: true }, b: { id: "model-b", tools: true, offered: true }, c: { id: "model-c", tools: true, offered: true },
    d: { id: "model-d", tools: true }, e: { id: "model-e" } } } }, specialists: {
    helper: { kind: "agent", role: "primary", enabled: true, model: "lan/c", description: "Talks", steps: 8 },
    "code-review": { kind: "agent", enabled: true, model: "lan/a", description: "Reviews", steps: 8 } } }
}

// The workspace's root Instance with the plugin as the launch configures it (launch: as the launcher
// says it; terminal for NurelCode's terminal UI). turn(agent, model, sessionID) sends a user message
// as a client does and resolves the model the turn runs on.
// place: { registry, workspace } for a project on a registry shared with others, which the caller made.
async function chatRoot(t, launch = {}, place) {
  const workspace = place?.workspace ?? await realpath(await mkdtemp(path.join(tmpdir(), "nurel-live-chat-")))
  if (!place) t.after(() => rm(workspace, { recursive: true, force: true }))
  const registry = place?.registry ?? path.join(workspace, "registry.json")
  if (!place) await saveRegistry(registry, chatRegistry())
  const client = { session: { status: async () => ({ data: {} }) } }
  const hooks = await liveConfigPlugin({ directory: workspace, client }, { workspace, registry, roster: { coordinator: {}, specialists: [] },
    defaults: { nurel: "lan/a", helper: "lan/c" }, switchable: ["lan/a", "lan/b", "lan/c"], launch })
  t.after(() => hooks.dispose())
  const turn = async (agent, reference, sessionID = "ses_chat") => {
    const model = { providerID: reference.slice(0, reference.indexOf("/")), modelID: reference.slice(reference.indexOf("/") + 1) }
    const output = { message: { id: `msg_${randomUUID().replaceAll("-", "")}`, sessionID, role: "user", agent, model }, parts: [] }
    await hooks["chat.message"]({ sessionID, agent, model, messageID: output.message.id }, output)
    return `${output.message.model.providerID}/${output.message.model.modelID}`
  }
  return { registry, workspace, turn }
}

// Outside the terminal UI the model a turn asks for is its sender's (a headless run's --model, an API
// client, a tool): catalog-runtime, cloud-switch-runtime, team-switch-runtime and
// gateway-budgets-runtime switch so. The user's report: a session kept the model of a provider main
// left long ago and every turn was refused.
test("outside the terminal UI a turn runs on the model its sender asks for while main may run on it, else on its agent's model, and never changes the registry", async (t) => {
  const root = await chatRoot(t, { headless: true })
  const saved = await readFile(root.registry, "utf8")
  assert.equal(await root.turn("nurel", "lan/a"), "lan/a")
  assert.equal(await root.turn("nurel", "nurel/main"), "lan/a", "an old provider's model runs on main's")
  assert.equal(await root.turn("nurel", "lan/d"), "lan/a", "so does one this configuration lacks")
  assert.equal(await root.turn("nurel", "lan/e"), "lan/a", "and one that cannot serve main")
  assert.equal(await root.turn("nurel", "lan/b"), "lan/b", "an offered model the sender chose runs for its turn")
  assert.equal(await root.turn("nurel", "lan/c"), "lan/c", "so does a chat agent's model")
  assert.equal(await root.turn("helper", "lan/b"), "lan/b", "a chat agent runs on the offered model its sender chose")
  assert.equal(await root.turn("helper", "nurel/main"), "lan/c", "and on its own model for one it may not run on")
  assert.equal(await root.turn("code-review", "nurel/main"), "nurel/main", "an agent that is not a chat agent keeps the model it was sent")
  assert.equal(await readFile(root.registry, "utf8"), saved, "a turn never changes the registry")
  // Main switched explicitly: a sender that still asks for the old main gets it while main may run on
  // it (the reviewer's model here), and main's once nothing names it.
  await setMainModel(root.registry, root.workspace, "lan/b", "lan/a")
  const chosen = await readFile(root.registry, "utf8")
  assert.equal(await root.turn("nurel", "lan/a"), "lan/a")
  assert.equal(await root.turn("nurel", "lan/a"), "lan/a")
  assert.equal(await root.turn("nurel", "lan/b"), "lan/b")
  await updateRegistry(root.registry, (current) => ({ ...current, specialists: { ...current.specialists, "code-review": { ...current.specialists["code-review"], enabled: false } } }), { workspace: root.workspace })
  const named = await readFile(root.registry, "utf8")
  assert.equal(await root.turn("nurel", "lan/a"), "lan/b", "a former main nothing names runs on main's")
  assert.equal(await readFile(root.registry, "utf8"), named, "nor do these turns change the registry")
  assert.notEqual(named, chosen)
})

// In the terminal UI every model choice goes through NurelCode (/models and the model cycle keys open
// main's picker), so the model the runtime's prompt remembers is ignored.
test("in the terminal UI every turn of main and of a chat agent runs on its saved model, and follows an explicit switch from the first message on", async (t) => {
  const root = await chatRoot(t, { terminal: true })
  const saved = await readFile(root.registry, "utf8")
  assert.equal(await root.turn("nurel", "lan/a"), "lan/a")
  assert.equal(await root.turn("nurel", "lan/b"), "lan/a", "an offered model the prompt remembers is no choice")
  assert.equal(await root.turn("nurel", "nurel/main"), "lan/a", "nor is an old provider's model")
  assert.equal(await root.turn("helper", "lan/a"), "lan/c", "a chat agent runs on its own model")
  assert.equal(await readFile(root.registry, "utf8"), saved, "a turn never changes the registry")
  // Main switched in the picker while a chat is open: its prompt still holds the old main.
  await setMainModel(root.registry, root.workspace, "lan/b", "lan/a")
  const chosen = await readFile(root.registry, "utf8")
  assert.equal(await root.turn("nurel", "lan/a"), "lan/b", "the first message after the switch runs on the new main")
  assert.equal(await root.turn("nurel", "lan/a"), "lan/b", "and so does the next")
  assert.equal(await root.turn("nurel", "lan/a", "ses_new"), "lan/b", "and a new chat's")
  // Back to the former main in the picker: an explicit choice, main's from then on.
  await setMainModel(root.registry, root.workspace, "lan/a", "lan/b")
  assert.equal(await root.turn("nurel", "lan/b"), "lan/a")
  assert.equal(await root.turn("nurel", "lan/b"), "lan/a")
  // A model this configuration lacks waits for the reload: until then main runs on the one it has.
  await setMainModel(root.registry, root.workspace, "lan/d", "lan/a")
  assert.equal(await root.turn("nurel", "lan/b"), "lan/a")
  assert.equal((await loadRegistry(root.registry, root.workspace)).main, "lan/d")
  assert.notEqual(chosen, saved)
})

// The user's report: "each session model changes, changes another project all together". Two projects
// on one shared registry, two sessions in A and one in B: main's model chosen in A moves A's sessions
// and never B's, in the terminal UI and for a headless run alike.
test("main's model chosen in one project moves that project's sessions and no other project's", async (t) => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-live-projects-")))
  removeLast(t, directory)
  const registry = path.join(directory, "settings", "workflow.json")
  await saveRegistry(registry, chatRegistry())
  const [a, b] = ["a", "b"].map((name) => path.join(directory, name))
  await Promise.all([a, b].map((folder) => mkdir(folder)))
  const roots = { a: await chatRoot(t, { terminal: true }, { registry, workspace: a }), again: await chatRoot(t, { terminal: true }, { registry, workspace: a }),
    b: await chatRoot(t, { terminal: true }, { registry, workspace: b }), headlessA: await chatRoot(t, { headless: true }, { registry, workspace: a }),
    headlessB: await chatRoot(t, { headless: true }, { registry, workspace: b }) }
  for (const root of Object.values(roots)) assert.equal(await root.turn("nurel", "lan/a"), "lan/a")
  const seenByB = JSON.stringify(await loadRegistry(registry, b))
  await updateRegistry(registry, (current) => selectModel(current, "lan/b"), { workspace: a })
  assert.equal((await loadRegistry(registry)).main, "lan/a", "the default main is unchanged")
  assert.equal(JSON.stringify(await loadRegistry(registry, b)), seenByB, "and B's view reads exactly as before")
  assert.equal(await roots.a.turn("nurel", "lan/a"), "lan/b", "A's session moves")
  assert.equal(await roots.again.turn("nurel", "lan/a"), "lan/b", "and so does A's other session")
  assert.equal(await roots.b.turn("nurel", "lan/a"), "lan/a", "B's session stays")
  // A headless run's turn asks for a model: one A's main is not on runs on A's main, and B's on B's.
  assert.equal(await roots.headlessA.turn("nurel", "lan/d"), "lan/b")
  assert.equal(await roots.headlessB.turn("nurel", "lan/d"), "lan/a")
  assert.deepEqual([(await loadRegistry(registry, a)).main, (await loadRegistry(registry, b)).main], ["lan/b", "lan/a"])
})
