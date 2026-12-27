import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { gitBinary } from "../src/git-binary.js"
import { closeObjectReaders } from "../src/git-objects.js"
import { localGit } from "../src/git-reads.js"
import { removeLast } from "./fixtures/remove-last.js"

const execute = promisify(execFile)
const environment = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))), GIT_TERMINAL_PROMPT: "0" }
const git = async (directory, args) => (await execute(gitBinary(), args, { cwd: directory, env: environment })).stdout
const PATHS = new Set(["--show-toplevel", "--git-common-dir", "--git-dir", "--absolute-git-dir"])

test.after(() => closeObjectReaders())

// Every question answered without git prints what git prints; folders git may print relative
// are compared as the folder they name.
async function agrees(directory, args) {
  const local = await localGit(directory, args)
  assert.ok(local, `answered without git: ${args.join(" ")}`)
  const expected = await git(directory, args)
  if (!PATHS.has(args.at(-1))) return assert.equal(local.toString(), expected, args.join(" "))
  assert.equal(await realpath(path.resolve(directory, local.toString().trim())), await realpath(path.resolve(directory, expected.trim())), args.join(" "))
}

async function repository(t, name = "repo") {
  const parent = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-git-reads-")))
  removeLast(t, parent)
  const directory = path.join(parent, name)
  await mkdir(directory)
  await git(directory, ["init", "-q", "-b", "main"])
  await git(directory, ["config", "user.name", "Fixture"])
  await git(directory, ["config", "user.email", "fixture@nurel.invalid"])
  const commit = async (file) => {
    await writeFile(path.join(directory, file), `${file}\n`)
    await git(directory, ["add", file])
    await git(directory, ["commit", "-qm", file])
    return (await git(directory, ["rev-parse", "HEAD"])).trim()
  }
  const root = await commit("one")
  await git(directory, ["checkout", "-qb", "feature/x"])
  const side = await commit("two")
  await git(directory, ["checkout", "-q", "main"])
  await commit("three")
  await git(directory, ["merge", "-q", "--no-edit", "feature/x"])
  const head = (await git(directory, ["rev-parse", "HEAD"])).trim()
  return { parent, directory, root, side, head, tree: (await git(directory, ["rev-parse", "HEAD^{tree}"])).trim(), blob: (await git(directory, ["rev-parse", "HEAD:one"])).trim() }
}

function questions(repo) {
  return [
    ["rev-parse", "--show-toplevel"], ["rev-parse", "--git-common-dir"], ["rev-parse", "--git-dir"], ["rev-parse", "--absolute-git-dir"],
    ["rev-parse", "HEAD"], ["rev-parse", "--verify", "HEAD"], ["rev-parse", "HEAD^{tree}"], ["rev-parse", `${repo.root}^{tree}`],
    ["rev-parse", "--verify", "--quiet", `${repo.head}^{tree}`], ["rev-parse", "--verify", "-q", `${repo.tree}^{tree}`],
    ["rev-parse", "refs/heads/main"], ["rev-parse", "--verify", "refs/heads/main^{commit}"], ["rev-parse", "--verify", "-q", "refs/heads/feature/x^{commit}"],
    ["rev-parse", "--verify", "--quiet", "refs/heads/feature/x"],
    ["cat-file", "-t", repo.head], ["cat-file", "-t", repo.tree], ["cat-file", "-t", repo.blob],
    ["rev-list", "--parents", "-n", "1", "HEAD"], ["rev-list", "--parents", "-n", "1", repo.head], ["rev-list", "--parents", "-n", "1", repo.root],
    ["merge-base", "--is-ancestor", repo.root, repo.head], ["merge-base", "--is-ancestor", repo.side, repo.head], ["merge-base", "--is-ancestor", repo.head, repo.head],
    ["check-ref-format", "refs/heads/feature/x"], ["check-ref-format", "refs/nurel/candidates/task-1/abc"],
  ]
}

test("a normal repository's toplevel, git dirs, HEAD, refs, trees, types, parents and ancestry match git", async (t) => {
  const repo = await repository(t)
  for (const args of questions(repo)) await agrees(repo.directory, args)
  for (const args of [["symbolic-ref", "HEAD"], ["symbolic-ref", "-q", "HEAD"], ["symbolic-ref", "--quiet", "HEAD"], ["symbolic-ref", "--quiet", "--short", "HEAD"]]) await agrees(repo.directory, args)
  await agrees(repo.directory, ["-c", "core.checkStat=default", "-c", "core.fileMode=true", "rev-parse", "HEAD"])
  await git(repo.directory, ["update-ref", "refs/nurel/candidates/task-1/pin", repo.side])
  await agrees(repo.directory, ["rev-parse", "--verify", "--quiet", "refs/nurel/candidates/task-1/pin"])
})

test("a linked worktree, a bare repository's worktree and a separate git dir answer like git", async (t) => {
  const repo = await repository(t)
  const linked = path.join(repo.parent, "linked")
  await git(repo.directory, ["worktree", "add", "-q", "-b", "other", linked, repo.side])
  for (const args of [...questions(repo), ["symbolic-ref", "HEAD"]]) await agrees(linked, args)
  assert.equal((await localGit(linked, ["rev-parse", "HEAD"])).toString(), `${repo.side}\n`, "HEAD is the worktree's own")
  assert.equal((await localGit(linked, ["rev-parse", "--git-common-dir"])).toString(), `${path.join(repo.directory, ".git")}\n`)

  const bare = path.join(repo.parent, "bare.git")
  await git(repo.parent, ["clone", "-q", "--bare", repo.directory, bare])
  const checkout = path.join(repo.parent, "from-bare")
  await git(bare, ["worktree", "add", "-q", checkout, "main"])
  for (const args of [...questions(repo), ["symbolic-ref", "HEAD"]]) await agrees(checkout, args)
  assert.equal(await localGit(bare, ["rev-parse", "HEAD"]), undefined, "the bare repository itself is left to git")

  const separate = path.join(repo.parent, "separate")
  await mkdir(separate)
  await git(separate, ["init", "-q", "-b", "main", `--separate-git-dir=${path.join(repo.parent, "separate.git")}`])
  await git(separate, ["-c", "user.name=F", "-c", "user.email=f@nurel.invalid", "commit", "-q", "--allow-empty", "-m", "empty"])
  for (const args of [["rev-parse", "--show-toplevel"], ["rev-parse", "--git-common-dir"], ["rev-parse", "--git-dir"], ["rev-parse", "HEAD"], ["rev-parse", "HEAD^{tree}"], ["symbolic-ref", "HEAD"]])
    await agrees(separate, args)
})

test("refs come from packed-refs alone, and a newer loose ref wins over its packed value", async (t) => {
  const repo = await repository(t)
  await git(repo.directory, ["update-ref", "refs/nurel/rebases/r/target", repo.root])
  await git(repo.directory, ["pack-refs", "--all", "--prune"])
  for (const args of [["rev-parse", "HEAD"], ["rev-parse", "refs/heads/main"], ["rev-parse", "--verify", "refs/heads/feature/x^{commit}"],
    ["rev-parse", "--verify", "--quiet", "refs/nurel/rebases/r/target"], ["rev-list", "--parents", "-n", "1", "HEAD"]]) await agrees(repo.directory, args)
  await git(repo.directory, ["update-ref", "refs/nurel/rebases/r/target", repo.side])
  await agrees(repo.directory, ["rev-parse", "--verify", "--quiet", "refs/nurel/rebases/r/target"])
  assert.equal((await localGit(repo.directory, ["rev-parse", "--verify", "--quiet", "refs/nurel/rebases/r/target"])).toString(), `${repo.side}\n`)
})

test("a detached HEAD resolves to its commit, and symbolic-ref -q exits 1 as git does", async (t) => {
  const repo = await repository(t)
  await git(repo.directory, ["checkout", "-q", "--detach", repo.side])
  for (const args of [["rev-parse", "HEAD"], ["rev-parse", "--verify", "HEAD"], ["rev-parse", "HEAD^{tree}"], ["rev-list", "--parents", "-n", "1", "HEAD"]]) await agrees(repo.directory, args)
  await assert.rejects(git(repo.directory, ["symbolic-ref", "-q", "HEAD"]), (error) => error.code === 1 && error.stdout === "")
  await assert.rejects(localGit(repo.directory, ["symbolic-ref", "-q", "HEAD"]), (error) => error.code === 1 && error.stdout.length === 0)
  assert.equal(await localGit(repo.directory, ["symbolic-ref", "HEAD"]), undefined, "git's own error for a detached HEAD")
})

test("questions git answers differently or negatively are left to git", async (t) => {
  const repo = await repository(t)
  const left = async (args, directory = repo.directory) => assert.equal(await localGit(directory, args), undefined, args.join(" "))
  // Negative or missing answers keep git's exact exit status and message.
  await left(["rev-parse", "--verify", "--quiet", "refs/nurel/candidates/none"])
  await left(["rev-parse", `${"0".repeat(39)}1^{tree}`])
  await left(["rev-parse", "--verify", "--quiet", `${repo.blob}^{tree}`])
  await left(["merge-base", "--is-ancestor", repo.head, repo.root])
  // git prints a bare object ID without looking it up.
  await left(["rev-parse", repo.head])
  await left(["check-ref-format", "refs/heads/bad..name"])
  await left(["check-ref-format", "refs/heads/x.lock"])
  await left(["-c", "core.quotePath=false", "rev-parse", "HEAD"])
  await left(["rev-parse", "HEAD"], path.join(repo.directory, "..", "missing"))
  await mkdir(path.join(repo.directory, "sub"))
  await left(["rev-parse", "--show-toplevel"], path.join(repo.directory, "sub"))
  // A branch that is itself a symbolic ref.
  await writeFile(path.join(repo.directory, ".git/refs/heads/alias"), "ref: refs/heads/main\n")
  await left(["rev-parse", "refs/heads/alias"])
  await git(repo.directory, ["symbolic-ref", "HEAD", "refs/heads/alias"])
  await left(["rev-parse", "HEAD"])
  await left(["symbolic-ref", "HEAD"])
  await git(repo.directory, ["symbolic-ref", "HEAD", "refs/heads/main"])
  await agrees(repo.directory, ["rev-parse", "HEAD"])
})

test("replace refs, grafts, shallow history and config that moves the work tree send object questions to git", async (t) => {
  const repo = await repository(t)
  const objects = [["rev-parse", "HEAD^{tree}"], ["cat-file", "-t", repo.head], ["rev-list", "--parents", "-n", "1", "HEAD"], ["merge-base", "--is-ancestor", repo.root, repo.head]]
  const answered = async (expected) => {
    for (const args of objects) assert.equal(!!await localGit(repo.directory, args), expected, args.join(" "))
    // Where the repository is and what HEAD names still need no object.
    await agrees(repo.directory, ["rev-parse", "HEAD"])
  }
  await answered(true)
  await git(repo.directory, ["replace", repo.head, repo.side])
  await answered(false)
  await git(repo.directory, ["replace", "-d", repo.head])
  await answered(true)
  await writeFile(path.join(repo.directory, ".git/info/grafts"), `${repo.head}\n`)
  await answered(false)
  await rm(path.join(repo.directory, ".git/info/grafts"))
  await writeFile(path.join(repo.directory, ".git/shallow"), `${repo.root}\n`)
  await answered(false)
  await rm(path.join(repo.directory, ".git/shallow"))
  await answered(true)

  for (const config of [["core.worktree", repo.parent], ["core.bare", "true"], ["include.path", "/dev/null"], ["extensions.partialClone", "origin"]]) {
    await git(repo.directory, ["config", ...config])
    assert.equal(await localGit(repo.directory, ["rev-parse", "--show-toplevel"]), undefined, config[0])
    await git(repo.directory, ["config", "--unset", config[0]])
  }
  await agrees(repo.directory, ["rev-parse", "--show-toplevel"])
})

test("an unborn branch is still HEAD's symbolic ref, but has no commit to name", async (t) => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-git-reads-")))
  removeLast(t, directory)
  await git(directory, ["init", "-q", "-b", "trunk"])
  await agrees(directory, ["symbolic-ref", "HEAD"])
  assert.equal(await localGit(directory, ["rev-parse", "HEAD"]), undefined)
})

test("short branch names fall back when tags or packed refs make them ambiguous", async (t) => {
  const repo = await repository(t)
  const args = ["symbolic-ref", "--quiet", "--short", "HEAD"]
  await agrees(repo.directory, args)
  await git(repo.directory, ["tag", "main"])
  assert.equal(await localGit(repo.directory, args), undefined)
  await git(repo.directory, ["pack-refs", "--all", "--prune"])
  assert.equal(await localGit(repo.directory, args), undefined)
})

test("unfiltered file hashes match git for binary, empty, whitespace and changed files", async (t) => {
  const repo = await repository(t)
  await git(repo.directory, ["config", "core.autocrlf", "true"])
  for (const [name, content] of [["empty", Buffer.alloc(0)], ["binary", Buffer.from([0, 255, 10, 13, 254])], ["spaced name", Buffer.from("a\r\nb\r\n")], ["large", Buffer.alloc(2 * 1024 * 1024, 123)]]) {
    await writeFile(path.join(repo.directory, name), content)
    await agrees(repo.directory, ["hash-object", "--no-filters", "--", name])
    await writeFile(path.join(repo.directory, name), Buffer.concat([content, Buffer.from("changed")]))
    await agrees(repo.directory, ["hash-object", "--no-filters", "--", name])
  }
  assert.equal(await localGit(repo.directory, ["hash-object", "--no-filters", "--", "missing"]), undefined)
  assert.equal(await localGit(repo.directory, ["hash-object", "--no-filters", "--", ".git"]), undefined)
  assert.equal(await localGit(repo.directory, ["hash-object", "-w", "--", "binary"]), undefined, "every write stays with git")
})
