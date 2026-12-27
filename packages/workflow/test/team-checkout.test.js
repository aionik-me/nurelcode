import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { blockedBy, checkoutChanges, commitMain, notifyBlockedMerge, uncommittedNote } from "../src/team-checkout.js"
import { integrate } from "../src/team-integrate.js"
import { createIntegrationWorker, enqueueIntegration } from "../src/team-integration-queue.js"
import { readInbox } from "../src/team-mail.js"
import { taskArtifacts } from "../src/team-artifacts.js"
import { readTeamView } from "../src/team-view.js"
import { mergeBlock } from "../src/team-panel.js"
import { gateHealth, formatHealth } from "../src/team-gate-watch.js"
import { readyTask } from "./fixtures/ready-task.js"
import { repository } from "./fixtures/team-repo.js"

const settled = async () => {}

test("the main checkout's tracked changes name the files and a fingerprint of this exact state; untracked files do not count", async (t) => {
  const repo = await repository(t)
  const clean = await checkoutChanges(repo.directory)
  assert.deepEqual([clean.branch, clean.files, clean.stat], ["main", [], ""])
  await writeFile(path.join(repo.directory, "notes.txt"), "scratch\n")
  assert.equal((await checkoutChanges(repo.directory)).fingerprint, clean.fingerprint, "an untracked file blocks no merge")
  await writeFile(path.join(repo.directory, "README.md"), "fixture\nmore\n")
  const dirty = await checkoutChanges(repo.directory)
  assert.deepEqual(dirty.files, [{ code: " M", path: "README.md" }])
  assert.match(dirty.stat, /README\.md \| 1 \+/)
  assert.notEqual(dirty.fingerprint, clean.fingerprint)
  repo.git(["add", "README.md"])
  assert.deepEqual((await checkoutChanges(repo.directory)).files, [{ code: "M ", path: "README.md" }], "a staged change counts too")
  await writeFile(path.join(repo.directory, "README.md"), "fixture\nmore\nagain\n")
  assert.notEqual((await checkoutChanges(repo.directory)).fingerprint, dirty.fingerprint, "another edit is another state")
  assert.match(uncommittedNote(dirty), /^\[Team\] The main checkout now has uncommitted changes to README\.md\. A task that changes the same files cannot merge while they stay\..*workflow_commit_main/)
})

test("main is told once per blocked task, urgently, with the files, who made them and what to do", async (t) => {
  const { repo, coordinator, task, candidate } = await readyTask(t)
  await writeFile(path.join(repo.directory, "src/app.js"), "export const app = 9\n")
  const checkout = await blockedBy(repo.directory, candidate.commit)
  assert.deepEqual([checkout.kind, checkout.files, checkout.count], ["overlap", ["src/app.js"], 1])
  const request = { taskID: task.id, coordinator: coordinator.sessionID, target: "main", candidate, checkout }
  const first = await notifyBlockedMerge(repo.store, request)
  assert.match(first.id, /^\d{12}$/)
  const again = await notifyBlockedMerge(repo.store, { ...request, checkout: await blockedBy(repo.directory, candidate.commit) })
  assert.equal(again.id, first.id, "the same block is never told twice")
  await writeFile(path.join(repo.directory, "src/app.js"), "export const app = 10\n")
  assert.equal((await notifyBlockedMerge(repo.store, { ...request, checkout: await blockedBy(repo.directory, candidate.commit) })).id, first.id, "another edit of the same file is the same block")
  const inbox = await readInbox(repo.store, await repo.store.actor(coordinator))
  assert.equal(inbox.messages.length, 1)
  const [message] = inbox.messages
  assert.equal(message.urgent, true)
  assert.ok(message.body.startsWith(`Automatic team notice: glm-coder's task "App" (${task.id}) waits: src/app.js has an uncommitted change in the main checkout, and the task changes it too. Other tasks keep merging.`), message.body)
  assert.match(message.body, /If you made the change, commit it with workflow_commit_main \(files \["src\/app\.js"\] and a message\); the task is then rebased onto your commit.*If the user made it, ask the user to commit, stash or revert it; never discard it yourself/s)
  repo.git(["checkout", "--", "src/app.js"])
  await writeFile(path.join(repo.directory, "README.md"), "unrelated\n")
  assert.equal((await blockedBy(repo.directory, candidate.commit)).kind, "other", "an unrelated change holds nothing up")
  assert.equal(await notifyBlockedMerge(repo.store, { ...request, checkout: await blockedBy(repo.directory, candidate.commit) }), undefined, "and tells nothing")
})

test("a merge waits only while uncommitted work meets the task's own paths, and runs again by itself once it does not", async (t) => {
  const { repo, coordinator, task, candidate } = await readyTask(t)
  const worker = createIntegrationWorker(repo.store, { settled })
  // Unrelated uncommitted work never holds a merge up; it is kept as it is.
  await writeFile(path.join(repo.directory, "README.md"), "fixture\nnode --test\n")
  await writeFile(path.join(repo.directory, "src/app.js"), "export const app = 9\n")
  await enqueueIntegration(repo.store, coordinator, task.id)
  const [refused] = await worker.drain()
  assert.deepEqual([refused.status, refused.checkout.kind, refused.checkout.files, refused.checkout.count], ["dirty", "overlap", ["src/app.js"], 1])
  assert.match(refused.detail, /^src\/app\.js has uncommitted changes in the main checkout, and this task changes it too/)
  const blocked = await repo.store.task(task.id)
  assert.equal(blocked.state, "ready")
  assert.match(blocked.lastError, /^Integration dirty: src\/app\.js has uncommitted changes/)
  assert.deepEqual(await worker.drain(), [], "nothing runs again while the overlap stays")
  // The UI and health read the same record.
  const view = await readTeamView(repo.store, { sessionID: coordinator.sessionID })
  assert.deepEqual(view.tasks[0].integration.checkout, { kind: "overlap", files: ["src/app.js"], count: 1 })
  assert.equal(mergeBlock(view.tasks).text, "glm-coder's task waits: src/app.js has your uncommitted change and the task changes it too")
  assert.match(formatHealth({ gate: await gateHealth(repo.store) }), /Merges: 1 ready task waits on the main checkout \(other tasks keep merging\): src\/app\.js has uncommitted changes/)
  repo.git(["checkout", "--", "src/app.js"])
  const [merged] = await worker.drain()
  assert.equal(merged.status, "merged", merged.detail)
  assert.equal(repo.git(["rev-parse", "refs/heads/main"]), candidate.commit)
  assert.equal((await repo.store.task(task.id)).state, "merged")
  assert.equal(await readFile(path.join(repo.directory, "README.md"), "utf8"), "fixture\nnode --test\n", "the unrelated edit is kept byte for byte")
})

test("a path the task adds that exists untracked refuses its merge; an untracked file elsewhere is ignored", async (t) => {
  const { repo, coordinator, task, candidate } = await readyTask(t)
  const added = repo.commit(task.baseCommit, { "src/app.js": "export const app = 3\n", "src/extra.js": "export const extra = 1\n" })
  await writeFile(path.join(repo.directory, "src/extra.js"), "the user's own file\n")
  const local = await blockedBy(repo.directory, added.commit)
  assert.deepEqual([local.kind, local.files], ["untracked", ["src/extra.js"]])
  const refusal = await integrate(repo.store, { taskID: task.id, target: "main", base: { commit: task.baseCommit, tree: task.baseTree }, candidate: added })
  assert.equal(refusal.outcome, "dirty")
  assert.match(refusal.detail, /^This task adds src\/extra\.js, which exists untracked in the main checkout and would be overwritten/)
  assert.equal(await readFile(path.join(repo.directory, "src/extra.js"), "utf8"), "the user's own file\n")
  const worker = createIntegrationWorker(repo.store, { settled })
  await writeFile(path.join(repo.directory, "scratch.txt"), "ignored by the merge\n")
  assert.equal((await blockedBy(repo.directory, candidate.commit)).kind, "other", "nothing meets the task's own candidate")
  await enqueueIntegration(repo.store, coordinator, task.id)
  const [merged] = await worker.drain()
  assert.equal(merged.status, "merged", merged.detail)
  assert.equal(await readFile(path.join(repo.directory, "scratch.txt"), "utf8"), "ignored by the merge\n")
  assert.equal(await readFile(path.join(repo.directory, "src/extra.js"), "utf8"), "the user's own file\n")
})

// On a disk that folds case (macOS), the README.md a candidate adds was found as the readme.md it
// renames, so the merge was refused for good and main was told to move or delete a tracked file.
test("a case-only rename merges, and a notice never advises deleting a file Git tracks", async (t) => {
  const { repo, coordinator, task } = await readyTask(t)
  const folds = await readFile(path.join(repo.directory, "readme.md")).then(() => true, () => false)
  const renamed = repo.commit(task.baseCommit, { "README.md": null, "readme.md": "fixture\n" })
  assert.deepEqual(await blockedBy(repo.directory, renamed.commit).then((local) => [local.kind, local.files]), ["other", []])
  const merged = await integrate(repo.store, { taskID: task.id, target: "main", base: { commit: task.baseCommit, tree: task.baseTree }, candidate: renamed })
  assert.equal(merged.outcome, "merged", merged.detail)
  assert.equal(repo.git(["ls-files"]).split("\n").includes("readme.md"), true)
  assert.equal(repo.git(["status", "--porcelain"]), "")
  if (!folds) return
  // A second spelling beside a path Git keeps: the disk holds one file for both.
  const doubled = repo.commit(renamed.commit, { "README.md": "second spelling\n" })
  const checkout = await blockedBy(repo.directory, doubled.commit)
  assert.deepEqual([checkout.kind, checkout.files], ["untracked", ["README.md"]])
  await notifyBlockedMerge(repo.store, { taskID: task.id, coordinator: coordinator.sessionID, target: "main", candidate: doubled, checkout })
  const [message] = (await readInbox(repo.store, await repo.store.actor(coordinator))).messages
  assert.doesNotMatch(message.body, /If you created it, move or delete it/)
  assert.match(message.body, /README\.md, which this disk cannot tell apart from readme\.md, a file Git tracks: never move or delete it/)
})

test("a refusal that is no overlap (hidden flags, conflicts) waits until the checkout changes instead of retrying every sweep", async (t) => {
  const { repo, coordinator, task } = await readyTask(t)
  const worker = createIntegrationWorker(repo.store, { settled })
  const request = await enqueueIntegration(repo.store, coordinator, task.id)
  const checkout = await checkoutChanges(repo.directory)
  await repo.store.records("integration-queue").write(`${task.id}.json`, { ...request, status: "dirty", outcome: "dirty", detail: "Some tracked files are marked assume-unchanged",
    checkout: { kind: "other", files: [], count: 0, fingerprint: checkout.fingerprint } })
  assert.deepEqual(await worker.drain(), [], "the same checkout state is not retried")
  await writeFile(path.join(repo.directory, "README.md"), "fixture\nedit\n")
  repo.git(["commit", "-qam", "user commit"])
  const [after] = await worker.drain()
  assert.equal(after.status, "moved", "a changed checkout is tried again")
})

test("main's commit takes only the named tracked changes, on the target branch, and refuses everything else", async (t) => {
  const repo = await repository(t)
  const commit = (files, options = {}) => commitMain(repo.directory, { files, message: "chore: fix the test script", target: "main", ...options })
  await assert.rejects(commit(["README.md"]), /Not a tracked file with uncommitted changes: README\.md\. Changed tracked files: none/)
  await writeFile(path.join(repo.directory, "README.md"), "fixture\nby main\n")
  await writeFile(path.join(repo.directory, "src/app.js"), "export const app = 7\n")
  await writeFile(path.join(repo.directory, "new.js"), "new\n")
  await assert.rejects(commit(["new.js"]), /Not a tracked file with uncommitted changes: new\.js\. Changed tracked files: README\.md, src\/app\.js\. A new file reaches the project through a coder's task: do not retry workflow_commit_main for it; if the goal is met and the user asked for this file, first add it as a criterion with workflow_goal_plan \(for example: \{"action":"add","text":"Commit the requested file new\.js","reason":"The user requested new\.js\."\}\), then start a coder task serving that criterion/)
  // The internal adding exception (used by src/assets.js for its manifest) stays intact.
  await writeFile(path.join(repo.directory, "assets.json"), "{}\n")
  const manifest = await commit(["assets.json"], { adding: ["assets.json"], message: "chore: add asset manifest" })
  assert.deepEqual(manifest.files, ["assets.json"])
  repo.git(["reset", "--hard", "HEAD~1"])
  await writeFile(path.join(repo.directory, "README.md"), "fixture\nby main\n")
  await writeFile(path.join(repo.directory, "src/app.js"), "export const app = 7\n")
  await writeFile(path.join(repo.directory, "new.js"), "new\n")
  await assert.rejects(commit(["README.md"], { message: "  " }), /Give the commit a message/)
  await assert.rejects(commit([]), /Name the files/)
  await assert.rejects(commit(["README.md"], { target: "release" }), /on main, not the team's target branch release; nothing was committed/)
  const preview = await commit(["README.md"], { preview: true })
  assert.deepEqual([preview.preview, preview.files], [true, ["README.md"]])
  assert.match(preview.diff, /\+by main/)
  assert.equal(repo.git(["rev-parse", "HEAD"]), repo.head().commit)
  assert.equal(repo.git(["log", "-1", "--format=%s"]), "base", "a preview commits nothing")
  const done = await commit(["./README.md"])
  assert.deepEqual([done.branch, done.files, done.remaining], ["main", ["README.md"], ["src/app.js"]])
  assert.equal(repo.git(["log", "-1", "--format=%s"]), "chore: fix the test script")
  assert.equal(repo.git(["show", "--name-only", "--format=", "HEAD"]), "README.md", "only the named file is in the commit")
  assert.equal(repo.git(["status", "--porcelain", "--untracked-files=no"]), " M src/app.js", "the other change is left as it was")
  repo.git(["checkout", "--", "src/app.js"])
  // Paths that never belong in a commit, even when tracked.
  for (const [name, refusal] of [["node_modules/pkg/index.js", /dependency folder/], [".env", /may hold credentials/], ["keys/server.pem", /may hold credentials/]]) {
    await mkdir(path.dirname(path.join(repo.directory, name)), { recursive: true })
    await writeFile(path.join(repo.directory, name), "one\n")
    repo.git(["add", "-f", name])
    repo.git(["commit", "-qm", `track ${name}`])
    await writeFile(path.join(repo.directory, name), "two\n")
    await assert.rejects(commit([name]), refusal)
    repo.git(["checkout", "--", name])
  }
  await writeFile(path.join(repo.directory, "src/app.js"), "export const apiKey = \"sk_live_abcdefghijklmnopqrstuvwx\"\n")
  await assert.rejects(commit(["src/app.js"]), /The change to src\/app\.js adds what looks like a credential/)
  await assert.rejects(commit(["src/app.js"]).catch((error) => { throw new Error(error.message.includes("sk_live") ? "leaked" : "ok") }), /ok/, "the credential is never repeated")
  repo.git(["checkout", "--", "src/app.js"])
  // A merge in progress belongs to the user.
  await writeFile(path.join(repo.directory, ".git", "MERGE_HEAD"), `${repo.head().commit}\n`)
  await writeFile(path.join(repo.directory, "README.md"), "fixture\nmid-merge\n")
  await assert.rejects(commit(["README.md"]), /A merge is in progress in the main checkout/)
  repo.git(["checkout", "-q", "--detach"])
  await assert.rejects(commit(["README.md"]), /detached HEAD/)
})

test("a task's checkouts allow untracked dependency folders by default, beside the declared artifacts", () => {
  assert.deepEqual(taskArtifacts({}, ["node_modules", ".venv"]), ["node_modules", ".venv"])
  assert.deepEqual(taskArtifacts({ worktreeArtifacts: ["dist", "node_modules"] }, ["node_modules"]), ["dist", "node_modules"])
  assert.deepEqual(taskArtifacts({ worktreeArtifacts: ["dist"] }), ["dist"], "a folder the project tracks is left out by the caller")
  assert.deepEqual(taskArtifacts({}, ["src"]), [], "only dependency folders are ever added")
})
