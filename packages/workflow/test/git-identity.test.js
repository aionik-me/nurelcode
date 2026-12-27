import { after, test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { commitIdentity, gitIdentity, identityHealth } from "../src/git-identity.js"
import { initRepository } from "../src/git-init.js"
import servicesPlugin from "../src/services-plugin.js"
import { commitMain } from "../src/team-checkout.js"
import { integrate } from "../src/team-integrate.js"
import { teamStore } from "../src/team-store.js"
import { commitTask, createTaskWorktree, prepareTaskCandidate, runGit } from "../src/team-worktree.js"
import { rebaseTask } from "./fixtures/rebase-task.js"
import { repository } from "./fixtures/team-repo.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { removeLast } from "./fixtures/remove-last.js"

const execute = promisify(execFile)

// Every test here runs where git has no identity, as on the machine that refused NurelCode's
// commits ("Author identity unknown"): a private home whose only git setting turns off git's guess
// from the account and host name, which a host without a domain name cannot make either. git
// reads its config from the environment, so this file's process gets that home for its run.
const NO_IDENTITY = "[user]\n\tuseConfigOnly = true\n[maintenance]\n\tauto = false\n"
const home = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-git-identity-")))
const prior = Object.fromEntries(["HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_NOSYSTEM", "EMAIL"].map((key) => [key, process.env[key]]))
Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), GIT_CONFIG_NOSYSTEM: "1" })
delete process.env.EMAIL
await writeFile(path.join(home, ".gitconfig"), NO_IDENTITY)
after(async () => {
  Object.entries(prior).forEach(([key, value]) => value === undefined ? delete process.env[key] : process.env[key] = value)
  await rm(home, { recursive: true, force: true })
})

const NURELCODE = "NurelCode <nurelcode@localhost>"
const text = (bytes) => bytes.toString("utf8").trim()
// Author and committer of a commit.
const who = async (directory, commit) => text(await runGit(directory, ["log", "-n", "1", "--format=%an <%ae> / %cn <%ce>", commit]))
const forget = (directory) => runGit(directory, ["config", "--remove-section", "user"])

// A repository with one commit, made with an identity of its own; the repository then has none.
async function project(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-git-identity-project-")))
  removeLast(t, directory)
  await runGit(directory, ["init", "-q", "-b", "main"])
  await mkdir(path.join(directory, "src/api"), { recursive: true })
  await writeFile(path.join(directory, "src/api/account.js"), "export const account = 1\n")
  await runGit(directory, ["add", "."])
  await runGit(directory, ["-c", "user.name=Base", "-c", "user.email=base@invalid.example", "commit", "-qm", "base"])
  return directory
}

test("without a git identity a plain commit fails, as on the user's other machine", async (t) => {
  const directory = await project(t)
  await writeFile(path.join(directory, "src/api/account.js"), "export const account = 2\n")
  await assert.rejects(runGit(directory, ["commit", "-qam", "change"]), /Author identity unknown|Please tell me who you are/)
  assert.deepEqual(await gitIdentity(directory), { name: undefined, email: undefined })
  assert.deepEqual(await commitIdentity(directory, "coder-2"), ["-c", "user.name=coder-2 (NurelCode)", "-c", "user.email=nurelcode@localhost"])
})

test("without a git identity a coder's task commit and its review candidate are made as the coder (NurelCode)", async (t) => {
  const workspace = await project(t)
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_main", directory: workspace }
  await store.registerCoordinator(coordinator)
  const [baseCommit, baseTree] = text(await runGit(workspace, ["rev-parse", "HEAD", "HEAD^{tree}"])).split("\n")
  const task = await store.createTask({ snapshot: snapshot("coder-2"), coordinator, title: "Account", prompt: "Set the account to 2", baseCommit, baseTree })
  await createTaskWorktree(workspace, task)
  await writeFile(path.join(task.worktree, "src/api/account.js"), "export const account = 2\n")
  const committed = await commitTask(workspace, task, "feat: set the account to 2")
  const candidate = await prepareTaskCandidate(workspace, task)
  assert.notEqual(candidate.commit, committed.commit)
  for (const commit of [committed.commit, candidate.commit]) assert.equal(await who(workspace, commit), "coder-2 (NurelCode) <nurelcode@localhost> / coder-2 (NurelCode) <nurelcode@localhost>")
})

test("without a git identity main's workflow_commit_main and git init's first commit are made as NurelCode", async (t) => {
  const repo = await repository(t)
  await forget(repo.directory)
  await writeFile(path.join(repo.directory, "README.md"), "fixture\nmore\n")
  const result = await commitMain(repo.directory, { files: ["README.md"], message: "docs: say more", target: "main" })
  assert.equal(await who(repo.directory, result.committed), `${NURELCODE} / ${NURELCODE}`)
  const plain = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-git-identity-init-")))
  removeLast(t, plain)
  await writeFile(path.join(plain, "README.md"), "A project without Git\n")
  assert.match(await initRepository(plain, { init: true, commit: true }), /Committed 1 file as "Initial commit" \([a-f0-9]+\)\. Coders can start tasks now\./)
  assert.equal(await who(plain, "HEAD"), `${NURELCODE} / ${NURELCODE}`)
})

test("without a git identity a ready task is rebased onto a moved target, keeping its author, and merges", async (t) => {
  const setup = await rebaseTask(t)
  await setup.advance()
  await forget(setup.workspace)
  const target = text(await runGit(setup.workspace, ["rev-parse", "HEAD"]))
  const done = await setup.run((await setup.prepare()).id)
  assert.equal(done.phase, "done", done.detail)
  const writer = text(await runGit(setup.task.worktree, ["rev-parse", "HEAD"]))
  assert.equal(text(await runGit(setup.workspace, ["rev-parse", `${writer}~1`])), target, "the writer's commit now sits on the moved target")
  assert.equal(await who(setup.workspace, writer), "Fixture <fixture@invalid.example> / backend (NurelCode) <nurelcode@localhost>")
  const task = await setup.store.task(setup.task.id)
  assert.equal(await who(setup.workspace, task.candidate.commit), "backend (NurelCode) <nurelcode@localhost> / backend (NurelCode) <nurelcode@localhost>")
  const merged = await integrate(setup.store, { taskID: task.id, target: text(await runGit(setup.workspace, ["symbolic-ref", "--short", "HEAD"])),
    base: { commit: target, tree: text(await runGit(setup.workspace, ["rev-parse", `${target}^{tree}`])) }, candidate: task.candidate })
  assert.equal(merged.outcome, "merged", merged.detail)
  assert.equal(text(await runGit(setup.workspace, ["rev-parse", "HEAD"])), task.candidate.commit)
})

test("the user's own git identity, from the repository or the global config, is what NurelCode's commits use", async (t) => {
  const repo = await repository(t)
  assert.deepEqual(await commitIdentity(repo.directory, "coder-2"), [])
  await writeFile(path.join(repo.directory, "README.md"), "fixture\nmore\n")
  const result = await commitMain(repo.directory, { files: ["README.md"], message: "docs: say more", target: "main" })
  assert.equal(await who(repo.directory, result.committed), "Fixture <fixture@invalid.example> / Fixture <fixture@invalid.example>")
  await writeFile(path.join(home, ".gitconfig"), `${NO_IDENTITY}[user]\n\tname = Ada Lovelace\n\temail = ada@example.com\n`)
  t.after(() => writeFile(path.join(home, ".gitconfig"), NO_IDENTITY))
  const plain = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-git-identity-init-")))
  removeLast(t, plain)
  await writeFile(path.join(plain, "README.md"), "A project without Git\n")
  await initRepository(plain, { init: true, commit: true })
  assert.equal(await who(plain, "HEAD"), "Ada Lovelace <ada@example.com> / Ada Lovelace <ada@example.com>")
  assert.equal(identityHealth(await gitIdentity(plain)), "Git identity: Ada Lovelace <ada@example.com>; NurelCode's commits use it and stay local until you push\n")
})

test("an agent's own git commit works without a git identity; a user's identity and the user's terminals are left to git", async (t) => {
  const workspace = await project(t)
  const hooks = await servicesPlugin({}, { workspace })
  const gitVariables = (env) => Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith("GIT_")))
  const agent = { env: {} }
  await hooks["shell.env"]({ cwd: workspace, sessionID: "ses_main", callID: "call_1" }, agent)
  assert.deepEqual(gitVariables(agent.env), { GIT_AUTHOR_NAME: "NurelCode", GIT_COMMITTER_NAME: "NurelCode", GIT_AUTHOR_EMAIL: "nurelcode@localhost", GIT_COMMITTER_EMAIL: "nurelcode@localhost" })
  await writeFile(path.join(workspace, "src/api/account.js"), "export const account = 2\n")
  await execute("git", ["commit", "-qam", "main's own commit"], { cwd: workspace, env: { ...process.env, ...agent.env } })
  assert.equal(await who(workspace, "HEAD"), `${NURELCODE} / ${NURELCODE}`)
  const terminal = { env: {} }
  await hooks["shell.env"]({ cwd: workspace }, terminal)
  assert.deepEqual(gitVariables(terminal.env), {}, "a shell the user opens keeps git's own answer")
  assert.match(identityHealth(await gitIdentity(workspace)), /^Git identity: not set, so NurelCode's own commits use NurelCode <nurelcode@localhost> \(a coder's names the coder, as in coder-2 \(NurelCode\)\) and stay local until you push\. Set yours with git config --global user\.name "Your Name" and git config --global user\.email you@example\.com\n$/)
  await runGit(workspace, ["config", "user.name", "Ada Lovelace"])
  await runGit(workspace, ["config", "user.email", "ada@example.com"])
  const configured = { env: {} }
  await hooks["shell.env"]({ cwd: workspace, sessionID: "ses_main", callID: "call_2" }, configured)
  assert.deepEqual(gitVariables(configured.env), {}, "a user with an identity sees no change")
})
