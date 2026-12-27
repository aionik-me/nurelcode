import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { createServer } from "node:http"
import net from "node:net"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { RUNTIME } from "../src/engine/index.js"
import { launcherScript } from "../src/shortcut.js"
import { nurelFolders } from "../src/folders.js"
import { currentLook } from "../src/launch-screen.js"
import { saveSessionTheme, writeThemeChoice } from "../src/theme.js"
import { availableRelease, compareVersions, hostReleasePlugin, stillRunning, updateLines, updateNurelCode } from "../src/update.js"
import { processStarted } from "../src/processes.js"
import { removeLast } from "./fixtures/remove-last.js"

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url))
const identity = { GIT_AUTHOR_NAME: "Release", GIT_AUTHOR_EMAIL: "release@example.invalid", GIT_COMMITTER_NAME: "Release", GIT_COMMITTER_EMAIL: "release@example.invalid" }

async function temporary(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-update-"))
  removeLast(t, directory)
  return directory
}

function git(cwd, ...args) {
  return execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { cwd, encoding: "utf8", env: { ...process.env, ...identity } }).trim()
}

// A NurelCode release as the checkout holds it: its markers, its versions, and a cli.js that hands
// over to this NurelCode's own, so a release's setup steps run the real code on this checkout.
async function writeRelease(folder, version) {
  await mkdir(path.join(folder, "bin"), { recursive: true })
  await mkdir(path.join(folder, "packages", "workflow", "src"), { recursive: true })
  await writeFile(path.join(folder, "bin", "nurelcode"), "#!/bin/sh\n", { mode: 0o755 })
  await writeFile(path.join(folder, ".gitignore"), ".nurel/\n")
  await writeFile(path.join(folder, "package.json"), `${JSON.stringify({ name: "nurelcode", version, engines: { node: ">=22" } })}\n`)
  await writeFile(path.join(folder, "packages", "workflow", "package.json"), `${JSON.stringify({ name: "@nurel/workflow", version, type: "module", engines: { node: ">=22" } })}\n`)
  await writeFile(path.join(folder, "packages", "workflow", "src", "cli.js"),
    `const { main } = await import(${JSON.stringify(pathToFileURL(cli).href)})\nawait main(process.argv.slice(2)).catch((error) => { process.stderr.write(error.message + "\\n"); process.exitCode = 1 })\n`)
}

// origin (bare), the maintainers' clone that publishes to it, and the install, a clone of origin's
// main at 0.7.0-beta.89. publish(version, subjects) commits each subject (the last with the new
// version) and pushes main and the release tag.
async function releases(t) {
  const directory = await temporary(t)
  const origin = path.join(directory, "origin.git")
  const work = path.join(directory, "work")
  const clone = path.join(directory, "nurelcode")
  git(directory, "init", "--quiet", "--bare", "--initial-branch=main", origin)
  git(directory, "init", "--quiet", "--initial-branch=main", work)
  await writeRelease(work, "0.7.0-beta.89")
  git(work, "add", "-A")
  git(work, "commit", "--quiet", "-m", "chore(release): prepare NurelCode 0.7.0-beta.89 metadata")
  git(work, "tag", "nurelcode-v0.7.0-beta.89")
  git(work, "remote", "add", "origin", origin)
  git(work, "push", "--quiet", "origin", "main", "--tags")
  git(directory, "clone", "--quiet", origin, clone)
  const publish = async (version, subjects = [`chore(release): prepare NurelCode ${version} metadata`]) => {
    for (const [index, subject] of subjects.entries()) {
      await (index === subjects.length - 1 ? writeRelease(work, version) : writeFile(path.join(work, `change-${index}.txt`), `${subject}\n`))
      git(work, "add", "-A")
      git(work, "commit", "--quiet", "-m", subject)
    }
    git(work, "tag", `nurelcode-v${version}`)
    git(work, "push", "--quiet", "origin", "main", "--tags")
    return git(work, "rev-parse", "HEAD")
  }
  // Work merged to main between releases: pushed, never tagged.
  const untagged = async (subject) => {
    await writeFile(path.join(work, `${subject.replace(/\W+/g, "-")}.txt`), `${subject}\n`)
    git(work, "add", "-A")
    git(work, "commit", "--quiet", "-m", subject)
    git(work, "push", "--quiet", "origin", "main")
    return git(work, "rev-parse", "HEAD")
  }
  return { directory, origin, work, clone, publish, untagged, head: () => git(clone, "rev-parse", "HEAD") }
}

test("reattach restores the exact local release without changing the installation or accepting a moved tag or unrelated commit", async (t) => {
  const repo = await releases(t)
  const plugin = "packages/workflow/src/tui.jsx"
  await writeFile(path.join(repo.work, plugin), "original UI")
  const build = { version: "0.7.0-beta.90", commit: await repo.publish("0.7.0-beta.90") }
  await writeFile(path.join(repo.work, plugin), "updated UI")
  const latest = await repo.publish("0.7.0-beta.91")
  git(repo.clone, "fetch", "--tags")
  const directory = await temporary(t)
  await assert.rejects(hostReleasePlugin(build, directory, repo.clone), "a fetched tag outside the installed history")
  git(repo.clone, "merge", "--ff-only", latest)
  git(repo.clone, "remote", "remove", "origin")
  await writeFile(path.join(repo.clone, plugin), "staged UI")
  git(repo.clone, "add", plugin)
  await writeFile(path.join(repo.clone, plugin), "local UI")
  const url = await hostReleasePlugin(build, directory, repo.clone)
  assert.equal(await readFile(new URL(url), "utf8"), "original UI")
  assert.equal(repo.head(), latest)
  assert.equal(git(repo.clone, "show", `:${plugin}`), "staged UI")
  assert.equal(await readFile(path.join(repo.clone, plugin), "utf8"), "local UI")
  git(repo.clone, "tag", "-f", `nurelcode-v${build.version}`, latest)
  await assert.rejects(hostReleasePlugin(build, await temporary(t), repo.clone), /tag does not match/)
  await assert.rejects(hostReleasePlugin({ ...build, commit: "HEAD" }, directory, repo.clone), /identity/)
})

// The private runtime of an earlier release in the checkout, at `version`, laid out as npm installs it.
async function installRuntime(clone, version) {
  const folder = path.join(clone, ".nurel", "runtime")
  const packages = [RUNTIME.package, RUNTIME.pluginPackage, RUNTIME.sdkPackage]
  await Promise.all(packages.map(async (name) => {
    await mkdir(path.join(folder, "node_modules", name), { recursive: true })
    await writeFile(path.join(folder, "node_modules", name, "package.json"), JSON.stringify({ name, version }))
  }))
  await mkdir(path.join(folder, "node_modules", ".bin"), { recursive: true })
  await writeFile(path.join(folder, "node_modules", ".bin", RUNTIME.binary), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 })
  await writeFile(path.join(folder, "package.json"), JSON.stringify({ name: "nurelcode-runtime", private: true, dependencies: Object.fromEntries(packages.map((name) => [name, version])) }))
  return path.join(folder, "node_modules", ".bin", RUNTIME.binary)
}

// A stand-in for npm that installs the versions asked for (`install --prefix DIR NAME@VERSION...`),
// or fails as npm does without a network.
async function fakeNpm(directory, { fails = false } = {}) {
  const bin = path.join(directory, "fake-bin")
  await mkdir(bin, { recursive: true })
  await writeFile(path.join(bin, "npm"), `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path")
const args = process.argv.slice(2)
if (${fails}) { process.stderr.write("npm error code ENOTFOUND\\nnpm error network request to https://registry.npmjs.org/opencode-ai failed\\n"); process.exit(1) }
const prefix = args[args.indexOf("--prefix") + 1]
const specs = args.filter((arg) => /^@?[^@]+@\\d/.test(arg)).map((spec) => [spec.slice(0, spec.lastIndexOf("@")), spec.slice(spec.lastIndexOf("@") + 1)])
for (const [name, version] of specs) {
  fs.mkdirSync(path.join(prefix, "node_modules", name), { recursive: true })
  fs.writeFileSync(path.join(prefix, "node_modules", name, "package.json"), JSON.stringify({ name, version }))
}
fs.mkdirSync(path.join(prefix, "node_modules", ".bin"), { recursive: true })
fs.writeFileSync(path.join(prefix, "node_modules", ".bin", ${JSON.stringify(RUNTIME.binary)}), "#!/bin/sh\\necho " + specs.find(([name]) => name === ${JSON.stringify(RUNTIME.package)})[1] + "\\n", { mode: 0o755 })
const manifest = JSON.parse(fs.readFileSync(path.join(prefix, "package.json"), "utf8"))
fs.writeFileSync(path.join(prefix, "package.json"), JSON.stringify({ ...manifest, dependencies: Object.fromEntries(specs) }))
`, { mode: 0o755 })
  return bin
}

// nurelcode update run as a user's terminal runs it, on `clone`, with a home and a PATH of its own
// (the stand-in npm first, so the real one and the machine's launchers are never reached).
async function runUpdate(clone, home, bin, args = []) {
  const searchPath = [bin, path.join(home, ".local", "bin"), path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter)
  const child = spawn(process.execPath, [cli, "update", "--registry", path.join(home, ".nurel", "workflow.json"), ...args], { cwd: home, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, HOME: home, PATH: searchPath, XDG_CONFIG_HOME: "", XDG_STATE_HOME: "", XDG_DATA_HOME: "", XDG_CACHE_HOME: "", NURELCODE_UPDATE_CHECKOUT: clone } })
  const output = []
  const errors = []
  child.stdout.on("data", (chunk) => output.push(chunk))
  child.stderr.on("data", (chunk) => errors.push(chunk))
  const [code] = await once(child, "close")
  return { code, output: Buffer.concat(output).toString(), errors: Buffer.concat(errors).toString() }
}

test("an update says which running hosts and which Mac companion still run the old code, and how to restart each", async (t) => {
  // Short: the companion socket's path must fit 104 bytes.
  const home = await mkdtemp("/tmp/nc-up-")
  removeLast(t, home)
  const env = { HOME: home }
  const from = { version: "0.7.0", commit: "a".repeat(40) }
  assert.deepEqual(await stillRunning(from, env), [], "nothing runs: nothing to restart")
  // A host whose launch runs (this process stands in for it), and the companion's LaunchAgent on its fixed socket.
  const hosts = path.join(home, ".local", "state", "nurelcode", "hosts")
  await mkdir(hosts, { recursive: true })
  await writeFile(path.join(hosts, "0123456789abcdef.json"), JSON.stringify({ v: 1, workspace: "/srv/app", pid: process.pid, started: await processStarted(process.pid), nurelcode: from }))
  const socket = path.join(home, ".local", "state", "nurelcode", "mac-companion", "companion.sock")
  await mkdir(path.dirname(socket), { recursive: true })
  const companion = net.createServer((connection) => connection.end()).listen(socket)
  await once(companion, "listening")
  t.after(() => companion.close())
  const lines = await stillRunning(from, env)
  assert.deepEqual(lines, ["NurelCode's host for /srv/app still runs NurelCode 0.7.0. Reconnect normally to keep working. Use /restart after the agents finish to switch this host to the new version",
    "Your Mac's companion still runs NurelCode from before this update: nurelcode companion install restarts it"])
  assert.deepEqual(updateLines({ state: "updated", from, to: { version: "0.7.1", commit: "b".repeat(40), tag: "nurelcode-v0.7.1" }, commits: [], changes: [], restart: lines }).slice(1), lines.map((line) => `${line}.`))
})

test("an update refuses a NurelCode that is not a git checkout of its own, and touches nothing of the repository around it", async (t) => {
  const directory = await temporary(t)
  const loose = path.join(directory, "loose")
  await writeRelease(loose, "0.7.0-beta.89")
  const alone = await updateNurelCode({ root: loose })
  assert.equal(alone.state, "refused")
  assert.match(alone.reason, /is not a git checkout, so it cannot update itself/)
  assert.match(alone.next, /Clone the NurelCode repository with git/)
  // A copy inside a project's repository: the project is never fetched, merged or reset.
  const project = path.join(directory, "project")
  await writeRelease(path.join(project, "vendor", "nurelcode"), "0.7.0-beta.89")
  git(directory, "init", "--quiet", "--initial-branch=main", project)
  git(project, "add", "-A")
  git(project, "commit", "--quiet", "-m", "project")
  const before = git(project, "rev-parse", "HEAD")
  const inside = await updateNurelCode({ root: path.join(project, "vendor", "nurelcode") })
  assert.equal(inside.state, "refused")
  assert.match(inside.reason, /is not a git checkout of its own: it lies inside .*project, which an update never touches/)
  assert.equal(git(project, "rev-parse", "HEAD"), before)
  assert.equal(git(project, "status", "--porcelain"), "")
  assert.ok(!existsSync(path.join(project, "vendor", "nurelcode", ".nurel")), "nothing is written into it")
})

test("an update refuses local changes, lists them and leaves them exactly as they were", async (t) => {
  const repos = await releases(t)
  await repos.publish("0.7.0-beta.90")
  const head = repos.head()
  await writeFile(path.join(repos.clone, "bin", "nurelcode"), "#!/bin/sh\n# my tweak\n")
  await writeFile(path.join(repos.clone, ".gitignore"), ".nurel/\nmine/\n")
  git(repos.clone, "add", ".gitignore")
  const result = await updateNurelCode({ root: repos.clone })
  assert.equal(result.state, "refused")
  assert.match(result.reason, /2 local changes, which an update never stashes, resets or discards/)
  assert.deepEqual(result.files, ["M  .gitignore", " M bin/nurelcode"])
  assert.equal(repos.head(), head)
  assert.equal(await readFile(path.join(repos.clone, "bin", "nurelcode"), "utf8"), "#!/bin/sh\n# my tweak\n")
  assert.equal(git(repos.clone, "diff", "--cached", "--name-only"), ".gitignore", "the staged change stays staged")
  assert.equal(git(repos.clone, "stash", "list"), "")
})

test("an update refuses a checkout off main, and one whose main has diverged from origin's", async (t) => {
  const repos = await releases(t)
  git(repos.clone, "switch", "--quiet", "-c", "my-work")
  const branch = await updateNurelCode({ root: repos.clone })
  assert.equal(branch.state, "refused")
  assert.match(branch.reason, /on the branch my-work, not main/)
  assert.match(branch.next, /switch main/)
  git(repos.clone, "switch", "--quiet", "main")
  await writeFile(path.join(repos.clone, "mine.txt"), "mine\n")
  git(repos.clone, "add", "mine.txt")
  git(repos.clone, "commit", "--quiet", "-m", "my own commit")
  const mine = repos.head()
  await repos.publish("0.7.0-beta.90", ["feat: one", "chore(release): prepare NurelCode 0.7.0-beta.90 metadata"])
  const diverged = await updateNurelCode({ root: repos.clone })
  assert.equal(diverged.state, "refused")
  assert.match(diverged.reason, /main has diverged from origin\/main: it has 1 commit of its own, and origin\/main 2 new ones/)
  assert.match(diverged.next, /pull --rebase origin main/)
  assert.equal(repos.head(), mine)
})

test("an update says when NurelCode is current, and --check says what a newer one brings without changing the checkout", async (t) => {
  const repos = await releases(t)
  const current = await updateNurelCode({ root: repos.clone })
  assert.deepEqual([current.state, current.from.version], ["current", "0.7.0-beta.89"])
  const head = repos.head()
  const latest = await repos.publish("0.7.0-beta.90", ["fix(tui): one", "feat(workflow): two", "chore(release): prepare NurelCode 0.7.0-beta.90 metadata"])
  const checked = await updateNurelCode({ root: repos.clone, check: true })
  assert.equal(checked.state, "available")
  assert.deepEqual([checked.from.version, checked.to.version, checked.to.commit], ["0.7.0-beta.89", "0.7.0-beta.90", latest])
  assert.deepEqual(checked.commits, ["chore(release): prepare NurelCode 0.7.0-beta.90 metadata", "feat(workflow): two", "fix(tui): one"])
  assert.equal(repos.head(), head)
  assert.equal(JSON.parse(await readFile(path.join(repos.clone, "package.json"), "utf8")).version, "0.7.0-beta.89")
})

test("nurelcode update fast-forwards to the newest release on origin's main, never past it, without the checkout's hooks, and runs the release's setup: its runtime pin and its launchers", async (t) => {
  const repos = await releases(t)
  const home = path.join(repos.directory, "home")
  const runtime = await installRuntime(repos.clone, "1.19.3")
  const entry = path.join(repos.clone, "packages", "workflow", "src", "entry.js")
  const current = launcherScript({ runtime, registry: path.join(repos.clone, ".nurel", "workflow.json"), node: process.execPath, entry, short: "ncode" })
  // An earlier setup's launcher and its short command, without the line that falls back to the node on PATH.
  const launcher = path.join(home, ".local", "bin", "nurelcode")
  const short = path.join(home, ".local", "bin", "ncode")
  await mkdir(path.dirname(launcher), { recursive: true })
  await writeFile(launcher, current.replace('[ -x "$node" ] || node=node\n', ""), { mode: 0o755 })
  await writeFile(short, current.replace('[ -x "$node" ] || node=node\n', ""), { mode: 0o755 })
  const head = repos.head()
  const latest = await repos.publish("0.7.0-beta.90", ["feat(workflow): an update", "chore(release): prepare NurelCode 0.7.0-beta.90 metadata"])
  await repos.untagged("feat(workflow): merged since the release")
  // A hook of the checkout's own (a developer's pre-push gate, say) never runs during an update.
  const hooks = path.join(repos.directory, "hooks")
  await mkdir(hooks)
  await writeFile(path.join(hooks, "post-merge"), `#!/bin/sh\ntouch '${path.join(repos.directory, "hook-ran")}'\n`, { mode: 0o755 })
  git(repos.clone, "config", "core.hooksPath", hooks)
  const env = { HOME: home }
  const config = nurelFolders(env).config
  await writeThemeChoice(config, { theme: "castle-keep", glyphs: "ascii" })
  saveSessionTheme(config, "ses_update", "paper")
  const result = await runUpdate(repos.clone, home, await fakeNpm(repos.directory))
  assert.equal(result.code, 0, result.errors)
  assert.equal((await currentLook({ env, sessionID: "ses_update", measure: false })).theme.name, "paper")
  const other = await currentLook({ env, sessionID: "ses_other", measure: false })
  assert.equal(other.theme.name, "castle-keep")
  assert.equal(other.design.glyphs.tier, "ascii")
  const [from, to] = [head, latest].map((commit) => commit.slice(0, 7))
  assert.match(result.output, new RegExp(`^Updating NurelCode 0\\.7\\.0-beta\\.89 \\(${from}\\) → 0\\.7\\.0-beta\\.90 \\(${to}\\):\\n  chore\\(release\\): prepare NurelCode 0\\.7\\.0-beta\\.90 metadata\\n  feat\\(workflow\\): an update\\n`))
  assert.match(result.output, /Upgrading the private runtime from 1\.19\.3 to /)
  const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  assert.match(result.output, new RegExp(`Updated NurelCode 0\\.7\\.0-beta\\.89 \\(${from}\\) → 0\\.7\\.0-beta\\.90 \\(${to}\\)\\.\\nLauncher ${escaped(launcher)} rewritten\\.\\nLauncher ${escaped(short)} rewritten\\.\\nRuntime 1\\.19\\.3 → ${RUNTIME.version.replaceAll(".", "\\.")}\\.\\norigin/main has 1 unreleased commit beyond this release\\. Updates install tagged releases only\\.\\nRestart NurelCode to use it\\.\\n$`))
  assert.equal(repos.head(), latest, "the release, not origin/main's untagged commit past it")
  git(repos.work, "switch", "--quiet", "-c", "work")
  git(repos.work, "commit", "--quiet", "--allow-empty", "-m", "fix(workflow): also awaiting release")
  git(repos.work, "switch", "--quiet", "main")
  git(repos.work, "merge", "--quiet", "--no-ff", "work", "-m", "chore: merge work")
  git(repos.work, "push", "--quiet", "origin", "main")
  for (const check of [false, true]) {
    const status = await updateNurelCode({ root: repos.clone, check })
    assert.deepEqual([status.state, status.unreleased, repos.head()], ["current", 3, latest])
    assert.match(updateLines(status).join(" "), /latest release.*3 unreleased commits.*tagged releases only/)
  }
  assert.equal(existsSync(path.join(repos.directory, "hook-ran")), false, "the checkout's post-merge hook did not run")
  assert.equal(git(repos.clone, "status", "--porcelain"), "")
  assert.equal(await readFile(launcher, "utf8"), current)
  assert.equal(await readFile(short, "utf8"), current, "the short command is rewritten with nurelcode")
  assert.equal(execFileSync(runtime, { encoding: "utf8" }).trim(), RUNTIME.version)
})

test("update and --check agree on the newest release on origin/main; --to names another, and a checkout past it stays", async (t) => {
  const repos = await releases(t)
  const beta90 = await repos.publish("0.7.0-beta.90")
  const beta91 = await repos.publish("0.7.0-beta.91", ["fix(tui): one", "chore(release): prepare NurelCode 0.7.0-beta.91 metadata"])
  const tip = await repos.untagged("feat(workflow): not released yet")
  // A release tag on a branch that never reached main is no release to move to.
  git(repos.work, "switch", "--quiet", "-c", "side")
  await repos.publish("0.7.0-beta.99")
  git(repos.work, "push", "--quiet", "origin", "side")
  git(repos.work, "switch", "--quiet", "main")
  const checked = await updateNurelCode({ root: repos.clone, check: true })
  assert.equal(checked.state, "available")
  assert.equal(checked.unreleased, 1)
  assert.deepEqual(checked.to, { version: "0.7.0-beta.91", commit: beta91, tag: "nurelcode-v0.7.0-beta.91" })
  assert.deepEqual(checked.commits, ["chore(release): prepare NurelCode 0.7.0-beta.91 metadata", "fix(tui): one", "chore(release): prepare NurelCode 0.7.0-beta.90 metadata"])
  for (const name of ["0.7.0-beta.90", "nurelcode-v0.7.0-beta.90"]) {
    const named = await updateNurelCode({ root: repos.clone, check: true, to: name })
    assert.deepEqual([named.state, named.to.commit, named.to.tag], ["available", beta90, "nurelcode-v0.7.0-beta.90"], name)
  }
  for (const name of ["0.7.0-beta.99", "0.7.0-beta.120"]) {
    const missing = await updateNurelCode({ root: repos.clone, check: true, to: name })
    assert.equal(missing.state, "refused")
    assert.equal(missing.reason, `${name} is not a NurelCode release on origin/main`)
  }
  const home = path.join(repos.directory, "home")
  await mkdir(home)
  const cli = await runUpdate(repos.clone, home, path.join(repos.directory, "no-npm"), ["--check", "--to", "0.7.0-beta.90"])
  assert.equal(cli.code, 0, cli.errors)
  assert.match(cli.output, new RegExp(`^NurelCode 0\\.7\\.0-beta\\.89 \\(${repos.head().slice(0, 7)}\\) → 0\\.7\\.0-beta\\.90 \\(${beta90.slice(0, 7)}\\) is available:`))
  // A checkout on origin/main past its newest release (moved there by an earlier update) stays.
  git(repos.clone, "merge", "--quiet", "--ff-only", tip)
  const past = await updateNurelCode({ root: repos.clone })
  assert.deepEqual([past.state, past.past], ["current", { tag: "nurelcode-v0.7.0-beta.91", commits: 1, named: false }])
  assert.deepEqual(updateLines(past), [`NurelCode 0.7.0-beta.91 (${tip.slice(0, 7)}) is already up to date.`,
    "It is 1 commit past nurelcode-v0.7.0-beta.91, the newest release on origin/main; an update never moves it back."])
  const back = await updateNurelCode({ root: repos.clone, to: "0.7.0-beta.90" })
  assert.deepEqual([back.state, back.past.commits, back.past.named], ["current", 3, true])
  assert.equal(repos.head(), tip)
})

test("a setup step that fails moves the checkout back to the commit it was on, with its launcher and runtime as they were", async (t) => {
  const repos = await releases(t)
  const home = path.join(repos.directory, "home")
  const runtime = await installRuntime(repos.clone, "1.19.3")
  const entry = path.join(repos.clone, "packages", "workflow", "src", "entry.js")
  const launcher = path.join(home, ".local", "bin", "nurelcode")
  const old = launcherScript({ runtime, registry: path.join(repos.clone, ".nurel", "workflow.json"), node: process.execPath, entry }).replace('[ -x "$node" ] || node=node\n', "")
  await mkdir(path.dirname(launcher), { recursive: true })
  await writeFile(launcher, old, { mode: 0o755 })
  const head = repos.head()
  await repos.publish("0.7.0-beta.90")
  const offline = await fakeNpm(repos.directory, { fails: true })
  const result = await runUpdate(repos.clone, home, offline, ["--json"])
  assert.equal(result.code, 1)
  // npm's output names the runtime's packages: neither /update's events nor the terminal's lines show it.
  assert.doesNotMatch(result.output + result.errors, /opencode/i)
  const terminal = await runUpdate(repos.clone, home, offline)
  assert.equal(terminal.code, 1)
  assert.match(terminal.errors, /npm could not reach its registry \(ENOTFOUND\)/)
  assert.doesNotMatch(terminal.output + terminal.errors, /opencode/i)
  const events = result.output.trim().split("\n").map((line) => JSON.parse(line))
  assert.deepEqual(events.map((event) => event.type).filter((type, index, all) => all.indexOf(type) === index), ["plan", "progress", "result"])
  const outcome = events.at(-1)
  assert.equal(outcome.state, "failed")
  assert.match(outcome.reason, /the runtime could not be brought to the version this release pins \(npm install failed: npm could not reach its registry \(ENOTFOUND\); npm's output is in \S+runtime-install\.log\)/)
  assert.match(outcome.reason, /NurelCode stays at 0\.7\.0-beta\.89, with the runtime it had/)
  assert.equal(repos.head(), head)
  assert.equal(git(repos.clone, "status", "--porcelain"), "")
  assert.equal(JSON.parse(await readFile(path.join(repos.clone, "package.json"), "utf8")).version, "0.7.0-beta.89")
  assert.equal(await readFile(launcher, "utf8"), old, "the launcher is put back")
  assert.equal(execFileSync(runtime, { encoding: "utf8" }).trim(), "1.19.3")
})

test("a newer release is looked for at most once a day, from origin's release tags, and offline says nothing", async (t) => {
  assert.deepEqual(["0.7.0-beta.9", "0.7.0", "0.7.0-beta.90", "0.6.12", "0.7.0-rc.1", "0.7.0-beta.89"].toSorted(compareVersions),
    ["0.6.12", "0.7.0-beta.9", "0.7.0-beta.89", "0.7.0-beta.90", "0.7.0-rc.1", "0.7.0"])
  const repos = await releases(t)
  const day = 24 * 60 * 60 * 1000
  const start = Date.now()
  assert.equal(await availableRelease({ root: repos.clone, now: start }), undefined, "no newer release yet")
  await repos.publish("0.7.0-beta.90")
  assert.equal(await availableRelease({ root: repos.clone, now: start + 60000 }), undefined, "looked once today already")
  assert.deepEqual(await availableRelease({ root: repos.clone, now: start + day }), { version: "0.7.0-beta.90", label: "beta.90" })
  await repos.publish("0.7.1")
  // Unreachable origin: within the day the answer kept stands, after it nothing new is learned and nothing is said wrong.
  git(repos.clone, "remote", "set-url", "origin", path.join(repos.directory, "gone.git"))
  assert.deepEqual(await availableRelease({ root: repos.clone, now: start + day + 60000 }), { version: "0.7.0-beta.90", label: "beta.90" })
  assert.deepEqual(await availableRelease({ root: repos.clone, now: start + 2 * day + 60000 }), { version: "0.7.0-beta.90", label: "beta.90" })
  git(repos.clone, "remote", "set-url", "origin", repos.origin)
  assert.deepEqual(await availableRelease({ root: repos.clone, now: start + 3 * day + 120000 }), { version: "0.7.1", label: "0.7.1" })
  assert.equal(git(repos.clone, "rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"), git(repos.clone, "rev-parse", "HEAD"), "the look fetched nothing")
})

test("update --apply refuses --check and --to rather than ignoring them", async (t) => {
  const repos = await releases(t)
  const home = await temporary(t)
  for (const args of [["--apply", "--check"], ["--apply", "--to", "0.7.0-beta.89"]]) {
    const result = await runUpdate(repos.clone, home, home, args)
    assert.equal(result.code, 1, args.join(" "))
    assert.match(result.errors, /--apply runs the setup steps of the version checked out; it takes neither --check nor --to/)
  }
})

test("a look that fails is not taken for one done: the next look tries again", async (t) => {
  const repos = await releases(t)
  const start = Date.now()
  await repos.publish("0.7.0-beta.90")
  git(repos.clone, "remote", "set-url", "origin", path.join(repos.directory, "gone.git"))
  assert.equal(await availableRelease({ root: repos.clone, now: start }), undefined, "offline: nothing is said")
  git(repos.clone, "remote", "set-url", "origin", repos.origin)
  assert.deepEqual(await availableRelease({ root: repos.clone, now: start + 60000 }), { version: "0.7.0-beta.90", label: "beta.90" }, "a minute later, online, it is found")
})

test("a release tag main does not contain (one on a side branch) is no update, as nurelcode update finds", async (t) => {
  const repos = await releases(t)
  await repos.publish("0.7.0-beta.90")
  git(repos.work, "checkout", "--quiet", "-b", "side")
  await writeRelease(repos.work, "0.7.5")
  git(repos.work, "add", "-A")
  git(repos.work, "commit", "--quiet", "-m", "chore(release): a release cut on a side branch")
  git(repos.work, "tag", "nurelcode-v0.7.5")
  git(repos.work, "push", "--quiet", "origin", "side", "--tags")
  git(repos.work, "checkout", "--quiet", "main")
  // nurelcode update fetched main and the release tags, so the checkout holds the side branch's commit.
  git(repos.clone, "fetch", "--quiet", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main", "+refs/tags/nurelcode-v*:refs/tags/nurelcode-v*")
  assert.deepEqual(await availableRelease({ root: repos.clone, now: Date.now() }), { version: "0.7.0-beta.90", label: "beta.90" })
})

test("an update whose lock record is damaged while another process holds it says another update is running, and what holds it", { timeout: 30000 }, async (t) => {
  const repos = await releases(t)
  const file = path.join(repos.clone, ".nurel", "update.lock")
  await mkdir(path.dirname(file), { recursive: true })
  const holder = spawn(process.execPath, ["--input-type=module", "-e", `const { withLock } = await import(${JSON.stringify(new URL("../src/lock.js", import.meta.url).href)})
    await withLock(${JSON.stringify(file)}, async () => { process.stdout.write("held\\n"); await new Promise((resolve) => process.stdin.once("data", resolve)) })`], { stdio: ["pipe", "pipe", "inherit"] })
  const exited = once(holder, "exit")
  t.after(async () => { if (!holder.stdin.writableEnded) holder.stdin.end("go\n"); await exited })
  await once(holder.stdout, "data")
  await writeFile(`${file}.1`, "{}")
  const result = await updateNurelCode({ root: repos.clone })
  assert.equal(result.state, "refused")
  assert.equal(result.reason, `another NurelCode update is running in this checkout (its lock is held by process ${holder.pid}, which has the lock open)`)
})

test("the background look for a release never asks for credentials, even where an editor's sign-in box would answer", async (t) => {
  const repos = await releases(t)
  // An origin that wants a password, and an askpass that records being asked: an editor's terminal
  // sets GIT_ASKPASS, and git asks it even with terminal prompts off.
  const asked = path.join(repos.directory, "asked")
  const askpass = path.join(repos.directory, "askpass.sh")
  await writeFile(askpass, `#!/bin/sh\necho "$1" >> '${asked}'\necho secret\n`, { mode: 0o700 })
  const server = createServer((request, response) => response.writeHead(401, { "WWW-Authenticate": 'Basic realm="private"' }).end())
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  git(repos.clone, "remote", "set-url", "origin", `http://someone@127.0.0.1:${server.address().port}/private.git`)
  const before = process.env.GIT_ASKPASS
  process.env.GIT_ASKPASS = askpass
  t.after(() => { if (before === undefined) delete process.env.GIT_ASKPASS; else process.env.GIT_ASKPASS = before })
  assert.equal(await availableRelease({ root: repos.clone, now: Date.now() + 7 * 24 * 60 * 60 * 1000 }), undefined)
  assert.equal(existsSync(asked), false, "no sign-in box was opened")
})

test("the background release check never invokes core.askPass from the checkout's configuration", async (t) => {
  const repos = await releases(t)
  const asked = path.join(repos.directory, "asked")
  const askpass = path.join(repos.directory, "askpass.sh")
  await writeFile(askpass, `#!/bin/sh\necho asked >> '${asked}'\necho fixture-only\n`, { mode: 0o700 })
  const server = createServer((request, response) => response.writeHead(401, { "WWW-Authenticate": 'Basic realm="private"' }).end())
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  git(repos.clone, "remote", "set-url", "origin", `http://someone@127.0.0.1:${server.address().port}/private.git`)
  // Git reads this even with inherited askpass variables removed and terminal prompts disabled.
  git(repos.clone, "config", "core.askPass", askpass)
  assert.equal(await availableRelease({ root: repos.clone, now: Date.now() + 7 * 24 * 60 * 60 * 1000 }), undefined)
  assert.equal(existsSync(asked), false, "the background check invoked the configured credential dialog")
})
