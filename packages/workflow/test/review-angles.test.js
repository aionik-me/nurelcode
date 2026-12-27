import { test } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { angleDomain, coderAngles, contextHolds, inSessionContext, mainAngles, marker, renderedTasks, reviewerAngles, taskDomain, toolAngles, wakeAngles } from "../src/review-angles.js"
import { confirmGoal, loadGoal, proposeGoalChange, setUserGoal, shownGoal } from "../src/goal.js"
import { angleSettings } from "../src/team-config.js"
import { teamStore } from "../src/team-store.js"
import { recordShot, saveFrames } from "../src/screenshots.js"
import { encodePNG } from "../src/png.js"
import pausePlugin from "../src/pause-plugin.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { removeLast } from "./fixtures/remove-last.js"

const ON = angleSettings(undefined)

// A team store with a coordinator; task() admits a task, review() publishes a review of it with
// the candidate's files.
async function project(t) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-angles-")))
  removeLast(t, workspace)
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_main", directory: workspace }
  await store.registerCoordinator(coordinator)
  const task = (agent, { title = "Work", prompt = "Do the work.", paths = ["src/**"], assets } = {}) => {
    const frozen = snapshot(agent)
    frozen.permission.taskPaths = paths
    if (assets) frozen.assets = assets
    return store.createTask({ coordinator, snapshot: frozen, title, prompt, baseCommit: "a".repeat(40), baseTree: "b".repeat(40) })
  }
  const review = async (task, files) => {
    const id = `review-${randomUUID().replaceAll("-", "")}`
    await store.records("reviews").publish(`${id}.json`, { version: 2, id, taskID: task.id, candidate: { files } })
    return id
  }
  return { workspace, store, task, review }
}

// A task's frozen 3D assets (snapshot.assets, src/assets.js), with only what the angles read.
const ASSETS = { manifestSha: "e".repeat(64), targets: { plane: { id: "plane", role: "hero", phase: "base" } }, files: { plane: "assets/plane.glb" } }

// A task of main's session as store.tasks() lists it.
function merged(n, { title = `Task ${n}`, files = ["src/app.js"], state = "merged" } = {}) {
  return { id: `task-${String(n).padStart(32, "0")}`, state, title, prompt: "Do the work.", coordinator: { sessionID: "ses_main" },
    snapshot: { permission: { taskPaths: null } }, candidate: { files } }
}

test("review angles pick 3D from model files, Blender scripts and words, and render records", async (t) => {
  for (const paths of [["assets/biplane.glb"], ["assets/**/*.gltf"], ["art/hangar.blend"], ["models/prop.FBX"], ["tools/blender/build_plane.py"], ["scripts/bpy_export.py"]])
    assert.equal(angleDomain({ paths }), "3d", paths.join())
  for (const paths of [["src/app.js"], ["scripts/migrate.py"], ["docs/models.md"], []])
    assert.equal(angleDomain({ paths }), "code", paths.join())
  assert.equal(angleDomain({ text: "Build the hangar in Blender" }), "3d")
  assert.equal(angleDomain({ text: "Place runway.glb along the taxiway" }), "3d")
  assert.equal(angleDomain({ text: "Fix the login form" }), "code")
  const { workspace, store, task } = await project(t)
  const plane = await task("coder-a", { title: "Biplane", prompt: "Make the biplane.", paths: ["assets/**"] })
  assert.equal(taskDomain(plane, await renderedTasks(store)), "code", "nothing names 3D work yet")
  assert.equal(taskDomain(plane, new Map(), ["assets/plane.glb"]), "3d", "a commit's model file")
  // What workflow_blender records for a task's renders.
  const frames = await saveFrames(workspace, [encodePNG({ width: 1, height: 1, data: Buffer.from([200, 200, 200, 255]) })])
  await recordShot(workspace, frames.id, { kind: "render", source: "blender", task: { id: plane.id } })
  assert.equal(taskDomain(plane, await renderedTasks(store)), "3d", "a render record")
})

test("review angles pick game work from Godot scripts, scenes and words, and Godot export shots, with scene, physics and play angles", async (t) => {
  for (const paths of [["game/player.gd"], ["game/**/*.tscn"], ["game/theme.tres"], ["game/project.godot"]]) assert.equal(angleDomain({ paths }), "game", paths.join())
  assert.equal(angleDomain({ text: "Add a jump to the Godot platformer" }), "game")
  assert.equal(angleDomain({ text: "Fix the login form", paths: ["src/app.js"] }), "code")
  assert.equal(angleDomain({ paths: ["game/player.gd", "game/models/ship.glb"] }), "3d", "a model file asks for the 3D asset angles")
  const { workspace, store, task, review } = await project(t)
  const level = await task("coder-a", { title: "Level", prompt: "Build the first level.", paths: ["game/**"] })
  assert.equal(taskDomain(level, await renderedTasks(store)), "code", "nothing names game work yet")
  // What workflow_godot records for an export's shot.
  const frames = await saveFrames(workspace, [encodePNG({ width: 1, height: 1, data: Buffer.from([200, 200, 200, 255]) })])
  await recordShot(workspace, frames.id, { source: "godot", task: { id: level.id }, project: "game" })
  assert.equal(taskDomain(level, await renderedTasks(store)), "game", "an export shot")
  const note = await reviewerAngles(store, { reviewID: await review(level, ["game/level.gd"]), admissionID: "adm-game", settings: ON })
  assert.match(note, /^Review angles for this change \(game work\): judge it from each before your verdict, from the export shots, audit and tests/)
  assert.match(note, /- Physics: every body has a collision shape.*\(workflow_godot audit\)/)
  assert.match(note, /- Look and scale: .* in the task's export shots in your review input/)
  assert.match(await coderAngles(store, { taskID: level.id, files: ["game/level.gd"], key: "call-1", settings: ON }), /^\[Review angles\] Before submitting, check these angles, each against an export shot, the audit or the tests:\n- Runs:/)
})

test("browser game contributors check in-play readability and controls without engine-specific advice", async (t) => {
  const { store, task, review } = await project(t)
  const play = await task("coder-a", { title: "Build the browser game" })
  const files = ["src/flight.js"]
  const coder = await coderAngles(store, { taskID: play.id, files, key: "call-1", settings: ON })
  assert.match(coder, /playable preview of this commit/)
  const note = await reviewerAngles(store, { reviewID: await review(play, files), admissionID: "flight", settings: ON })
  assert.match(note, /workflow_review_view on this candidate/)
  assert.match(note, /Art direction:.*player distance/)
  assert.doesNotMatch(note, /Godot|workflow_godot/)
  assert.equal(angleDomain({ paths: ["game.js"] }), "web-game")
  assert.equal(angleDomain({ paths: ["index.html"], text: "Build a first-person sci-fi shooter" }), "web-game")
  assert.equal(angleDomain({ paths: ["test/game.js"], text: "browser game tests" }), "code")
  assert.equal(angleDomain({ paths: ["game.js", "project.godot"] }), "game")
})

test("web views receive role-specific visual checks while fixtures and code stay quiet", async (t) => {
  for (const file of ["index.html", "src/theme.css", "src/Nav.tsx", "src/page.svelte"])
    assert.equal(angleDomain({ paths: [file] }), "ui")
  for (const file of ["test/fixtures/page.html", "src/view.test.tsx", "api/users.ts"])
    assert.equal(angleDomain({ paths: [file] }), "code")
  assert.equal(angleDomain({ paths: ["index.html", "car.glb"] }), "3d")
  assert.equal(angleDomain({ paths: ["index.html"], rendered: "game" }), "game")
  const { store, task, review } = await project(t)
  const view = await task("coder-a", { title: "Editor" })
  const files = ["src/Editor.vue"]
  const ask = (key) => coderAngles(store, { taskID: view.id, files, key, settings: ON })
  assert.match(await ask("first"), /phone and desktop widths via workflow_task_test preview on the commit/)
  assert.equal(await ask("next"), undefined)
  const note = await reviewerAngles(store, { reviewID: await review(view, files), admissionID: "ui-review", settings: ON })
  assert.match(note, /UI work.*candidate views/)
  assert.match(note, /workflow_review_view on the exact candidate/)
  assert.match(note, /visible result, focus and recovery/)
})

test("a UI checkpoint cannot silently cover a model in the same merge batch", async (t) => {
  const { store, workspace } = await project(t)
  await setUserGoal(workspace, "Ship the interactive model viewer")
  const tasks = [merged(1, { title: "Viewer", files: ["viewer.css"] }), merged(2, { title: "Train", files: ["train.glb"] })]
  const ask = (key, criterion) => mainAngles(store, { sessionID: "ses_main", key, settings: { ...ON, minutes: 0 }, tasks: async () => tasks, criterion })
  const ui = await ask("first")
  assert.match(ui, /UI work merged: "Viewer"\./)
  assert.match(ui, /workflow_app_view on the merged app/)
  assert.doesNotMatch(ui, /Train/)
  assert.match(await ask("next"), /3D work merged: "Train"/)
  assert.equal(await ask("last"), undefined)
  assert.match(await ask("goal", { key: "C1:1", id: "C1", text: "Responsive layout keeps controls reachable" }), /Direction: compare the focal point/)
})

test("a 3D task's first review lists the angles once; code gets a focused check, later reviews and off add none; strict asks every review to answer each", async (t) => {
  const { store, task, review } = await project(t)
  const plane = await task("coder-a", { title: "Biplane", prompt: "Model the biplane in Blender.", paths: ["assets/**"] })
  const login = await task("coder-b", { title: "Login", prompt: "Add the login form." })
  const first = await review(plane, ["assets/plane.glb"])
  const note = await reviewerAngles(store, { reviewID: first, admissionID: "admission-1", settings: ON })
  assert.match(note, /^Review angles for this change \(3D work\): judge it from each before your verdict/)
  assert.equal(note.match(/Review angles/g).length, 1)
  assert.match(note, /\n- Silhouette: [^\n]+\n- Scale: [^\n]+\n- Parts: [^\n]+\n- Detail: [^\n]+, judged from close Blender renders of the exported model \(material close-up, wireframe\)\n- In-engine: placement, scale against the scene, lighting and motion in a workflow_review_view scene-only shot of the candidate, with the HUD hidden and the subject framed\n- Budget: [^\n]+\n- Placement: [^\n]+\n- Physics and relevance: the subject is in view; contact, clearance, intersections, obstacles in paths, scale$/)
  // Snapshotted with its admission, as every admission note: a retry is byte-identical.
  assert.equal(await reviewerAngles(store, { reviewID: first, admissionID: "admission-1", settings: { ...ON, mode: "off" } }), note)
  assert.equal(await reviewerAngles(store, { reviewID: await review(plane, ["assets/plane.glb"]), admissionID: "admission-2", settings: ON }), undefined, "once per task")
  const code = await reviewerAngles(store, { reviewID: await review(login, ["src/login.js"]), admissionID: "admission-3", settings: ON })
  assert.match(code, /concrete trigger/)
  assert.doesNotMatch(code, /renders|caller/)
  assert.equal(await reviewerAngles(store, { reviewID: await review(login, ["src/login.js"]), admissionID: "retry", settings: ON }), undefined)
  const service = await task("coder-d", {})
  assert.equal(await reviewerAngles(store, { reviewID: await review(service, ["README.md"]), admissionID: "docs", settings: ON }), undefined)
  const wider = await reviewerAngles(store, { reviewID: await review(service, ["api.js", "store.js"]), admissionID: "more", settings: ON })
  assert.match(wider, /caller.*cancellation/)
  const hangar = await task("coder-c", { title: "Hangar", paths: ["assets/hangar.glb"] })
  assert.equal(await reviewerAngles(store, { reviewID: await review(hangar, ["assets/hangar.glb"]), admissionID: "admission-4", settings: { ...ON, mode: "off" } }), undefined, "off")
  const strict = { ...ON, mode: "strict" }
  assert.match(await reviewerAngles(store, { reviewID: await review(plane, ["assets/plane.glb"]), admissionID: "admission-5", settings: strict }),
    /^Review angles for this change \(3D work\): answer each angle explicitly in your findings, one line per angle: pass, fail or needs evidence, with what it rests on \(screens: <id> of a render or screenshot, an IMG id, a test, or file:line\)\./)
  assert.match(await reviewerAngles(store, { reviewID: await review(login, ["src/login.js"]), admissionID: "admission-6", settings: strict }),
    /^Review angles for this change: answer each angle explicitly[^\n]*\n- Acceptance: [^\n]+\n- Edge cases: [^\n]+\n- Contracts: [^\n]+\n- State: [^\n]+\n- Permissions: [^\n]+\n- Tests: [^\n]+\n- UX: [^\n]+\n- Performance: [^\n]+$/)
})

test("a 3D coder hears the angles once, with the commit before it submits; a code commit and off hear nothing", async (t) => {
  const { store, task } = await project(t)
  const plane = await task("coder-a", { title: "Biplane", prompt: "Make the biplane.", paths: ["assets/**"] })
  assert.equal(await coderAngles(store, { taskID: plane.id, files: ["assets/notes.txt"], key: "call_1", settings: ON }), undefined, "nothing 3D committed yet")
  const note = await coderAngles(store, { taskID: plane.id, files: ["assets/plane.glb"], key: "call_2", settings: ON })
  assert.match(note, /^\[Review angles\] Before submitting, check these angles, each against a render or the app itself:\n- Silhouette: /)
  assert.match(note, /\n- In-engine: placement, scale against the scene, lighting and motion in the app \(loader, scale, orientation, spin axes\), with the HUD hidden and the subject framed\n/)
  assert.match(note, /\nA reminder, not a gate: submit when they hold\.$/)
  assert.equal(await coderAngles(store, { taskID: plane.id, files: ["assets/plane.glb"], key: "call_2", settings: ON }), note, "the same call again")
  assert.equal(await coderAngles(store, { taskID: plane.id, files: ["assets/plane.glb"], key: "call_3", settings: ON }), undefined, "once per task")
  const hangar = await task("coder-b", { paths: ["assets/hangar.blend"] })
  assert.equal(await coderAngles(store, { taskID: hangar.id, files: ["assets/hangar.blend"], key: "call_4", settings: { ...ON, mode: "off" } }), undefined, "off")
})

test("main's step back comes after N merged tasks, at most once per cooldown, and a restart keeps both", async (t) => {
  const { workspace, store } = await project(t)
  await setUserGoal(workspace, "Ship the project")
  const settings = angleSettings({ team: { reviewCadence: { tasks: 3, minutes: 30 } } })
  const tasks = [merged(1), merged(2)]
  const start = Date.now()
  const ask = (handle, key, now) => mainAngles(handle, { sessionID: "ses_main", key, settings, tasks: async () => tasks, now })
  assert.equal(await ask(store, "msg_1", start), undefined, "two merged tasks are no step back yet")
  tasks.push(merged(3))
  const step = await ask(store, "msg_2", start)
  assert.match(step, /^\[Review angles\] Step back: 3 tasks merged since the last look\. Does the whole work hold together from these angles\? Start a follow-up task for what does not\.\n- Acceptance: /)
  assert.equal(await ask(store, "msg_2", start), step, "the same wake asked again")
  tasks.push(merged(4), merged(5), merged(6))
  assert.equal(await ask(store, "msg_3", start + 29 * 60000), undefined, "nothing more within the cooldown")
  // What was said lives in the team store: a restarted NurelCode opens it afresh.
  const restarted = await teamStore(workspace)
  assert.equal(await ask(restarted, "msg_4", start + 29 * 60000), undefined, "a restart keeps the cooldown")
  assert.match(await ask(restarted, "msg_5", start + 31 * 60000), /Step back: 3 tasks merged since the last look/, "counted from the last step back")
  assert.equal(await ask(restarted, "msg_6", start + 62 * 60000), undefined, "no merges since, no step back")
  assert.equal(await mainAngles(restarted, { sessionID: "ses_main", key: "msg_7", settings: { ...settings, mode: "off" }, tasks: async () => [...tasks, merged(7), merged(8), merged(9)], now: start + 99 * 60000 }), undefined, "off")
})

test("main hears of merged 3D work and a visual criterion once each, and a checklist still in its context is named, not repeated", async (t) => {
  const { workspace, store } = await project(t)
  await setUserGoal(workspace, "Ship the biplane scene")
  const tasks = [merged(1, { title: "Biplane", files: ["assets/plane.glb"] })]
  const start = Date.now()
  const ask = (key, now, options = {}) => mainAngles(store, { sessionID: "ses_main", key, settings: ON, tasks: async () => tasks, now, ...options })
  const accepted = await ask("msg_1", start)
  assert.match(accepted, /^\[Review angles\] 3D work merged: "Biplane"\. Look at it from these angles, in the running app as well as in its renders; start a follow-up task for anything missing\.\n- Silhouette: /)
  assert.match(accepted, /\n- In-engine: placement, scale against the scene, lighting and motion in a workflow_app_view scene-only shot of the running app, with the HUD hidden and the subject framed\n/)
  assert.equal(await ask("msg_2", start + 31 * 60000), undefined, "a merged task is the subject of one note")
  const hangar = merged(2, { title: "Hangar", files: ["assets/hangar.glb"], state: "ready" })
  assert.equal(await ask("call_1", start + 31 * 60000, { accept: hangar, inContext: async (domain) => domain === "3d" }),
    "[Review angles] 3D work merging: \"Hangar\". Look at it from the review angles listed earlier, in the running app as well as in its renders; start a follow-up task for anything missing.")
  const criterion = { key: "C2:1", id: "C2", text: "The biplane model shows its cowl, guns and windscreen" }
  assert.match(await ask("call_2", start + 62 * 60000, { criterion }),
    /^\[Review angles\] Before counting C2 met \("The biplane model shows its cowl, guns and windscreen"\), look at it from these angles; record failing evidence or start a task for any that does not hold\.\n- Silhouette: /)
  assert.equal(await ask("call_3", start + 93 * 60000, { criterion }), undefined, "a criterion revision is the subject of one note")
  assert.equal(await ask("call_4", start + 124 * 60000, { criterion: { key: "C3:1", id: "C3", text: "The API answers errors as JSON" } }), undefined, "not about visuals")
})

test("main's checklist is in its context until a compaction summarizes it", () => {
  const note = `[Review angles] Step back: 3 tasks merged since the last look.\n${marker("3d")}`
  const user = (text) => ({ info: { id: randomUUID(), role: "user" }, parts: [{ type: "text", text }] })
  const tool = (output) => ({ info: { id: randomUUID(), role: "assistant" }, parts: [{ type: "tool", tool: "workflow_task_integrate", state: { status: "completed", output } }] })
  const compaction = { info: { id: randomUUID(), role: "user" }, parts: [{ type: "compaction", auto: true }] }
  assert.equal(contextHolds([user("Build the hangar"), tool(`{"queued":true}\n\n${note}`), user("[Team] Urgent mail")], marker("3d")), true)
  assert.equal(contextHolds([user(note), compaction, user("[Team] Urgent mail")], marker("3d")), false, "summarized away")
  assert.equal(contextHolds([compaction, user(note)], marker("3d")), true, "given again after the compaction")
  assert.equal(contextHolds([user("Build the hangar")], marker("3d")), undefined, "older messages decide")
  assert.equal(contextHolds([user(note)], marker("code")), undefined, "another checklist")
})

test("main's note rides a team wake as a synthetic part, never the user's own words, and is no go-ahead for /pause", async (t) => {
  const { workspace, store } = await project(t)
  await setUserGoal(workspace, "Model the hangar")
  const plan = [{ content: "Model the hangar", status: "completed", priority: "high" }, { content: "Place the props", status: "pending", priority: "high" }]
  const client = { session: { async messages() { return { data: [] } }, async todo() { return { data: plan } } }, tui: { async showToast() {} } }
  const options = { store, client, directory: workspace, tasks: async () => [merged(1, { title: "Hangar", files: ["assets/hangar.glb"] })] }
  const own = { message: { id: "msg_user", role: "user" }, parts: [{ type: "text", text: "How is the hangar going?" }] }
  assert.equal(await wakeAngles(options, { sessionID: "ses_main", agent: "nurel", messageID: "msg_user" }, own), undefined)
  // The team plugin sends its wake as synthetic text (src/team-plugin.js).
  const wake = { message: { id: "msg_wake", role: "user" }, parts: [{ type: "text", text: "[Team] Urgent mail from coder-a. Read it with workflow_inbox and act on it.", synthetic: true }] }
  const part = await wakeAngles(options, { sessionID: "ses_main", agent: "nurel", messageID: "msg_wake" }, wake)
  assert.deepEqual([part.type, part.synthetic, part.messageID], ["text", true, "msg_wake"])
  assert.match(part.text, /^\[Review angles\] 3D work merged: "Hangar"/)
  const hooks = await pausePlugin({ directory: workspace, client }, { workspace, coordinator: "nurel" })
  const message = (id, parts) => hooks["chat.message"]({ agent: "nurel", sessionID: "ses_main", messageID: id }, { message: { id, role: "user" }, parts })
  const tool = (name, args = {}) => hooks["tool.execute.before"]({ tool: name, sessionID: "ses_main", callID: `call_${randomUUID()}` }, { args })
  await message("msg_pause", [{ type: "text", text: "/pause place the props" }])
  await assert.rejects(tool("todowrite", { todos: plan.map((todo) => ({ ...todo, status: "in_progress" })) }), /Paused before "Place the props"/)
  await message("msg_note", [part])
  await assert.rejects(tool("edit", { filePath: "src/scene.js" }), /Paused before "Place the props"/, "the note did not release the pause")
})


test("context lookup follows native pages without reading a cursor after finding its answer", async () => {
  const calls = []
  const rows = [{ info: { role: "user" }, parts: [{ type: "text", text: marker("3d") }] }]
  const client = { session: { async messages(request) {
    calls.push(request)
    if (calls.length === 1) return { data: [], response: { headers: new Headers({ "x-next-cursor": "older-page" }) } }
    return { data: rows, response: { get headers() { assert.fail("A decisive page must not inspect the next cursor") } } }
  } } }
  assert.equal(await inSessionContext(client, { sessionID: "ses_main", directory: "/owned-workspace", marker: marker("3d") }), true)
  assert.deepEqual(calls.map((request) => ({ path: request.path, query: request.query })), [
    { path: { id: "ses_main" }, query: { directory: "/owned-workspace", limit: 50 } },
    { path: { id: "ses_main" }, query: { directory: "/owned-workspace", limit: 50, before: "older-page" } },
  ])
  assert.equal(calls[0].signal, calls[1].signal, "one deadline bounds the whole context scan")
})

test("a newer compaction stops context lookup before an older checklist can suppress a reminder", async () => {
  const calls = []
  const state = { cursorReads: 0 }
  const client = { session: { async messages(request) {
    calls.push(request)
    return { data: [{ info: { role: "user" }, parts: [{ type: "compaction", auto: true }] }],
      response: { get headers() { state.cursorReads++; return new Headers({ "x-next-cursor": "older-page" }) } } }
  } } }
  assert.equal(await inSessionContext(client, { sessionID: "ses_main", directory: "/owned-workspace", marker: marker("3d") }), false)
  assert.equal(calls.length, 1)
  assert.equal(state.cursorReads, 0, "a compaction already decided the context boundary")
})

test("work on frozen 3D assets is judged at its intended view: readability and economy, its frozen target and ceiling, and where each model came from", async (t) => {
  const { store, task, review } = await project(t)
  const plane = await task("coder-a", { title: "Biplane", prompt: "Model the biplane in Blender.", paths: ["assets/**"], assets: ASSETS })
  const note = await reviewerAngles(store, { reviewID: await review(plane, ["assets/plane.glb"]), admissionID: "admission-assets", settings: ON })
  assert.match(note, /\n- Parts: [^\n]+\n- Readability and economy at the intended view: judged from the distance render, [^\n]+never ask for detail past the frozen phase\n- In-engine: [^\n]+\n- Budget: triangles, primitives and decoded texture against each asset's frozen target, under the ceiling the merge gate fails \(the \[3D assets\] table in your review input\)\n- Base: where each model came from \(found, adapted or built\)[^\n]+\n- Placement: /)
  assert.doesNotMatch(note, /- Detail: |web budget/)
  const coder = await coderAngles(store, { taskID: plane.id, files: ["assets/plane.glb"], key: "call-assets", settings: ON })
  assert.match(coder, /\n- Budget: [^\n]+\(nb\.report\(\)\)\n- Base: /)
  // The checklist main looks for in its context is the same line either way.
  assert.equal(marker("3d"), "- Silhouette: reads right from the front, side, top and three-quarter views")
})

test("Stage 3: mainAngles, wakeAngles, and toolAngles are suppressed outside an active explicit owner goal (including provisional goals) and resume once confirmed", async (t) => {
  const { workspace, store, task } = await project(t)
  const plane = await task("coder-a", { title: "Biplane", prompt: "Model the biplane in Blender.", paths: ["assets/**"] })
  const mergedTasks = [merged(1, { title: "Biplane", files: ["assets/plane.glb"] }), merged(2), merged(3)]
  const client = { session: { async messages() { return { data: [] } } } }
  const wake = { message: { id: "msg_wake_nog", role: "user" }, parts: [{ type: "text", text: "[Team] Task merged.", synthetic: true }] }
  const integrateCall = { tool: "workflow_task_integrate", sessionID: "ses_main", callID: "call_int_nog", args: { task_id: plane.id } }

  // 1. No goal at all: mainAngles, wakeAngles, and toolAngles all return undefined.
  assert.equal(await mainAngles(store, { sessionID: "ses_main", key: "k_nog_1", settings: ON, tasks: async () => mergedTasks }), undefined)
  assert.equal(await wakeAngles({ store, client, directory: workspace, tasks: async () => mergedTasks }, { sessionID: "ses_main", agent: "nurel", messageID: "msg_wake_nog" }, wake), undefined)
  assert.equal(await toolAngles({ store, client, directory: workspace }, integrateCall, { output: "{\"queued\":true}" }), undefined)

  // 2. Unconfirmed provisional goal: STILL suppressed (including criterion passing evidence via toolAngles!).
  await proposeGoalChange(workspace, { action: "goal", payload: { statement: "Build a biplane scene", criteria: ["The biplane model shows its cowl and wings"] }, reason: "plan", by: "main" })
  const provCriterion = { key: "C1:1", id: "C1", text: "The biplane model shows its cowl and wings" }
  assert.equal(await mainAngles(store, { sessionID: "ses_main", key: "k_prov_1", settings: ON, tasks: async () => mergedTasks, criterion: provCriterion }), undefined)
  assert.equal(await wakeAngles({ store, client, directory: workspace, tasks: async () => mergedTasks }, { sessionID: "ses_main", agent: "nurel", messageID: "msg_wake_prov" }, wake), undefined)
  assert.equal(await toolAngles({ store, client, directory: workspace }, { ...integrateCall, callID: "call_int_prov" }, { output: "{\"queued\":true}" }), undefined)
  assert.equal(await toolAngles({ store, client, directory: workspace },
    { tool: "workflow_goal_record", sessionID: "ses_main", callID: "call_crit_prov", args: { type: "evidence" } },
    { output: JSON.stringify({ criterion: "C1", rev: 1, outcome: "pass" }) }), undefined)

  // 3. Once the owner confirms that goal: wakeAngles and toolAngles emit [Review angles] normally.
  await confirmGoal(workspace, { by: "user", shown: shownGoal(await loadGoal(workspace)) })
  const wakePart = await wakeAngles({ store, client, directory: workspace, tasks: async () => mergedTasks }, { sessionID: "ses_main", agent: "nurel", messageID: "msg_wake_conf" }, wake)
  assert.match(wakePart?.text ?? "", /^\[Review angles\] Step back: 3 tasks merged since the last look/)
  const toolNote = await toolAngles({ store, client, directory: workspace },
    { tool: "workflow_goal_record", sessionID: "ses_main", callID: "call_crit_conf", args: { type: "evidence" } },
    { output: JSON.stringify({ criterion: "C1", rev: 1, outcome: "pass" }) })
  assert.equal(toolNote, undefined, "same session still respects cooldown")
  // Respecting cooldown from the wake just emitted, test toolAngles on fresh sessions with no prior cooldown.
  const toolNoteFresh = await toolAngles({ store, client, directory: workspace },
    { tool: "workflow_goal_record", sessionID: "ses_other", callID: "call_crit_conf_2", args: { type: "evidence" } },
    { output: JSON.stringify({ criterion: "C1", rev: 1, outcome: "pass" }) })
  assert.match(toolNoteFresh ?? "", /^\[Review angles\] Before counting C1 met/)
  const integrateNoteFresh = await toolAngles({ store, client, directory: workspace },
    { ...integrateCall, sessionID: "ses_integrate", callID: "call_int_conf" }, { output: "{\"queued\":true}" })
  assert.match(integrateNoteFresh ?? "", /^\[Review angles\] 3D work merging: "Biplane"/)
})
