import { test } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { teamStore } from "../src/team-store.js"
import { commitTask, createTaskWorktree, runGit, taskPath, taskPaths } from "../src/team-worktree.js"
import { readInbox } from "../src/team-mail.js"
import { writerTaskPaths } from "../src/team-writer.js"
import { widenTaskPaths } from "../src/team-paths.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { assetTarget } from "./fixtures/asset-target.js"
import { removeLast } from "./fixtures/remove-last.js"

// A project with real Git and a team store; task() starts a running coder task with its worktree.
async function project(t) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-paths-")))
  removeLast(t, workspace)
  const git = async (args) => (await runGit(workspace, args)).toString().trim()
  await git(["init", "-q"])
  await git(["config", "user.name", "Fixture"])
  await git(["config", "user.email", "fixture@nurel.invalid"])
  for (const [name, content] of Object.entries({ "src/api/app.js": "export const app = 1\n", "test/app.test.js": "// app\n", "test/loader.test.ts": "// sizes\n" })) {
    await mkdir(path.dirname(path.join(workspace, name)), { recursive: true })
    await writeFile(path.join(workspace, name), content)
  }
  await git(["add", "."])
  await git(["commit", "-qm", "base"])
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_main", directory: workspace }
  await store.registerCoordinator(coordinator)
  const task = async ({ paths, maximum = null, assets } = {}) => {
    const frozen = snapshot(`coder-${randomUUID().slice(0, 8)}`)
    frozen.permission = { maximumPaths: maximum, taskPaths: paths ?? null, bash: ["pwd"] }
    if (assets) frozen.assets = assets
    const created = await store.createTask({ coordinator, snapshot: frozen, title: "Scoped work", prompt: "Work", baseCommit: await git(["rev-parse", "HEAD"]), baseTree: await git(["rev-parse", "HEAD^{tree}"]) })
    await createTaskWorktree(workspace, created)
    const bound = await store.bindSession(created.id, { revision: created.revision, sessionID: `ses_coder_${created.id}` })
    const running = await store.transition(created.id, { revision: bound.revision, state: "running" })
    return { id: running.id, worktree: running.worktree, read: () => store.task(running.id), coder: () => store.actor({ sessionID: `ses_coder_${running.id}`, directory: running.worktree }) }
  }
  return { workspace, store, coordinator, task }
}

test("main adds a file its coder needs to a running task's paths: explicit, recorded, told, and checked against the other tasks", async (t) => {
  const { store, coordinator, task } = await project(t)
  const coder = await task({ paths: ["src/api/**"] })
  // The coder's refusal says how to get the file, instead of a dead end that ends in cancel and restart.
  await assert.rejects(taskPath(await coder.read(), "test/app.test.js", { write: true }),
    /^Error: Task path is outside its permission scope: test\/app\.test\.js \(this task's paths: src\/api\/\*\*\)\. Do not work around it: if the work needs it, send main an urgent workflow_message naming the file and why; main can add it to this task's paths \(workflow_task_paths\)$/)
  assert.match(writerTaskPaths(await coder.read()), /^This task may edit only files that match src\/api\/\*\* .*main can add it to this task's paths\.$/)

  // Another active task's paths cover the file: widening there is said out loud with shared: true.
  const tests = await task({ paths: ["test/**"] })
  const sharing = await widenTaskPaths(store, coordinator, coder.id, { add: ["test/app.test.js"], reason: "the review needs the test beside the fix" })
  assert.equal(sharing.widened, false)
  assert.deepEqual(sharing.sharing.map((item) => [item.task, item.paths]), [[tests.id, ["test/**"]]])
  assert.match(sharing.reason, new RegExp(`^Another active task may edit the same files as test/app\\.test\\.js: task ${tests.id} \\(coder-\\w+: "Scoped work"; its paths test/\\*\\*\\)\\. Whichever merges second rebases onto the other, maybe with conflicts\\. To add them anyway, call again with shared: true; or ask that task's coder to make the change \\(workflow_message\\), or add them once it merges$`))
  assert.deepEqual((await coder.read()).pathGrants, [], "a refusal changes nothing")
  const widened = await widenTaskPaths(store, coordinator, coder.id, { add: ["test/app.test.js", "src/api/app.js"], reason: "the review needs the test beside the fix", shared: true })
  assert.deepEqual([widened.widened, widened.added, widened.paths], [true, ["test/app.test.js"], ["src/api/**", "test/app.test.js"]], "a path it already had is not added twice")
  assert.match(widened.note, /^The coder is told by mail\. Other active tasks may edit the same files/)

  // Recorded with its reason and the tasks it shares with; every check of a write sees it.
  const grant = (await store.records("path-grants").read(`${coder.id}.json`)).grants
  assert.deepEqual(grant.map((item) => [item.paths, item.reason, item.shared, Number.isSafeInteger(item.at)]), [[["test/app.test.js"], "the review needs the test beside the fix", [tests.id], true]])
  const now = await coder.read()
  assert.deepEqual(taskPaths(now), ["src/api/**", "test/app.test.js"])
  assert.equal(await taskPath(now, "test/app.test.js", { write: true }), "test/app.test.js")
  await writeFile(path.join(coder.worktree, "test/app.test.js"), "// app, tested\n")
  await commitTask(store.workspace, now, "test: cover the fix")
  await assert.rejects(taskPath(now, "test/loader.test.ts", { write: true }), /outside its permission scope: test\/loader\.test\.ts \(this task's paths: src\/api\/\*\*, test\/app\.test\.js\)/, "only what main added")
  assert.match(writerTaskPaths(now), /^This task may edit only files that match src\/api\/\*\* or test\/app\.test\.js /, "its next fix or conflict repair names them")
  const told = (await readInbox(store, await coder.coder())).messages
  assert.match(told.at(-1).body, /^Main added test\/app\.test\.js to this task's paths \(the review needs the test beside the fix\)\. This task may now edit files that match src\/api\/\*\* or test\/app\.test\.js\.$/)

  // A file another active task builds as a frozen asset is that task's: no shared: true reaches it.
  const hangar = assetTarget({ id: "hangar", role: "set", movers: [] })
  const builder = await task({ paths: ["public/models/**"], assets: { manifestSha: "c".repeat(64), targets: { hangar }, files: { hangar: "public/models/hangar.glb" } } })
  const locked = await widenTaskPaths(store, coordinator, coder.id, { add: ["public/**"], reason: "the byte ledger moves with the model", shared: true })
  assert.equal(locked.widened, false)
  assert.match(locked.reason, new RegExp(`^Another active task builds a frozen asset there: task ${builder.id} \\(coder-\\w+\\) builds hangar in public/models/hangar\\.glb against its frozen targets, and public/\\*\\* covers it\\. Name paths that leave it out, ask that task's coder to make the change \\(workflow_message\\), or add them once it ends$`))
  assert.deepEqual(taskPaths(await coder.read()), ["src/api/**", "test/app.test.js"])
})

test("paths widen only for a running task of main's with paths of its own, and only by valid worktree paths", async (t) => {
  const { store, coordinator, task } = await project(t)
  const open = await task()
  assert.deepEqual(await widenTaskPaths(store, coordinator, open.id, { add: ["test/**"], reason: "tests" }),
    { widened: false, reason: `Task ${open.id} has no paths of its own: it may already edit any file` })
  const bounded = await task({ maximum: ["src/**", "test/**"] })
  assert.match((await widenTaskPaths(store, coordinator, bounded.id, { add: ["docs/**"], reason: "docs" })).reason, /no paths of its own: it may already edit any file its coder's own paths allow \(src\/\*\*, test\/\*\*\), which only the user changes$/)
  const scoped = await task({ paths: ["src/api/**"], maximum: ["src/**", "test/**"] })
  const another = { sessionID: "ses_other", directory: store.workspace }
  await store.registerCoordinator(another)
  await assert.rejects(widenTaskPaths(store, another, scoped.id, { add: ["test/**"], reason: "tests" }), /different coordinator/)
  for (const add of [[], ["../outside"], ["/etc/passwd"], [" test/**"], [".git/config"], [".nurel/team"]])
    await assert.rejects(widenTaskPaths(store, coordinator, scoped.id, { add, reason: "tests" }), /^Error: Invalid paths to add/, JSON.stringify(add))
  await assert.rejects(widenTaskPaths(store, coordinator, scoped.id, { add: ["test/**"], reason: " " }), /Say why in reason/)
  assert.match((await widenTaskPaths(store, coordinator, scoped.id, { add: ["src/api/app.js"], reason: "already" })).reason, /may already edit src\/api\/app\.js: its paths are src\/api\/\*\*$/)
  // The coder's own paths are the user's: what main adds stays within them, and the result says so.
  const widened = await widenTaskPaths(store, coordinator, scoped.id, { add: ["test/**"], reason: "tests" })
  assert.match(widened.note, /Its coder's own paths \(src\/\*\*, test\/\*\*\) still apply; only the user changes those\.$/)
  await assert.rejects(taskPath(await scoped.read(), "docs/guide.md", { write: true }),
    /^Error: Task path is outside its permission scope: docs\/guide\.md \(this coder's own paths, which the user sets: src\/\*\*, test\/\*\*\)\. Main cannot add to those: if the work needs it, tell main with an urgent workflow_message, so another coder makes that change$/)
  // An ended task's paths no longer change: its work goes on in a new task.
  const current = await scoped.read()
  await store.transition(scoped.id, { revision: current.revision, state: "cancelled", phase: "ended" })
  assert.match((await widenTaskPaths(store, coordinator, scoped.id, { add: ["docs/**"], reason: "docs" })).reason,
    new RegExp(`^Task ${scoped.id} has ended \\(cancelled\\); its paths no longer change\\. Start a new task with workflow_task_start continue_from: ${scoped.id} and the paths the work needs: its committed work comes with it$`))
  assert.deepEqual(taskPaths(await scoped.read()), ["src/api/**", "test/**"], "an ended task keeps the paths it had")
})

test("concurrent path additions still require explicit sharing with the task that wins first", async (t) => {
  const setup = await project(t)
  const observations = []
  for (const trial of [0, 1, 2, 3]) {
    const one = await setup.task({ paths: [`src/one-${trial}/**`] })
    const two = await setup.task({ paths: [`src/two-${trial}/**`] })
    const result = await Promise.all([one, two].map(coder => widenTaskPaths(setup.store, setup.coordinator, coder.id, { add: [`test/shared-${trial}.js`], reason: "shared-file check" })))
    observations.push({ trial, widened: result.map(value => value.widened), sharing: result.map(value => value.sharing ?? []) })
  }
  console.log("# partner-path-sharing " + JSON.stringify(observations))
  assert.ok(observations.every(row => row.widened.filter(Boolean).length === 1), "the second grant must ask for explicit sharing")
})

test("concurrent grants enforce the same64-path limit as sequential grants", async (t) => {
  const setup = await project(t)
  const sequential = await setup.task({ paths: ["src/api/**"] })
  const parallel = await setup.task({ paths: ["src/api/**"] })
  const add = (name) => Array.from({ length: 63 }, (_, index) => `test/${name}-${index}.js`)
  const first = await widenTaskPaths(setup.store, setup.coordinator, sequential.id, { add: add("seq-a"), reason: "sequential control" })
  const second = await widenTaskPaths(setup.store, setup.coordinator, sequential.id, { add: add("seq-b"), reason: "sequential control" })
  const concurrent = await Promise.all(["par-a", "par-b"].map(name => widenTaskPaths(setup.store, setup.coordinator, parallel.id, { add: add(name), reason: "concurrent control" })))
  const observed = { first: first.widened, second: second.widened, sequentialPaths: taskPaths(await sequential.read()).length, concurrent: concurrent.map(row => row.widened), concurrentPaths: taskPaths(await parallel.read()).length }
  console.log("# partner-path-limit " + JSON.stringify(observed))
  assert.deepEqual([observed.first, observed.second, observed.sequentialPaths], [true, false, 64])
  assert.ok(observed.concurrentPaths <= 64, `kept ${observed.concurrentPaths} paths, over64`)
})
