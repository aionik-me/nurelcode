import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import fs, { chmod, mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { assetBrief, assetReview, assetStatus } from "../src/asset-history.js"
import { assetIndex } from "../src/asset-index.js"
import { renderedTasks } from "../src/review-angles.js"
import { VIEWS } from "../src/plugins/blender/run.js"
import { encodePNG } from "../src/png.js"
import { recordShot, saveFrames } from "../src/screenshots.js"
import { teamStore } from "../src/team-store.js"
import { recordMilestone } from "../src/team-watch.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { structuredMessage } from "./fixtures/commit-messages.js"
import { removeLast } from "./fixtures/remove-last.js"

const exec = promisify(execFile)

// A project with a team store and a git repository: an earlier task rendered the biplane twice and
// left milestones, and the project keeps an asset contract in docs.
async function project(t) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-asset-history-")))
  removeLast(t, workspace)
  const git = (...args) => exec("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: workspace })
  await git("init", "-q")
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_main", directory: workspace }
  await store.registerCoordinator(coordinator)
  // Each task its own coder: a coder holds one active task at a time.
  let coders = 0
  const task = async (title, prompt, paths = ["public/models/**"]) => {
    const frozen = snapshot(`coder-${++coders}`)
    frozen.permission.taskPaths = paths
    const created = await store.createTask({ coordinator, snapshot: frozen, title, prompt, baseCommit: "a".repeat(40), baseTree: "b".repeat(40) })
    await new Promise((resolve) => setTimeout(resolve, 3))
    return created
  }
  const render = async (owner, shade) => {
    const saved = await saveFrames(workspace, VIEWS.map((_, index) => encodePNG({ width: 1, height: 1, data: Buffer.from([shade + index, 0, 0, 255]) })))
    await new Promise((resolve) => setTimeout(resolve, 3))
    return recordShot(workspace, path.basename(saved.files[0], ".png"), { kind: "render", source: "blender", task: { id: owner.id, title: owner.title }, views: VIEWS,
      model: { file: "public/models/biplane.glb", bytes: 4, sha256: "0".repeat(64), triangles: 900, meshes: 3, materials: 2, textures: 1, size: [8.6, 3.1, 6.5] }, warnings: [] })
  }
  const commit = async (message) => {
    await writeFile(path.join(workspace, `${randomUUID()}.txt`), "work")
    await git("add", "-A")
    await git("commit", "-q", "-m", message)
    return (await git("rev-parse", "HEAD")).stdout.trim()
  }
  await mkdir(path.join(workspace, "docs"))
  await writeFile(path.join(workspace, "docs", "asset-contract.md"), "+X points out of the hangar.\n")
  await writeFile(path.join(workspace, "docs", "conventions-for-code.md"), "Tabs.\n")
  const earlier = await task("Biplane body", "Model the biplane's fuselage and wings in Blender.")
  await render(earlier, 10)
  const latest = await render(earlier, 20)
  // The earlier task's app view of the airfield, as workflow_app_view records it.
  const view = await saveFrames(workspace, [encodePNG({ width: 1, height: 1, data: Buffer.from([0, 90, 0, 255]) })])
  const shot = await recordShot(workspace, path.basename(view.files[0], ".png"), { source: "agent", task: { id: earlier.id, title: earlier.title }, url: "http://localhost:4173/?review=1&focus=biplane" })
  await recordMilestone(store, earlier, { commit: "c".repeat(40), message: "Fuselage and wings modeled; next the wheels", files: ["public/models/biplane.glb"] })
  return { workspace, store, task, render, commit, earlier, latest, shot }
}

test("asset names match literal words and one plural, preserving paths, punctuation and later occurrences", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-asset-names-")))
  removeLast(t, workspace)
  const store = await teamStore(workspace)
  const frozen = snapshot("api-coder")
  frozen.permission.taskPaths = ["src/api/**"]
  for (const example of [
    ["biplane", "Inspect BIPLANES.", true],
    ["biplane", "Inspect minibiplanes.", false],
    ["biplane", "Inspect biplaness and biplane9.", false],
    ["biplane", "Inspect minibiplane, then biplane!", true],
    ["biplane", "Inspect public/models/biplane.glb.", true],
    ["jet", "Inspect the jet.", false],
    ["jet", "Inspect public/models/jet.glb.", true],
    ["night_flight", "Inspect NIGHT-FLIGHTS.", true],
    ["mesh[1]", "Inspect mesh[1]s.", true],
    ["mesh[1]", "Inspect mesh1.", false],
    ["door+", "Inspect door+ panels.", true],
    ["door+", "Inspect door+script.", false],
    ["(orb)", "Inspect (orb).", true],
    ["(orb)", "Inspect x(orb).", false],
    ["aaaa", "Inspect aaaaaa, then aaaa.", true],
    ["biplane", "Inspect \u00f1biplane.", true],
  ]) {
    const file = `public/models/${example[0]}.glb`
    await store.withStoreLock(() => store.records("assets").write("index.json", { version: 1, models: { [file]: { tasks: [] } }, rendered: {}, skipped: [] }))
    const status = await assetStatus(store, { id: "task-api", createdAt: 1, title: "Account access", prompt: example[1], snapshot: frozen })
    assert.deepEqual(status.asset?.files ?? [], example[2] ? [file] : [], example[1])
  }
})

test("a 3D task's coder gets its asset's contract, latest renders and earlier milestones with its assignment; other work gets none of it", async (t) => {
  const { store, task, earlier, latest, shot } = await project(t)
  const wheels = await task("Biplane wheels", "Give the biplane spoked wheels with tyres.")
  const brief = await assetBrief(store, wheels)
  const id = (view) => latest.images[VIEWS.indexOf(view)].match(/IMG-[0-9a-f]+/)[0]
  assert.match(brief, /^\[3D asset\] What this task builds on, and what its reviewer needs:\n/)
  assert.match(brief, /\n- Asset contract: read docs\/asset-contract\.md before you start; it holds this project's conventions/, "the contract by its name, as a path; the code conventions are no asset contract")
  assert.doesNotMatch(brief, /conventions-for-code|\+X points out/, "a path to read, not the file's text")
  assert.match(brief, new RegExp(`\\n- public/models/biplane\\.glb so far: ${id("material")} material \\(not captioned\\); ${id("front")} front \\(not captioned\\); ${id("wireframe")} wireframe`))
  assert.match(brief, /compare your renders with them, so the change moves the asset forward, not sideways\./)
  const viewed = shot.images[0].match(/IMG-[0-9a-f]+/)[0]
  assert.match(brief, new RegExp(`\\n- Earlier task "Biplane body" \\(\\w[\\w-]*\\): Fuselage and wings modeled; next the wheels; its app shots: ${viewed} \\(not captioned\\)\\n`))
  assert.match(brief, /\n- Reviewers judge integration from the app: if it has no review hook, add one \(a URL query such as \?review=1&focus=<object>, or a key\) that hides the HUD/)
  assert.match(brief, /list each acceptance criterion with its evidence \(screens: <id> of a render or shot\)/)
  // Main sees the same history in workflow_task_status.
  const status = await assetStatus(store, wheels)
  assert.deepEqual(status.asset.files, ["public/models/biplane.glb"])
  assert.deepEqual(status.asset.contract, [path.join("docs", "asset-contract.md")])
  assert.match(status.asset.renders[0], new RegExp(`^public/models/biplane\\.glb: 2 versions; newest ${id("material")} material`))
  assert.deepEqual(status.asset.earlier.map((item) => [item.id, item.milestones, item.shots]), [[earlier.id, [`${"c".repeat(12)}: Fuselage and wings modeled; next the wheels`], [`${viewed} (not captioned)`]]])
  // Work that is not 3D carries none of it.
  const login = await task("Login form", "Add a login form with validation.", ["src/**"])
  assert.equal(await assetBrief(store, login), undefined)
  assert.deepEqual(await assetStatus(store, login), {})
})

test("each review of a 3D task asks for one answer per criterion from the evidence that can show it, against the coder's milestones", async (t) => {
  const { store, task, commit } = await project(t)
  const wheels = await task("Biplane wheels", "Give the biplane spoked wheels with tyres.")
  const message = "Spoked wheels with tyres\n\nC1 spoked wheels: screens: view-1-aaaaaaaa (material close-up)\nC2 tyres: screens: view-1-aaaaaaaa (front)\nC3 axle aligned: stats.parts"
  await recordMilestone(store, wheels, { commit: await commit(message), message, files: ["public/models/biplane.glb"] })
  const review = async (taskID, files) => {
    const id = `review-${randomUUID().replaceAll("-", "")}`
    await store.records("reviews").publish(`${id}.json`, { version: 2, id, taskID, candidate: { files } })
    return store.records("reviews").read(`${id}.json`)
  }
  const note = await assetReview(store, await review(wheels.id, ["public/models/biplane.glb"]))
  assert.match(note, /^\[3D review\] Judge this change against its task, criterion by criterion, and whether it moved the asset toward them, not only whether it looks fine alone\. In your findings give one line per criterion: pass, fail or needs evidence, with what it rests on \(screens: <id> of a render or screenshot, an IMG id, a test, or file:line\)\.\n/)
  assert.match(note, /\nAsset detail \(textures, spokes, bevels, materials, topology\) shows only in close Blender renders of the exported model, and integration \(placement, scale against the scene, lighting, motion, collisions\) only in the app/)
  assert.match(note, /never answer a detail question from a wide app shot or from file size: a detail you cannot see is needs evidence, naming what would decide it, such as "a close render of the wheel from workflow_blender"\./)
  assert.match(note, /\nThe coder's milestones, oldest first:\n- [0-9a-f]{12}: Spoked wheels with tyres · C1 spoked wheels: screens: view-1-aaaaaaaa \(material close-up\) · C2 tyres/)
  assert.ok(note.endsWith(`Its last commit message in full:\n${message}`), "the evidence past the milestone's three lines")
  const login = await task("Login form", "Add a login form with validation.", ["src/**"])
  assert.equal(await assetReview(store, await review(login.id, ["src/login.js"])), undefined, "a code review gets none of it")
})

// The note says "in full", and a coder's message may run to the commit limit: its reviewer reads
// all of it, the criteria with their evidence and the trailers included.
test("a 3D review reads the coder's long last commit message in full", async (t) => {
  const { store, task, commit } = await project(t)
  const wheels = await task("Biplane wheels", "Give the biplane spoked wheels with tyres.")
  const message = structuredMessage(7083)
  await recordMilestone(store, wheels, { commit: await commit(message), message, files: ["public/models/biplane.glb"] })
  const id = `review-${randomUUID().replaceAll("-", "")}`
  await store.records("reviews").publish(`${id}.json`, { version: 2, id, taskID: wheels.id, candidate: { files: ["public/models/biplane.glb"] } })
  const note = await assetReview(store, await store.records("reviews").read(`${id}.json`))
  assert.ok(note.endsWith(`Its last commit message in full:\n${message}`), "every one of its 7083 characters")
})

test("a recorded candidate's model joins the index, and the earlier task it selects is read afresh and validated", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-asset-history-index-")))
  removeLast(t, workspace)
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_history_index", directory: workspace }
  await store.registerCoordinator(coordinator)
  const earlier = await store.createTask({ coordinator, snapshot: snapshot("history-coder"), title: "Previous work", prompt: "Work on the model.",
    baseCommit: "a".repeat(40), baseTree: "b".repeat(40) })
  const frozen = snapshot("wheels-coder")
  frozen.permission.taskPaths = ["src/**"]
  const wheels = await store.createTask({ coordinator, snapshot: frozen, title: "Biplane wheels", prompt: "Give the biplane spoked wheels with tyres.",
    baseCommit: "a".repeat(40), baseTree: "b".repeat(40) })
  assert.deepEqual(await assetStatus(store, wheels), {}, "the ordinary-looking brief names no known asset yet")
  const archived = await store.transition(earlier.id, { revision: earlier.revision, state: "cancelled", phase: "ended", candidate: { files: ["public/models/biplane.glb"] } })
  const discovered = await assetStatus(store, wheels)
  assert.deepEqual(discovered.asset.files, ["public/models/biplane.glb"], "recording the candidate indexes its model")
  assert.deepEqual(discovered.asset.earlier.map((task) => [task.id, task.state]), [[earlier.id, "cancelled"]])

  await recordMilestone(store, archived, { commit: "c".repeat(40), message: "The fuselage is ready", files: ["public/models/biplane.glb"] })
  assert.deepEqual((await assetStatus(store, wheels)).asset.earlier[0].milestones, [`${"c".repeat(12)}: The fuselage is ready`], "the index never freezes milestones")
  const record = await store.records("snapshots").read(`${earlier.id}.json`)
  await store.records("snapshots").write(`${earlier.id}.json`, { ...record, snapshot: { ...record.snapshot, version: 2 } })
  const damaged = await assetStatus(store, wheels)
  assert.deepEqual([damaged.asset.files, damaged.asset.earlier], [["public/models/biplane.glb"], []], "a linked task is validated again; one that no longer reads gives no context")
  await store.records("snapshots").write(`${earlier.id}.json`, record)
  assert.deepEqual((await assetStatus(store, wheels)).asset.earlier.map((task) => task.id), [earlier.id], "a later repair is immediately visible")
})

test("each candidate adds its models to the index, a merge removes none, and an archived task is listed once", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-asset-history-active-")))
  removeLast(t, workspace)
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_history_active", directory: workspace }
  await store.registerCoordinator(coordinator)
  const previous = await store.createTask({ coordinator, snapshot: snapshot("history-active"), title: "Earlier work", prompt: "Build the model.",
    baseCommit: "a".repeat(40), baseTree: "b".repeat(40) })
  const followup = (agent, title, prompt) => {
    const frozen = snapshot(agent)
    frozen.permission.taskPaths = ["src/**"]
    return store.createTask({ coordinator, snapshot: frozen, title, prompt, baseCommit: "a".repeat(40), baseTree: "b".repeat(40) })
  }
  // History only includes strictly older tasks. Fast stores can create both in the same millisecond.
  t.mock.timers.enable({ apis: ["Date"], now: previous.createdAt + 1 })
  const wheels = await followup("history-followup", "Biplane wheels", "Give the biplane wheels.")
  assert.deepEqual(await assetStatus(store, wheels), {})
  const model = await store.transition(previous.id, { revision: previous.revision, state: previous.state, candidate: { files: ["public/models/biplane.glb"] } })
  assert.deepEqual((await assetStatus(store, wheels)).asset.files, ["public/models/biplane.glb"], "an active candidate's new model is discovered")
  const renamed = await store.transition(model.id, { revision: model.revision, state: model.state, candidate: { files: ["public/models/glider.glb", "src/glider.js"] } })
  const glider = await followup("glider-followup", "Glider trim", "Trim the glider's tail.")
  assert.deepEqual((await assetStatus(store, glider)).asset.files, ["public/models/glider.glb"], "a later candidate adds its model")
  assert.deepEqual((await assetStatus(store, wheels)).asset.earlier.map((task) => task.id), [previous.id], "the task once changed the biplane; that stays its history")
  assert.deepEqual(Object.keys((await store.records("assets").read("index.json")).models).sort(), ["public/models/biplane.glb", "public/models/glider.glb"], "model files only")
  const archived = await store.transition(renamed.id, { revision: renamed.revision, state: "cancelled", phase: "ended", candidate: renamed.candidate })
  assert.deepEqual((await assetStatus(store, wheels)).asset.earlier.map((task) => task.id), [archived.id], "the archived task appears once")
})

// A 3D project's history beside work that is no 3D work: the earlier task changed and rendered the
// biplane, and another task's snapshot is damaged.
async function history(t) {
  const { workspace, store, task, earlier } = await project(t)
  const body = await store.transition(earlier.id, { revision: earlier.revision, state: earlier.state, candidate: { files: ["public/models/biplane.glb", "src/hangar.js"] } })
  const unrelated = await task("Unrelated", "Some other work.", ["lib/**"])
  const login = await task("Login form", "Add a login form with validation.", ["src/**"])
  const wheels = await task("Biplane wheels", "Give the biplane spoked wheels with tyres.", ["src/**"])
  const id = `review-${randomUUID().replaceAll("-", "")}`
  await store.records("reviews").publish(`${id}.json`, { version: 2, id, taskID: login.id, candidate: { files: ["src/login.js"] } })
  // Damaged after every task is admitted: admitting a task reads them all.
  const record = await store.records("snapshots").read(`${unrelated.id}.json`)
  await store.records("snapshots").write(`${unrelated.id}.json`, { ...record, snapshot: { ...record.snapshot, version: 2 } })
  // The callers hold the task and its review: workflow_task_status its result, a review its record.
  await store.task(login.id)
  return { workspace, store, body, unrelated, login, wheels, review: await store.records("reviews").read(`${id}.json`) }
}

// The files that node:fs/promises calls named (by default open and readFile, through which every
// reader there opens a file) touch under a .nurel folder in root (the team store, the screenshots,
// the image library), relative to root, while counting. Wrapped at the test boundary only, and put
// back after the test.
function calls(t, root, names = ["open", "readFile"]) {
  const files = []
  const original = Object.fromEntries(names.map((name) => [name, fs[name]]))
  const counted = (name) => (file, ...rest) => {
    if (String(file).startsWith(root) && String(file).includes(`${path.sep}.nurel`)) files.push(path.relative(root, String(file)))
    return original[name](file, ...rest)
  }
  Object.assign(fs, Object.fromEntries(names.map((name) => [name, counted(name)])))
  syncBuiltinESMExports()
  t.after(() => {
    Object.assign(fs, original)
    syncBuiltinESMExports()
  })
  return files
}

const INDEX = path.join(".nurel", "team", "assets", "index.json")

test("work that is no 3D work reads only the asset index, and a damaged unrelated snapshot never fails it", async (t) => {
  const { workspace, store, body, unrelated, login, wheels, review } = await history(t)
  const files = calls(t, workspace)
  assert.deepEqual(await assetStatus(store, login), {}, "the index its writers kept since the store was created")
  const index = await store.records("assets").read("index.json")
  assert.deepEqual([index.models["public/models/biplane.glb"].tasks, index.rendered[body.id], index.skipped], [[body.id], "3d", []], `${unrelated.id}'s snapshot is never read`)
  assert.deepEqual(await assetStatus(store, login), {})
  assert.equal(await assetBrief(store, login), undefined)
  assert.equal(await assetReview(store, review), undefined)
  assert.deepEqual(files, [INDEX, INDEX, INDEX, INDEX, INDEX], "status, brief and review each open the index and nothing else")
  // A legacy brief that names no model path still finds the biplane and the task that changed it.
  const status = await assetStatus(store, wheels)
  assert.deepEqual([status.asset.files, status.asset.earlier.map((other) => other.id)], [["public/models/biplane.glb"], [body.id]])
})

test("an existing history without an index is backfilled once, skipping a damaged task; a damaged index is rebuilt", async (t) => {
  const { workspace, store, body, unrelated, login } = await history(t)
  await store.records("assets").remove("index.json")
  const files = calls(t, workspace)
  assert.deepEqual(await assetStatus(store, login), {}, "the damaged snapshot is someone else's")
  assert.ok(files.some((file) => file.startsWith(path.join(".nurel", "screenshots"))) && files.some((file) => file.startsWith(path.join(".nurel", "images"))), "the one full scan")
  const index = await store.records("assets").read("index.json")
  assert.deepEqual([index.models["public/models/biplane.glb"].tasks, index.rendered[body.id], index.skipped.map((entry) => entry.task)], [[body.id], "3d", [unrelated.id]])
  files.length = 0
  assert.deepEqual(await assetStatus(store, login), {})
  assert.deepEqual(files, [INDEX], "no second scan")
  await writeFile(path.join(workspace, INDEX), "{ damaged")
  assert.deepEqual(await assetStatus(store, login), {})
  assert.deepEqual((await store.records("assets").read("index.json")).skipped.map((entry) => entry.task), [unrelated.id], "rebuilt by the same backfill")
})

test("a new store's index is complete from its creation, with the models rendered before the team; work that is no 3D work adds nothing to it", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-asset-history-empty-")))
  removeLast(t, workspace)
  const before = await saveFrames(workspace, [encodePNG({ width: 1, height: 1, data: Buffer.from([90, 0, 0, 255]) })])
  await recordShot(workspace, path.basename(before.files[0], ".png"), { kind: "render", source: "blender", views: ["front"], model: { file: "public/models/hangar.glb" } })
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_history_empty", directory: workspace }
  await store.registerCoordinator(coordinator)
  const started = { version: 1, models: { "public/models/hangar.glb": { tasks: [] } }, rendered: {}, skipped: [], evidence: [] }
  assert.deepEqual(await store.records("assets").read("index.json"), started)
  const files = calls(t, workspace)
  const index = await assetIndex(store)
  assert.deepEqual([files, [...index.models.keys()], index.rendered.size], [[INDEX], ["public/models/hangar.glb"], 0])
  const frozen = snapshot("login-coder")
  frozen.permission.taskPaths = ["src/**"]
  const login = await store.createTask({ coordinator, snapshot: frozen, title: "Login form", prompt: "Add a login form.", baseCommit: "a".repeat(40), baseTree: "b".repeat(40) })
  await store.transition(login.id, { revision: login.revision, state: login.state, candidate: { files: ["src/login.js"] } })
  const view = await saveFrames(workspace, [encodePNG({ width: 1, height: 1, data: Buffer.from([0, 90, 0, 255]) })])
  await recordShot(workspace, path.basename(view.files[0], ".png"), { source: "agent", task: { id: login.id, title: login.title }, url: "http://localhost:4173/login" })
  assert.deepEqual(await store.records("assets").read("index.json"), started)
})

test("a current store's first non-3D lookup reads no history however many code tasks it holds; a store from before the index backfills once", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-asset-history-fresh-")))
  removeLast(t, workspace)
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_history_fresh", directory: workspace }
  await store.registerCoordinator(coordinator)
  const task = (n) => {
    const frozen = snapshot(`code-${n}`)
    frozen.permission.taskPaths = ["src/**"]
    return store.createTask({ coordinator, snapshot: frozen, title: `Code task ${n}`, prompt: "Fix the form.", baseCommit: "a".repeat(40), baseTree: "b".repeat(40) })
  }
  // 32 ended code tasks in the archive, then the one asked about.
  await Array.fromAsync({ length: 32 }, async (_, n) => {
    const created = await task(n)
    return store.transition(created.id, { revision: created.revision, state: "cancelled", phase: "ended" })
  })
  const login = await task(32)
  const files = calls(t, workspace, ["open", "readFile", "readdir", "opendir"])
  assert.deepEqual(await assetStatus(store, login), {})
  assert.deepEqual(files, [INDEX], "the first lookup reads the index alone: no task, snapshot or listing")
  // Before the index existed a store had none: its first lookup reads the history once.
  await store.records("assets").remove("index.json")
  files.length = 0
  assert.deepEqual(await assetStatus(store, login), {})
  assert.ok(files.filter((file) => file.startsWith(path.join(".nurel", "team", "snapshots"))).length >= 32, "the one-time backfill")
  files.length = 0
  assert.deepEqual(await assetStatus(store, login), {})
  assert.deepEqual(files, [INDEX], "and never again")
})

// A store whose earlier task changed the biplane in its candidate alone (no render links it), with a
// login form and a legacy wheels brief after it.
async function candidateHistory(t, parent = tmpdir()) {
  const workspace = await realpath(await mkdtemp(path.join(parent, "nurel-asset-history-facts-")))
  removeLast(t, workspace)
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_history_facts", directory: workspace }
  await store.registerCoordinator(coordinator)
  const task = (agent, title, prompt, paths) => {
    const frozen = snapshot(agent)
    frozen.permission.taskPaths = paths
    return store.createTask({ coordinator, snapshot: frozen, title, prompt, baseCommit: "a".repeat(40), baseTree: "b".repeat(40) })
  }
  const created = await task("model-coder", "Biplane body", "Model the biplane.", ["public/models/**"])
  const earlier = await store.transition(created.id, { revision: created.revision, state: created.state, candidate: { files: ["public/models/biplane.glb"] } })
  const login = await task("login-coder", "Login form", "Add a login form with validation.", ["src/**"])
  const wheels = await task("wheels-coder", "Biplane wheels", "Give the biplane spoked wheels with tyres.", ["src/**"])
  return { workspace, store, earlier, login, wheels }
}

test("a task the backfill skipped is read again once its files change, and a repaired one is found; unchanged, it costs no read", async (t) => {
  const { workspace, store, earlier, login, wheels } = await candidateHistory(t)
  await store.records("assets").remove("index.json")
  const record = await store.records("snapshots").read(`${earlier.id}.json`)
  await store.records("snapshots").write(`${earlier.id}.json`, { ...record, snapshot: { ...record.snapshot, version: 2 } })
  assert.deepEqual(await assetStatus(store, login), {})
  const index = await store.records("assets").read("index.json")
  assert.deepEqual([index.skipped.map((entry) => entry.task), index.models], [[earlier.id], {}])
  await store.task(login.id)
  const files = calls(t, workspace)
  assert.deepEqual(await assetStatus(store, wheels), {}, "still damaged: nothing to find")
  assert.deepEqual(await assetStatus(store, login), {})
  assert.deepEqual(files, [INDEX, INDEX], "an unchanged skipped task is looked at, never read")
  await store.records("snapshots").write(`${earlier.id}.json`, record)
  const status = await assetStatus(store, wheels)
  assert.deepEqual([status.asset.files, status.asset.earlier.map((other) => other.id)], [["public/models/biplane.glb"], [earlier.id]], "the repair is found")
  assert.deepEqual((await store.records("assets").read("index.json")).skipped, [], "and leaves skipped")
})

test("only a published shot or a committed candidate becomes a fact of the asset index", async (t) => {
  const { workspace, store, login } = await candidateHistory(t)
  assert.deepEqual(await assetStatus(store, login), {})
  const saved = await saveFrames(workspace, [encodePNG({ width: 1, height: 1, data: Buffer.from([0, 90, 0, 255]) })])
  const id = path.basename(saved.files[0], ".png")
  await recordShot(workspace, id, { source: "agent", task: { id: login.id, title: login.title }, url: "http://localhost:4173/login" })
  await assert.rejects(recordShot(workspace, id, { kind: "render", source: "blender", task: { id: login.id, title: login.title }, views: ["front"],
    model: { file: "public/models/login.glb" } }), { code: "EEXIST" })
  assert.equal((await renderedTasks(store)).get(login.id), undefined, "the shot that stays published is the app view")
  assert.deepEqual(await assetStatus(store, login), {})
  assert.equal(await assetBrief(store, login), undefined)
  assert.equal((await store.records("assets").read("index.json")).models["public/models/login.glb"], undefined)

  // A transition whose task record cannot be written commits nothing, and records no model.
  const current = await store.task(login.id)
  const tasks = path.join(store.directory, "tasks")
  await chmod(tasks, 0o500)
  const failed = await store.transition(login.id, { revision: current.revision, state: current.state, candidate: { files: ["public/models/login.glb"] } }).catch((error) => error)
  await chmod(tasks, 0o700)
  assert.equal(failed.code, "EACCES")
  assert.equal((await assetIndex(store)).models.has("public/models/login.glb"), false)
  assert.deepEqual(await assetStatus(store, login), {})
})


test("however many tasks the backfill skipped, a non-3D read looks at the same few files while their folders are unchanged; a repair is still found", async (t) => {
  const parent = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-asset-history-skipped-")))
  removeLast(t, parent)
  const files = calls(t, parent, ["lstat", "stat", "realpath", "open", "readFile"])
  const looked = await Array.fromAsync([0, 32, 128], async (count) => {
    const { store, earlier, login, wheels } = await candidateHistory(t, parent)
    await store.records("assets").remove("index.json")
    const record = await store.records("snapshots").read(`${earlier.id}.json`)
    await store.records("snapshots").write(`${earlier.id}.json`, { ...record, snapshot: { ...record.snapshot, version: 2 } })
    await Promise.all(Array.from({ length: count }, () => store.records("tasks").write(`task-${randomUUID().replaceAll("-", "")}.json`, { version: 1 })))
    assert.deepEqual(await assetStatus(store, login), {})
    assert.equal((await store.records("assets").read("index.json")).skipped.length, count + 1)
    await store.task(login.id)
    files.length = 0
    assert.deepEqual(await assetStatus(store, login), {})
    const calls = files.length
    await store.records("snapshots").write(`${earlier.id}.json`, record)
    assert.deepEqual((await assetStatus(store, wheels)).asset.files, ["public/models/biplane.glb"], "the exact repair is found on the next read")
    assert.equal((await store.records("assets").read("index.json")).skipped.some((entry) => entry.task === earlier.id), false)
    return calls
  })
  assert.deepEqual(looked, looked.map(() => looked[0]), `the same calls for 1, 33 and 129 skipped tasks: ${looked.join(", ")}`)
})

test("an asset index that cannot be updated or removed refuses publication before changing its task", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async (t) => {
  const { store, earlier, login, wheels } = await candidateHistory(t)
  assert.deepEqual(await assetStatus(store, login), {})
  const assets = path.join(store.directory, "assets")
  await chmod(assets, 0o500)
  try {
    await assert.rejects(store.transition(earlier.id, { revision: earlier.revision, state: earlier.state,
      candidate: { files: ["public/models/glider.glb"] } }), { code: "EACCES" })
  } finally {
    await chmod(assets, 0o700)
  }
  const kept = await store.task(earlier.id)
  assert.equal(kept.revision, earlier.revision, "a refused index invalidation has changed no task")
  assert.deepEqual(kept.candidate, earlier.candidate)
  assert.deepEqual((await assetStatus(store, wheels)).asset.earlier.map((task) => task.id), [earlier.id])
  await store.transition(earlier.id, { revision: earlier.revision, state: earlier.state,
    candidate: { files: ["public/models/glider.glb"] } })
  const index = await assetIndex(store)
  assert.deepEqual([...index.models.keys()].sort(), ["public/models/biplane.glb", "public/models/glider.glb"], "the retry adds the new fact while keeping earlier history")
  assert.deepEqual(index.models.get("public/models/glider.glb"), [earlier.id])
})

test("an asset index that cannot be invalidated leaves a shot unpublished, ready to retry", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async (t) => {
  const { workspace, store, login } = await candidateHistory(t)
  assert.deepEqual(await assetStatus(store, login), {})
  const saved = await saveFrames(workspace, [encodePNG({ width: 1, height: 1, data: Buffer.from([0, 90, 0, 255]) })])
  const id = path.basename(saved.files[0], ".png")
  const fields = { kind: "render", source: "blender", task: { id: login.id, title: login.title }, model: { file: "public/models/login.glb" } }
  await chmod(path.join(store.directory, "assets"), 0o500)
  try {
    await assert.rejects(recordShot(workspace, id, fields), { code: "EACCES" })
  } finally {
    await chmod(path.join(store.directory, "assets"), 0o700)
  }
  await assert.rejects(fs.readFile(path.join(saved.folder, `${id}.json`)), { code: "ENOENT" })
  await recordShot(workspace, id, fields)
  assert.equal((await renderedTasks(store)).get(login.id), "3d")
  assert.deepEqual((await assetIndex(store)).models.get("public/models/login.glb"), [login.id])
})

for (const candidate of [{ files: ["public/models/airship.glb"] }, null, undefined]) test(`a writer's interrupted candidate stays in history when the next writer ${candidate === undefined ? "reopens" : candidate ? "replaces" : "clears"} it`, async (t) => {
  const { workspace, store, earlier, login } = await candidateHistory(t)
  if (candidate === undefined) {
    await mkdir(earlier.worktree, { recursive: true })
    const bound = await store.bindSession(earlier.id, { revision: earlier.revision, sessionID: "ses_repeat_recovery" })
    await store.transition(earlier.id, { revision: bound.revision, state: "running" })
  }
  assert.deepEqual(await assetStatus(store, login), {})
  const script = `import fs from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { teamStore } from ${JSON.stringify(new URL("../src/team-store.js", import.meta.url).href)}
const store = await teamStore(${JSON.stringify(workspace)})
const task = await store.task(${JSON.stringify(earlier.id)})
const rename = fs.rename
fs.rename = async (from, to) => {
  const result = await rename(from, to)
  if (to === ${JSON.stringify(path.join(store.directory, "tasks", `${earlier.id}.json`))}) process.exit(73)
  return result
}
syncBuiltinESMExports()
await store.transition(task.id, { revision: task.revision, state: task.state, candidate: { files: ["public/models/glider.glb"] } })`
  const exit = await exec(process.execPath, ["--input-type=module", "-e", script], { timeout: 10000 }).then(() => 0, (error) => error.code)
  assert.equal(exit, 73, "the private writer exited only after the real rename completed")
  assert.deepEqual((await store.task(earlier.id)).candidate.files, ["public/models/glider.glb"])
  assert.equal(await store.records("assets").read("index.json"), undefined, "the interrupted publication leaves no valid stale index")
  const replacing = await store.task(earlier.id)
  await store.transition(earlier.id, { revision: replacing.revision, state: candidate === undefined ? "fixing" : replacing.state, ...candidate === undefined ? {} : { candidate } })
  const fresh = await exec(process.execPath, ["--input-type=module", "-e", `import { teamStore } from ${JSON.stringify(new URL("../src/team-store.js", import.meta.url).href)}
import { assetIndex } from ${JSON.stringify(new URL("../src/asset-index.js", import.meta.url).href)}
console.log(JSON.stringify([...(await assetIndex(await teamStore(${JSON.stringify(workspace)}))).models.keys()]))`], { timeout: 10000 })
  assert.deepEqual(JSON.parse(fresh.stdout).sort(), ["public/models/biplane.glb", "public/models/glider.glb", ...candidate ? ["public/models/airship.glb"] : []].sort(), "a new process discovers the interrupted candidate even after its record was replaced")
})

test("a writer exiting after publishing a shot keeps its model discoverable before image indexing", async (t) => {
  const { workspace, store, login } = await candidateHistory(t)
  assert.deepEqual(await assetStatus(store, login), {})
  const saved = await saveFrames(workspace, [encodePNG({ width: 1, height: 1, data: Buffer.from([0, 90, 0, 255]) })])
  const id = path.basename(saved.files[0], ".png")
  const fields = { kind: "render", source: "blender", task: { id: login.id, title: login.title }, model: { file: "public/models/glider.glb" } }
  const script = `import fs from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { recordShot } from ${JSON.stringify(new URL("../src/screenshots.js", import.meta.url).href)}
// Publication is an exclusive link, or the removal of a copy marker on
// filesystems without links. Interrupt before the writer can index images.
const target = ${JSON.stringify(path.join(saved.folder, `${id}.json`))}
const link = fs.link
const rm = fs.rm
fs.link = async (from, to) => {
  await link(from, to)
  if (to === target) process.exit(73)
}
fs.rm = async (file, options) => {
  await rm(file, options)
  if (file === target + ".copying") process.exit(73)
}
syncBuiltinESMExports()
await recordShot(${JSON.stringify(workspace)}, ${JSON.stringify(id)}, ${JSON.stringify(fields)})`
  const exit = await exec(process.execPath, ["--input-type=module", "-e", script], { timeout: 10000 }).then(() => 0, (error) => error.code)
  assert.equal(exit, 73, "the private writer exited only after writing the real shot record")
  assert.equal(JSON.parse(await fs.readFile(path.join(saved.folder, `${id}.json`))).model.file, "public/models/glider.glb")
  const index = await assetIndex(store)
  assert.deepEqual(index.models.get("public/models/glider.glb"), [login.id], "the published shot supplies the model even though it never entered the image library")
  assert.equal(index.rendered.get(login.id), "3d")
  assert.ok(index.models.has("public/models/biplane.glb"), "earlier candidate facts are kept")
})

for (const repair of ["ordinary", "during-check", "legacy-index"]) test(`restoring review evidence alone makes skipped model history visible (${repair})`, async (t) => {
  const { reviewTask } = await import("./fixtures/review-task.js")
  const setup = await reviewTask(t, { candidateFiles: { "glider.glb": "synthetic filename-only history fixture\n" } })
  const task = (agent, title, prompt) => {
    const frozen = snapshot(agent)
    frozen.permission.taskPaths = ["docs/**"]
    return setup.store.createTask({ coordinator: setup.coordinator, snapshot: frozen, title, prompt,
      baseCommit: setup.task.baseCommit, baseTree: setup.task.baseTree })
  }
  const login = await task("history-login", "Login form", "Add login validation.")
  const followup = await task("history-followup", "Glider tail", "Trim the glider tail.")
  const file = path.join(setup.store.directory, "reviews", `${setup.review.id}.json`)
  await rename(file, `${file}.held`)
  await assert.rejects(setup.store.task(setup.task.id))
  await setup.store.records("assets").remove("index.json")
  await setup.store.records("assets").remove("index.previous.json")
  assert.deepEqual(await assetStatus(setup.store, login), {})
  const kept = await setup.store.records("assets").read("index.json")
  assert.deepEqual(kept.skipped.map((entry) => entry.task), [setup.task.id])
  if (repair === "legacy-index") await setup.store.records("assets").write("index.json", {
    ...kept, evidence: undefined, folders: kept.folders.split("|").slice(0, 3).join("|"),
    skipped: kept.skipped.map((entry) => ({ task: entry.task, seen: entry.seen.split("|").slice(0, 3).join("|") })) })
  if (repair === "during-check") {
    await rename(`${file}.held`, `${file}.held-again`)
    const observed = { ...setup.store, task: (id) => setup.store.task(id).catch(async (error) => {
      await rename(`${file}.held-again`, file)
      throw error
    }) }
    await assetIndex(observed)
  }
  if (repair !== "during-check") await rename(`${file}.held`, file)
  assert.equal((await setup.store.task(setup.task.id)).id, setup.task.id, "the real task validator accepts the restored review")
  const status = await assetStatus(setup.store, followup)
  assert.deepEqual(status.asset?.files, ["src/api/glider.glb"], "history notices the repair without any task or snapshot rewrite")
  assert.deepEqual((await setup.store.records("assets").read("index.json")).skipped, [])
})

for (const location of ["index", "task"]) test(`a damaged ${location} dependency hint never looks outside the team folder`, async (t) => {
  const { workspace, store, earlier, login } = await candidateHistory(t)
  const saved = await store.records("snapshots").read(`${earlier.id}.json`)
  await store.records("snapshots").write(`${earlier.id}.json`, { ...saved, snapshot: { ...saved.snapshot, version: 2 } })
  assert.deepEqual(await assetStatus(store, login), {})
  const kept = await store.records("assets").read("index.json")
  await store.records("assets").write("index.json", { ...kept, ...location === "index" ? { evidence: ["../untracked"] }
    : { skipped: kept.skipped.map((entry) => ({ ...entry, evidence: ["../untracked"] })) } })
  const files = calls(t, workspace, ["lstat"])
  assert.deepEqual(await assetStatus(store, login), {})
  assert.ok(!files.includes(path.join(".nurel", "untracked")), "a malformed cached folder is never inspected")
  assert.deepEqual((await store.records("assets").read("index.json")).evidence, [])
})
