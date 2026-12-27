import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { prepareMovedLaunch, projectMove, requireSessionHere, takeMoveNote } from "../src/team-relocation.js"
import { teamStore } from "../src/team-store.js"
import { notesView } from "../src/ui/launch-notes-model.js"
import { removeLast } from "./fixtures/remove-last.js"

const execute = promisify(execFile)

async function movedProject(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-move-notice-")))
  removeLast(t, root)
  const from = path.join(root, "project")
  const to = path.join(root, "moved")
  await mkdir(from)
  await teamStore(from)
  await rename(from, to)
  return { root, from, to, store: await teamStore(to) }
}

test("a move leaves one Project launch note across concurrent launches and records its actual old folder", async (t) => {
  const setup = await movedProject(t)
  const before = await projectMove(setup.store)
  assert.equal(before.from, setup.from)
  assert.equal(before.to, setup.to)
  assert.equal(before.notified, false)
  const notes = (await Promise.all([takeMoveNote(setup.store), takeMoveNote(await teamStore(setup.to))])).flat()
  assert.equal(notes.length, 1)
  assert.equal(notes[0].group, "project")
  assert.ok(notes[0].text.includes(setup.from))
  assert.match(notes[0].fix, /Start a new main session.*workflow_task_cancel.*continue_from/)
  assert.ok(notesView(notes, { columns: 80, rows: 24 }).lines.some((line) => line.text === "Project"))
  assert.deepEqual(await takeMoveNote(await teamStore(setup.to)), [])
  const next = path.join(setup.root, "moved-again")
  await rename(setup.to, next)
  const second = await teamStore(next)
  const provenance = await projectMove(second)
  assert.equal(provenance.from, setup.to)
  assert.equal(provenance.to, next)
  assert.notEqual(provenance.id, before.id)
  assert.equal((await takeMoveNote(second)).length, 1)
})

test("moved sessions name the precise recovery for coordinator, coder and review before any dispatch", async (t) => {
  const setup = await movedProject(t)
  const session = { id: "ses_old", directory: setup.from }
  await assert.rejects(requireSessionHere(setup.store, session.id, setup.to, { session }), (error) => error.code === "NUREL_SESSION_MOVED"
    && error.message.includes(setup.from) && error.message.includes("Start a new main session"))
  await assert.rejects(requireSessionHere(setup.store, session.id, setup.to, { session, taskID: "task-old" }), /workflow_task_cancel.*continue_from: "task-old"/)
  await assert.rejects(requireSessionHere(setup.store, session.id, setup.to, { session, taskID: "task-old", reviewID: "review-old", reviewer: "code-review" }), /workflow_task_review task_id: "task-old" reviewer: "code-review"/)
  await requireSessionHere(setup.store, "ses_new", setup.to, { session: { id: "ses_new", directory: setup.to } })
  await requireSessionHere(setup.store, "ses_elsewhere", setup.to, { session: { id: "ses_elsewhere", directory: `${setup.from}-other` } })
  await assert.rejects(requireSessionHere(setup.store, "ses_child", setup.to, { session: { id: "ses_child", directory: path.join(setup.from, ".nurel/worktrees/task-old") }, taskID: "task-old" }), /workflow_task_cancel.*continue_from/)
  assert.equal((await projectMove(setup.store)).notified, false, "a failed launch does not consume its notice")
})

test("launch preflight reads real stored session directories and refuses old explicit, continued and forwarded coordinator sessions", async (t) => {
  const setup = await movedProject(t)
  const data = path.join(setup.root, "data")
  const database = path.join(data, "nurelcode/runtime/opencode.db")
  await mkdir(path.dirname(database), { recursive: true })
  await execute(process.execPath, ["--experimental-sqlite", "-e", `
    const { DatabaseSync } = require("node:sqlite")
    const database = new DatabaseSync(process.argv[1])
    database.exec("CREATE TABLE session (id text PRIMARY KEY, title text, directory text, parent_id text, time_updated integer, time_archived integer)")
    database.prepare("INSERT INTO session VALUES (?, ?, ?, NULL, ?, NULL)").run("ses_old", "Owned old main", process.argv[2], Date.now())
    database.close()
  `, database, setup.from])
  const env = { HOME: setup.root, XDG_DATA_HOME: data }
  const bytes = await readFile(database)
  for (const options of [{ sessionID: "ses_old" }, { resume: true }, { forwarded: ["run", "--session", "ses_old"] }, { forwarded: ["--session=ses_old"] }, { forwarded: ["--continue"] }])
    await assert.rejects(prepareMovedLaunch(setup.to, { ...options, env }), (error) => error.message.includes(setup.from) && error.message.includes("Start a new main session"))
  await setup.store.registerCoordinator({ sessionID: "ses_old", directory: setup.to })
  for (const options of [{ sessionID: "ses_old" }, { resume: true }, { forwarded: ["--continue"] }]) {
    const ready = await prepareMovedLaunch(setup.to, { ...options, env })
    assert.equal(ready.relocate, true)
    assert.equal(ready.sessionID, "ses_old")
  }
  await mkdir(setup.from)
  await assert.rejects(prepareMovedLaunch(setup.to, { sessionID: "ses_old", env }), /Start a new main session/)
  assert.deepEqual(await readFile(database), bytes, "session preflight never edits the runtime database")
  assert.equal((await projectMove(setup.store)).notified, false)
  assert.ok((await prepareMovedLaunch(setup.to, { env })).store, "a fresh main remains available")
})

test("a malformed move notice is retained and refuses session reuse with its repair path", async (t) => {
  const setup = await movedProject(t)
  await setup.store.records("project-moves").write("current.json", { version: 1, from: setup.from, to: "/wrong" })
  const file = path.join(setup.store.directory, "project-moves/current.json")
  const bytes = await readFile(file)
  await assert.rejects(takeMoveNote(setup.store), /project-moves\/current.json.*repair/)
  assert.deepEqual(await readFile(file), bytes)
})

test("an unproven copied store still allows main to launch through the existing team-off fallback", async (t) => {
  const setup = await movedProject(t)
  const copy = path.join(setup.root, "copied")
  await cp(setup.to, copy, { recursive: true })
  const bytes = await readFile(path.join(copy, ".nurel/team/manifest.json"))
  const fallback = await prepareMovedLaunch(copy)
  assert.equal(fallback.store, undefined)
  assert.equal(fallback.notes[0].group, "project")
  assert.match(fallback.notes[0].fix, /Main can still start without team/)
  assert.deepEqual(await readFile(path.join(copy, ".nurel/team/manifest.json")), bytes)
})

test("an unmoved launch never opens the real store before the loading screen", async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-unmoved-probe-")))
  removeLast(t, root)
  const workspace = path.join(root, "project")
  await mkdir(workspace)
  await teamStore(workspace)
  const source = new URL("../src/team-store.js", import.meta.url)
  const bytes = await readFile(source)
  const output = await execute(process.execPath, ["--import", new URL("./fixtures/store-open-probe.js", import.meta.url).href, "--input-type=module", "-e", `
    import { readFile } from "node:fs/promises"
    import { prepareMovedLaunch } from ${JSON.stringify(new URL("../src/team-relocation.js", import.meta.url).href)}
    const count = async () => (await readFile(process.env.NURELCODE_TEST_STORE_OPEN_LOG, "utf8").catch(error => { if (error.code === "ENOENT") return ""; throw error })).trim().split("\\n").filter(Boolean).length
    const prepared = await prepareMovedLaunch(process.argv[1])
    const beforeScreen = await count()
    const { teamStore } = await import(${JSON.stringify(source.href)})
    await teamStore(process.argv[1])
    console.log(JSON.stringify({ prepared: prepared ?? null, beforeScreen, positiveControl: await count() }))
  `, workspace], { env: { ...process.env, NURELCODE_TEST_STORE_OPEN_LOG: path.join(root, "opens.log") } })
  assert.deepEqual(JSON.parse(output.stdout), { prepared: null, beforeScreen: 0, positiveControl: 1 })
  assert.deepEqual(await readFile(source), bytes)
})

test("move-check I/O and metadata errors become a Project note while main remains available", async (t) => {
  const setup = await movedProject(t)
  const file = path.join(setup.store.directory, "project-moves/current.json")
  await writeFile(file, "{broken move metadata")
  const bytes = await readFile(file)
  const fallback = await prepareMovedLaunch(setup.to)
  assert.equal(fallback.store, undefined)
  assert.equal(fallback.notes.length, 1)
  assert.equal(fallback.notes[0].group, "project")
  assert.match(fallback.notes[0].text, /Team move checks could not finish/)
  assert.match(fallback.notes[0].fix, /Main can still start without team/)
  assert.deepEqual(await readFile(file), bytes)
  await rm(file)
  await mkdir(file)
  const io = await prepareMovedLaunch(setup.to)
  assert.equal(io.store, undefined)
  assert.match(io.notes[0].text, /bounded move metadata/)
})

test("the launch passes verified move provenance to both the ordinary and attached UI configurations", async (t) => {
  const { prepareTui, attachTui } = await import("../src/tui-config.js")
  const { teamRegistry } = await import("./fixtures/team-registry.js")
  const setup = await movedProject(t)
  const prepared = await prepareMovedLaunch(setup.to)
  const ui = await prepareTui(teamRegistry(), { HOME: setup.root }, true, undefined, [], { move: prepared.move, folder: setup.root })
  t.after(ui.cleanup)
  assert.deepEqual(JSON.parse(await readFile(ui.tuiConfig, "utf8")).plugin[0][1].move, prepared.move)
  const attached = await attachTui(ui.tuiConfig, undefined, { HOME: setup.root }, { plugin: { open: "ses_current" }, folder: setup.root })
  t.after(attached.cleanup)
  const options = JSON.parse(await readFile(attached.tuiConfig, "utf8")).plugin[0][1]
  assert.deepEqual(options.move, prepared.move)
  assert.equal(options.open, "ses_current")
})
