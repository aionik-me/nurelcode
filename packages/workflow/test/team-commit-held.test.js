import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { teamStore } from "../src/team-store.js"
import { commitTask, createTaskWorktree, prepareTaskCandidate } from "../src/team-worktree.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { removeLast } from "./fixtures/remove-last.js"

const execute = promisify(execFile)

// A repository with no .gitignore and a task whose paths are src/api/** (src/** at most).
async function fixture(t, permission) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-commit-held-")))
  removeLast(t, directory)
  const git = (args, cwd = directory) => execute("git", args, { cwd }).then((result) => result.stdout.trim())
  await git(["init", "-q"])
  await git(["config", "user.name", "Nurel fixture"])
  await git(["config", "user.email", "fixture@invalid.example"])
  await mkdir(path.join(directory, "src/api"), { recursive: true })
  await writeFile(path.join(directory, "src/api/account.js"), "export const account = 1\n")
  await git(["add", "."])
  await git(["commit", "-qm", "fixture base"])
  const store = await teamStore(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const frozen = snapshot("backend")
  if (permission) Object.assign(frozen.permission, permission)
  const task = await store.createTask({ snapshot: frozen, coordinator: { sessionID: "ses_main", directory }, title: "backend", prompt: "Build the account API",
    baseCommit: await git(["rev-parse", "HEAD"]), baseTree: await git(["rev-parse", "HEAD^{tree}"]) })
  await createTaskWorktree(directory, task)
  const write = async (name, content) => {
    await mkdir(path.dirname(path.join(task.worktree, name)), { recursive: true })
    await writeFile(path.join(task.worktree, name), content)
  }
  return { directory, git, task, write }
}

test("a coder's commit leaves out a credential, a dependency folder and a huge file, names them and why, and the candidate goes on without them", async (t) => {
  const setup = await fixture(t)
  await setup.write("src/api/account.js", "export const account = 2\n")
  await setup.write("src/api/.env", "API_KEY=secret\n")
  await setup.write("src/api/node_modules/lib/index.js", "module.exports = 1\n")
  await setup.write("src/api/dump.bin", Buffer.alloc(11 * 1024 * 1024))
  const committed = await commitTask(setup.directory, setup.task, "feat: account 2")
  assert.equal(committed.problem, undefined)
  assert.deepEqual(committed.files, ["src/api/account.js"])
  assert.deepEqual(committed.held.map((item) => item.file).sort(), ["src/api/.env", "src/api/dump.bin", "src/api/node_modules/lib/index.js"])
  assert.match(committed.held.find((item) => item.file === "src/api/dump.bin").reason, /over 10 MB/)
  assert.match(committed.heldNote, /^3 changed files were left out, as every commit leaves them out: .*src\/api\/\.env \(a dependency folder, or a file that may hold a credential\).*They stay in your worktree, uncommitted, and never reach review/)
  assert.equal(await setup.git(["show", "--name-only", "--format=", "HEAD"], setup.task.worktree), "src/api/account.js")
  // The held files stay beside the candidate, which holds only the commit.
  const candidate = await prepareTaskCandidate(setup.directory, setup.task)
  assert.deepEqual(candidate.files, ["src/api/account.js"])
})

test("a setup's node_modules outside the task's paths no longer refuses every commit", async (t) => {
  const setup = await fixture(t)
  await setup.write("node_modules/lib/index.js", "module.exports = 1\n")
  await setup.write("src/api/account.js", "export const account = 2\n")
  const committed = await commitTask(setup.directory, setup.task, "feat: account 2")
  assert.equal(committed.problem, undefined)
  assert.deepEqual(committed.files, ["src/api/account.js"])
  assert.deepEqual(committed.held.map((item) => item.file), ["node_modules/lib/index.js"])
})

test("a file the task's paths name exactly is committed, even one named like a credential", async (t) => {
  const setup = await fixture(t, { taskPaths: ["src/api/**", "src/api/.env.local"] })
  await setup.write("src/api/.env.local", "API_URL=http://localhost\n")
  const committed = await commitTask(setup.directory, setup.task, "feat: local settings")
  assert.deepEqual([committed.files, committed.held], [["src/api/.env.local"], undefined])
})

test("a candidate that holds a file no commit may hold, committed by other means, is refused before review", async (t) => {
  const setup = await fixture(t)
  await setup.write("src/api/.env", "API_KEY=secret\n")
  await setup.git(["add", "src/api/.env"], setup.task.worktree)
  await setup.git(["commit", "-qm", "chore: settings"], setup.task.worktree)
  await assert.rejects(prepareTaskCandidate(setup.directory, setup.task), /Task candidate holds files no commit may hold: src\/api\/\.env \(a dependency folder, or a file that may hold a credential\)\. Remove them from the branch/)
  // Removed from the branch and kept in the worktree, the candidate goes on.
  await setup.git(["rm", "-q", "--cached", "src/api/.env"], setup.task.worktree)
  await setup.write("src/api/account.js", "export const account = 2\n")
  const committed = await commitTask(setup.directory, setup.task, "fix: keep settings out")
  assert.equal(committed.problem, undefined)
  assert.deepEqual((await prepareTaskCandidate(setup.directory, setup.task)).files, ["src/api/account.js"])
})
