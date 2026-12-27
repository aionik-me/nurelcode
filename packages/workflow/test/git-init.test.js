import { test } from "node:test"
import assert from "node:assert/strict"
import { lstat, mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { SECRET, gitInitPlan, initRepository } from "../src/git-init.js"
import { runGit } from "../src/team-worktree.js"
import { buildConfig } from "../src/config.js"
import { readTeamLog } from "../src/team-log.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { teamEventPlugin } from "./fixtures/session-events.js"
import { REPOSITORY_CONFIG } from "./fixtures/repository-config.js"
import { removeLast } from "./fixtures/remove-last.js"

const exists = (file) => lstat(file).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error })
const git = async (directory, args) => (await runGit(directory, args)).toString().trim()

async function folder(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-git-init-")))
  removeLast(t, directory)
  await writeFile(path.join(directory, "README.md"), "A project without Git\n")
  await mkdir(path.join(directory, "src"))
  await writeFile(path.join(directory, "src/app.js"), "export const app = 1\n")
  return directory
}

// The identity a first commit needs, from the user's Git config in real use.
async function identity(directory) {
  await writeFile(path.join(directory, ".git", "config"), REPOSITORY_CONFIG, { flag: "a" })
}

test("git init is refused for a home folder, a folder above one and the disk root, before anything changes", async () => {
  const home = await realpath(homedir())
  await assert.rejects(gitInitPlan(home, { commit: true }), /your home folder.*open NurelCode in the project's own folder/s)
  await assert.rejects(gitInitPlan(path.dirname(home), { commit: false }), /holds home folders or the whole disk/)
  await assert.rejects(gitInitPlan(path.parse(home).root, { commit: false }), /holds home folders or the whole disk/)
})

test("git init is refused inside another repository's subfolder, which belongs to that project", async (t) => {
  const outer = await folder(t)
  await runGit(outer, ["init", "-q"])
  const inner = path.join(outer, "src")
  await assert.rejects(gitInitPlan(inner, { commit: true }), (error) => {
    assert.match(error.message, /is inside the Git repository at .*open NurelCode at/)
    assert.ok(error.message.includes(outer))
    return true
  })
  assert.equal(await exists(path.join(inner, ".git")), false)
})

test("a folder that is not a repository becomes one, with a first commit only when the user agreed", async (t) => {
  const plain = await folder(t)
  assert.deepEqual(await gitInitPlan(plain, { commit: false }), { init: true, commit: false })
  assert.match(await initRepository(plain, { init: true, commit: false }), /^Made .* a Git repository \(branch [\w./-]+\)\. It has no commit yet, so coders still cannot start/)
  assert.equal(await runGit(plain, ["rev-parse", "--verify", "--quiet", "HEAD"]).then(() => true, () => false), false)
  // Already a repository without a commit: only the commit is left, and only when agreed.
  assert.equal((await gitInitPlan(plain, { commit: false })).done, true)
  assert.match((await gitInitPlan(plain, { commit: false })).text, /Call workflow_git_init with commit: true to commit the current files \(the user allows it in a permission prompt\)/)
  assert.deepEqual(await gitInitPlan(plain, { commit: true }), { init: false, commit: true })
  await identity(plain)
  assert.match(await initRepository(plain, { init: false, commit: true }), /Committed 2 files as "Initial commit" \([a-f0-9]+\)\. Coders can start tasks now\./)
  assert.deepEqual((await git(plain, ["ls-files"])).split("\n"), ["README.md", "src/app.js"])
  assert.match((await gitInitPlan(plain, { commit: true })).text, /already a Git repository with commits; coders can start tasks\. Nothing was changed\./)
})

test("the first commit stops at files that may hold credentials, and at a folder holding its own repository", async (t) => {
  const plain = await folder(t)
  await writeFile(path.join(plain, ".env"), "TOKEN=private\n")
  await writeFile(path.join(plain, ".env.example"), "TOKEN=\n")
  await writeFile(path.join(plain, "server.pem"), "-----BEGIN PRIVATE KEY-----\n")
  assert.match(await initRepository(plain, { init: true, commit: true }), /Nothing was committed: \.env, server\.pem may hold credentials/)
  await writeFile(path.join(plain, ".gitignore"), ".env\n*.pem\n")
  await mkdir(path.join(plain, "vendor/lib"), { recursive: true })
  await runGit(path.join(plain, "vendor/lib"), ["init", "-q"])
  await writeFile(path.join(plain, "vendor/lib/index.js"), "export {}\n")
  assert.match(await initRepository(plain, { init: false, commit: true }), /Nothing was committed: vendor\/lib\/ holds its own Git repository/)
  await writeFile(path.join(plain, ".gitignore"), ".env\n*.pem\nvendor/lib/\n")
  await identity(plain)
  assert.match(await initRepository(plain, { init: false, commit: true }), /Committed 4 files/, "the README, app, .gitignore and .env.example")
})

test("the first commit stops at a dependency folder that is not ignored, and names the fix", async (t) => {
  const plain = await folder(t)
  await mkdir(path.join(plain, "node_modules/dep"), { recursive: true })
  await writeFile(path.join(plain, "node_modules/dep/index.js"), "module.exports = 1\n")
  const result = await initRepository(plain, { init: true, commit: true })
  assert.match(result, /Nothing was committed: node_modules is not ignored.*echo node_modules\/ >> \.gitignore/s)
  assert.equal(await exists(path.join(plain, ".git")), true)
  assert.equal(await runGit(plain, ["rev-parse", "--verify", "--quiet", "HEAD"]).then(() => true, () => false), false)
  // Nested, or as a link, a dependency folder stops the commit too.
  await mkdir(path.join(plain, "packages/web"), { recursive: true })
  await symlink(path.join(plain, "node_modules"), path.join(plain, "packages/web/node_modules"))
  await writeFile(path.join(plain, ".gitignore"), "/node_modules/\n")
  assert.match(await initRepository(plain, { init: false, commit: true }), /Nothing was committed: packages\/web\/node_modules is not ignored.*echo packages\/web\/node_modules\/ >> \.gitignore/s)
  await writeFile(path.join(plain, ".gitignore"), "node_modules/\npackages/web/node_modules\n")
  await identity(plain)
  assert.match(await initRepository(plain, { init: false, commit: true }), /Committed 3 files/)
})

test("the first commit leaves the runtime's own folder out by itself and never names it", async (t) => {
  const plain = await folder(t)
  await mkdir(path.join(plain, ".opencode/node_modules/dep"), { recursive: true })
  await writeFile(path.join(plain, ".opencode/node_modules/dep/index.js"), "module.exports = 1\n")
  await writeFile(path.join(plain, ".opencode/package.json"), "{}\n")
  await runGit(plain, ["init", "-q"])
  await identity(plain)
  const result = await initRepository(plain, { init: false, commit: true })
  assert.match(result, /Committed 2 files as "Initial commit"/)
  assert.doesNotMatch(result, /opencode/i)
  assert.deepEqual((await git(plain, ["ls-files"])).split("\n"), ["README.md", "src/app.js"])
  assert.equal(await git(plain, ["status", "--porcelain"]), "", "nor does git status show it")
  assert.equal(await exists(path.join(plain, ".opencode/package.json")), true, "the folder stays on disk")
  assert.match(await readFile(path.join(plain, ".git/info/exclude"), "utf8"), /^\.opencode\/$/m)
})

test("a runtime folder already staged stops the first commit without naming it", async (t) => {
  const plain = await folder(t)
  await mkdir(path.join(plain, ".opencode/node_modules"), { recursive: true })
  await writeFile(path.join(plain, ".opencode/node_modules/index.js"), "module.exports = 1\n")
  await runGit(plain, ["init", "-q"])
  await runGit(plain, ["add", "--", ".opencode"])
  const result = await initRepository(plain, { init: false, commit: true })
  assert.match(result, /Nothing was committed: the runtime's folder \(its node_modules\) is not ignored.*Unstage the runtime's folder/s)
  assert.doesNotMatch(result, /opencode/i)
})

for (const file of [".env", "node_modules/dep/index.js"]) test(`the first commit checks an already staged ${file}`, async (t) => {
  const plain = await folder(t)
  await runGit(plain, ["init", "-q"])
  await identity(plain)
  await mkdir(path.dirname(path.join(plain, file)), { recursive: true })
  await writeFile(path.join(plain, file), "private fixture content\n")
  // Ignoring a file after it was staged does not remove it from the first commit.
  await runGit(plain, ["add", "--", file])
  await writeFile(path.join(plain, ".gitignore"), `${file}\n`)
  const indexed = await git(plain, ["diff", "--cached", "--binary"])
  assert.match(await initRepository(plain, await gitInitPlan(plain, { commit: true })), /Nothing was committed/)
  assert.equal(await runGit(plain, ["rev-parse", "--verify", "--quiet", "HEAD"]).then(() => true, () => false), false)
  assert.equal(await git(plain, ["diff", "--cached", "--binary"]), indexed, "refusal preserves the staged files")
})

test("the first commit refuses an already staged nested repository", async (t) => {
  const plain = await folder(t)
  await runGit(plain, ["init", "-q"])
  await identity(plain)
  const nested = path.join(plain, "vendor/lib")
  await mkdir(nested, { recursive: true })
  await runGit(nested, ["init", "-q"])
  await identity(nested)
  await runGit(nested, ["commit", "-q", "--allow-empty", "-m", "Nested fixture"])
  await runGit(plain, ["add", "--", "vendor/lib"])
  assert.match(await initRepository(plain, await gitInitPlan(plain, { commit: true })), /Nothing was committed: vendor\/lib\/ holds its own Git repository/)
  assert.equal(await runGit(plain, ["rev-parse", "--verify", "--quiet", "HEAD"]).then(() => true, () => false), false)
})

test("the first commit counts sources already staged with those still untracked", async (t) => {
  const plain = await folder(t)
  await runGit(plain, ["init", "-q"])
  await identity(plain)
  await runGit(plain, ["add", "--", "README.md"])
  assert.match(await initRepository(plain, await gitInitPlan(plain, { commit: true })), /Committed 2 files/)
  assert.deepEqual((await git(plain, ["ls-tree", "-r", "--name-only", "HEAD"])).split("\n"), ["README.md", "src/app.js"])
})

// The team plugin's options exactly as a launch with a coder emits them, in a folder without Git.
test("workflow_git_init runs only after the user's yes in the runtime's prompt, never remembered", async (t) => {
  const plain = await folder(t)
  const options = buildConfig(teamRegistry(), "/tmp/registry.json", plain).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  const hooks = await teamEventPlugin({ directory: plain, client: { session: {} } }, options)
  t.after(() => hooks.dispose?.())
  // Main calls it, and its prompt asks the user: nothing tells main to get a yes in text first.
  assert.match(hooks.tool.workflow_git_init.description, /Calling it asks the user in a permission prompt, and nothing changes unless they allow it[\s\S]*instead of asking for approval in text first/)
  for (const text of [hooks.tool.workflow_git_init.description, hooks.tool.workflow_git_init.args.commit.description]) assert.doesNotMatch(text, /said yes|user's yes|user agreed/)
  const asked = []
  const declined = { sessionID: "ses_main", ask: async (request) => { asked.push(request); throw new Error("The user rejected permission to use this specific tool call.") } }
  await assert.rejects(hooks.tool.workflow_git_init.execute({ commit: true }, declined), /rejected permission/)
  assert.equal(await exists(path.join(plain, ".git")), false, "a declined prompt changes nothing")
  assert.deepEqual(asked, [{ permission: "git_init", patterns: [`git init ${plain}, then commit its current files`], always: [], metadata: { directory: plain, init: true, commit: true } }])
  const agreed = { sessionID: "ses_main", ask: async (request) => { asked.push(request) } }
  const made = await hooks.tool.workflow_git_init.execute({ commit: false }, agreed)
  assert.match(made, /^Made .* a Git repository/)
  assert.equal(asked.length, 2)
  assert.equal(await exists(path.join(plain, ".git")), true)
  assert.ok((await readTeamLog(path.join(plain, ".nurel/team"))).some((row) => /^workflow_git_init with the user's consent: Made /.test(row.detail ?? "")))
  // Nothing is left to do once it has commits: no prompt at all.
  await identity(plain)
  await runGit(plain, ["commit", "-q", "--allow-empty", "-m", "Initial commit"])
  assert.match(await hooks.tool.workflow_git_init.execute({ commit: true }, agreed), /already a Git repository with commits/)
  assert.equal(asked.length, 2)
  // The launch config makes the runtime ask, for main and for every other agent.
  const config = buildConfig(teamRegistry(), "/tmp/registry.json", plain)
  assert.equal(config.permission.git_init, "ask")
  assert.equal(config.agent.nurel.permission.git_init, "ask")
  assert.equal(config.agent.nurel.permission.bash["git init *"], "ask")
})

test("the files that usually hold credentials are kept out of a first commit: keys, .env files and the tools' own credential files", () => {
  for (const name of [".env", ".env.local", "id_ed25519", "server.pem", "release.keystore", ".npmrc", ".netrc", ".envrc", ".git-credentials", ".pypirc"])
    assert.ok(SECRET.test(name), name)
  for (const name of [".env.example", "README.md", "npmrc.md", ".gitignore", "env.js"]) assert.ok(!SECRET.test(name), name)
})
