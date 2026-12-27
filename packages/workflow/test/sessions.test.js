import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, utimes, writeFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { compactStore, missingColumns, runtimeDatabase, runtimeFolders, runtimeMigrations, storedMigrations, storedSession, storedTree } from "../src/engine/index.js"
import { hostFiles } from "../src/host.js"
import { openedBy, processStarted } from "../src/processes.js"
import { seedRuntimePlugins } from "../src/runtime-sandbox.js"
import { applyPrune, compactSessions, endedTaskSessions, planPrune, sessionSizes, sessionsCommand, tidyHealth, tidyNotice, tidySessions } from "../src/sessions.js"
import { removeSidecars, sweepSidecars } from "../src/session-sidecars.js"
import { createIntegrationWorker, enqueueIntegration } from "../src/team-integration-queue.js"
import { rebaseTask } from "./fixtures/rebase-task.js"

const DAY = 24 * 3600000
const hash = (id) => createHash("sha256").update(id).digest("hex")

// A home of its own for a session database and the projects its sessions work in. It is in the system's
// temporary folder, which --temp takes: each test names the folders it counts as temporary.
async function home(t) {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-sessions-")))
  t.after(() => rm(base, { recursive: true, force: true }))
  return { base, env: { PATH: process.env.PATH, HOME: base } }
}

// The runtime's session database as NurelCode reads it, seeded: each session [id, directory, updated, parentID, bytes].
function seed(env, sessions) {
  const file = runtimeDatabase(env).own
  return mkdir(path.dirname(file), { recursive: true }).then(() => {
    const database = new DatabaseSync(file)
    database.exec(`CREATE TABLE session (id text PRIMARY KEY, project_id text NOT NULL, parent_id text, directory text NOT NULL, title text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, time_archived integer);
      CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, data text NOT NULL);
      CREATE TABLE part (id text PRIMARY KEY, session_id text NOT NULL, data text NOT NULL);
      CREATE TABLE event (id text PRIMARY KEY, aggregate_id text NOT NULL, data text NOT NULL);
      CREATE TABLE migration (id text PRIMARY KEY, time_completed integer NOT NULL)`)
    for (const [id, directory, updated, parent, bytes = 100] of sessions) {
      database.prepare("INSERT INTO session VALUES (?, 'p', ?, ?, ?, 0, ?, NULL)").run(id, parent ?? null, directory, `Title ${id}`, updated)
      database.prepare("INSERT INTO message VALUES (?, ?, ?)").run(`msg_${id}`, id, "m".repeat(bytes / 4))
      database.prepare("INSERT INTO part VALUES (?, ?, ?)").run(`prt_${id}`, id, "p".repeat(bytes / 4))
      database.prepare("INSERT INTO event VALUES (?, ?, ?)").run(`evt_${id}`, id, "e".repeat(bytes / 2))
    }
    database.close()
    return file
  })
}

const output = () => {
  const lines = []
  return { write: (text) => void lines.push(text), text: () => lines.join("") }
}

test("a dry run of --dead lists what would go by rule and project folder, keeps recent and hosted sessions, and deletes nothing", async (t) => {
  const { base, env } = await home(t)
  const now = Date.now()
  const live = path.join(base, "code", "live")
  const hosted = path.join(base, "code", "hosted")
  const gone = path.join(base, "code", "gone")
  await Promise.all([live, hosted].map((folder) => mkdir(folder, { recursive: true })))
  const scratch = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-sessions-scratch-")))
  t.after(() => rm(scratch, { recursive: true, force: true }))
  const file = await seed(env, [
    // A project that exists keeps its sessions, its agents' in a retired checkout too.
    ["ses_live", live, now - 30 * DAY], ["ses_live_coder", path.join(live, ".nurel", "worktrees", "task-0"), now - 30 * DAY, "ses_live"],
    // A project gone: the main session goes with its agent's, as one deletion.
    ["ses_gone", gone, now - 40 * DAY, undefined, 4000], ["ses_gone_agent", gone, now - 40 * DAY, "ses_gone", 8000],
    // Updated in the last day: kept, unless named.
    ["ses_gone_recent", gone, now - 3600000], ["ses_gone_named", gone, now - 3600000],
    ["ses_scratch", scratch, now - 2 * DAY],
    // A running host's project: never.
    ["ses_hosted", hosted, now - 50 * DAY], ["ses_hosted_old", path.join(hosted, "sub"), now - 50 * DAY],
  ])
  const record = hostFiles(hosted, env).record
  await mkdir(path.dirname(record), { recursive: true })
  await writeFile(record, JSON.stringify({ v: 1, workspace: hosted, pid: process.pid, started: await processStarted(process.pid), url: "http://127.0.0.1:1" }))
  const plan = await planPrune(env, { gone: true, temp: true, team: true, named: ["ses_gone_named", "ses_nowhere"], now, temporary: [scratch] })
  assert.deepEqual(plan.units.map((unit) => [unit.id, unit.sessions, unit.reasons]).sort(), [
    ["ses_gone", 2, ["project folder gone"]], ["ses_gone_named", 1, ["project folder gone", "named"]], ["ses_scratch", 1, ["temporary folder"]]])
  assert.equal(plan.units.find((unit) => unit.id === "ses_gone").bytes, 12000)
  assert.deepEqual(plan.kept.map((item) => [item.id, item.hold]), [["ses_gone_recent", "updated in the last day"], ["ses_hosted_old", `a running host serves ${hosted}`]])
  assert.deepEqual(plan.unknown, ["ses_nowhere"])
  // --older-than takes what has not been updated, and never what a running host serves.
  const older = await planPrune(env, { olderThan: 20, now, temporary: [scratch] })
  assert.deepEqual(older.units.map((unit) => unit.id).sort(), ["ses_gone", "ses_live"])
  assert.match(older.kept.map((item) => item.hold).join(), /a running host serves/)

  const shown = output()
  await sessionsCommand(["prune", "--dead"], { env, temporary: [scratch], write: shown.write })
  const text = shown.text()
  assert.match(text, /Would delete 3 sessions \(2 deletions, child sessions going with theirs\), about 12 kB of session data:/)
  assert.match(text, /^ +2 {2}project folder gone \(12 kB\)$/m)
  assert.match(text, /^ +1 {2}temporary folder \(100 B\)$/m)
  assert.match(text, new RegExp(`2 sessions\\s+${gone.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(gone\\)`))
  assert.match(text, /Kept though they match: 2 sessions \(updated in the last day\); 1 session \(a running host serves .*hosted\)/)
  assert.match(text, /Nothing was deleted\. Run the same command with --apply/)
  const database = new DatabaseSync(file, { readOnly: true })
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM session").get().n, 9, "a dry run deletes nothing")
  database.close()
  await assert.rejects(sessionsCommand(["prune"], { env, write: () => {} }), /Name what to prune: --dead/)
})

test("a project on a volume that is not mounted is never taken for gone, by a prune or a launch's tidying, and the plan says so", async (t) => {
  const { base, env } = await home(t)
  const now = Date.now()
  // Where volumes are mounted, as /Volumes is: one volume unplugged, one whose folder is there but is no mount.
  const mounts = path.join(base, "mnt")
  await mkdir(path.join(mounts, "stale"), { recursive: true })
  const file = await seed(env, [["ses_usb", path.join(mounts, "usb", "app"), now - 30 * DAY], ["ses_stale", path.join(mounts, "stale", "app"), now - 30 * DAY],
    ["ses_gone", path.join(base, "code", "gone"), now - 30 * DAY]])
  const plan = await planPrune(env, { gone: true, temporary: [], mounts: [mounts] })
  assert.deepEqual(plan.units.map((unit) => unit.id), ["ses_gone"])
  assert.deepEqual(plan.kept.map((item) => [item.id, item.hold]), [["ses_usb", `volume not mounted: ${path.join(mounts, "usb")}`], ["ses_stale", `volume not mounted: ${path.join(mounts, "stale")}`]])
  // Named, it goes.
  assert.deepEqual((await planPrune(env, { gone: true, named: ["ses_usb"], temporary: [], mounts: [mounts] })).units.map((unit) => unit.id), ["ses_usb", "ses_gone"])
  const report = await sessionSizes(env, { temporary: [], mounts: [mounts] })
  assert.deepEqual([report.gone, report.unmounted], [1, 2])
  // A launch's tidying of sessions in temporary folders that are gone leaves one on an unmounted volume too.
  const remove = (id) => {
    const database = new DatabaseSync(file)
    database.prepare("DELETE FROM session WHERE id = ?").run(id)
    database.close()
  }
  const tidy = () => tidySessions({ workspace: path.join(base, "code"), remove, days: 14, env, now, temporary: [mounts, path.join(base, "code")], mounts: [mounts] })
  assert.match((await tidy()).notice, /: 1 session would go now/)
  await tidyNotice(env)
  assert.deepEqual((await tidy()).deleted, ["ses_gone"])
})

test("sizes reports the database, its sessions by kind and the largest, and each project's sidecar files", async (t) => {
  const { base, env } = await home(t)
  const project = path.join(base, "app")
  await mkdir(path.join(project, ".nurel", "partial-replies"), { recursive: true })
  await writeFile(path.join(project, ".nurel", "partial-replies", "ses_a.json"), "x".repeat(2048))
  await seed(env, [["ses_a", project, Date.now(), undefined, 40000], ["ses_b", path.join(base, "gone"), Date.now() - DAY, undefined, 400], ["ses_c", project, Date.now(), "ses_a", 4000]])
  const report = await sessionSizes(env, { top: 1, temporary: [] })
  assert.deepEqual([report.total, report.main, report.gone, report.temporary], [3, 2, 1, 0])
  assert.deepEqual(report.largest.map((item) => [item.id, item.sessions, item.bytes]), [["ses_a", 2, 44000]])
  assert.deepEqual(report.sidecars, [{ project, sizes: { "partial-replies": 2048 }, bytes: 2048 }])
  const shown = output()
  await sessionsCommand(["sizes", "--top", "1"], { env, temporary: [], write: shown.write })
  assert.match(shown.text(), /3 sessions: 2 main, 1 agents' \(child sessions\), 0 archived/)
  assert.match(shown.text(), /44 kB {2}ses_a {2}Title ses_a .* · 1 child/)
  assert.match(shown.text(), /2 kB {2}.*app: partial-replies 2 kB/)
})

test("sessions are measured a page at a time, however large the database, saying how far along it is", async (t) => {
  const { env } = await home(t)
  const file = await seed(env, Array.from({ length: 120 }, (_, index) => [`ses_${String(index).padStart(3, "0")}`, "/", Date.now(), undefined, 400]))
  const pages = []
  const tree = await storedTree(file, { sizes: true, progress: (done, total) => pages.push([done, total]) })
  assert.deepEqual(pages, [[50, 120], [100, 120], [120, 120]])
  assert.equal(tree.length, 120)
  assert.ok(tree.every((session) => session.bytes === 400), "its messages, parts and event history")
})

test("missingColumns names each column NurelCode reads that a database lacks", async (t) => {
  const { base, env } = await home(t)
  const file = await seed(env, [])
  assert.deepEqual(await missingColumns(file), [])
  const old = path.join(base, "old.db")
  const database = new DatabaseSync(old)
  database.exec("CREATE TABLE session (id text, title text, directory text, time_updated integer); CREATE TABLE message (session_id text, data text)")
  database.close()
  assert.deepEqual(await missingColumns(old), ["session.parent_id", "session.time_archived", "part.session_id", "part.data", "event.aggregate_id", "event.data", "migration.id"])
})

test("sidecar files go with their sessions, and a launch's sweep removes only settled files of sessions the database lacks", async (t) => {
  const { base } = await home(t)
  const project = path.join(base, "app")
  const nurel = path.join(project, ".nurel")
  const files = {
    known: path.join(nurel, "partial-replies", "ses_known.json"),
    goneByID: path.join(nurel, "reasoning-cutoffs", "ses_gone.json"),
    goneByHash: path.join(nurel, "prefix-state", `${hash("ses_gone")}.trace.json`),
    goneLayout: path.join(nurel, "cache-layout", `${hash("ses_gone")}.json`),
    fresh: path.join(nurel, "lesson-snapshots", `${hash("ses_new")}.json`),
    rollout: path.join(nurel, "cache-layout", "rollout.json"),
    named: path.join(nurel, "prune-cutoffs", "ses_named.json"),
  }
  await Promise.all(Object.values(files).map(async (file) => {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, "{}")
  }))
  const old = new Date(Date.now() - 2 * DAY)
  await Promise.all(Object.entries(files).filter(([key]) => key !== "fresh").map(([, file]) => utimes(file, old, old)))
  await mkdir(path.join(nurel, "continuity"), { recursive: true })
  await writeFile(path.join(nurel, "continuity", "notes.json"), JSON.stringify({ ses_named: ["a note"], ses_known: ["kept"] }))
  const swept = await sweepSidecars(project, new Set(["ses_known", "ses_named"]))
  assert.deepEqual(swept, { files: 3, bytes: 6 })
  assert.deepEqual(Object.fromEntries(Object.entries(files).map(([key, file]) => [key, existsSync(file)])),
    { known: true, goneByID: false, goneByHash: false, goneLayout: false, fresh: true, rollout: true, named: true })
  assert.ok(await removeSidecars(project, ["ses_named"]) > 0)
  assert.equal(existsSync(files.named), false)
  assert.deepEqual(JSON.parse(await readFile(path.join(nurel, "continuity", "notes.json"), "utf8")), { ses_known: ["kept"] })
})

test("--team takes the coder's and reviewer's sessions of an ended task, and none of one still running", async (t) => {
  const setup = await rebaseTask(t)
  assert.deepEqual([...await endedTaskSessions([setup.workspace])], [], "a task under review keeps its sessions")
  const worker = createIntegrationWorker(setup.store, { settled: setup.broker.verifySettled, cleanup: (identity, taskID) => setup.broker.cleanup(identity, taskID) })
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  assert.equal((await worker.drain())[0].status, "merged")
  assert.deepEqual([...await endedTaskSessions([setup.workspace])].sort(), [setup.task.sessionID, "ses_review"].sort())
})

test("a launch's tidying deletes ended tasks' sessions after the retention and gone temporary folders' after a day, through the runtime, and sweeps sidecars", async (t) => {
  const setup = await rebaseTask(t)
  const worker = createIntegrationWorker(setup.store, { settled: setup.broker.verifySettled, cleanup: (identity, taskID) => setup.broker.cleanup(identity, taskID) })
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  assert.equal((await worker.drain())[0].status, "merged")
  const { base, env } = await home(t)
  const now = Date.now()
  const scratch = path.join(base, "scratch")
  await mkdir(path.join(scratch, "here"), { recursive: true })
  const file = await seed(env, [
    [setup.coordinator.sessionID, setup.workspace, now],
    // The coder's session is past the retention; the reviewer's not yet.
    [setup.task.sessionID, setup.task.worktree, now - 20 * DAY, setup.coordinator.sessionID], ["ses_review", setup.review.directory, now - 3 * DAY, setup.coordinator.sessionID],
    // Temporary folders: one gone two days ago goes; one that still exists, or was used an hour ago, stays.
    ["ses_tmp_gone", path.join(scratch, "gone"), now - 2 * DAY], ["ses_tmp_here", path.join(scratch, "here"), now - 2 * DAY], ["ses_tmp_recent", path.join(scratch, "recent"), now - 3600000],
  ])
  const stale = path.join(setup.workspace, ".nurel", "reasoning-cutoffs", "ses_long_gone.json")
  const coder = path.join(setup.workspace, ".nurel", "partial-replies", `${setup.task.sessionID}.json`)
  for (const sidecar of [stale, coder]) {
    await mkdir(path.dirname(sidecar), { recursive: true })
    await writeFile(sidecar, "{}")
    await utimes(sidecar, new Date(now - 2 * DAY), new Date(now - 2 * DAY))
  }
  // The runtime's deletion, as the launch's runtime does it.
  const remove = (id) => {
    const database = new DatabaseSync(file)
    database.prepare("DELETE FROM session WHERE id = ?").run(id)
    database.close()
  }
  // Turned off (team set --session-days off), it deletes none.
  const off = await tidySessions({ workspace: setup.workspace, remove, days: false, env, now, temporary: [scratch] })
  assert.deepEqual([off.deleted, off.notice], [[], undefined])
  assert.deepEqual(off.swept, { files: 1, bytes: 2 }, "the sidecar of a session the database never had goes")
  assert.equal(existsSync(stale), false)
  // The first time a home has sessions to delete, none goes: the user hears what would, and how to change it.
  const first = await tidySessions({ workspace: setup.workspace, remove, days: 14, env, now, temporary: [scratch] })
  assert.deepEqual(first.deleted, [])
  assert.match(first.notice, /^NurelCode tidies old sessions at each launch, from the next one on: 2 sessions would go now\. It deletes ended team tasks' agent sessions 14 days after their last update/)
  // The next launch says so in its notes, once.
  const notes = await tidyNotice(env)
  assert.deepEqual(notes.map((note) => note.group), ["session"])
  assert.match(notes[0].fix, /nurelcode team set --session-days N, or keep them all with --session-days off/)
  assert.deepEqual(await tidyNotice(env), [])
  const tidied = await tidySessions({ workspace: setup.workspace, remove, days: 14, env, now, temporary: [scratch] })
  assert.deepEqual(tidied.deleted.sort(), [setup.task.sessionID, "ses_tmp_gone"].sort())
  assert.equal(existsSync(coder), false, "a deleted session's sidecars go with it")
  // What each tidy deleted can be read back, and doctor says when it last did.
  const log = output()
  await sessionsCommand(["log"], { env, write: log.write })
  assert.match(log.text(), new RegExp(`^\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d launch tidy in .*: deleted 2 sessions\\n(?=[^]*  ses_tmp_gone  Title ses_tmp_gone · .* · temporary folder gone\\n)(?=[^]*  ${setup.task.sessionID}  .* · ended team task, not updated for 14 days\\n)`))
  assert.match(await tidyHealth(env), /^Session tidying: last deleted 2 sessions on \d{4}-\d\d-\d\d; nurelcode sessions log lists them\n$/)
  const database = new DatabaseSync(file, { readOnly: true })
  assert.deepEqual(database.prepare("SELECT id FROM session ORDER BY id").all().map((row) => row.id), [setup.coordinator.sessionID, "ses_review", "ses_tmp_here", "ses_tmp_recent"].sort())
  database.close()
  // A runtime that refuses leaves the session for the next launch.
  const refusing = await tidySessions({ workspace: setup.workspace, remove: () => "the runtime answered 500", days: 1, env, now, temporary: [scratch] })
  assert.deepEqual(refusing.deleted, [])
})

// The real runtime deletes through its own API: NURELCODE_TEST_OPENCODE names its binary.
const runtime = process.env.NURELCODE_TEST_OPENCODE

test("--apply deletes through the runtime, with child sessions, history and sidecars, compacts the database, and refuses while it is open", { skip: !runtime && "NURELCODE_TEST_OPENCODE names no runtime", timeout: 480000 }, async (t) => {
  const { base, env } = await home(t)
  const kept = path.join(base, "kept")
  const gone = path.join(base, "gone")
  await Promise.all([kept, gone].map((folder) => mkdir(folder, { recursive: true })))
  const made = {}
  for (const [folder, name] of [[kept, "kept"], [gone, "gone"]]) {
    const served = await serve(env, folder)
    const root = await served.call("POST", "/session", { title: name })
    const child = await served.call("POST", "/session", { title: `${name} agent`, parentID: root.id })
    for (const session of [root, child]) await served.call("POST", `/session/${session.id}/message`, { noReply: true, parts: [{ type: "text", text: "x".repeat(200000) }] })
    made[name] = [root.id, child.id]
    await served.stop()
  }
  await rm(gone, { recursive: true })
  // Sessions made a moment ago are kept: these were made, as far as a prune can tell, long ago.
  const file = runtimeDatabase(env).active
  // The schema the runtime gave the database is the one its binary names (src/runtime.js guardDatabase).
  const shipped = await runtimeMigrations(runtime)
  assert.ok(shipped?.length > 30, JSON.stringify(shipped))
  assert.deepEqual(await storedMigrations(file), shipped)
  const writable = new DatabaseSync(file)
  writable.prepare("UPDATE session SET time_updated = ?").run(Date.now() - 10 * DAY)
  await writeFile(path.join(kept, "marker"), "")
  const sidecar = path.join(kept, ".nurel", "partial-replies", `${made.kept[1]}.json`)
  await mkdir(path.dirname(sidecar), { recursive: true })
  await writeFile(sidecar, "{}")
  const plan = await planPrune(env, { gone: true, named: [made.kept[1]], temporary: [] })
  assert.deepEqual(plan.units.map((unit) => unit.id).sort(), [made.gone[0], made.kept[1]].sort())
  // This process has it open: nothing is deleted.
  await assert.rejects(applyPrune(env, plan, { executable: runtime }), new RegExp(`is open in process [\\d, ]*\\b${process.pid}\\b.*Nothing was deleted`))
  writable.close()
  // A reader opens the database as the compaction begins: the deletions made are reported all the same.
  const shown = output()
  const reader = { database: undefined }
  await sessionsCommand(["prune", "--gone", "--session", made.kept[1], "--apply"], { env, executable: runtime, temporary: [], write: (text) => {
    shown.write(text)
    if (!text.startsWith("Compacting")) return
    reader.database = new DatabaseSync(file)
    reader.database.prepare("SELECT COUNT(*) AS n FROM session").get()
  } })
  reader.database.close()
  const text = shown.text()
  assert.match(text, /Deleting 2 sessions through the runtime/)
  assert.match(text, new RegExp(`Deleted 3 sessions \\(2 deletions, child sessions with theirs\\)(?: and \\d+ B of their files)?:\\n(?=[^]*  ${made.gone[0]}  gone · )(?=[^]*  ${made.kept[1]}  kept agent · )`))
  assert.match(text, /The database was not compacted: another process has it open \(database is locked\), so it was left as it was\.\n$/)
  assert.doesNotMatch(text.slice(text.indexOf("Deleting")), /Nothing was deleted/)
  // Compacted once nothing else has it open.
  const compacted = await compactSessions(env)
  assert.ok(compacted.after < compacted.before, `compacted ${JSON.stringify(compacted)}`)
  const database = new DatabaseSync(file, { readOnly: true })
  assert.deepEqual(database.prepare("SELECT id FROM session").all().map((row) => row.id), [made.kept[0]])
  assert.deepEqual(database.prepare("SELECT DISTINCT session_id AS id FROM message").all().map((row) => row.id), [made.kept[0]])
  assert.deepEqual(database.prepare("SELECT DISTINCT aggregate_id AS id FROM event").all().map((row) => row.id), [made.kept[0]])
  database.close()
  assert.equal(existsSync(sidecar), false, "a deleted session's sidecar in its project goes too")
  assert.equal(existsSync(`${file}.compact`), false)
})

// A launch's tidying runs inside the runtime, in its own Bun (src/session-hygiene-plugin.js): it reads the
// database there and deletes through the runtime's own client.
test("the runtime's session hygiene plugin deletes an eligible session through the runtime it runs in, and records it", { skip: !runtime && "NURELCODE_TEST_OPENCODE names no runtime", timeout: 480000 }, async (t) => {
  const { base, env } = await home(t)
  const work = path.join(base, "work")
  const scratch = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-sessions-hygiene-")))
  t.after(() => rm(scratch, { recursive: true, force: true }))
  await mkdir(work, { recursive: true })
  const made = await serve(env, scratch)
  const session = await made.call("POST", "/session", { title: "scratch run" })
  await made.stop()
  await rm(scratch, { recursive: true, force: true })
  const file = runtimeDatabase(env).active
  const database = new DatabaseSync(file)
  database.prepare("UPDATE session SET time_updated = ?").run(Date.now() - 2 * DAY)
  database.close()
  // This home has had its one-time notice.
  assert.match((await tidySessions({ workspace: work, remove: () => undefined, days: 14, env })).notice, /1 session would go now/)
  await tidyNotice(env)
  // A runtime that loads a plugin installs the plugin API into a home without it first, from the
  // network: this home gets the installed runtime's, as every runtime fixture does.
  await seedRuntimePlugins(base, process.env.NURELCODE_TEST_PLUGIN_MODULES?.split(path.delimiter), undefined, [path.relative(base, runtimeFolders(env).config.own)])
  const tidying = await serve(env, work, { plugin: [[new URL("../src/session-hygiene-plugin.js", import.meta.url).href, { workspace: work, sessionDays: 14, delayMs: 0 }]] })
  t.after(() => tidying.stop())
  const until = Date.now() + 120000
  while (await storedSession(file, session.id)) {
    assert.ok(Date.now() < until, `the tidy did not delete ${session.id}: ${await readFile(path.join(path.dirname(file), "session-deletions.jsonl"), "utf8").catch(() => "no log")}`)
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  const log = output()
  await sessionsCommand(["log"], { env, write: log.write })
  assert.match(log.text(), new RegExp(`launch tidy in .*work: deleted 1 session\\n  ${session.id}  scratch run · .* · temporary folder gone\\n$`))
})

// The runtime serving `folder` on a free loopback port, for a test to make sessions there: without
// plugins, or with `config`'s.
async function serve(env, folder, config) {
  const { hostServer } = await import("../src/host.js")
  const { runtimeEnv, serverAuthorization } = await import("../src/engine/index.js")
  const { privateEnvironment } = await import("../src/privacy.js")
  const served = await hostServer()
  const child = spawn(runtime, [...served.argv, ...config ? [] : ["--pure"]], { cwd: folder, stdio: "ignore", env: runtimeEnv({ ...privateEnvironment(env), ...served.env }, { cwd: folder, ownFolders: true, config }) })
  const authorization = serverAuthorization(served.password)
  const call = async (method, route, body) => {
    const response = await fetch(`${served.url}${route}`, { method, headers: { authorization, "content-type": "application/json" }, body: body && JSON.stringify(body) })
    assert.ok(response.ok, `${method} ${route}: ${response.status}`)
    return response.json()
  }
  // A loaded machine takes minutes to start a runtime.
  const until = Date.now() + 180000
  // Each request is bounded, as the product's is: one that reaches a runtime still starting is never answered.
  while (!await fetch(`${served.url}/session/status`, { headers: { authorization }, signal: AbortSignal.timeout(5000) }).then((response) => response.ok, () => false)) {
    // One that never answers is stopped, or it would keep the test process running.
    if (Date.now() >= until) child.kill("SIGKILL")
    assert.ok(Date.now() < until, "the runtime did not answer")
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  return { call, stop: async () => {
    const exited = new Promise((resolve) => child.once("exit", resolve))
    child.kill("SIGTERM")
    const killed = setTimeout(() => child.kill("SIGKILL"), 5000)
    await exited
    clearTimeout(killed)
  } }
}

// A session database of about 50 MB, half of it deleted, so that compacting it takes a moment.
async function largeDatabase(t) {
  const { env } = await home(t)
  const file = await seed(env, [["ses_kept", "/", Date.now()]])
  const database = new DatabaseSync(file)
  database.exec(`PRAGMA journal_mode = WAL; CREATE TABLE filler (id integer PRIMARY KEY, data blob);
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 12000) INSERT INTO filler SELECT i, randomblob(4000) FROM n;
    DELETE FROM filler WHERE id % 2 = 0`)
  database.close()
  return file
}

// A writer process (test/fixtures/compaction-writer.js), and each line it prints as it prints it.
function writer(t, file, when) {
  const child = spawn(process.execPath, [new URL("./fixtures/compaction-writer.js", import.meta.url).pathname, file, when], { stdio: ["pipe", "pipe", "inherit"] })
  t.after(() => child.kill())
  const lines = []
  const waiting = []
  child.stdout.setEncoding("utf8").on("data", (text) => {
    lines.push(...text.split("\n").filter(Boolean))
    waiting.splice(0).forEach((check) => check())
  })
  const line = (pattern) => new Promise((resolve) => {
    const check = () => lines.some((each) => pattern.test(each)) ? resolve(lines.find((each) => pattern.test(each))) : waiting.push(check)
    check()
  })
  const exited = new Promise((resolve) => child.once("exit", resolve))
  return { child, line, exited, send: (text) => child.stdin.write(`${text}\n`) }
}

const ids = (file) => {
  const database = new DatabaseSync(file, { readOnly: true })
  const found = database.prepare("SELECT id FROM session ORDER BY id").all().map((row) => row.id)
  database.close()
  return found
}

test("a compaction loses no row of a writer that opens the database during the vacuum, and leaves it on the file its name reaches", { timeout: 180000 }, async (t) => {
  const file = await largeDatabase(t)
  const inode = (await stat(file)).ino
  const during = writer(t, file, "during")
  const result = await compactStore(file, { openedBy })
  // The writer opened the file before the copy could take its place: the file stays as it was.
  assert.match(result.kept ?? "", new RegExp(`process [\\d, ]*\\b${during.child.pid}\\b`), JSON.stringify(result))
  await during.line(/^committed ses_during$/)
  during.send("ses_after")
  await during.line(/^committed ses_after$/)
  during.send("exit")
  await during.exited
  assert.deepEqual(ids(file), ["ses_after", "ses_during", "ses_kept"], "every row it committed is in the file the database's name reaches")
  assert.equal((await stat(file)).ino, inode)
  assert.deepEqual((await readdir(path.dirname(file))).filter((name) => /compact/.test(name)), [], "no copy is left")
  // Once nothing else has it open, the copy takes its place, and keeps every row.
  const size = (await stat(file)).size
  const done = await compactStore(file, { openedBy })
  assert.ok(done.after < size / 1.5, JSON.stringify({ size, done }))
  assert.deepEqual(ids(file), ["ses_after", "ses_during", "ses_kept"])
  const database = new DatabaseSync(file, { readOnly: true })
  assert.equal(database.prepare("PRAGMA journal_mode").get().journal_mode, "wal")
  assert.equal(database.prepare("PRAGMA quick_check").get().quick_check, "ok")
  database.close()
})

test("a compaction takes nothing from a process that already has the database open, which writes on after it", { timeout: 120000 }, async (t) => {
  const file = await largeDatabase(t)
  const open = writer(t, file, "before")
  await open.line(/^open 1$/)
  const result = await compactStore(file, { openedBy })
  assert.match(result.kept ?? "", /another process has it open \(database is locked\)/, JSON.stringify(result))
  open.send("ses_later")
  await open.line(/^committed ses_later$/)
  open.send("exit")
  await open.exited
  assert.deepEqual(ids(file), ["ses_kept", "ses_later"])
  assert.equal(existsSync(`${file}.compact`), false)
})

test("with no session database yet, sizes and prune say so and make none", async (t) => {
  const { env } = await home(t)
  const shown = output()
  await sessionsCommand(["sizes"], { env, write: shown.write })
  await sessionsCommand(["prune", "--dead", "--apply"], { env, write: shown.write })
  assert.equal(shown.text(), "There is no session database here yet.\nThere is no session database here yet: nothing to prune.\n")
  assert.equal(existsSync(runtimeDatabase(env).own), false)
  assert.equal(await stat(runtimeDatabase(env).own).catch(() => "absent"), "absent")
})

test("project clear removes a closed project's session tree through the pinned runtime and spares its sibling", { skip: !runtime, timeout: 240000 }, async (t) => {
  const { clearCommand } = await import("../src/project-clear.js")
  const { base, env } = await home(t)
  env.NURELCODE_RUNTIME = runtime
  const workspace = path.join(base, "one")
  const registry = path.join(base, "settings.json")
  for (const folder of [workspace, path.join(base, "two")]) {
    await mkdir(path.join(folder, ".nurel"), { recursive: true })
    const server = await serve(env, folder)
    try {
      const parent = await server.call("POST", "/session", { title: "Main" })
      const child = await server.call("POST", "/session", { title: "Coder", parentID: parent.id })
      await server.call("POST", "/session/" + child.id + "/message", { noReply: true, parts: [{ type: "text", text: "private work" }] })
    } finally {
      await server.stop()
    }
  }
  const rows = () => storedTree(runtimeDatabase(env).own)
  assert.equal((await rows()).length, 4)
  await clearCommand(["--apply", "--local-only"], { env, workspace, registry, write() {}, ask: async () => "CLEAR " + workspace + " LOCAL ONLY" })
  assert.deepEqual((await rows()).map((row) => row.directory), [path.join(base, "two"), path.join(base, "two")])
  assert.equal(existsSync(path.join(workspace, ".nurel")), false)
})

test("project clear refuses mixed session trees and an active shared database", async (t) => {
  const { projectSessions } = await import("../src/sessions.js")
  const { base, env } = await home(t)
  const workspace = path.join(base, "one")
  const file = await seed(env, [["parent", workspace, 0], ["child", path.join(base, "two"), 0, "parent"]])
  await assert.rejects(projectSessions(workspace, env), /outside this project/)
  assert.equal((await storedTree(file)).length, 2)
  const shared = runtimeDatabase(env).shared
  await mkdir(path.dirname(shared), { recursive: true })
  await rename(file, shared)
  await assert.rejects(projectSessions(workspace, env), /shared session database/)
  assert.equal((await storedTree(shared)).length, 2)
})
