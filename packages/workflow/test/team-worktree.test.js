import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { execFile, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { promisify } from "node:util"
import { teamStore } from "../src/team-store.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { REFUSED_LENGTHS, structuredMessage } from "./fixtures/commit-messages.js"
import { removeLast } from "./fixtures/remove-last.js"

const execute = promisify(execFile)
const moduleURL = new URL("../src/team-worktree.js", import.meta.url).href

async function fixture(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-team-worktrees-")))
  removeLast(t, directory)
  const git = (args, cwd = directory) => execute("git", args, { cwd }).then((result) => result.stdout.trim())
  await git(["init", "-q"])
  await git(["config", "user.name", "Nurel fixture"])
  await git(["config", "user.email", "fixture@invalid.example"])
  await mkdir(path.join(directory, "src/api"), { recursive: true })
  await writeFile(path.join(directory, "src/api/account.js"), "export const account = 1\n")
  await writeFile(path.join(directory, "src/shared.js"), "export const shared = 1\n")
  await git(["add", "."])
  await git(["commit", "-qm", "fixture base"])
  const store = await teamStore(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const task = async (name = "backend", permission) => {
    const frozen = snapshot(name)
    if (permission) Object.assign(frozen.permission, permission)
    return store.createTask({ snapshot: frozen, coordinator: { sessionID: "ses_main", directory }, title: name, prompt: "Private worktree test", baseCommit: await git(["rev-parse", "HEAD"]), baseTree: await git(["rev-parse", "HEAD^{tree}"]) })
  }
  return { directory, git, store, task, api: await import(moduleURL) }
}

for (const operation of ["commit", "submit"]) test(`an empty private ${operation} is refused without creating a commit or candidate pin`, async (t) => {
  const { directory, git, task, api } = await fixture(t)
  const created = await task()
  await api.createTaskWorktree(directory, created)
  const head = await git(["rev-parse", "HEAD"], created.worktree)
  await assert.rejects(operation === "commit" ? api.commitTask(directory, created, "empty") : api.prepareTaskCandidate(directory, created), /nothing to commit|empty|no.*change|delta/i)
  assert.equal(await git(["rev-parse", "HEAD"], created.worktree), head)
  assert.equal(await git(["for-each-ref", "refs/nurel/candidates"]), "")
})

test("candidate submission refuses writer edits hidden by a stale real index", async (t) => {
  const { directory, git, task, api } = await fixture(t)
  const created = await task()
  await api.createTaskWorktree(directory, created)
  await git(["config", "core.checkStat", "minimal"], created.worktree)
  await git(["config", "core.trustctime", "false"], created.worktree)
  const file = path.join(created.worktree, "src/api/account.js")
  const old = new Date(Date.now() - 3600000)
  await utimes(file, old, old)
  await git(["update-index", "--refresh"], created.worktree)
  await writeFile(file, "export const account = 2\n")
  await utimes(file, old, old)
  assert.equal(await git(["status", "--porcelain"], created.worktree), "")
  await assert.rejects(api.taskCandidate(directory, created), /clean|content/)
  await assert.rejects(api.prepareTaskCandidate(directory, created), /clean|content/)
  assert.equal(await git(["for-each-ref", "refs/nurel/candidates"]), "", "no misleading submission is pinned")
})

test("task worktrees isolate simultaneous writers and recover an already-created branch/worktree", async (t) => {
  const { directory, git, task, api } = await fixture(t)
  const first = await task("first")
  const second = await task("second")
  await Promise.all([api.createTaskWorktree(directory, first), api.createTaskWorktree(directory, second)])
  await writeFile(path.join(first.worktree, "src/api/account.js"), "first coder\n")
  await writeFile(path.join(second.worktree, "src/api/account.js"), "second coder\n")
  assert.equal(await readFile(path.join(directory, "src/api/account.js"), "utf8"), "export const account = 1\n")
  assert.equal(await readFile(path.join(first.worktree, "src/api/account.js"), "utf8"), "first coder\n")
  await api.createTaskWorktree(directory, first)
  assert.equal(await git(["symbolic-ref", "--short", "HEAD"], first.worktree), first.branch)
  const partial = await task("partial")
  await git(["branch", partial.branch, partial.baseCommit])
  await api.createTaskWorktree(directory, partial)
  assert.equal(await git(["rev-parse", "HEAD"], partial.worktree), partial.baseCommit)
})

test("worktree creation rejects out-of-workspace symlinks before creating descendants", async (t) => {
  const { directory, task, api } = await fixture(t)
  const outside = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-worktree-outside-")))
  removeLast(t, outside)
  await symlink(outside, path.join(directory, ".nurel/worktrees"))
  const created = await task()
  await assert.rejects(api.createTaskWorktree(directory, created), /escape|workspace|symlink/i)
  await assert.rejects(readFile(path.join(outside, created.id)), /ENOENT/)
})

test("a task path naming a folder grants the files under it, and only those", async (t) => {
  const { directory, task, api } = await fixture(t)
  const created = await task("backend", { maximumPaths: null, taskPaths: ["src/api", "docs/"] })
  await api.createTaskWorktree(directory, created)
  assert.equal(await api.taskPath(created, "src/api/account.js", { write: true }), "src/api/account.js")
  assert.equal(await api.taskPath(created, "src/api/deep/handler.js", { write: true }), "src/api/deep/handler.js")
  assert.equal(await api.taskPath(created, "docs/guide.md", { write: true }), "docs/guide.md")
  await assert.rejects(api.taskPath(created, "src/apix/account.js", { write: true }), /scope/, "a sibling with the same prefix is not inside")
  await assert.rejects(api.taskPath(created, "src/shared.js", { write: true }), /scope/)
})

// workflow_godot tells coders to commit the .uid and .import files Godot makes beside their sources;
// a task scoped to the sources once could not commit them.
test("a task commits the Godot .uid and .import files beside the files it may change, and no other sidecar", async (t) => {
  const { directory, git, task, api } = await fixture(t)
  const created = await task("backend", { maximumPaths: ["src/**/*.gd", "src/**/*.png"], taskPaths: ["src/game/player.gd", "src/game/art/*.png"] })
  await api.createTaskWorktree(directory, created)
  await mkdir(path.join(created.worktree, "src/game/art"), { recursive: true })
  const made = { "src/game/player.gd": "extends Node\n", "src/game/player.gd.uid": "uid://b3player\n", "src/game/art/hero.png": "png\n", "src/game/art/hero.png.import": "[remap]\nimporter=\"texture\"\n" }
  await Promise.all(Object.entries(made).map(([name, content]) => writeFile(path.join(created.worktree, name), content)))
  const result = await api.commitTask(directory, created, "feat: player with its Godot ids")
  assert.deepEqual(result.files.sort(), Object.keys(made).sort())
  assert.equal(await git(["status", "--porcelain"], created.worktree), "")
  assert.equal(await api.taskPath(created, "src/game/player.gd.uid", { write: true }), "src/game/player.gd.uid", "a coder's own tools may write it too")
  for (const outside of ["src/game/enemy.gd.uid", "src/game/player.gd.uid.import", "src/game/art/hero.jpg.import"]) {
    await writeFile(path.join(created.worktree, outside), "stray\n")
    await assert.rejects(api.commitTask(directory, created, "stray sidecar"), new RegExp(`outside its permission scope: ${outside.replaceAll(".", "\\.")} \\(this (task's|coder's own) paths`))
    await rm(path.join(created.worktree, outside))
  }
  assert.equal(await git(["rev-parse", "HEAD"], created.worktree), result.commit, "nothing more was committed")
})

test("file permissions intersect maximum and task paths and reject symlink/reserved targets", async (t) => {
  const { directory, task, api } = await fixture(t)
  const created = await task()
  await api.createTaskWorktree(directory, created)
  assert.equal(await api.taskPath(created, "src/api/account.js", { write: true }), "src/api/account.js")
  assert.equal(await api.taskPath(created, "src/shared.js"), "src/shared.js", "coders can read project context outside their edit scope")
  await assert.rejects(api.taskPath(created, "src/shared.js", { write: true }), /scope|permission|path/i)
  await assert.rejects(api.taskPath(created, "../outside.js", { write: true }), /escape|outside|worktree/i)
  await assert.rejects(api.taskPath(created, ".git", { write: true }), /reserved|git|state/i)
  await mkdir(path.join(created.worktree, ".nurel"))
  await symlink(path.join(created.worktree, ".nurel"), path.join(created.worktree, "src/api/state-link"))
  await assert.rejects(api.taskPath(created, "src/api/state-link/record.json", { write: true }), /reserved|state/i)
  await symlink(path.join(created.worktree, "src"), path.join(created.worktree, "src/api/scope-link"))
  await assert.rejects(api.taskPath(created, "src/api/scope-link/shared.js", { write: true }), /scope|permission/i)
  await symlink(directory, path.join(created.worktree, "src/api/outside-link"))
  await assert.rejects(api.taskPath(created, "src/api/outside-link/src/shared.js"), /escape|outside|worktree/i)
})

test("a coder reads and writes its scratch folder, never through a link, and a refusal names the path and where to work", async (t) => {
  const { directory, task, api } = await fixture(t)
  const created = await task()
  await api.createTaskWorktree(directory, created)
  const scratch = api.taskScratch(created)
  assert.equal(scratch, path.join(directory, ".nurel", "scratch", created.id))
  assert.equal(await api.taskPath(created, path.join(scratch, "probe.mjs"), { write: true }), path.join("..", "..", "scratch", created.id, "probe.mjs"), "before the folder is made too")
  await mkdir(path.join(scratch, "clean"), { recursive: true })
  assert.equal(await api.taskPath(created, path.join(scratch, "clean", "out.txt"), { write: true }), path.join("..", "..", "scratch", created.id, "clean", "out.txt"))
  assert.equal(await api.taskPath(created, path.join("..", "..", "scratch", created.id, "clean")), path.join("..", "..", "scratch", created.id, "clean"))
  await symlink(path.join(directory, "src"), path.join(scratch, "main-src"))
  await assert.rejects(api.taskPath(created, path.join(scratch, "main-src", "shared.js"), { write: true }), new RegExp(`is outside your worktree: work in ${created.worktree}, or for temporary files in your scratch folder ${scratch}$`))
  await assert.rejects(api.taskPath(created, path.join(scratch, "main-src"), { write: true }), /is a link in your scratch folder/)
  await assert.rejects(api.taskPath(created, path.join(directory, ".nurel", "scratch", "task-" + "f".repeat(32), "x"), { write: true }), /is outside your worktree/, "another task's scratch folder is not this one's")
  await assert.rejects(api.taskPath(created, "/tmp/clean/package.json"), new RegExp(`/tmp/clean/package.json is outside your worktree: work in ${created.worktree}, or for temporary files in your scratch folder ${scratch}$`))
})

// A commit made and then refused by the content proof read as a failed commit: the coder committed
// again, heard "Nothing to commit", and looped.
test("a commit the broker made is reported with what stops its submission, never as a failure", async (t) => {
  const { directory, git, task, api } = await fixture(t)
  const created = await task()
  await api.createTaskWorktree(directory, created)
  await git(["config", "core.checkStat", "minimal"], created.worktree)
  await git(["config", "core.trustctime", "false"], created.worktree)
  const file = path.join(created.worktree, "src/api/account.js")
  const old = new Date(Date.now() - 3600000)
  await utimes(file, old, old)
  await git(["update-index", "--refresh"], created.worktree)
  await writeFile(file, "export const account = 2\n")
  await utimes(file, old, old)
  await writeFile(path.join(created.worktree, "src/api/added.js"), "export const added = 1\n")
  const result = await api.commitTask(directory, created, "feat: add")
  assert.equal(result.commit, await git(["rev-parse", "HEAD"], created.worktree))
  assert.match(result.problem, /^Committed as [a-f0-9]{40,64}, but this commit cannot be submitted as it stands: .*clean committed content/)
})

// Git's own checkout converts line endings (eol=crlf) and expands $Id$ (ident); comparing raw bytes
// refused every such checkout, so a coder could never submit and the review checkout failed too.
test("a checkout Git converted (eol=crlf, ident) is proven, commits and submits; an edit under it still differs", async (t) => {
  const { directory, git, task, api } = await fixture(t)
  await writeFile(path.join(directory, ".gitattributes"), "*.txt text eol=crlf\n*.id ident\n")
  await writeFile(path.join(directory, "src/api/notes.txt"), "one\ntwo\n")
  await writeFile(path.join(directory, "src/api/version.id"), "$Id$\n")
  await git(["add", "."])
  await git(["commit", "-qm", "converted files"])
  await rm(path.join(directory, "src/api/notes.txt"))
  await git(["checkout", "--", "src/api/notes.txt"])
  const created = await task()
  await api.createTaskWorktree(directory, created)
  assert.equal(await readFile(path.join(created.worktree, "src/api/notes.txt"), "utf8"), "one\r\ntwo\r\n", "Git wrote CRLF")
  assert.match(await readFile(path.join(created.worktree, "src/api/version.id"), "utf8"), /^\$Id: [a-f0-9]{40,64} \$\n$/, "Git expanded $Id$")
  const { checkoutMatchesTree } = await import("../src/team-content-proof.js")
  assert.equal(await checkoutMatchesTree(created.worktree, created.baseTree), true)
  await writeFile(path.join(created.worktree, "src/api/notes.txt"), "one\r\nthree\r\n")
  const result = await api.commitTask(directory, created, "feat: notes")
  assert.equal(result.problem, undefined, result.problem)
  assert.match((await api.prepareTaskCandidate(directory, created)).commit, /^[a-f0-9]{40,64}$/)
  const tree = await git(["rev-parse", "HEAD^{tree}"], created.worktree)
  await writeFile(path.join(created.worktree, "src/api/notes.txt"), "one\r\nthree\r\nfour\r\n")
  assert.equal(await checkoutMatchesTree(created.worktree, tree), false, "an edited converted file differs")
  await writeFile(path.join(created.worktree, "src/api/notes.txt"), "one\nthree\n")
  assert.equal(await checkoutMatchesTree(created.worktree, tree), true, "the blob's own bytes still prove it")
  await writeFile(path.join(created.worktree, "src/api/version.id"), "$Id: edited $\n")
  assert.equal(await checkoutMatchesTree(created.worktree, tree), false, "an edit inside $Id$ is not Git's expansion")
})

test("a submodule or a file under a configured external filter refuses the task before it starts, naming it", async (t) => {
  const { directory, git, task, api } = await fixture(t)
  const commit = await git(["rev-parse", "HEAD"])
  await git(["update-index", "--add", "--cacheinfo", `160000,${commit},vendor/lib`])
  await git(["commit", "-qm", "submodule"])
  const linked = await task("linked")
  await assert.rejects(api.createTaskWorktree(directory, linked), /This task cannot start: vendor\/lib is a Git submodule/)
  await assert.rejects(readFile(path.join(linked.worktree, "src/shared.js")), /ENOENT/, "no worktree was made")
  await git(["rm", "-q", "--cached", "vendor/lib"])
  await mkdir(path.join(directory, "assets"))
  // Named media, not lfs: a machine with Git LFS installed configures lfs for every repository.
  await writeFile(path.join(directory, ".gitattributes"), "*.bin filter=media\n")
  await writeFile(path.join(directory, "assets/model.bin"), "pointer\n")
  await git(["add", "."])
  await git(["commit", "-qm", "large files"])
  // The attribute alone, with no driver configured, runs nothing: Git writes such a file as it is.
  await api.createTaskWorktree(directory, await task("plain"))
  await git(["config", "filter.media.smudge", "cat"])
  await git(["config", "filter.media.clean", "cat"])
  await assert.rejects(api.createTaskWorktree(directory, await task("filtered")), /assets\/model\.bin has the Git attribute filter=media.*filter "media" is configured/)
})

test("broker commit handles spaces, deletions and new files without staging outside the task", async (t) => {
  const { directory, git, task, api } = await fixture(t)
  const created = await task()
  await api.createTaskWorktree(directory, created)
  await rm(path.join(created.worktree, "src/api/account.js"))
  await writeFile(path.join(created.worktree, "src/api/new file.js"), "export const added = 1\n")
  const result = await api.commitTask(directory, created, "feat: implement account API")
  assert.match(result.commit, /^[a-f0-9]{40,64}$/)
  assert.deepEqual(result.files.sort(), ["src/api/account.js", "src/api/new file.js"])
  assert.equal(await git(["status", "--porcelain"], created.worktree), "")
  assert.equal(await git(["rev-parse", "HEAD"]), created.baseCommit)
  assert.equal((await api.taskCandidate(directory, created)).commit, result.commit)
})

// Coders write long structured messages; 35 of them, 2041 to 7083 characters, were refused at the
// old limit of 2000, each costing a whole model request.
test("a coder's long structured commit message is committed whole, at every length refused in the field and at the 20000-character limit", async (t) => {
  const { directory, git, task, api } = await fixture(t)
  const created = await task()
  await api.createTaskWorktree(directory, created)
  for (const length of [...REFUSED_LENGTHS, 20000]) {
    const message = structuredMessage(length)
    assert.equal(message.length, length)
    await writeFile(path.join(created.worktree, "src/api/account.js"), `export const account = ${length}\n`)
    const result = await api.commitTask(directory, created, message)
    assert.equal(await git(["show", "-s", "--format=%B", result.commit], created.worktree), message, `the ${length}-character message is kept as given`)
    assert.equal(await git(["show", "-s", "--format=%(trailers:key=Co-Authored-By,valueonly)", result.commit], created.worktree), "Claude Opus 5.5 <noreply@anthropic.com>")
  }
})

test("a commit message's markdown headings survive a user's commit.cleanup=strip", async (t) => {
  const { directory, git, task, api } = await fixture(t)
  await git(["config", "commit.cleanup", "strip"])
  const created = await task()
  await api.createTaskWorktree(directory, created)
  await writeFile(path.join(created.worktree, "src/api/account.js"), "export const account = 2\n")
  const message = structuredMessage(1500)
  assert.match(message, /^## Done$/m)
  const result = await api.commitTask(directory, created, message)
  assert.equal(await git(["show", "-s", "--format=%B", result.commit], created.worktree), message, "its ## lines are body, not comments")
})

test("an empty, NUL-holding or over-long commit message is refused with the limit and its length, and nothing is committed", async (t) => {
  const { directory, git, task, api } = await fixture(t)
  const created = await task()
  await api.createTaskWorktree(directory, created)
  await writeFile(path.join(created.worktree, "src/api/account.js"), "export const account = 2\n")
  const head = await git(["rev-parse", "HEAD"], created.worktree)
  const refused = [["", /blank \(0 characters given/], [" \n\t", /blank \(3 characters given/], ["feat: account\0API", /NUL character.*\(17 characters given/],
    [structuredMessage(20001), /too long \(20001 characters given/], [undefined, /not text/]]
  for (const [message, reason] of refused) {
    await assert.rejects(api.commitTask(directory, created, message), (error) => {
      assert.match(error.message, reason)
      assert.match(error.message, /holds 1 to 20000 characters/)
      return true
    })
  }
  assert.equal(await git(["rev-parse", "HEAD"], created.worktree), head)
  assert.equal(await git(["diff", "--cached", "--name-only"], created.worktree), "", "nothing was staged")
})

test("out-of-scope untracked, staged and already-committed changes cannot become a candidate", async (t) => {
  const { directory, git, task, api } = await fixture(t)
  const created = await task()
  await api.createTaskWorktree(directory, created)
  await writeFile(path.join(created.worktree, "src/shared.js"), "outside scope\n")
  await assert.rejects(api.commitTask(directory, created, "bad change"), /scope|permission/i)
  await git(["add", "src/shared.js"], created.worktree)
  await assert.rejects(api.commitTask(directory, created, "bad staged change"), /scope|permission/i)
  await git(["commit", "-qm", "external commit bypassing broker"], created.worktree)
  await assert.rejects(api.taskCandidate(directory, created), /scope|permission/i)
  await writeFile(path.join(created.worktree, "src/api/uncommitted.js"), "dirty\n")
  await assert.rejects(api.taskCandidate(directory, created), /clean|dirty/i)
})

test("a task never adopts an unrelated branch or a non-worktree directory", async (t) => {
  const { directory, git, task, api } = await fixture(t)
  const created = await task()
  await api.createTaskWorktree(directory, created)
  await git(["checkout", "-qb", "unrelated"], created.worktree)
  await assert.rejects(api.commitTask(directory, created, "wrong branch"), /branch|identity/i)
  await assert.rejects(api.createTaskWorktree(directory, created), /branch|identity/i)
  const empty = await task("empty")
  await mkdir(empty.worktree)
  await assert.rejects(api.createTaskWorktree(directory, empty), /worktree|registered|identity/i)
})

test("a rename into the task scope still rejects deleting its out-of-scope source", async (t) => {
  const { directory, task, api } = await fixture(t)
  const created = await task()
  await api.createTaskWorktree(directory, created)
  await rename(path.join(created.worktree, "src/shared.js"), path.join(created.worktree, "src/api/moved.js"))
  await assert.rejects(api.commitTask(directory, created, "rename outside source"), /scope|permission/i)
})

test("maximum-path policy cannot be widened by task alternatives; filenames retain whitespace", async (t) => {
  const { directory, task, api } = await fixture(t)
  const created = await task("backend", { taskPaths: ["src/api/**", "test/api/**"] })
  await api.createTaskWorktree(directory, created)
  await mkdir(path.join(created.worktree, "test/api"), { recursive: true })
  await assert.rejects(api.taskPath(created, "test/api/account.js", { write: true }), /scope|permission/i)
  await writeFile(path.join(created.worktree, "src/api/-special\nfile.js"), "export const special = 1\n")
  const result = await api.commitTask(directory, created, "feat: preserve literal filenames")
  assert.deepEqual(result.files, ["src/api/-special\nfile.js"])
})

test("broker git ignores ambient repository/index routing and suppresses checkout hooks", async (t) => {
  const { directory, git, task, api } = await fixture(t)
  await writeFile(path.join(directory, ".git/hooks/post-checkout"), "#!/bin/sh\nexit 17\n", { mode: 0o755 })
  const created = await task()
  await api.createTaskWorktree(directory, created)
  await writeFile(path.join(created.worktree, "src/api/account.js"), "broker-owned change\n")
  const outside = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-git-routing-")))
  removeLast(t, outside)
  await git(["init", "-q"], outside)
  const code = `const api=await import(${JSON.stringify(moduleURL)}); const result=await api.commitTask(process.argv[1], JSON.parse(process.argv[2]), 'feat: isolated commit'); process.stdout.write(JSON.stringify(result));`
  const result = await execute(process.execPath, ["--input-type=module", "-e", code, directory, JSON.stringify(created)], {
    env: { ...process.env, GIT_DIR: path.join(outside, ".git"), GIT_WORK_TREE: outside, GIT_INDEX_FILE: path.join(outside, "wrong-index") },
  })
  assert.equal(JSON.parse(result.stdout).files[0], "src/api/account.js")
  await assert.rejects(readFile(path.join(outside, "wrong-index")), /ENOENT/)
  assert.equal(await git(["rev-parse", "HEAD"]), created.baseCommit)
})

test("unrestricted tasks still reject reserved paths regardless of filesystem casing", async (t) => {
  const { directory, task, api } = await fixture(t)
  const created = await task("backend", { maximumPaths: null, taskPaths: null, bash: null })
  await api.createTaskWorktree(directory, created)
  for (const reserved of [".Nurel", ".OpenCode", ".GIT"]) {
    await assert.rejects(api.taskPath(created, `${reserved}/forged.json`, { write: true }), /reserved|state/i)
  }
  await mkdir(path.join(created.worktree, ".Nurel/team"), { recursive: true })
  await writeFile(path.join(created.worktree, ".Nurel/team/forged.json"), "{}")
  await assert.rejects(api.commitTask(directory, created, "reserved path"), /reserved|state/i)
})

test("dangling symlinks cannot hide escaped, reserved or out-of-scope targets", async (t) => {
  const { directory, task, api } = await fixture(t)
  for (const [name, target] of [["reserved", "../../.NuReL"], ["outside", "../../../../../../tmp/missing-team-target"], ["git", "../../.git/config"], ["scope", "../missing.js"]]) {
    const created = await task(name)
    await api.createTaskWorktree(directory, created)
    await symlink(target, path.join(created.worktree, "src/api/link"))
    await assert.rejects(api.taskPath(created, "src/api/link", { write: true }), /reserved|scope|escape|worktree/i)
    await assert.rejects(api.commitTask(directory, created, "invalid dangling link"), /reserved|scope|escape|worktree/i)
  }
})

test("a dangling contained scoped link is valid but committed escaped links are rejected", async (t) => {
  const { directory, git, task, api } = await fixture(t)
  const created = await task()
  await api.createTaskWorktree(directory, created)
  await symlink("future.js", path.join(created.worktree, "src/api/link"))
  assert.equal(await api.taskPath(created, "src/api/link", { write: true }), "src/api/link")
  await api.commitTask(directory, created, "feat: valid dangling link")
  await rm(path.join(created.worktree, "src/api/link"))
  await symlink("../../.nurel", path.join(created.worktree, "src/api/link"))
  await git(["add", "src/api/link"], created.worktree)
  await git(["commit", "-qm", "externally committed invalid link"], created.worktree)
  await assert.rejects(api.taskCandidate(directory, created), /reserved|scope|escape|worktree/i)
  // core.symlinks=false can materialize a committed symlink as an ordinary file.
  await git(["config", "core.symlinks", "false"], created.worktree)
  await rm(path.join(created.worktree, "src/api/link"))
  await git(["checkout", "--", "src/api/link"], created.worktree)
  await assert.rejects(api.taskCandidate(directory, created), /reserved|scope|escape|worktree/i)
})

test("branch verification uses the full ref and reports non-descendant history clearly", async (t) => {
  const { directory, git, task, api } = await fixture(t)
  const created = await task()
  await api.createTaskWorktree(directory, created)
  await git(["tag", created.branch], created.worktree)
  const verified = await api.verifyTaskWorktree(directory, created)
  assert.equal(verified.tree, await git(["rev-parse", `${verified.commit}^{tree}`], created.worktree))
  const unrelated = await git(["commit-tree", created.baseTree, "-m", "unrelated root"], created.worktree)
  await git(["update-ref", `refs/heads/${created.branch}`, unrelated], created.worktree)
  await assert.rejects(api.verifyTaskWorktree(directory, created), /no longer descends from its base/i)
})

test("staging treats wildcard and pathspec-shaped names literally", async (t) => {
  const { directory, task, api } = await fixture(t)
  const created = await task()
  await api.createTaskWorktree(directory, created)
  await writeFile(path.join(created.worktree, "src/api/[one]*?.js"), "literal pathspec\n")
  const candidate = await api.commitTask(directory, created, "feat: literal names")
  assert.deepEqual(candidate.files, ["src/api/[one]*?.js"])
})

test("review candidates carry only the scoped final tree, not intermediate writer history", async (t) => {
  const { directory, git, task, api } = await fixture(t)
  const created = await task()
  await api.createTaskWorktree(directory, created)
  await writeFile(path.join(created.worktree, "secret.txt"), "must not enter main history\n")
  await git(["add", "secret.txt"], created.worktree)
  await git(["commit", "-qm", "writer's out-of-scope intermediate commit"], created.worktree)
  await rm(path.join(created.worktree, "secret.txt"))
  await writeFile(path.join(created.worktree, "src/api/account.js"), "scoped final change\n")
  await git(["add", "--all"], created.worktree)
  await git(["commit", "-qm", "feat: final scoped tree"], created.worktree)
  const writer = await git(["rev-parse", "HEAD"], created.worktree)
  // With an identity configured, the candidate carries it (test/git-identity.test.js: without one).
  const result = await api.prepareTaskCandidate(directory, created)
  assert.equal(result.writerCommit, writer)
  assert.equal(await git(["rev-parse", "HEAD"], created.worktree), writer, "preparing a candidate never moves the writer's branch")
  assert.equal(await git(["rev-parse", `${result.commit}^{tree}`]), result.tree)
  assert.equal(await git(["rev-list", "--parents", "-n", "1", result.commit]), `${result.commit} ${created.baseCommit}`)
  assert.equal(await git(["log", "--format=%an <%ae>", "-n", "1", result.commit]), "Nurel fixture <fixture@invalid.example>")
  assert.equal(await git(["rev-list", "--count", `${created.baseCommit}..${result.commit}`]), "1")
  assert.equal(await git(["log", "--oneline", `${created.baseCommit}..${result.commit}`, "--", "secret.txt"]), "")
})


test("path checks follow symlinks before dot-dot and candidate checks use Git's stored link chain", async (t) => {
  const { directory, git, task, api } = await fixture(t)
  const created = await task("backend", { maximumPaths: null, taskPaths: null, bash: null })
  await api.createTaskWorktree(directory, created)
  await symlink("../..", path.join(created.worktree, "src/api/up"))
  await assert.rejects(api.taskPath(created, "src/api/up/../outside.js", { write: true }), /escape|worktree/i)
  await symlink("up/../outside.js", path.join(created.worktree, "src/api/chain"))
  await git(["add", "src/api/up", "src/api/chain"], created.worktree)
  await git(["commit", "-qm", "invalid chain"], created.worktree)
  await git(["config", "core.symlinks", "false"], created.worktree)
  await rm(path.join(created.worktree, "src/api/up"))
  await rm(path.join(created.worktree, "src/api/chain"))
  await git(["checkout", "--", "src/api/up", "src/api/chain"], created.worktree)
  await assert.rejects(api.taskCandidate(directory, created), /symlink|escape/i)
})

test("prepared candidate remains reachable after immediate prune without moving writer history", async (t) => {
  const { directory, git, task, api } = await fixture(t)
  const created = await task()
  await api.createTaskWorktree(directory, created)
  await writeFile(path.join(created.worktree, "src/api/account.js"), "final candidate\n")
  const writer = await api.commitTask(directory, created, "feat: candidate")
  const candidate = await api.prepareTaskCandidate(directory, created)
  assert.equal(await git(["rev-parse", candidate.ref]), candidate.commit)
  await git(["gc", "--prune=now"])
  assert.equal(await git(["rev-parse", `${candidate.commit}^{tree}`]), candidate.tree)
  assert.equal(await git(["rev-parse", "HEAD"], created.worktree), writer.commit)
})

test("concurrent candidate preparation adopts the exact shared pin and consumers reject missing/repointed pins", async (t) => {
  const { directory, git, task, api } = await fixture(t)
  const created = await task()
  await api.createTaskWorktree(directory, created)
  await writeFile(path.join(created.worktree, "src/api/account.js"), "parallel candidate\n")
  await api.commitTask(directory, created, "feat: parallel candidate")
  const candidates = await Promise.all(Array.from({ length: 3 }, () => api.prepareTaskCandidate(directory, created)))
  for (const candidate of candidates) await api.verifyPinnedCandidate(directory, created, candidate)
  const candidate = candidates[0]
  await git(["update-ref", candidate.ref, created.baseCommit])
  await assert.rejects(api.verifyPinnedCandidate(directory, created, candidate), /pin or object changed/)
  await git(["update-ref", "-d", candidate.ref])
  await assert.rejects(api.verifyPinnedCandidate(directory, created, candidate), /pin or object changed/)
})

test("committed symlink chains compare NFC/casefold names even when checked out as regular files", async (t) => {
  const { directory, git, task, api } = await fixture(t)
  const created = await task("backend", { maximumPaths: null, taskPaths: null, bash: null })
  await api.createTaskWorktree(directory, created)
  await symlink("..", path.join(created.worktree, "src/alias"))
  await symlink("../ALIAS/../../outside", path.join(created.worktree, "src/api/ref"))
  await git(["add", "src/alias", "src/api/ref"], created.worktree)
  await git(["commit", "-qm", "case-folded chain"], created.worktree)
  await git(["config", "core.symlinks", "false"], created.worktree)
  for (const name of ["src/alias", "src/api/ref"]) await rm(path.join(created.worktree, name))
  await git(["checkout", "--", "src/alias", "src/api/ref"], created.worktree)
  await assert.rejects(api.taskCandidate(directory, created), /another symlink/)
})


test("large writer trees validate changed symlinks without buffering the entire repository listing", { timeout: 180000 }, async (t) => {
  const { directory, git, task, api } = await fixture(t)
  const original = await git(["rev-parse", "HEAD"])
  let stream = "blob\nmark :1\ndata 2\nx\n\ncommit refs/heads/fixture-large\ncommitter Fixture <fixture@nurel.invalid> 1700000000 +0000\ndata 1\nb\nfrom " + original + "\n"
  for (let index = 0; index < 30000; index++) stream += `M 100644 :1 packages/large-module/components/file-${index}-${"x".repeat(180)}.js\n`
  const imported = spawnSync("git", ["fast-import", "--quiet"], { cwd: directory, input: stream, maxBuffer: 1024 * 1024 })
  assert.equal(imported.status, 0, imported.stderr?.toString())
  await git(["merge", "--quiet", "--ff-only", "fixture-large"])
  const created = await task()
  await api.createTaskWorktree(directory, created)
  await assert.rejects(api.runGit(created.worktree, ["ls-tree", "-r", "-z", created.baseCommit]), /maxBuffer/)
  await writeFile(path.join(created.worktree, "src/api/account.js"), "small scoped change in large repo\n")
  await symlink("account.js", path.join(created.worktree, "src/api/alias.js"))
  await api.commitTask(directory, created, "feat: scoped large-repo candidate")
  const candidate = await api.prepareTaskCandidate(directory, created)
  assert.deepEqual(candidate.files.sort(), ["src/api/account.js", "src/api/alias.js"])
  await api.verifyPinnedCandidate(directory, created, candidate)
})

test("a new task salvages an ended task's binary work larger than any git output buffer", { timeout: 120000 }, async (t) => {
  const { directory, task, api } = await fixture(t)
  const ended = await task()
  await api.createTaskWorktree(directory, ended)
  const model = randomBytes(9 * 1024 * 1024)
  await writeFile(path.join(ended.worktree, "src/api/hangar.glb"), model)
  await api.commitTask(directory, ended, "feat: export the hangar model")
  const next = await task("frontend")
  await api.createTaskWorktree(directory, next)
  const salvaged = await api.salvageWork(directory, ended, next)
  assert.deepEqual([salvaged.files, salvaged.error], [["src/api/hangar.glb"], undefined])
  assert.ok((await readFile(path.join(next.worktree, "src/api/hangar.glb"))).equals(model))
})

// A git that never finishes (here cat-file --batch, waiting on an input nobody closes) stalled a
// worktree's preparation or the integration chain behind it for good: it is now killed at its bound.
test("a hung git is stopped at its bound and says so", async (t) => {
  const { directory, api } = await fixture(t)
  const started = Date.now()
  await assert.rejects(api.runGit(directory, ["cat-file", "--batch"], { timeoutMs: 300 }), /^Error: git cat-file did not finish within 1 s, so NurelCode stopped it/)
  assert.ok(Date.now() - started < 10000)
  assert.equal(api.GIT_TIMEOUT_MS, 600000)
  assert.match((await api.runGit(directory, ["rev-parse", "--is-inside-work-tree"], { timeoutMs: 30000 })).toString(), /^true/)
})

test("a status the harness runs never rewrites a worktree's index: it holds no lock a coder's commit there needs", async (t) => {
  const { stat } = await import("node:fs/promises")
  const { runGit } = await import("../src/team-worktree.js")
  const repo = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-optional-locks-")))
  t.after(() => rm(repo, { recursive: true, force: true }))
  const git = (...args) => promisify(execFile)("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd: repo })
  await git("init", "-q")
  await writeFile(path.join(repo, "a.txt"), "one\n")
  await git("add", "a.txt")
  await git("commit", "-qm", "feat: a")
  // The same content with a new time: the index's saved times are stale, so a status that may take
  // the optional lock writes a refreshed index (through index.lock) on its way.
  const later = new Date(Date.now() + 5000)
  await utimes(path.join(repo, "a.txt"), later, later)
  const before = await stat(path.join(repo, ".git", "index"))
  assert.equal((await runGit(repo, ["status", "--porcelain=v1"])).toString(), "")
  const after = await stat(path.join(repo, ".git", "index"))
  assert.deepEqual([after.ino, after.mtimeMs], [before.ino, before.mtimeMs], "the index file was not replaced")
})

for (const operation of ["commitTask", "commitWork"]) test(`${operation} preserves staged deletes and renames without adding a missing path`, async (t) => {
  const { directory, git, task, api } = await fixture(t)
  const created = await task()
  await api.createTaskWorktree(directory, created)
  const save = () => api[operation](directory, created, "fix: update account tests")
  await git(["mv", "src/api/account.js", "src/api/renamed.js"], created.worktree)
  await writeFile(path.join(created.worktree, "src/api/extra.js"), "export const extra = 1\n")
  await save()
  assert.equal(await git(["status", "--porcelain"], created.worktree), "")
  assert.equal(await git(["show", "HEAD:src/api/renamed.js"], created.worktree), "export const account = 1")
  await git(["rm", "src/api/renamed.js"], created.worktree)
  await save()
  assert.equal(await git(["ls-tree", "--name-only", "HEAD", "src/api/"], created.worktree), "src/api/extra.js")
  assert.equal(await git(["status", "--porcelain"], created.worktree), "")
})

test("a staged rename into scope still checks the deletion outside it", async (t) => {
  const { directory, git, task, api } = await fixture(t)
  const created = await task()
  await api.createTaskWorktree(directory, created)
  await git(["mv", "src/shared.js", "src/api/moved.js"], created.worktree)
  for (const save of [api.commitTask, api.commitWork]) {
    await assert.rejects(save(directory, created, "fix: move shared module"), /outside its permission scope: src\/shared\.js/)
    assert.equal(await git(["rev-parse", "HEAD"], created.worktree), created.baseCommit)
  }
})
