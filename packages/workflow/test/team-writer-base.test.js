import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { setTimeout } from "node:timers/promises"
import path from "node:path"
import { commitTask, createTaskWorktree, prepareTaskCandidate, runGit, taskCandidate, verifyTaskWorktree } from "../src/team-worktree.js"
import { createTaskRunner } from "../src/team-runner.js"
import { createTaskTools } from "../src/team-tools.js"
import { effectiveTaskBase } from "../src/team-base.js"
import { reviewTask } from "./fixtures/review-task.js"

const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const execute = promisify(execFile)
const object = async (directory) => ({ commit: (await runGit(directory, ["rev-parse", "HEAD"])).toString().trim(), tree: (await runGit(directory, ["rev-parse", "HEAD^{tree}"])).toString().trim() })

// Completed receipts are root-authored around actual Git. These consumer tests
// do not establish the unfinished publisher's source/native authority.
async function fixture(t, { wide = false } = {}) {
  const setup = await reviewTask(t, { ...(wide ? { permission: { maximumPaths: null, taskPaths: null } } : {}) })
  const advance = async ({ publish = true, alreadyMerged = false } = {}) => {
    const task = await setup.store.task(setup.task.id)
    const fromBase = await effectiveTaskBase(setup.workspace, task)
    const writerBefore = await object(task.worktree)
    if (alreadyMerged) await setup.git(["merge", "--ff-only", task.branch])
    else {
      await writeFile(path.join(setup.workspace, "parallel.txt"), "Another coder's merged file\n")
      await setup.git(["add", "parallel.txt"])
      await setup.git(["commit", "-qm", "parallel coder merge"])
    }
    const target = { ...await object(setup.workspace), branch: await setup.git(["symbolic-ref", "--short", "HEAD"]) }
    await runGit(task.worktree, ["-c", "core.editor=true", "rebase", "--onto", target.commit, fromBase.commit])
    const sequence = fromBase.sequence + 1
    const payload = { version: 1, id: `${task.id}-${sequence}`, phase: "rebased", operationID: `rebase-${randomUUID().replaceAll("-", "")}`,
      taskID: task.id, snapshotDigest: task.snapshotDigest, sequence, target,
      fromBase: { commit: fromBase.commit, tree: fromBase.tree, receiptID: fromBase.receiptID }, toBase: { commit: target.commit, tree: target.tree },
      priorCandidate: task.candidate, priorReviewID: task.reviewID, verdictDigest: hash({ fixture: "opaque prior verdict" }), checkDigest: hash({ fixture: "opaque prior check" }),
      writerBefore, writerAfter: await object(task.worktree), writeEpoch: task.writeEpoch, publishedAt: Date.now() }
    const receipt = { ...payload, digest: hash(payload) }
    const save = () => setup.store.withStoreLock(() => setup.store.records("rebases").publish(`${receipt.id}.json`, receipt))
    if (publish) await save()
    return { receipt, save }
  }
  const tools = async (store = setup.store) => {
    const runner = createTaskRunner(setup.store)
    const owner = await runner.acquire(setup.task.id)
    t.after(() => runner.release(owner.ticket).catch(() => {}))
    const admission = await runner.admit(owner.ticket, { kind: "task", text: setup.task.prompt, system: "Frozen initial system" })
    const actor = { sessionID: setup.task.sessionID, directory: setup.task.worktree }
    await runner.bind(actor, { partID: admission.payload.parts[0].id, messageID: "msg_user" })
    const tools = createTaskTools({ store, runner, drainMs: 1000, reviewPreflight: async () => {},
      nativeToolEvidence: async () => ({ userID: "msg_user", assistantID: "msg_assistant" }) })
    const admit = (tool) => tools.admit(actor, { tool, args: {}, callID: "call_submit" })
    return { tools, admit }
  }
  return { ...setup, advance, tools }
}

test("a valid rebase excludes other coders' merged files from the writer's scoped delta", async (t) => {
  const setup = await fixture(t)
  await setup.advance()
  const current = await taskCandidate(setup.workspace, await setup.store.task(setup.task.id))
  assert.deepEqual(current.files, ["src/api/app.js"])
  assert.equal(await setup.git(["show", `${current.commit}:parallel.txt`]), "Another coder's merged file")
})

test("commits after rebase keep original permissions and budgets while including only this writer's files", async (t) => {
  const setup = await fixture(t)
  await setup.advance()
  const before = await setup.store.task(setup.task.id)
  await writeFile(path.join(before.worktree, "src/api/app.js"), "updated candidate\n")
  const result = await commitTask(setup.workspace, before, "fix: post-rebase candidate")
  assert.deepEqual(result.files, ["src/api/app.js"])
  assert.equal((await runGit(before.worktree, ["show", "HEAD:src/api/app.js"])).toString(), "updated candidate\n")
  assert.deepEqual(await setup.store.task(before.id), before)
})

test("the new immutable candidate uses the validated effective-base parent and retains historical pins", async (t) => {
  const setup = await fixture(t, { wide: true })
  const { receipt } = await setup.advance()
  const task = await setup.store.task(setup.task.id)
  const candidate = await prepareTaskCandidate(setup.workspace, task)
  assert.equal(await setup.git(["rev-list", "--parents", "-n", "1", candidate.commit]), `${candidate.commit} ${receipt.toBase.commit}`)
  assert.equal(await setup.git(["rev-parse", setup.task.candidate.ref]), setup.task.candidate.commit)
  assert.deepEqual(candidate.files, ["src/api/app.js"])
  assert.deepEqual(await setup.store.task(task.id), task)
})

test("assignment ancestry alone cannot validate a writer reset behind its completed effective base", async (t) => {
  const setup = await fixture(t)
  const { receipt } = await setup.advance()
  await runGit(setup.task.worktree, ["reset", "--hard", receipt.writerBefore.commit])
  await assert.rejects(verifyTaskWorktree(setup.workspace, await setup.store.task(setup.task.id)), /effective.*base|base.*ancestry|descends.*base/i)
})

test("caller base and permission overrides cannot replace the stored assignment or effective base", async (t) => {
  const setup = await fixture(t)
  const { receipt } = await setup.advance()
  const task = await setup.store.task(setup.task.id)
  await assert.rejects(verifyTaskWorktree(setup.workspace, { ...task, baseCommit: receipt.toBase.commit, baseTree: receipt.toBase.tree }), /immutable assignment/)
  const widened = structuredClone(task)
  widened.snapshot.permission.maximumPaths = null
  widened.snapshot.permission.taskPaths = null
  await assert.rejects(prepareTaskCandidate(setup.workspace, widened), /immutable assignment/)
})

test("unannounced Git rebase or a journal/conflict file cannot advance writer authority", async (t) => {
  const setup = await fixture(t)
  const { receipt } = await setup.advance({ publish: false })
  await setup.store.records("rebase-operations").publish(`${receipt.operationID}.json`, receipt)
  await setup.store.records("rebase-conflicts").publish(`${receipt.operationID}.json`, receipt)
  await assert.rejects(taskCandidate(setup.workspace, await setup.store.task(setup.task.id)), /permission scope/)
  assert.equal(await setup.git(["for-each-ref", "--format=%(objectname)", "refs/nurel/candidates"]), setup.task.candidate.commit)
})

test("an already merged writer cannot adopt its old-parent candidate on the new base", async (t) => {
  const setup = await fixture(t)
  await setup.advance({ alreadyMerged: true })
  const { admit } = await setup.tools()
  await assert.rejects(admit("workflow_review_request"), /empty|candidate.*base|parent/i)
  assert.deepEqual((await setup.store.task(setup.task.id)).candidate, setup.task.candidate)
})

test("receipt publication after pin preparation cannot publish or charge a stale-base task candidate", async (t) => {
  const setup = await fixture(t, { wide: true })
  const pending = await setup.advance({ publish: false })
  let task = await setup.store.task(setup.task.id)
  task = await setup.store.transition(task.id, { revision: task.revision, state: "waiting-review", candidate: null })
  const originalPins = await setup.git(["for-each-ref", "--format=%(objectname)", "refs/nurel/candidates"])
  let published = false
  const store = { ...setup.store, async withStoreLock(action) {
    if (!published && await setup.git(["for-each-ref", "--format=%(objectname)", "refs/nurel/candidates"]) !== originalPins) {
      published = true
      await pending.save()
    }
    return setup.store.withStoreLock(action)
  } }
  const { tools, admit } = await setup.tools(store)
  const claim = await admit("workflow_task_done")
  t.after(() => tools.release(claim).catch(() => {}))
  const before = await setup.store.task(setup.task.id)
  await assert.rejects(tools.done(claim), /base.*changed|effective.*base/i)
  assert.equal(published, true, "Actual candidate pin prepared before concurrent receipt publication")
  assert.deepEqual(await setup.store.task(setup.task.id), before)
})

test("inheriting the new base never permits edits outside the original task scope", async (t) => {
  const setup = await fixture(t)
  await setup.advance()
  const before = await object(setup.task.worktree)
  const index = (await runGit(setup.task.worktree, ["write-tree"])).toString().trim()
  await writeFile(path.join(setup.task.worktree, "parallel.txt"), "Attempt to edit another coder's file\n")
  await assert.rejects(commitTask(setup.workspace, await setup.store.task(setup.task.id), "invalid cross-scope edit"), /permission scope/)
  assert.deepEqual(await object(setup.task.worktree), before)
  assert.equal((await runGit(setup.task.worktree, ["write-tree"])).toString().trim(), index)
})

test("a damaged completed receipt fails before staging permitted writer changes", async (t) => {
  const setup = await fixture(t)
  const { receipt } = await setup.advance()
  await setup.store.records("rebases").write(`${receipt.id}.json`, { ...receipt, digest: "0".repeat(64) })
  const before = await object(setup.task.worktree)
  const index = (await runGit(setup.task.worktree, ["write-tree"])).toString().trim()
  await writeFile(path.join(setup.task.worktree, "src/api/app.js"), "permitted but damaged source\n")
  await assert.rejects(commitTask(setup.workspace, await setup.store.task(setup.task.id), "refuse damaged base"), /Damaged completed/)
  assert.deepEqual(await object(setup.task.worktree), before)
  assert.equal((await runGit(setup.task.worktree, ["write-tree"])).toString().trim(), index)
})

test("missing rebased branch/worktree cannot silently recreate assignment-base state", async (t) => {
  const setup = await fixture(t)
  await setup.advance()
  await setup.git(["worktree", "remove", setup.task.worktree])
  await setup.git(["branch", "-D", setup.task.branch])
  await assert.rejects(createTaskWorktree(setup.workspace, await setup.store.task(setup.task.id)), /Rebased.*explicit recovery/)
  await assert.rejects(stat(setup.task.worktree), /ENOENT/)
  assert.equal(await setup.git(["for-each-ref", "--format=%(objectname)", `refs/heads/${setup.task.branch}`]), "")
})

test("actual Git preparation rejects a base published after commit-tree without pinning the stale candidate", { timeout: 120000 }, async (t) => {
  const setup = await fixture(t, { wide: true })
  const pending = await setup.advance({ publish: false })
  const task = await setup.store.task(setup.task.id)
  const folder = path.join(setup.workspace, ".nurel", "fixture-git")
  await mkdir(folder)
  const marker = path.join(folder, "prepared")
  const release = path.join(folder, "release")
  const wrapper = `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const { existsSync, writeFileSync } = require('node:fs');
const result = spawnSync('/usr/bin/git', process.argv.slice(2), { env: process.env });
if (result.status === 0 && process.argv.includes('commit-tree')) {
  writeFileSync(${JSON.stringify(marker)}, 'prepared');
  const deadline = Date.now() + 10000;
  while (!existsSync(${JSON.stringify(release)}) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  if (!existsSync(${JSON.stringify(release)})) process.exit(91);
}
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
process.exit(result.status ?? 1);
`
  const barrier = path.join(folder, "commit-barrier.cjs")
  await writeFile(barrier, wrapper)
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`
  // Only the intercepted mutation needs Node. Starting a new Node process for
  // every harmless Git read can exhaust the discovery window before the race.
  // On macOS each process a script starts is checked first (up to ~1 s), so the
  // windows below allow for ~25 Git reads through this script before commit-tree.
  await writeFile(path.join(folder, "git"), `#!/bin/sh
for argument do
  if [ "$argument" = commit-tree ]; then
    exec ${quote(process.execPath)} ${quote(barrier)} "$@"
  fi
done
exec /usr/bin/git "$@"
`, { mode: 0o700 })
  const code = `
    const { prepareTaskCandidate } = await import(${JSON.stringify(new URL("../src/team-worktree.js", import.meta.url).href)});
    try { process.stdout.write(JSON.stringify({ candidate: await prepareTaskCandidate(process.argv[1], JSON.parse(process.argv[2])) })); }
    catch (error) { process.stdout.write(JSON.stringify({ error: error.message })); process.exitCode = 1; }
  `
  const startedAt = Date.now()
  const child = execute(process.execPath, ["--input-type=module", "-e", code, setup.workspace, JSON.stringify(task)],
    { env: { ...process.env, NUREL_GIT: path.join(folder, "git"), PATH: `${folder}:${process.env.PATH}` }, timeout: 75000 })
    .then(({ stdout, stderr }) => ({ code: 0, output: stdout, errors: stderr }), (error) => ({ code: error.code, output: error.stdout, errors: error.stderr }))
  let prepared = false
  try {
    const deadline = Date.now() + 60000
    while (Date.now() < deadline) {
      prepared = await readFile(marker, "utf8").then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error })
      if (prepared) break
      await setTimeout(5)
    }
    if (prepared) await pending.save()
  } finally { await writeFile(release, "continue") }
  const result = await child
  const barrierReached = await readFile(marker, "utf8").then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error })
  assert.equal(prepared, true, JSON.stringify({ ...result, barrierReached, elapsedMs: Date.now() - startedAt }))
  assert.equal(result.code, 1, JSON.stringify(result))
  assert.match(JSON.parse(result.output).error, /effective base changed/)
  assert.equal(await setup.git(["for-each-ref", "--format=%(objectname)", "refs/nurel/candidates"]), setup.task.candidate.commit)
  assert.deepEqual(await setup.store.task(task.id), task)
})
