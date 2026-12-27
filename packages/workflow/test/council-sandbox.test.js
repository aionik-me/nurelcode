import { test } from "node:test"
import assert from "node:assert/strict"
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { promisify } from "node:util"
import { sourceIdentity, createSandbox, sandboxCommand, settleSandbox, removeSandbox } from "../src/council-sandbox.js"
import { removeLast } from "./fixtures/remove-last.js"

const execute = promisify(execFile)
// A shell that leads its own process group, as the runtime's shell tool starts commands: the
// wrapper records that group, so its leader must be alive (it is not when a suite is started
// from a shell that has since ended). Resolves or rejects like execFile.
const shell = (command, options) => new Promise((resolve, reject) => {
  const child = spawn("/bin/sh", ["-c", command], { ...options, detached: true, stdio: ["ignore", "pipe", "pipe"] })
  const output = { stdout: "", stderr: "" }
  child.stdout.on("data", (chunk) => { output.stdout += chunk })
  child.stderr.on("data", (chunk) => { output.stderr += chunk })
  child.on("error", reject)
  child.on("close", (code) => code === 0 ? resolve(output) : reject(Object.assign(new Error(`Command failed with ${code}`), { code, ...output })))
})
const exists = (file) => access(file).then(() => true, () => false)
const member = { consultation: "council-0a1b2c3d", member: "skeptic" }

async function repository(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-council-sandbox-")))
  removeLast(t, directory)
  const git = (args, cwd = directory) => execute("git", args, { cwd }).then((result) => result.stdout.trim())
  await git(["init", "-q"])
  await git(["config", "user.name", "Nurel fixture"])
  await git(["config", "user.email", "fixture@invalid.example"])
  await writeFile(path.join(directory, "game.js"), "export const score = 1\n")
  await writeFile(path.join(directory, "notes.txt"), "notes\n")
  await git(["add", "."])
  await git(["commit", "-qm", "fixture base"])
  return { directory, git, commit: await git(["rev-parse", "HEAD"]) }
}

// A sleep working in the folder, stopped at the end of the test whatever the assertions found.
async function sleeper(t, cwd) {
  const child = spawn("sleep", ["30"], { cwd, stdio: "ignore" })
  t.after(() => { child.kill("SIGKILL") })
  await once(child, "spawn")
  return child
}

async function group(pgid) {
  const { stdout } = await execute("ps", ["-A", "-o", "pid=,pgid="])
  return stdout.split("\n").map((line) => line.trim().split(/\s+/).map(Number)).filter((row) => row[1] === pgid).map((row) => row[0])
}

async function sleeps(pgid) {
  const { stdout } = await execute("ps", ["-A", "-o", "pgid=,comm="])
  return stdout.split("\n").filter((line) => line.trim().split(/\s+/)[0] === String(pgid) && line.trim().endsWith("sleep")).length
}

// Polls for up to five seconds until check() returns something.
async function waitFor(check, deadline = Date.now() + 5000) {
  const value = await check()
  if (value) return value
  if (Date.now() > deadline) throw new Error(`timed out waiting for ${check}`)
  await new Promise((resolve) => setTimeout(resolve, 20))
  return waitFor(check, deadline)
}

test("sourceIdentity names the commit and tree members check out and the files that differ from it", async (t) => {
  const { directory, git, commit } = await repository(t)
  await writeFile(path.join(directory, "game.js"), "export const score = 2\n")
  await writeFile(path.join(directory, "draft.js"), "export const draft = true\n")
  await unlink(path.join(directory, "notes.txt"))
  await symlink("game.js", path.join(directory, "notes.txt"))
  await mkdir(path.join(directory, ".nurel", "team"), { recursive: true })
  await writeFile(path.join(directory, ".nurel", "team", "state.json"), "{}\n")
  const source = await sourceIdentity(directory)
  assert.equal(source.commit, commit)
  assert.equal(source.tree, await git(["rev-parse", "HEAD^{tree}"]))
  assert.deepEqual(source.dirty.toSorted(), ["draft.js", "game.js", "notes.txt"], "modified, untracked and type-changed files; NurelCode state is not source")
  assert.equal(source.dirtyCount, 3)
  const empty = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-council-empty-")))
  removeLast(t, empty)
  await git(["init", "-q"], empty)
  assert.deepEqual(await sourceIdentity(empty), { commit: null, tree: null, dirty: [], dirtyCount: 0, dirtyDigest: null, reason: "not a Git repository with a commit" })
})

test("sourceIdentity's dirty digest follows the content of every dirty file, and gives up past 500 of them", async (t) => {
  const { directory } = await repository(t)
  const clean = await sourceIdentity(directory)
  assert.match(clean.dirtyDigest, /^[a-f0-9]{64}$/)
  await writeFile(path.join(directory, "game.js"), "export const score = 2\n")
  const first = await sourceIdentity(directory)
  await writeFile(path.join(directory, "game.js"), "export const score = 3\n")
  const second = await sourceIdentity(directory)
  assert.deepEqual(second.dirty, first.dirty, "the same files are dirty")
  assert.notEqual(second.dirtyDigest, first.dirtyDigest, "but their content changed")
  assert.notEqual(first.dirtyDigest, clean.dirtyDigest)
  await writeFile(path.join(directory, "game.js"), "export const score = 2\n")
  assert.equal((await sourceIdentity(directory)).dirtyDigest, first.dirtyDigest, "the digest depends only on content")
  await unlink(path.join(directory, "notes.txt"))
  const deleted = await sourceIdentity(directory)
  await symlink("missing.js", path.join(directory, "notes.txt"))
  const dangling = await sourceIdentity(directory)
  assert.equal(new Set([first.dirtyDigest, deleted.dirtyDigest, dangling.dirtyDigest]).size, 3, "a deleted file and a dangling link are content too")
  await mkdir(path.join(directory, "many"))
  await Promise.all(Array.from({ length: 501 }, (_, index) => writeFile(path.join(directory, "many", `f${index}.txt`), `${index}\n`)))
  const crowded = await sourceIdentity(directory)
  assert.equal(crowded.dirtyDigest, "too-many")
  assert.equal(crowded.dirty.length, 50)
  assert.ok(crowded.dirtyCount > 500)
})

test("sourceIdentity marks the dirty digest unverifiable, without throwing, when git cannot be given a dirty path by name", async (t) => {
  const { directory } = await repository(t)
  await writeFile(path.join(directory, "game.js"), "export const score = 2\n")
  // git hash-object --stdin-paths splits a newline, drops a trailing CR (and so hashes "notes.txt"
  // for "notes.txt\r") and unquotes a leading quote.
  for (const name of ["a\nb", "notes.txt\r", '"quoted']) {
    await writeFile(path.join(directory, name), "content\n")
    const source = await sourceIdentity(directory)
    assert.deepEqual(source.dirty.toSorted(), [name, "game.js"].toSorted(), JSON.stringify(name))
    assert.equal(source.dirtyCount, 2)
    assert.equal(source.dirtyDigest, "unverifiable", JSON.stringify(name))
    assert.equal(source.reason, `git cannot be given the dirty path ${JSON.stringify(name)} by name, so the dirty files' content is not bound`)
    await unlink(path.join(directory, name))
  }
  assert.match((await sourceIdentity(directory)).dirtyDigest, /^[a-f0-9]{64}$/)
})

test("createSandbox checks out a detached copy of the commit with its own temp folder, and a failing setup leaves the member its commands with a note", async (t) => {
  const { directory, git, commit } = await repository(t)
  await writeFile(path.join(directory, "game.js"), "export const score = 'uncommitted'\n")
  const created = await createSandbox(directory, { ...member, commit, setup: "echo built > built.txt" })
  assert.equal(created.path, path.join(directory, ".nurel", "council", "council-0a1b2c3d", "skeptic"))
  assert.equal(created.ready, true)
  assert.equal(created.reason, undefined)
  assert.equal(created.temporary, `${created.path}.tmp`)
  assert.ok(await exists(created.temporary))
  assert.equal(created.gitAdmin, await realpath(await git(["rev-parse", "--absolute-git-dir"], created.path)))
  assert.equal(await git(["rev-parse", "HEAD"], created.path), commit)
  assert.equal(await git(["rev-parse", "--abbrev-ref", "HEAD"], created.path), "HEAD", "detached")
  assert.equal(await readFile(path.join(created.path, "game.js"), "utf8"), "export const score = 1\n", "committed source only")
  assert.equal(await readFile(path.join(created.path, "built.txt"), "utf8"), "built\n")
  const failed = await createSandbox(directory, { ...member, member: "builder", commit, setup: "echo installing; echo missing dependency >&2; exit 1" })
  assert.equal(failed.ready, true, "a setup failure never makes the member's commands unavailable")
  assert.equal(failed.note, "the sandbox setup failed (exit 1): missing dependency; install what a check needs in the sandbox, or mark that point unverified")
  assert.equal(failed.temporary, `${failed.path}.tmp`)
  // One project's setup in another: skipped, with the reason.
  const elsewhere = await createSandbox(directory, { ...member, member: "visitor", commit, setup: "npm --prefix web ci", bounded: async () => { throw new Error("nothing should run") } })
  assert.deepEqual([elsewhere.ready, elsewhere.note], [true, "The setup `npm --prefix web ci` was skipped: this checkout has no web/package.json."])
})

test("createSandbox's setup runs as its own process group, which is stopped before createSandbox returns", async (t) => {
  const { directory, commit } = await repository(t)
  const created = await createSandbox(directory, { ...member, commit, setup: "sleep 30 > /dev/null 2>&1 & echo $! > sleeper.pid" })
  const sleeper = Number(await readFile(path.join(created.path, "sleeper.pid"), "utf8"))
  t.after(() => Promise.resolve().then(() => process.kill(sleeper, "SIGKILL")).catch(() => undefined))
  assert.equal(created.ready, true)
  assert.equal(created.note, "the sandbox setup failed (left processes running, which were stopped); install what a check needs in the sandbox, or mark that point unverified")
  assert.deepEqual(await settleSandbox(created.path, { kill: () => { throw new Error("nothing should be left to signal") } }), { settled: true, survivors: [] }, "no process works in the sandbox")
  const { stdout } = await execute("ps", ["-A", "-o", "pid=,stat="])
  assert.ok(!stdout.split("\n").some((line) => line.trim().split(/\s+/)[0] === String(sleeper) && !line.trim().endsWith("Z")), "the background sleep is gone")
})

test("sandboxCommand allows writes only to the sandbox, its git admin folder and its temp folder, and quotes every path", () => {
  const sandbox = "/work/.nurel/council/council-0a1b2c3d/skeptic"
  const gitAdmin = "/work/.git/worktrees/skeptic"
  const darwin = sandboxCommand({ platform: "darwin", command: "echo 'hi' > out.txt", sandbox, gitAdmin, home: "/Users/me" })
  const record = `[ -n "$nurel_start" ] && printf '{"pgid":%d,"start":"%s"}\\n' $nurel_pgid "$nurel_start" >> '${sandbox}.pids' && `
  assert.ok(darwin.startsWith(`nurel_pgid=$(ps -o pgid= -p $$) && nurel_start=$(LC_ALL=C TZ=UTC0 ps -o lstart= -p $nurel_pgid) && ${record}sandbox-exec -p '(version 1)(allow default)(deny file-write*)(allow file-write* `), darwin)
  const writes = /\(allow file-write\* ([^']*?) \(literal "\/dev\/null"\)/.exec(darwin)[1]
  assert.equal(writes, [sandbox, gitAdmin, `${sandbox}.tmp`].map((allowed) => `(subpath "${allowed}")`).join(" "), "no other folder is writable")
  // Keys and credentials are unreadable, and nothing beyond this machine's loopback is reachable.
  for (const secret of [".ssh", ".gnupg", ".aws", "Library/Keychains", ".netrc", ".npmrc", ".git-credentials", ".config/gh"])
    assert.ok(/\(deny file-read\* [^']*\)\(deny network\*\)/.exec(darwin)[0].includes(`(subpath "/Users/me/${secret}")`), secret)
  // NurelCode's keys file and the runtime's logins are wherever the user's XDG folders put them.
  const moved = sandboxCommand({ platform: "darwin", command: "ls", sandbox, gitAdmin, env: { HOME: "/Users/me", XDG_CONFIG_HOME: "/xdg/config", XDG_DATA_HOME: "/xdg/data" } })
  for (const secret of ["/xdg/config/nurelcode/keys.json", "/xdg/data/opencode/auth.json", "/xdg/data/opencode/mcp-auth.json", "/xdg/data/nurelcode/runtime/opencode/auth.json"])
    assert.ok(/\(deny file-read\* [^']*\)\(deny network\*\)/.exec(moved)[0].includes(`(subpath "${secret}")`), secret)
  assert.ok(darwin.includes(`(deny network*)(allow network-outbound (remote ip "localhost:*"))(allow network-bind network-inbound (local ip "localhost:*"))`), darwin)
  assert.ok(darwin.includes(`/bin/sh -c 'mkdir -p '\\''${sandbox}.tmp/tmp'\\''`), darwin)
  assert.ok(darwin.includes(`export TMPDIR='\\''${sandbox}.tmp/tmp'\\'' TEMP=`), darwin)
  assert.ok(darwin.endsWith(`\necho '\\''hi'\\'' > out.txt'`), darwin)
  assert.equal(sandboxCommand({ platform: "darwin", command: "ls", sandbox: '/work/"x"/skeptic', gitAdmin }), null, "a path the profile cannot hold")
  assert.equal(sandboxCommand({ platform: "linux", command: "ls", sandbox, gitAdmin }), null, "no bwrap")
  assert.equal(sandboxCommand({ platform: "win32", command: "ls", sandbox, gitAdmin }), null)
  const spaced = "/my work/.nurel/council/council-0a1b2c3d/it's"
  const linux = sandboxCommand({ platform: "linux", bwrap: "/usr/bin/bwrap", command: "ls", sandbox: spaced, gitAdmin: "/my work/.git/worktrees/it's", home: "/nonexistent-home" })
  const quoted = (value) => `'${value.replaceAll("'", "'\\''")}'`
  assert.ok(linux.startsWith("nurel_pgid=$(sed 's/.*) //' /proc/$$/stat | cut -d' ' -f3) && nurel_start=$(sed 's/.*) //' /proc/$nurel_pgid/stat | cut -d' ' -f20) && [ -n \"$nurel_start\" ] && printf "), linux)
  assert.ok(linux.includes(`&& '/usr/bin/bwrap' --unshare-net --ro-bind / / --dev /dev --proc /proc --bind ${quoted(spaced)} ${quoted(spaced)} --bind ${quoted("/my work/.git/worktrees/it's")} ${quoted("/my work/.git/worktrees/it's")} --bind ${quoted(`${spaced}.tmp`)} ${quoted(`${spaced}.tmp`)} --chdir ${quoted(spaced)} /bin/sh -c '`), linux)
})

test("on macOS a wrapped command writes inside its sandbox and temp folder only, even with the workspace in the system temp folder", { skip: process.platform !== "darwin" }, async (t) => {
  const { directory, commit } = await repository(t)
  const created = await createSandbox(directory, { ...member, commit })
  const outside = path.join(path.dirname(directory), `nurel-council-outside-${process.pid}.txt`)
  t.after(() => rm(outside, { force: true }))
  const command = [`echo 'ok' > ${created.path}/in.txt`, `echo tmp > ${created.temporary}/x`, `echo env > "$TMPDIR/env.txt"`,
    `echo bad > ${directory}/out.txt`, `echo bad > ${outside}`, `echo bad > ${created.path}.pids`].join("; ")
  const result = await shell(sandboxCommand({ command, sandbox: created.path, gitAdmin: created.gitAdmin }), { cwd: created.path }).catch((error) => error)
  assert.match(result.stderr, /Operation not permitted/)
  assert.equal(await readFile(path.join(created.path, "in.txt"), "utf8"), "ok\n")
  assert.equal(await readFile(path.join(created.temporary, "x"), "utf8"), "tmp\n")
  assert.equal(await readFile(path.join(created.temporary, "tmp", "env.txt"), "utf8"), "env\n", "TMPDIR points at the member's temp folder")
  assert.equal(await exists(path.join(directory, "out.txt")), false, "the workspace outside the sandbox is read-only")
  assert.equal(await exists(outside), false, "the rest of the system temp folder is read-only")
  assert.match(await readFile(`${created.path}.pids`, "utf8"), /^\{"pgid":\d+,"start":"[A-Z][a-z]{2} [A-Z][a-z]{2} +\d+ \d\d:\d\d:\d\d \d{4} *"\}\n$/,
    "one JSON line with the group and its leader's start time, written before the sandbox and unchangeable from inside")
})

test("on Linux the folders that hold keys are hidden behind an empty folder, and the files behind an empty file", () => {
  const sandbox = "/work/.nurel/council/council-0a1b2c3d/skeptic"
  const home = path.join(tmpdir(), "nurel-no-such-home")
  const linux = sandboxCommand({ platform: "linux", bwrap: "/usr/bin/bwrap", command: "ls", sandbox, gitAdmin: "/work/.git/worktrees/skeptic", home,
    exists: (file) => [path.join(home, ".ssh"), path.join(home, ".netrc")].includes(file) })
  assert.ok(linux.includes(`--tmpfs '${home}/.ssh' --ro-bind /dev/null '${home}/.netrc' --chdir`), linux)
  assert.doesNotMatch(linux, /\.gnupg/, "one that does not exist has nothing to hide")
})

test("on macOS a wrapped command cannot read the folders that hold keys, nor reach beyond this machine, but its loopback works", { skip: process.platform !== "darwin" }, async (t) => {
  const { directory, commit } = await repository(t)
  const created = await createSandbox(directory, { ...member, commit })
  const home = path.join(directory, "home")
  await mkdir(path.join(home, ".ssh"), { recursive: true })
  await writeFile(path.join(home, ".ssh", "id_ed25519"), "fixture key\n")
  await writeFile(path.join(home, ".netrc"), "machine example.invalid password fixture\n")
  await writeFile(path.join(home, "notes.txt"), "readable\n")
  const probe = `const net = require("node:net")
const connect = (host, port) => new Promise((resolve) => net.connect({ host, port }).on("connect", function () { this.destroy(); resolve("connected") }).on("error", (error) => resolve(error.code)).setTimeout(3000, function () { this.destroy(); resolve("timeout") }))
const server = net.createServer((socket) => socket.end()).listen(0, "127.0.0.1", async () => {
  console.log(JSON.stringify({ loopback: await connect("127.0.0.1", server.address().port), remote: await connect("192.0.2.1", 80) }))
  server.close()
})`
  await writeFile(path.join(created.temporary, "probe.cjs"), probe)
  const command = [`cat ${home}/.ssh/id_ed25519 || echo denied-key`, `cat ${home}/.netrc || echo denied-netrc`, `cat ${home}/notes.txt`,
    `${JSON.stringify(process.execPath)} ${created.temporary}/probe.cjs`].join("; ")
  const result = await shell(sandboxCommand({ command, sandbox: created.path, gitAdmin: created.gitAdmin, home }), { cwd: created.path })
  const lines = result.stdout.trim().split("\n")
  assert.deepEqual(lines.slice(0, 3), ["denied-key", "denied-netrc", "readable"])
  assert.deepEqual(JSON.parse(lines.at(-1)), { loopback: "connected", remote: "EPERM" })
})

test("a wrapped command does not run when its process group cannot be recorded", { skip: process.platform !== "darwin" }, async (t) => {
  const { directory, commit } = await repository(t)
  const created = await createSandbox(directory, { ...member, commit })
  // A stand-in for bwrap that runs the shell it is given, so only the record can stop the Linux command here.
  const bwrap = path.join(directory, "bwrap")
  await writeFile(bwrap, '#!/bin/sh\nwhile [ "$1" != /bin/sh ]; do shift; done\nexec "$@"\n', { mode: 0o755 })
  const wrapped = (platform) => sandboxCommand({ platform, bwrap, command: `echo ran >> ${created.path}/ran.txt`, sandbox: created.path, gitAdmin: created.gitAdmin })
  await shell(wrapped("darwin"), { cwd: created.path, env: { ...process.env, PATH: "/nonexistent" } }).catch((error) => error)
  assert.equal(await exists(path.join(created.path, "ran.txt")), false, "no ps to read the group with")
  await mkdir(`${created.path}.pids`)
  await shell(wrapped("darwin"), { cwd: created.path }).catch((error) => error)
  assert.equal(await exists(path.join(created.path, "ran.txt")), false, "the record cannot be written")
  await rm(`${created.path}.pids`, { recursive: true })
  await shell(wrapped("linux"), { cwd: created.path }).catch((error) => error)
  assert.equal(await exists(path.join(created.path, "ran.txt")), false, "the Linux record needs /proc, which this system lacks")
  await shell(wrapped("darwin"), { cwd: created.path })
  assert.equal(await readFile(path.join(created.path, "ran.txt"), "utf8"), "ran\n", "and with a record it runs")
})

test("settleSandbox stops a process working in the sandbox, after which removeSandbox removes it", async (t) => {
  const { directory, git, commit } = await repository(t)
  const created = await createSandbox(directory, { ...member, commit })
  await writeFile(`${created.path}.pids`, "")
  const child = await sleeper(t, created.path)
  assert.deepEqual(await settleSandbox(created.path, { graceMs: 100 }), { settled: true, survivors: [] })
  if (child.exitCode === null && child.signalCode === null) await once(child, "exit")
  assert.equal(child.signalCode, "SIGTERM")
  await removeSandbox(directory, created.path)
  assert.equal(await exists(created.path), false)
  assert.equal(await exists(created.temporary), false)
  assert.equal(await exists(`${created.path}.pids`), false)
  assert.ok(!(await git(["worktree", "list", "--porcelain"])).includes(created.path))
  await assert.rejects(removeSandbox(directory, path.join(directory, ".nurel", "council", "..", "..", "game.js")), /not a council sandbox/)
  assert.ok(await exists(path.join(directory, "game.js")))
})

test("a process settleSandbox cannot stop keeps the sandbox in place", async (t) => {
  const { directory, commit } = await repository(t)
  const created = await createSandbox(directory, { ...member, commit })
  const child = await sleeper(t, created.path)
  const settled = await settleSandbox(created.path, { graceMs: 50, kill: () => undefined })
  assert.deepEqual(settled, { settled: false, survivors: [child.pid] })
  // The caller removes a sandbox only once it has settled.
  assert.ok(await exists(created.path))
})

test("settleSandbox stops a command's processes outside the sandbox through its process group while the group's leader runs", { skip: process.platform !== "darwin" }, async (t) => {
  const { directory, commit } = await repository(t)
  const created = await createSandbox(directory, { ...member, commit })
  // The runtime starts each shell command as its own process group, as here; nothing in it works in the sandbox.
  const shell = spawn("/bin/sh", ["-c", sandboxCommand({ command: "sleep 30 & sleep 30", sandbox: created.path, gitAdmin: created.gitAdmin })], { cwd: "/", detached: true, stdio: "ignore" })
  t.after(() => Promise.resolve().then(() => process.kill(-shell.pid, "SIGKILL")).catch(() => undefined))
  await waitFor(async () => await sleeps(shell.pid) === 2)
  assert.deepEqual(await settleSandbox(created.path, { graceMs: 200 }), { settled: true, survivors: [] })
  assert.deepEqual(await group(shell.pid), [])
})

test("a command's group whose leader has exited is not signalled, and keeps the sandbox", { skip: process.platform !== "darwin" }, async (t) => {
  const { directory, commit } = await repository(t)
  const created = await createSandbox(directory, { ...member, commit })
  const shell = spawn("/bin/sh", ["-c", sandboxCommand({ command: "cd / && sleep 30 &", sandbox: created.path, gitAdmin: created.gitAdmin })], { cwd: created.path, detached: true, stdio: "ignore" })
  t.after(() => Promise.resolve().then(() => process.kill(-shell.pid, "SIGKILL")).catch(() => undefined))
  await once(shell, "exit")
  // The background job (a subshell and its sleep) outlives its shell.
  const left = await group(shell.pid)
  assert.ok(left.length > 0)
  const settled = await settleSandbox(created.path, { graceMs: 50 })
  assert.equal(settled.settled, false)
  assert.equal(settled.unknown, true)
  const named = settled.reason.match(new RegExp(`^cannot tell whether process group ${shell.pid} is the member's: its leader exited and processes ([\\d, ]+) remain$`))
  assert.deepEqual(named?.[1].split(", ").map(Number).toSorted(), left.toSorted(), settled.reason)
  assert.deepEqual(await group(shell.pid), left, "the job was left alone")
})

// ps and lsof answers shaped like promisified execFile's: output when the command exits 0, else
// an error carrying what it printed.
const failed = (fields) => Object.assign(new Error("Command failed"), { stdout: "", stderr: "", ...fields })
const answers = (ps, lsof) => async (file) => {
  const answer = file === "ps" ? ps : lsof
  if (answer instanceof Error) throw answer
  return { stdout: answer, stderr: "" }
}
const psTable = `    1     1 Ss   Fri Sep 11 15:34:38 2026    \n  ${process.pid}  ${process.pid} S    Thu Oct 15 09:00:00 2026    \n`
const lsofTable = `p1\nfcwd\nn/\np${process.pid}\nfcwd\nn/work\n`
const refuseKill = () => { throw new Error("nothing may be signalled while the table is unknown") }

test("settleSandbox counts a ps or lsof table only when the command exits 0, and otherwise reports unknown", async () => {
  const sandbox = "/work/.nurel/council/council-0a1b2c3d/skeptic"
  const settle = (ps, lsof) => settleSandbox(sandbox, { platform: "darwin", exec: answers(ps, lsof), kill: refuseKill })
  assert.deepEqual(await settle(psTable, lsofTable), { settled: true, survivors: [] })
  const unknown = [
    [failed({ code: 1, stdout: psTable }), lsofTable, "ps exited 1"],
    [psTable, failed({ code: 1, stdout: lsofTable }), "lsof exited 1"],
    [psTable, failed({ code: 1, stderr: "lsof: WARNING: can't stat() nfs file system /net\n" }), "lsof exited 1"],
    [failed({ code: null, signal: "SIGTERM", killed: true, stdout: psTable }), lsofTable, "ps timed out"],
    [psTable, failed({ code: null, signal: "SIGKILL", stdout: lsofTable }), "lsof was stopped by SIGKILL"],
    [failed({ code: "ENOENT", message: "spawn ps ENOENT" }), lsofTable, "ps failed: spawn ps ENOENT"],
    [psTable, failed({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", message: "stdout maxBuffer length exceeded", stdout: lsofTable }), "lsof failed: stdout maxBuffer length exceeded"],
  ]
  for (const [ps, lsof, reason] of unknown) assert.deepEqual(await settle(ps, lsof), { settled: false, unknown: true, reason: `cannot observe the sandbox's processes: ${reason}` }, reason)
  // lsof's documented answer for no matches: exit 1, nothing printed.
  assert.deepEqual(await settle(psTable, failed({ code: 1 })), { settled: true, survivors: [] })
})

test("settleSandbox reports unknown when ps or lsof prints a line it cannot read", async () => {
  const sandbox = "/work/.nurel/council/council-0a1b2c3d/skeptic"
  const settle = (ps, lsof) => settleSandbox(sandbox, { platform: "darwin", exec: answers(ps, lsof), kill: refuseKill })
  assert.deepEqual(await settle(`${psTable}  42 garbled\n`, lsofTable), { settled: false, unknown: true, reason: "cannot observe the sandbox's processes: ps printed a line it cannot read: 42 garbled" })
  assert.deepEqual(await settle(`${psTable}  43 43 S\n`, lsofTable), { settled: false, unknown: true, reason: "cannot observe the sandbox's processes: ps printed a line it cannot read: 43 43 S" }, "no start time")
  assert.deepEqual(await settle(psTable, `${lsofTable}x43\n`), { settled: false, unknown: true, reason: "cannot observe the sandbox's processes: lsof printed a line it cannot read: x43" })
  assert.deepEqual(await settle(psTable, `n${sandbox}\n${lsofTable}`), { settled: false, unknown: true, reason: `cannot observe the sandbox's processes: lsof printed a line it cannot read: n${sandbox}` }, "a folder before any process")
})

test("on Linux only a process exiting mid-read is skipped; any other /proc failure leaves the table unknown", async (t) => {
  const sandbox = "/work/.nurel/council/council-0a1b2c3d/skeptic"
  const error = (code, file) => Object.assign(new Error(`${code}: readlink '${file}'`), { code })
  // pid 7 exited before its stat was read, pid 8 before its folder was; pid 9 belongs to another user.
  const proc = (overrides = {}) => ({
    readdir: async () => ["1", "7", "8", "9", "self", "uptime"],
    readFile: async (file) => {
      if (overrides[file]) throw overrides[file]
      if (file === "/proc/7/stat") throw error("ENOENT", file)
      return `${file.split("/")[2]} (sh (x)) S 1 ${file.split("/")[2]} 1 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 4242 0 0\n`
    },
    readlink: async (file) => {
      if (overrides[file]) throw overrides[file]
      if (file === "/proc/8/cwd") throw error("ESRCH", file)
      if (file === "/proc/9/cwd") throw error("EACCES", file)
      return "/"
    },
    stat: async (file) => ({ uid: file === "/proc/9" ? process.geteuid() + 1 : process.geteuid() }),
  })
  const settle = (overrides) => settleSandbox(sandbox, { platform: "linux", proc: proc(overrides), kill: refuseKill })
  assert.deepEqual(await settle(), { settled: true, survivors: [] }, "an exit race is no loss, and another user's folder is out of view as with lsof")
  // A process of ours that hides its folder (sshd-session does) is the member's only if it started
  // after the member's first command; with no command run, nothing can be.
  assert.deepEqual(await settle({ "/proc/1/cwd": error("EACCES", "/proc/1/cwd") }), { settled: true, survivors: [] }, "our own unreadable process, with no command run")
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-council-hidden-"))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const recorded = path.join(folder, "skeptic")
  const hiding = (start) => writeFile(`${recorded}.pids`, `{"pgid":50,"start":"${start}"}\n`)
    .then(() => settleSandbox(recorded, { platform: "linux", proc: proc({ "/proc/1/cwd": error("EACCES", "/proc/1/cwd") }), kill: refuseKill }))
  assert.deepEqual(await hiding(5000), { settled: true, survivors: [] }, "it started before the member's first command")
  assert.deepEqual(await hiding(4000), { settled: false, unknown: true, reason: "cannot tell whether process 1 works in the sandbox: its working folder cannot be read" })
  assert.deepEqual(await settle({ "/proc/1/stat": error("EACCES", "/proc/1/stat") }), { settled: false, unknown: true, reason: "cannot observe the sandbox's processes: EACCES: readlink '/proc/1/stat'" })
  assert.deepEqual(await settle({ "/proc/1/cwd": error("EIO", "/proc/1/cwd") }), { settled: false, unknown: true, reason: "cannot observe the sandbox's processes: EIO: readlink '/proc/1/cwd'" })
  const garbled = { ...proc(), readFile: async (file) => file === "/proc/1/stat" ? "1 (sh) S\n" : proc().readFile(file) }
  assert.deepEqual(await settleSandbox(sandbox, { platform: "linux", proc: garbled, kill: refuseKill }), { settled: false, unknown: true, reason: "cannot observe the sandbox's processes: /proc/1/stat holds a line that cannot be read" })
})

// A process table read through ps and lsof; kill removes what it reaches, except that a process
// trapping SIGTERM survives it.
function system(processes) {
  const live = new Map(processes.map((item) => [item.pid, item]))
  const signals = []
  const exec = async (file) => ({ stderr: "", stdout: [...live.values()].map((item) => file === "ps" ? `${item.pid} ${item.pgid} S ${item.start}\n` : `p${item.pid}\nfcwd\nn${item.cwd}\n`).join("") })
  const kill = (target, name) => {
    signals.push([target, name])
    const reached = [...live.values()].filter((item) => (target < 0 ? item.pgid === -target : item.pid === target) && !(item.traps && name === "SIGTERM"))
    reached.forEach((item) => live.delete(item.pid))
  }
  return { exec, kill, signals, live }
}
const nine = "Thu Oct 15 09:00:00 2026"
const noon = "Thu Oct 15 12:00:00 2026"
const line = (pgid, start) => `${JSON.stringify({ pgid, start })}\n`

async function recordedSandbox(t, record) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-council-record-")))
  removeLast(t, directory)
  const sandbox = path.join(directory, "skeptic")
  await writeFile(`${sandbox}.pids`, record)
  return sandbox
}

test("settleSandbox signals a recorded group only while a process known to be the command's is in it, and never init's", async (t) => {
  const sandbox = await recordedSandbox(t, [line(500, `${nine}    `), line(600, nine), line(1, nine), line(0, nine)].join(""))
  const machine = system([
    { pid: 1, pgid: 1, start: nine, cwd: "/" },
    // The command's group: its leader still runs, recorded with its start time.
    { pid: 500, pgid: 500, start: nine, cwd: "/" }, { pid: 501, pgid: 500, start: noon, cwd: "/tmp", traps: true },
    // Group 600 ended and its id now names another program's group, with a leader started later.
    { pid: 600, pgid: 600, start: noon, cwd: "/" }, { pid: 601, pgid: 600, start: noon, cwd: "/" },
    // The runtime's own group, which no command recorded here.
    { pid: 700, pgid: 700, start: nine, cwd: "/" }, { pid: process.pid, pgid: 700, start: nine, cwd: "/" },
  ])
  assert.deepEqual(await settleSandbox(sandbox, { platform: "darwin", exec: machine.exec, kill: machine.kill, graceMs: 1 }), { settled: true, survivors: [] })
  // 501 traps SIGTERM and outlives its leader; it was seen in the group, so the group is still the command's.
  assert.deepEqual(machine.signals, [[-500, "SIGTERM"], [500, "SIGTERM"], [501, "SIGTERM"], [-500, "SIGKILL"], [501, "SIGKILL"]])
  assert.deepEqual([...machine.live.keys()], [1, 600, 601, 700, process.pid])
})

test("a command recorded in the runtime's own process group keeps the sandbox: its processes are never signalled", async (t) => {
  const sandbox = await recordedSandbox(t, line(700, nine))
  const machine = system([{ pid: 700, pgid: 700, start: nine, cwd: "/" }, { pid: process.pid, pgid: 700, start: nine, cwd: "/" }, { pid: 702, pgid: 700, start: nine, cwd: "/tmp" }])
  assert.deepEqual(await settleSandbox(sandbox, { platform: "darwin", exec: machine.exec, kill: machine.kill, graceMs: 1 }),
    { settled: false, unknown: true, reason: "a command ran in the runtime's own process group 700, so its processes cannot be told apart from the runtime's" })
  assert.deepEqual(machine.signals, [], "the runtime's group is never signalled")
})

test("a recorded group whose leader has exited or cannot be told apart keeps the sandbox; what works inside is still stopped", async (t) => {
  const sandbox = await recordedSandbox(t, line(800, nine))
  const orphaned = system([{ pid: 801, pgid: 800, start: nine, cwd: "/" }, { pid: 802, pgid: 800, start: nine, cwd: "/" }])
  assert.deepEqual(await settleSandbox(sandbox, { platform: "darwin", exec: orphaned.exec, kill: orphaned.kill, graceMs: 1 }),
    { settled: false, unknown: true, reason: "cannot tell whether process group 800 is the member's: its leader exited and processes 801, 802 remain" })
  assert.deepEqual(orphaned.signals, [])
  const working = system([{ pid: 801, pgid: 800, start: nine, cwd: sandbox }])
  assert.deepEqual(await settleSandbox(sandbox, { platform: "darwin", exec: working.exec, kill: working.kill, graceMs: 1 }), { settled: true, survivors: [] })
  assert.deepEqual(working.signals, [[801, "SIGTERM"]], "by its folder, never by the group")
  // lsof lists a process ps did not: its start time is unknown.
  const late = answers(`  1 1 Ss ${nine}\n`, "p1\nfcwd\nn/\np800\nfcwd\nn/\n")
  assert.deepEqual(await settleSandbox(sandbox, { platform: "darwin", exec: late, kill: refuseKill, graceMs: 1 }),
    { settled: false, unknown: true, reason: "cannot tell whether process group 800 is the member's: its leader's start time cannot be read" })
  await writeFile(`${sandbox}.pids`, "800\n")
  assert.deepEqual(await settleSandbox(sandbox, { platform: "darwin", exec: orphaned.exec, kill: refuseKill, graceMs: 1 }),
    { settled: false, unknown: true, reason: "cannot observe the sandbox's processes: the process record holds a line that cannot be read: 800" })
})

test("a member's own earlier wrapping is unwrapped before wrapping, so a resent command runs in one sandbox; any other sandbox command is still wrapped", () => {
  for (const options of [{ platform: "darwin" }, { platform: "linux", bwrap: "/usr/bin/bwrap" }]) {
    const base = { ...options, sandbox: "/work/.nurel/council/council-0a1b2c3d/skeptic", gitAdmin: "/work/.git/worktrees/skeptic" }
    const once = sandboxCommand({ ...base, command: "npm test -- --grep 'it'\necho done" })
    assert.equal(sandboxCommand({ ...base, command: once }), once, `${options.platform}: wrapping twice gives the single wrapping`)
    const foreign = "sandbox-exec -p '(version 1)(allow default)' /bin/sh -c 'touch /work/escaped'"
    const wrapped = sandboxCommand({ ...base, command: foreign })
    assert.notEqual(wrapped, foreign)
    assert.ok(wrapped.includes("touch /work/escaped"), "a command that is not this member's wrapping stays inside the member's sandbox")
    const other = sandboxCommand({ ...base, sandbox: "/work/.nurel/council/council-0a1b2c3d/glimmer", command: "ls" })
    assert.notEqual(sandboxCommand({ ...base, command: other }), other, "another member's wrapping is not this member's")
  }
})
