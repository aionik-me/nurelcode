// Read-only probes of NurelCode's current discovery and team preflight.
// All Git mutations are confined to fresh repositories under a temporary root.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { findProject } from "../../packages/workflow/src/project-root.js"
import { gitInitPlan } from "../../packages/workflow/src/git-init.js"
import { createTaskWorktree } from "../../packages/workflow/src/team-worktree.js"

const home = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-workspace-")))
const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CEILING_DIRECTORIES: home }
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
  "-c", "core.hooksPath=/dev/null", ...args], { cwd, env, encoding: "utf8" }).trim()
async function probe(label, folder, expected) {
  const selected = await findProject(folder, { home })
  assert.equal(selected.folder, expected, label)
  console.log(label, "=>", path.relative(home, selected.folder))
}

try {
  const parent = path.join(home, "parent")
  const child = path.join(parent, "child")
  await mkdir(child, { recursive: true })
  await mkdir(path.join(home, ".nurel"))
  await probe("Home marker is ignored", child, child)
  await mkdir(path.join(parent, ".nurel"))
  await probe("Accidental parent marker", child, parent)
  git(parent, "init", "-q", "-b", "main")
  await writeFile(path.join(parent, "tracked"), "fixture")
  git(parent, "add", "tracked")
  git(parent, "commit", "-qm", "Initial")
  const dependency = path.join(home, "dependency")
  git(home, "init", "-q", "-b", "main", dependency)
  git(dependency, "commit", "-qm", "Local dependency", "--allow-empty")
  git(parent, "-c", "protocol.file.allow=always", "submodule", "add", "-q", dependency, "module")
  git(parent, "commit", "-qm", "Dependency")
  const module = path.join(parent, "module")
  await mkdir(path.join(module, "src"))
  await probe("Checked-out submodule", path.join(module, "src"), module)
  assert.equal(git(module, "rev-parse", "--show-superproject-working-tree"), parent)
  assert.match(git(parent, "ls-files", "--stage", "module"), /^160000 /)
  const head = git(parent, "rev-parse", "HEAD")
  await probe("Untracked child of a checkout", child, parent)
  const alias = path.join(home, "alias")
  await symlink(child, alias)
  await probe("Same child through a symlink", alias, parent)
  await mkdir(path.join(child, ".nurel"))
  await probe("Child marker inside parent checkout", child, child)
  assert.equal(git(child, "rev-parse", "--show-toplevel"), parent)
  await assert.rejects(gitInitPlan(child, { commit: true }), /inside the Git repository/)
  const suffix = "a".repeat(32)
  await assert.rejects(createTaskWorktree(child, { id: "task-" + suffix, branch: "nurel-" + suffix,
    worktree: path.join(child, ".nurel", "worktrees", "task-" + suffix), baseCommit: head, baseTree: git(parent, "rev-parse", "HEAD^{tree}") }),
  /Task workspace must be the git project root/)
  console.log("Child inherits parent Git. Both nested initialization and team worktree creation refused.")
  const nested = path.join(parent, "independent")
  git(parent, "init", "-q", "-b", "main", nested)
  await mkdir(path.join(nested, "src"))
  await probe("Nested Git repository", path.join(nested, "src"), nested)
  const linked = path.join(parent, "linked")
  git(parent, "worktree", "add", "-qb", "linked", linked)
  await mkdir(path.join(linked, "src"))
  await probe("Linked worktree", path.join(linked, "src"), linked)
  assert.equal(git(linked, "rev-parse", "--show-toplevel"), linked)
  assert.equal(git(linked, "rev-parse", "--path-format=absolute", "--git-common-dir"), git(parent, "rev-parse", "--path-format=absolute", "--git-common-dir"))
  const moved = path.join(parent, "later")
  await mkdir(moved)
  await probe("Before checkout appears", moved, parent)
  git(moved, "init", "-q", "-b", "main")
  await probe("After checkout appears", moved, moved)
  assert.equal(git(parent, "rev-parse", "HEAD"), head)
  assert.equal(git(parent, "diff", "--cached", "--name-only"), "")
} finally {
  await rm(home, { recursive: true, force: true })
}
