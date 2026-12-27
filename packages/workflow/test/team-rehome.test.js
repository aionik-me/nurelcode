import { test } from "node:test"
import assert from "node:assert/strict"
import { appendFile, chmod, cp, lstat, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { rebaseTask } from "./fixtures/rebase-task.js"
import { reviewTask } from "./fixtures/review-task.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { REPOSITORY_CONFIG } from "./fixtures/repository-config.js"
import { createIntegrationWorker, enqueueIntegration } from "../src/team-integration-queue.js"
import { pruneTeamTasks } from "../src/team-cleanup.js"
import { readReview } from "../src/team-review-record.js"
import { readTeamLog } from "../src/team-log.js"
import { runGit } from "../src/team-worktree.js"
import { teamStore, unusableStore } from "../src/team-store.js"
import { folderIdentity } from "../src/team-rehome.js"
import { removeLast } from "./fixtures/remove-last.js"

const git = async (directory, args) => (await runGit(directory, args)).toString().trim()
const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const manifestOf = async (directory) => JSON.parse(await readFile(path.join(directory, ".nurel/team/manifest.json"), "utf8"))
const missing = (file) => lstat(file).then(() => false, (error) => { if (error.code === "ENOENT") return true; throw error })

// A Git project of its own, with a team store, a coordinator and one task.
async function project(t, name) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), `nurel-rehome-${name}-`)))
  removeLast(t, directory)
  await git(directory, ["init", "-q"])
  await appendFile(path.join(directory, ".git/config"), REPOSITORY_CONFIG)
  await writeFile(path.join(directory, "README.md"), `${name}\n`)
  await git(directory, ["add", "."])
  await git(directory, ["commit", "-qm", name])
  const store = await teamStore(directory)
  const coordinator = { sessionID: "ses_main", directory }
  await store.registerCoordinator(coordinator)
  const task = await store.createTask({ snapshot: snapshot(), coordinator, title: "Implement accounts", prompt: "Work only inside src/api.",
    baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
  return { directory, store, task }
}

// The project moved to another place on the same disk, as mv or the Finder moves it.
async function move(t, directory) {
  const moved = `${directory}-moved`
  await rename(directory, moved)
  removeLast(t, moved)
  return moved
}

// The team records (not the log, which is text) that still name `directory` or a path in it.
async function naming(store, directory) {
  const names = []
  for (const entry of await readdir(store.directory, { recursive: true, withFileTypes: true })) {
    const name = path.relative(store.directory, path.join(entry.parentPath, entry.name))
    if (!entry.isFile() || !name.endsWith(".json") || name.startsWith(`locks${path.sep}`) || name.startsWith(`project-moves${path.sep}`)) continue
    const text = await readFile(path.join(store.directory, name), "utf8")
    if (text.includes(JSON.stringify(directory)) || text.includes(JSON.stringify(`${directory}${path.sep}`).slice(0, -1))) names.push(name)
  }
  return names
}

// Every file and folder of the team folder, with its bytes: what an open that only reads must leave.
async function contents(directory) {
  const team = path.join(directory, ".nurel/team")
  return Object.fromEntries(await Promise.all((await readdir(team, { recursive: true, withFileTypes: true })).map(async (entry) => {
    const name = path.relative(team, path.join(entry.parentPath, entry.name))
    return [name, entry.isFile() ? await readFile(path.join(team, name), "utf8") : entry.isDirectory() ? "folder" : "other"]
  })))
}

const cli = (workspace, args) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [new URL("../src/cli.js", import.meta.url).pathname, "--workspace", workspace, ...args], { stdio: ["ignore", "pipe", "pipe"] })
  const output = { stdout: "", stderr: "" }
  child.stdout.on("data", (chunk) => { output.stdout += chunk })
  child.stderr.on("data", (chunk) => { output.stderr += chunk })
  child.on("error", reject)
  child.on("close", (code) => resolve({ code, ...output }))
})

test("a project moved on its disk brings its team records along: its task, review, carried approval and cleanup receipt all read there, Git's checkouts work, and the log says where it came from", async (t) => {
  const setup = await rebaseTask(t, { reviewRounds: 1, rebaseReview: "changed" })
  await setup.advance()
  await setup.run((await setup.prepare()).id)
  await setup.publisher.finishApproval(setup.coordinator, setup.task.id)
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  const [merged] = await createIntegrationWorker(setup.store, { settled: setup.broker.verifySettled }).drain()
  assert.equal(merged.status, "merged", merged.detail)
  await setup.broker.cleanup(setup.coordinator, setup.task.id)
  const task = await setup.store.task(setup.task.id)
  assert.match(task.approvalID, /^approval-[a-f0-9]{32}$/, "its approval was carried over a clean rebase")
  assert.equal((await setup.store.records("cleanup").read(`${task.id}.json`)).status, "done")
  const warm = path.join(".nurel/warm", task.agent)
  assert.equal(await git(path.join(setup.workspace, warm), ["rev-parse", "HEAD"]), task.candidate.writerCommit, "its writer checkout is parked warm")
  const before = await manifestOf(setup.workspace)

  const moved = await move(t, setup.workspace)
  const store = await teamStore(moved)
  assert.deepEqual(await manifestOf(moved), { version: 1, workspace: moved, folder: before.folder }, "the same team folder, now here")
  const after = await store.task(task.id)
  assert.deepEqual([after.state, after.approvalID, after.worktree, after.coordinator.directory], ["merged", task.approvalID, path.join(moved, ".nurel/worktrees", task.id), moved])
  assert.deepEqual((await store.tasks()).map((item) => item.id), [task.id])
  assert.deepEqual(await naming(store, setup.workspace), [], "no record names the folder it left")
  assert.equal((await readReview(store, setup.review.id, { active: false, deadline: false })).review.directory, path.join(moved, ".nurel/reviews", setup.review.id))
  // Cleanup judges every binding again: the task, its review and checks, its carried approval and its receipt.
  const [pruned] = await pruneTeamTasks(store, { taskID: task.id })
  assert.equal(pruned.status, "done", pruned.detail)
  assert.equal(await git(path.join(moved, warm), ["rev-parse", "--show-toplevel"]), path.join(moved, warm), "Git finds the warm checkout where it is now")
  assert.doesNotMatch(await git(moved, ["worktree", "list", "--porcelain"]), new RegExp(`${literal(setup.workspace)}/|prunable`))
  const note = (await readTeamLog(store.directory)).at(-1)
  assert.match(note.detail, new RegExp(`^Moved from ${literal(setup.workspace)} to ${literal(moved)}: \\d+ team records now name the new folder, and Git's records of 1 checkout were repaired;`))
  assert.match(note.detail, /resume the original main after a verified rename.*start a new main session.*continue_from/)
  assert.ok(await missing(path.join(store.directory, "rehome")) && await missing(path.join(store.directory, "rehome.json")), "the move leaves nothing of its own")
})

// Git failing after a move once read as "not a Git project": the checkouts stayed unrepaired, unsaid.
test("a moved project whose Git cannot list its checkouts says so, with what to run", async (t) => {
  const setup = await project(t, "broken")
  const moved = await move(t, setup.directory)
  await writeFile(path.join(moved, ".git/HEAD"), "not a ref\n")
  const store = await teamStore(moved)
  assert.equal((await manifestOf(moved)).workspace, moved)
  assert.match((await readTeamLog(store.directory)).at(-1).detail, new RegExp(`Git could not repair all its records of checkouts \\(git worktree list: .+\\): run git worktree repair in ${literal(moved)}`))
})

test("team records copied into another repository are refused with what to do, and left as they are", async (t) => {
  const first = await project(t, "first")
  const second = await project(t, "second")
  await rm(path.join(second.directory, ".nurel"), { recursive: true })
  await cp(path.join(first.directory, ".nurel"), path.join(second.directory, ".nurel"), { recursive: true })
  await rm(first.directory, { recursive: true })
  const records = path.join(second.directory, ".nurel/team")
  const task = await readFile(path.join(records, "tasks", `${first.task.id}.json`), "utf8")
  const refusal = await teamStore(second.directory).then(() => assert.fail("the copied records opened"), (error) => error)
  assert.equal(refusal.code, "NUREL_TEAM_ELSEWHERE")
  assert.ok(unusableStore(refusal, second.directory), "team features go off, rather than any one tool failing")
  assert.equal(refusal.message, `Invalid team manifest workspace: the team records in ${records} were made in ${first.directory}, which no longer exists, and nothing shows this folder is `
    + `that project moved here: this team folder is a copy, not the one made there; resolve it by running nurelcode team rehome in ${second.directory}, which brings them here with their history, `
    + `if you moved the project here, or moving them aside (mv ${records} ${records}.old) if they are another project's`)
  assert.equal((await manifestOf(second.directory)).workspace, first.directory, "nothing is rewritten")
  assert.equal(await readFile(path.join(records, "tasks", `${first.task.id}.json`), "utf8"), task)
})

test("team records whose folder still exists are refused with why, and come here only on the user's word", async (t) => {
  const first = await project(t, "first")
  const copy = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-rehome-copy-")))
  removeLast(t, copy)
  await cp(path.join(first.directory, ".nurel"), path.join(copy, ".nurel"), { recursive: true })
  const records = path.join(copy, ".nurel/team")
  await assert.rejects(teamStore(copy), { code: "NUREL_TEAM_ELSEWHERE", message: `Invalid team manifest workspace: the team records in ${records} were made in ${first.directory}, which still exists, `
    + `so this folder may be a copy of that project; resolve it by starting NurelCode in ${first.directory}, where they were made; running nurelcode team rehome in ${copy}, `
    + `which brings them here with their history; or moving them aside (mv ${records} ${records}.old) for a team of this folder's own` })
  const brought = await cli(copy, ["team", "rehome"])
  assert.deepEqual(brought, { code: 0, stdout: `Brought the team records here from ${first.directory}, with their history; the team log notes the move.\n`, stderr: "" })
  const store = await teamStore(copy)
  assert.equal((await store.task(first.task.id)).worktree, path.join(copy, ".nurel/worktrees", first.task.id))
  assert.equal((await store.actor({ sessionID: "ses_main", directory: copy })).role, "coordinator", "its main session is the coordinator here")
  assert.match((await readTeamLog(store.directory)).at(-1).detail, new RegExp(`^Moved from ${literal(first.directory)} to ${literal(copy)} on the user's word \\(nurelcode team rehome\\): `))
  assert.deepEqual(await cli(copy, ["team", "rehome"]), { code: 0, stdout: "The team records here were made in this folder; there is nothing to bring here.\n", stderr: "" })
  // The project they were copied from keeps its own.
  assert.equal((await first.store.task(first.task.id)).worktree, path.join(first.directory, ".nurel/worktrees", first.task.id))
  assert.equal((await manifestOf(first.directory)).workspace, first.directory)
})

test("a store made before manifests named their team folder records it at home; moved before that, a link left in the old place or the user's word brings it along", async (t) => {
  const first = await project(t, "first")
  const file = path.join(first.store.directory, "manifest.json")
  const folder = (await manifestOf(first.directory)).folder
  assert.match(folder, /^\d+:\d+$/)
  await writeFile(file, JSON.stringify({ version: 1, workspace: first.directory }))
  await teamStore(first.directory)
  assert.deepEqual(await manifestOf(first.directory), { version: 1, workspace: first.directory, folder }, "opened at home, it records its folder")
  await writeFile(file, JSON.stringify({ version: 1, workspace: first.directory }))
  const moved = await move(t, first.directory)
  const records = path.join(moved, ".nurel/team")
  await assert.rejects(teamStore(moved), { code: "NUREL_TEAM_ELSEWHERE", message: new RegExp(`^Invalid team manifest workspace: the team records in ${literal(records)} were made in `
    + `${literal(first.directory)}, which no longer exists, and nothing shows this folder is that project moved here: they predate the folder identity that proves a move; `
    + `resolve it by running nurelcode team rehome in ${literal(moved)}`) })
  // The old place, a link to the new one: the folder the records name is this one.
  await symlink(moved, first.directory)
  const store = await teamStore(moved)
  assert.deepEqual(await manifestOf(moved), { version: 1, workspace: moved, folder })
  assert.equal((await store.task(first.task.id)).worktree, path.join(moved, ".nurel/worktrees", first.task.id))
  assert.deepEqual(await naming(store, first.directory), [])
})

test("a move cut off midway is finished at the next open, from the records it kept as they were", async (t) => {
  const setup = await reviewTask(t)
  const moved = await move(t, setup.workspace)
  const reviews = path.join(moved, ".nurel/team/reviews")
  // A folder the move cannot write in stops it after it rewrote other records.
  await chmod(reviews, 0o500)
  t.after(() => chmod(reviews, 0o700).catch(() => {}))
  await assert.rejects(teamStore(moved), { code: "EACCES" })
  const journal = JSON.parse(await readFile(path.join(moved, ".nurel/team/rehome.json"), "utf8"))
  assert.deepEqual([journal.from, journal.to, journal.folder], [setup.workspace, moved, await folderIdentity(path.join(moved, ".nurel/team"))], "the journal names the team folder moving")
  assert.deepEqual(JSON.parse(await readFile(path.join(moved, ".nurel/team/rehome/move.json"), "utf8")), { version: 1, from: setup.workspace, to: moved }, "the originals were kept whole first")
  assert.equal((await manifestOf(moved)).workspace, setup.workspace, "the manifest changes last")
  assert.deepEqual(await naming({ directory: path.join(moved, ".nurel/team/rehome/records") }, moved), [], "the kept records are as they were")
  await chmod(reviews, 0o700)
  const store = await teamStore(moved)
  assert.equal((await manifestOf(moved)).workspace, moved)
  assert.equal((await readReview(store, setup.review.id, { active: false, deadline: false })).review.directory, path.join(moved, ".nurel/reviews", setup.review.id))
  assert.equal((await store.task(setup.task.id)).worktree, path.join(moved, ".nurel/worktrees", setup.task.id))
  assert.deepEqual(await naming(store, setup.workspace), [])
  assert.ok(await missing(path.join(store.directory, "rehome")) && await missing(path.join(store.directory, "rehome.json")))
  assert.equal(await git(path.join(moved, ".nurel/worktrees", setup.task.id), ["rev-parse", "--show-toplevel"]), path.join(moved, ".nurel/worktrees", setup.task.id))
})

// A look that only reads (team views, nurelcode team prune --dry-run) changes no team record, nor its lock.
test("a read-only open of an older store reads it and writes nothing, team prune --dry-run with it; an initializing open records its folder", async (t) => {
  const first = await project(t, "first")
  await writeFile(path.join(first.store.directory, "manifest.json"), `${JSON.stringify({ version: 1, workspace: first.directory })}\n`)
  const before = await contents(first.directory)
  const store = await teamStore(first.directory, { initialize: false })
  assert.equal((await store.task(first.task.id)).id, first.task.id)
  assert.deepEqual((await store.tasks()).map((task) => task.id), [first.task.id])
  assert.deepEqual(await contents(first.directory), before, "no manifest change and no lock generation")
  assert.deepEqual(await cli(first.directory, ["team", "prune", "--dry-run"]), { code: 0, stdout: "No ended team tasks to prune.\n", stderr: "" })
  assert.deepEqual(await contents(first.directory), before)
  // With a task that ended, the dry run goes through every check cleanup makes, and still writes nothing.
  await first.store.transition(first.task.id, { revision: first.task.revision, state: "cancelled", phase: "ended" })
  const ended = await contents(first.directory)
  const planned = await cli(first.directory, ["team", "prune", "--dry-run", "--json"])
  assert.equal(JSON.parse(planned.stdout)[0].taskID, first.task.id, planned.stderr)
  assert.deepEqual(await contents(first.directory), ended, "no team byte changes, lock files included")
  await teamStore(first.directory)
  assert.match((await manifestOf(first.directory)).folder, /^\d+:\d+$/, "a launch records the folder identity")
})

test("a read-only open of a moved store refuses with how to bring it along and writes nothing; an initializing open brings it along", async (t) => {
  const first = await project(t, "first")
  const moved = await move(t, first.directory)
  const records = path.join(moved, ".nurel/team")
  const before = await contents(moved)
  const refusal = `Invalid team manifest workspace: the team records in ${records} were made in ${first.directory} and moved here with the project, and are not brought here yet; `
    + `resolve it by launching NurelCode in ${moved} once, which brings them here with their history, or running nurelcode team rehome there`
  await assert.rejects(teamStore(moved, { initialize: false }), (error) => error.code === "NUREL_TEAM_ELSEWHERE" && error.message === refusal && unusableStore(error, moved))
  assert.deepEqual(await contents(moved), before, "nothing is written, the lock included")
  const dry = await cli(moved, ["team", "prune", "--dry-run"])
  assert.equal(dry.code, 1)
  assert.ok(dry.stderr.includes(refusal), dry.stderr)
  assert.deepEqual(await contents(moved), before)
  const store = await teamStore(moved)
  assert.equal((await manifestOf(moved)).workspace, moved)
  assert.equal((await store.task(first.task.id)).worktree, path.join(moved, ".nurel/worktrees", first.task.id))
})

// The team folder as `contents` gives it, without its lock generations, which an open that writes takes.
const records = async (directory) => Object.fromEntries(Object.entries(await contents(directory)).filter(([name]) => name !== "locks" && !name.startsWith(`locks${path.sep}`)))

test("a record that does not read keeps its bytes through a proven move, which completes, and it still reads as damaged", async (t) => {
  const first = await project(t, "damaged")
  const name = `review-${"c".repeat(32)}.json`
  const bytes = `{"workspace":${JSON.stringify(first.directory)},"unfinished":`
  await first.store.records("reviews").write(name, { workspace: first.directory })
  await writeFile(path.join(first.store.directory, "reviews", name), bytes)
  const moved = await move(t, first.directory)
  const store = await teamStore(moved)
  assert.equal((await manifestOf(moved)).workspace, moved)
  assert.equal((await store.task(first.task.id)).worktree, path.join(moved, ".nurel/worktrees", first.task.id))
  assert.equal(await readFile(path.join(moved, ".nurel/team/reviews", name), "utf8"), bytes, "its bytes are kept")
  await assert.rejects(store.records("reviews").read(name), new RegExp(`^Error: Corrupt JSON team record ${literal(name)}$`))
  assert.ok(await missing(path.join(moved, ".nurel/team/rehome.json")) && await missing(path.join(moved, ".nurel/team/rehome")), "the move finished")
})

// The journal of a move is the move's own record: one that does not read leaves how far that move got
// unknown, so nothing changes, and the refusal says why and what to do.
test("a move journal that does not read refuses the move with why, and changes no record", async (t) => {
  const first = await project(t, "journal")
  const moved = await move(t, first.directory)
  const team = path.join(moved, ".nurel/team")
  await writeFile(path.join(team, "rehome.json"), "{\"version\":1,\"from\":")
  const before = await records(moved)
  for (const initialize of [true, false]) {
    const refusal = await teamStore(moved, { initialize }).then(() => assert.fail("the move went on"), (error) => error)
    assert.equal(refusal.code, "NUREL_TEAM_ELSEWHERE", refusal.stack)
    assert.ok(unusableStore(refusal, moved))
    assert.match(refusal.message, new RegExp(`^Invalid team manifest workspace: the team records in ${literal(team)} were being moved here from ${literal(first.directory)}, `
      + `but the journal of that move \\(${literal(path.join(team, "rehome.json"))}\\) cannot be read \\(`))
    assert.deepEqual(await records(moved), before, "no record changes")
  }
})

test("an interrupted move's journal in a copy of the project is refused, and the user's word finishes that move from the records it kept", async (t) => {
  for (const [fixture, unwritable] of [[reviewTask, "reviews"], [rebaseTask, "review-verdicts"]]) {
    const setup = await fixture(t)
    const moved = await move(t, setup.workspace)
    const stopped = path.join(moved, ".nurel/team", unwritable)
    await chmod(stopped, 0o500)
    t.after(() => chmod(stopped, 0o700).catch(() => {}))
    await assert.rejects(teamStore(moved), { code: "EACCES" })
    await chmod(stopped, 0o700)
    // The copy takes the place the move was going; the folder that began it stays, elsewhere.
    const original = `${moved}-original`
    await cp(moved, `${moved}-copy`, { recursive: true })
    await rename(moved, original)
    removeLast(t, original)
    await rename(`${moved}-copy`, moved)
    const team = path.join(moved, ".nurel/team")
    assert.notEqual(await folderIdentity(team), await folderIdentity(path.join(original, ".nurel/team")))
    const before = await records(moved)
    const refusal = `Invalid team manifest workspace: the team records in ${team} were being moved here from ${setup.workspace} when that move was cut off, and nothing shows this team folder `
      + `is the one that began it: this team folder is a copy of it; resolve it by running nurelcode team rehome in ${moved}, which finishes that move here from the records it kept as they were, `
      + `if this is the project you moved, or moving them aside (mv ${team} ${team}.old) if they are another project's`
    for (const initialize of [true, false]) await assert.rejects(teamStore(moved, { initialize }), (error) => error.code === "NUREL_TEAM_ELSEWHERE" && error.message === refusal)
    assert.deepEqual(await records(moved), before, "nothing changes on a refusal")
    assert.equal((await cli(moved, ["team", "rehome"])).code, 0)
    const store = await teamStore(moved)
    const { review } = await readReview(store, setup.review.id, { active: false, deadline: false })
    assert.equal(review.directory, path.join(moved, ".nurel/reviews", setup.review.id))
    const verdict = await store.records("review-verdicts").read(`${setup.review.id}.json`)
    if (verdict) assert.equal(verdict.identityHash, review.identityHash, "the verdict holds the review's identity as the review now has it")
    assert.equal((await store.task(setup.task.id)).worktree, path.join(moved, ".nurel/worktrees", setup.task.id))
    assert.deepEqual((await store.tasks()).map((task) => task.id), [setup.task.id], "every task, with its review evidence, reads")
    assert.deepEqual(await naming(store, setup.workspace), [])
    assert.match((await readTeamLog(store.directory)).at(-1).detail, /on the user's word \(nurelcode team rehome\)/)
    assert.ok(await missing(path.join(team, "rehome")) && await missing(path.join(team, "rehome.json")))
  }
})

// A journal from before journals named the team folder that began the move tells nothing of which
// folder that was, as one that does not read: the user's word goes on with it.
test("an interrupted move's journal naming no team folder, or one that does not read, waits for the user's word, which finishes the move", async (t) => {
  for (const journal of [(begun) => ({ ...begun, folder: undefined }), () => "{\"version\":1,\"from\":"]) {
    const setup = await reviewTask(t)
    const moved = await move(t, setup.workspace)
    const team = path.join(moved, ".nurel/team")
    const reviews = path.join(team, "reviews")
    await chmod(reviews, 0o500)
    await assert.rejects(teamStore(moved), { code: "EACCES" })
    await chmod(reviews, 0o700)
    const begun = JSON.parse(await readFile(path.join(team, "rehome.json"), "utf8"))
    const written = journal(begun)
    await writeFile(path.join(team, "rehome.json"), typeof written === "string" ? written : JSON.stringify(written))
    await assert.rejects(teamStore(moved), (error) => error.code === "NUREL_TEAM_ELSEWHERE" && error.message.includes(`resolve it by running nurelcode team rehome in ${moved}, which finishes that move here`))
    assert.equal((await cli(moved, ["team", "rehome"])).code, 0)
    const store = await teamStore(moved)
    assert.equal((await readReview(store, setup.review.id, { active: false, deadline: false })).review.directory, path.join(moved, ".nurel/reviews", setup.review.id))
    assert.deepEqual(await naming(store, setup.workspace), [])
  }
})

test("a move with 400 path records completes with 64 open files and a retry leaves none at the old path", { timeout: 90000 }, async (t) => {
  const first = await project(t, "fd64")
  for (const index of Array.from({ length: 400 }, (_, index) => index))
    await first.store.records("notices").write(`note-${index}.json`, { directory: path.join(first.directory, "owned", String(index)) })
  const moved = await move(t, first.directory)
  const child = await new Promise((resolve, reject) => {
    const running = spawn("/bin/sh", ["-c", "ulimit -n 64 && exec \"$@\"", "nurel-rehome-fd64", process.execPath,
      new URL("./fixtures/rehome-low-fd.js", import.meta.url).pathname, moved], { stdio: ["ignore", "pipe", "pipe"], timeout: 60000 })
    const output = { stdout: "", stderr: "" }
    running.stdout.on("data", (chunk) => { output.stdout += chunk })
    running.stderr.on("data", (chunk) => { output.stderr += chunk })
    running.on("error", reject)
    running.on("close", (code) => resolve({ code, ...output }))
  })
  // Retry even after an error: the old code claimed success here with hundreds of old paths left.
  const store = await teamStore(moved)
  assert.deepEqual(await naming(store, first.directory), [], child.stderr)
  assert.equal(child.code, 0, child.stderr)
  assert.deepEqual(JSON.parse(child.stdout), { openFiles: 64 })
  for (const index of Array.from({ length: 400 }, (_, index) => index))
    assert.equal((await store.records("notices").read(`note-${index}.json`)).directory, path.join(moved, "owned", String(index)))
  assert.equal((await manifestOf(moved)).workspace, moved)
})

test("an unreadable record stops keeping originals and can be retried without losing that record", async (t) => {
  const first = await project(t, "unreadable")
  await first.store.records("notices").write("access.json", { directory: first.directory })
  const moved = await move(t, first.directory)
  const file = path.join(moved, ".nurel/team/notices/access.json")
  const original = await readFile(file, "utf8")
  await chmod(file, 0)
  t.after(() => chmod(file, 0o600).catch(() => {}))
  await assert.rejects(teamStore(moved), (error) => error.code === "EACCES" && error.message.includes(file)
    && /journal and original records retained.*Restore access.*reopen NurelCode/.test(error.message))
  assert.equal((await manifestOf(moved)).workspace, first.directory)
  assert.equal(await missing(path.join(moved, ".nurel/team/rehome.json")), false)
  await chmod(file, 0o600)
  assert.equal(await readFile(file, "utf8"), original)
  const store = await teamStore(moved)
  assert.equal((await store.records("notices").read("access.json")).directory, moved)
  assert.deepEqual(await naming(store, first.directory), [])
})

test("an unreadable saved original or move metadata stops rewriting without discarding the move", async (t) => {
  for (const selected of ["review", "origin", "journal"]) {
    const setup = await reviewTask(t)
    const moved = await move(t, setup.workspace)
    const team = path.join(moved, ".nurel/team")
    const reviews = path.join(team, "reviews")
    await chmod(reviews, 0o500)
    t.after(() => chmod(reviews, 0o700).catch(() => {}))
    await assert.rejects(teamStore(moved), { code: "EACCES" })
    await chmod(reviews, 0o700)
    const file = path.join(team, selected === "review" ? `rehome/records/reviews/${setup.review.id}.json` : selected === "origin" ? "rehome/move.json" : "rehome.json")
    const original = await readFile(file, "utf8")
    await chmod(file, 0)
    t.after(() => chmod(file, 0o600).catch(() => {}))
    await assert.rejects(teamStore(moved), (error) => error.code === "EACCES" && error.message.includes(file)
      && /journal and original records retained.*Restore access.*reopen NurelCode/.test(error.message))
    assert.equal((await manifestOf(moved)).workspace, setup.workspace)
    assert.equal(await missing(path.join(team, "rehome.json")), false)
    assert.equal(await missing(path.join(team, "rehome")), false)
    await chmod(file, 0o600)
    assert.equal(await readFile(file, "utf8"), original)
    const store = await teamStore(moved)
    assert.equal((await readReview(store, setup.review.id, { active: false, deadline: false })).review.directory, path.join(moved, ".nurel/reviews", setup.review.id))
    assert.deepEqual(await naming(store, setup.workspace), [])
  }
})

// A review's prompt or a note names paths in its text, not only as whole values.
test("paths in the moved folder inside a record's text move too, but never a longer name that only begins with it", async (t) => {
  const first = await project(t, "prose")
  const name = `review-${"d".repeat(32)}.json`
  const text = (root) => `Read ${root}/src/api/app.js and "${root}" first, then ${root} too. Leave ${first.directory}2/x and /other${first.directory}/y as they are.`
  await first.store.records("reviews").write(name, { note: text(first.directory) })
  const moved = await move(t, first.directory)
  const store = await teamStore(moved)
  assert.equal((await store.records("reviews").read(name)).note, text(moved))
})
