import { test } from "node:test"
import assert from "node:assert/strict"
import { chmod, link, mkdtemp, mkdir, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises"
import { setTimeout } from "node:timers/promises"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { tmpdir } from "node:os"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { teamStore } from "../src/team-store.js"
import { createTaskWorktree, commitTask, prepareTaskCandidate, runGit } from "../src/team-worktree.js"
import { checkoutExtras, createReviewWorktree, restoreReviewCheckout, verifyReviewWorktree } from "../src/team-review-worktree.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { removeLast } from "./fixtures/remove-last.js"

const execute = promisify(execFile)

test("same-second stat-hidden review changes fail content verification without modifying the real index", async (t) => {
  const { workspace, review, git } = await fixture(t)
  await createReviewWorktree(workspace, review)
  const file = path.join(review.directory, "src/api/app.js")
  const old = new Date(Date.now() - 3600000)
  await git(["config", "core.checkStat", "minimal"], review.directory)
  await git(["config", "core.trustctime", "false"], review.directory)
  await setTimeout(1010 - Date.now() % 1000)
  await utimes(file, old, old)
  await git(["update-index", "--refresh"], review.directory)
  await writeFile(file, "malicious\n")
  await utimes(file, old, old)
  assert.equal(await git(["-c", "core.checkStat=default", "-c", "core.trustctime=true", "status", "--porcelain"], review.directory), "", "even strict stat settings miss this edit")
  const indexFile = path.resolve(review.directory, await git(["rev-parse", "--git-path", "index"], review.directory))
  const before = await readFile(indexFile)
  await assert.rejects(verifyReviewWorktree(workspace, review), /content changed/)
  assert.deepEqual(await readFile(indexFile), before)
  assert.equal(await readFile(file, "utf8"), "malicious\n")
})

test("what a command NurelCode ran in a review checkout wrote is put back, never through a link, and a changed index still fails", async (t) => {
  const { workspace, review, git } = await fixture(t)
  await createReviewWorktree(workspace, review)
  const outside = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-review-outside-")))
  removeLast(t, outside)
  await writeFile(path.join(outside, "keep.txt"), "keep me\n")
  const before = await checkoutExtras(review)
  assert.deepEqual(before, [])
  await mkdir(path.join(review.directory, "deep/new"), { recursive: true })
  await writeFile(path.join(review.directory, "deep/new/file.txt"), "cache\n")
  await symlink(outside, path.join(review.directory, "link"))
  await writeFile(path.join(review.directory, "src/api/app.js"), "rewritten by a dev server\n")
  assert.deepEqual((await checkoutExtras(review)).toSorted(), ["deep/", "link"], "a new folder is one entry")
  assert.deepEqual((await restoreReviewCheckout(workspace, review, before)).toSorted(), ["deep/", "link", "src/api/app.js"])
  assert.equal(await readFile(path.join(review.directory, "src/api/app.js"), "utf8"), "candidate\n")
  assert.equal(await readFile(path.join(outside, "keep.txt"), "utf8"), "keep me\n", "a link is removed itself, not what it points to")
  await verifyReviewWorktree(workspace, review)
  // Paths there before stay; an index that is no longer the candidate's tree cannot be put back.
  await writeFile(path.join(review.directory, "notes.txt"), "kept\n")
  const kept = await checkoutExtras(review)
  await git(["rm", "-q", "--cached", "src/api/app.js"], review.directory)
  await assert.rejects(restoreReviewCheckout(workspace, review, kept), /Review checkout changed/)
  assert.equal(await readFile(path.join(review.directory, "notes.txt"), "utf8"), "kept\n")
})

async function fixture(t) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-review-tree-")))
  removeLast(t, workspace)
  const git = async (args, directory = workspace) => (await runGit(directory, args)).toString().trim()
  await git(["init", "-q"])
  await git(["config", "user.name", "Fixture"])
  await git(["config", "user.email", "fixture@nurel.invalid"])
  await mkdir(path.join(workspace, "src/api"), { recursive: true })
  await writeFile(path.join(workspace, "src/api/app.js"), "base\n")
  await git(["add", "."])
  await git(["commit", "-qm", "base"])
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_main", directory: workspace }
  await store.registerCoordinator(coordinator)
  const task = await store.createTask({ coordinator, snapshot: snapshot(), title: "Review", prompt: "Work", baseCommit: await git(["rev-parse", "HEAD"]), baseTree: await git(["rev-parse", "HEAD^{tree}"]) })
  await createTaskWorktree(workspace, task)
  await writeFile(path.join(task.worktree, "src/api/app.js"), "candidate\n")
  await commitTask(workspace, task, "feat: review candidate")
  const candidate = await prepareTaskCandidate(workspace, task)
  const id = `review-${randomUUID().replaceAll("-", "")}`
  const review = { version: 1, id, taskID: task.id, coordinator, directory: path.join(workspace, ".nurel/reviews", id), candidate,
    base: { commit: task.baseCommit, tree: task.baseTree } }
  return { workspace, task, review, git }
}

test("artifact directories reject escaping links and nested repositories while keeping in-tree dependency links", async (t) => {
  const { workspace, review, git } = await fixture(t)
  review.artifacts = ["node_modules", "out"]
  await createReviewWorktree(workspace, review)
  const modules = path.join(review.directory, "node_modules")
  await mkdir(path.join(modules, ".bin"), { recursive: true })
  await mkdir(path.join(modules, "example"))
  await writeFile(path.join(modules, "example/cli.js"), "console.log('build')\n")
  await symlink("../example/cli.js", path.join(modules, ".bin/example"))
  const common = path.resolve(review.directory, await git(["rev-parse", "--git-common-dir"], review.directory))
  await writeFile(path.join(common, "info/exclude"), "node_modules/\n")
  assert.match(await git(["status", "--porcelain", "--ignored=matching"], review.directory), /!! node_modules\//)
  await verifyReviewWorktree(workspace, review)
  const link = path.join(modules, "escape")
  await symlink(workspace, link)
  await assert.rejects(verifyReviewWorktree(workspace, review), /artifact symlink escapes/)
  await rm(link)
  await mkdir(path.join(modules, ".git"))
  await assert.rejects(verifyReviewWorktree(workspace, review), /artifact contains a reserved path/)
  await rm(path.join(modules, ".git"), { recursive: true })
  await symlink(workspace, path.join(review.directory, "out"))
  await assert.rejects(verifyReviewWorktree(workspace, review), /artifact symlink escapes/)
})

test("workspace dependency links keep exact tracked-source proof and artifacts refuse links to main Git configuration", async (t) => {
  const { workspace, review, git } = await fixture(t)
  review.artifacts = ["node_modules"]
  await createReviewWorktree(workspace, review)
  await mkdir(path.join(review.directory, "node_modules"))
  await symlink("../src", path.join(review.directory, "node_modules/workspace"))
  await verifyReviewWorktree(workspace, review)
  const original = await readFile(path.join(workspace, ".git/config"))
  await link(path.join(workspace, ".git/config"), path.join(review.directory, "node_modules/config"))
  await assert.rejects(verifyReviewWorktree(workspace, review), /multiply linked/)
  assert.deepEqual(await readFile(path.join(workspace, ".git/config")), original)
  await rm(path.join(review.directory, "node_modules/config"))
  await writeFile(path.join(review.directory, "src/api/app.js"), "changed through workspace source\n")
  await assert.rejects(verifyReviewWorktree(workspace, review), /changed/)
})

test("independent review checkout adopts its exact detached candidate and isolates all three trees", async (t) => {
  const { workspace, task, review, git } = await fixture(t)
  await createReviewWorktree(workspace, review)
  assert.equal(await readFile(path.join(review.directory, "src/api/app.js"), "utf8"), "candidate\n")
  await writeFile(path.join(task.worktree, "src/api/app.js"), "writer kept working outside its submission rules\n")
  assert.equal(await readFile(path.join(review.directory, "src/api/app.js"), "utf8"), "candidate\n")
  assert.equal(await readFile(path.join(workspace, "src/api/app.js"), "utf8"), "base\n")
  assert.deepEqual(await createReviewWorktree(workspace, review), { commit: review.candidate.commit, tree: review.candidate.tree })
  assert.equal(await git(["rev-parse", "HEAD"], task.worktree), review.candidate.writerCommit)
})

test("review verification rejects dirty/index/hidden/ref/branch changes and never repairs them silently", async (t) => {
  for (const mutation of ["dirty", "index", "hidden", "pin", "branch", "ignored", "stat", "mode"]) {
    const { workspace, review, git } = await fixture(t)
    await createReviewWorktree(workspace, review)
    if (mutation === "dirty" || mutation === "index") {
      await writeFile(path.join(review.directory, "src/api/app.js"), "altered\n")
      if (mutation === "index") await git(["add", "src/api/app.js"], review.directory)
    }
    if (mutation === "hidden") await git(["update-index", "--assume-unchanged", "src/api/app.js"], review.directory)
    if (mutation === "pin") await git(["update-ref", review.candidate.ref, review.base.commit])
    if (mutation === "branch") await git(["checkout", "-qb", "forged-review"], review.directory)
    if (mutation === "ignored") {
      await writeFile(path.join(workspace, ".git/info/exclude"), "*.planted\n")
      await writeFile(path.join(review.directory, "evil.planted"), "planted test configuration\n")
      assert.equal(await git(["status", "--porcelain", "--untracked-files=all"], review.directory), "")
    }
    if (mutation === "stat") {
      const file = path.join(review.directory, "src/api/app.js")
      const reference = path.join(workspace, ".nurel/mtime-reference")
      await execute("cp", ["-p", file, reference])
      await git(["config", "core.checkStat", "minimal"], review.directory)
      await git(["config", "core.trustctime", "false"], review.directory)
      await writeFile(file, "malicious\n")
      await execute("touch", ["-r", reference, file])
    }
    if (mutation === "mode") {
      await git(["config", "core.fileMode", "false"], review.directory)
      await chmod(path.join(review.directory, "src/api/app.js"), 0o755)
      assert.equal(await git(["status", "--porcelain"], review.directory), "")
    }
    await assert.rejects(verifyReviewWorktree(workspace, review), /changed|hidden|pin|detached/)
  }
})

test("review creation refuses an escaped parent and an unregistered pre-existing directory", async (t) => {
  const { workspace, review } = await fixture(t)
  await mkdir(path.join(workspace, ".nurel/reviews"))
  await mkdir(review.directory)
  await assert.rejects(createReviewWorktree(workspace, review), /not its registered/)
  await rm(path.join(workspace, ".nurel/reviews"), { recursive: true })
  const outside = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-review-outside-")))
  removeLast(t, outside)
  await symlink(outside, path.join(workspace, ".nurel/reviews"))
  await assert.rejects(createReviewWorktree(workspace, review), /escaped/)
  await assert.rejects(readFile(path.join(outside, review.id, ".git")), /ENOENT/)
})

test("a pin changed immediately after creation removes only the untouched newly created checkout", async (t) => {
  const { workspace, review } = await fixture(t)
  const actualGit = (await execute("/bin/sh", ["-c", "command -v git"])).stdout.trim()
  const bin = path.join(workspace, ".nurel/probe-bin")
  await mkdir(bin)
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`
  const wrapper = path.join(bin, "git")
  await writeFile(wrapper, `#!/bin/sh\n${quote(actualGit)} "$@"\nresult=$?\ncase "$*" in\n  *"worktree add --detach"*) ${quote(actualGit)} -C ${quote(workspace)} update-ref ${quote(review.candidate.ref)} ${quote(review.base.commit)} ${quote(review.candidate.commit)} ;;\nesac\nexit "$result"\n`)
  await chmod(wrapper, 0o755)
  const priorPath = process.env.PATH
  const priorGit = process.env.NUREL_GIT
  process.env.PATH = `${bin}:${priorPath}`
  process.env.NUREL_GIT = wrapper
  try { await assert.rejects(createReviewWorktree(workspace, review), /pin/) }
  finally { process.env.PATH = priorPath; priorGit === undefined ? delete process.env.NUREL_GIT : process.env.NUREL_GIT = priorGit }
  await assert.rejects(realpath(review.directory), /ENOENT/)
  const registered = (await execute(actualGit, ["worktree", "list", "--porcelain"], { cwd: workspace })).stdout
  assert.equal(registered.includes(review.directory), false)
  await assert.rejects(createReviewWorktree(workspace, review), /previously failed/)
})

test("only explicit extra artifacts are allowed after setup; tracked source can never be an artifact", async (t) => {
  const { workspace, review } = await fixture(t)
  review.artifacts = ["node_modules", "coverage/*"]
  await createReviewWorktree(workspace, review)
  await writeFile(path.join(workspace, ".git/info/exclude"), "node_modules/\ncoverage/\n*.planted\n")
  for (const name of ["node_modules", "coverage"]) {
    await mkdir(path.join(review.directory, name))
    await writeFile(path.join(review.directory, name, "output.json"), "configured setup/test output\n")
  }
  await verifyReviewWorktree(workspace, review)
  const planted = path.join(review.directory, "evil.planted")
  await writeFile(planted, "unexpected ignored input\n")
  await assert.rejects(verifyReviewWorktree(workspace, review), /ignored evil\.planted: commit it in the candidate, or allow setup output with team\.worktreeArtifacts/)
  await rm(planted)
  // A setup step that writes a lockfile is named, so the coordinator need not search for it.
  const lockfile = path.join(review.directory, "package-lock.json")
  await writeFile(lockfile, "{}\n")
  await assert.rejects(verifyReviewWorktree(workspace, review), /\(untracked package-lock\.json: commit it in the candidate/)
  await rm(lockfile)
  review.artifacts.push("src")
  await assert.rejects(verifyReviewWorktree(workspace, review), /overlaps tracked source/)
})

test("fresh creation refuses even allowed artifacts planted before setup, and its failed ID cannot be reused", async (t) => {
  const { workspace, review } = await fixture(t)
  review.artifacts = ["node_modules"]
  await writeFile(path.join(workspace, ".git/info/exclude"), "node_modules/\n")
  const actualGit = (await execute("/bin/sh", ["-c", "command -v git"])).stdout.trim()
  const bin = path.join(workspace, ".nurel/probe-bin")
  await mkdir(bin)
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`
  const planted = path.join(review.directory, "node_modules/input.json")
  const wrapper = path.join(bin, "git")
  await writeFile(wrapper, `#!/bin/sh\n${quote(actualGit)} "$@"\nresult=$?\ncase "$*" in\n  *"worktree add --detach"*) mkdir -p ${quote(path.dirname(planted))}; printf planted > ${quote(planted)} ;;\nesac\nexit "$result"\n`)
  await chmod(wrapper, 0o755)
  const priorPath = process.env.PATH
  const priorGit = process.env.NUREL_GIT
  process.env.PATH = `${bin}:${priorPath}`
  process.env.NUREL_GIT = wrapper
  try { await assert.rejects(createReviewWorktree(workspace, review), /changed|hidden/) }
  finally { process.env.PATH = priorPath; priorGit === undefined ? delete process.env.NUREL_GIT : process.env.NUREL_GIT = priorGit }
  assert.equal(await readFile(planted, "utf8"), "planted", "unexpected files are retained for inspection, never force-deleted")
  await assert.rejects(createReviewWorktree(workspace, review), /previously failed/)
  await assert.rejects(verifyReviewWorktree(workspace, review), /previously failed/)
})
