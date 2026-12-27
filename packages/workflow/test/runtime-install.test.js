import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { chmod, mkdir, mkdtemp, open, readFile, readdir, readlink, rename, rm, stat, symlink, truncate, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"
import { DatabaseSync } from "node:sqlite"
import { RUNTIME, RUNTIME_FILES, runtimeDatabase, runtimeEnv, runtimeFolders, snapshotStore } from "../src/engine/index.js"
import { guardDatabase, moveRuntimeData, moveRuntimeDatabase, pinRuntime, privateBinary, rotateRuntimeLog, upgradeForLaunch, withRuntimeLaunch } from "../src/runtime.js"
import { removeLast } from "./fixtures/remove-last.js"

async function temporary(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-runtime-install-"))
  removeLast(t, directory)
  return directory
}

// A stand-in for npm: `install --prefix DIR SPEC...` records its arguments and lays out each
// package at its requested version, with a runtime binary printing `printed` (default: the
// version asked for). `fails` makes it stop halfway with npm's network error instead.
async function fakeNpm(directory, name, { printed, fails = false, sdkVersion } = {}) {
  const npm = path.join(directory, name)
  const calls = path.join(directory, `${name}.calls`)
  await writeFile(npm, `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path")
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n")
const prefix = args[args.indexOf("--prefix") + 1]
const specs = args.filter((arg) => /^@?[^@]+@\\d/.test(arg)).map((spec) => [spec.slice(0, spec.lastIndexOf("@")), spec.slice(spec.lastIndexOf("@") + 1)])
fs.mkdirSync(path.join(prefix, "node_modules", ".bin"), { recursive: true })
if (${fails}) { process.stderr.write("npm error code ENOTFOUND\\nnpm error network request to https://registry.npmjs.org/opencode-ai failed\\n"); process.exit(1) }
for (const [name, version] of specs) {
  fs.mkdirSync(path.join(prefix, "node_modules", name), { recursive: true })
  fs.writeFileSync(path.join(prefix, "node_modules", name, "package.json"), JSON.stringify({ name, version: name === ${JSON.stringify(RUNTIME.sdkPackage)} ? (${JSON.stringify(sdkVersion ?? null)} ?? version) : version }))
}

const runtime = specs.find(([name]) => name === ${JSON.stringify(RUNTIME.package)})[1]
fs.writeFileSync(path.join(prefix, "node_modules", ".bin", ${JSON.stringify(RUNTIME.binary)}), "#!/bin/sh\\necho " + (${JSON.stringify(printed ?? null)} ?? runtime) + "\\n", { mode: 0o755 })
const manifest = JSON.parse(fs.readFileSync(path.join(prefix, "package.json"), "utf8"))
fs.writeFileSync(path.join(prefix, "package.json"), JSON.stringify({ ...manifest, dependencies: Object.fromEntries(specs) }))
`, { mode: 0o755 })
  return { npm, calls: async () => (await readFile(calls, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line)) }
}

async function stagingNpm(directory) {
  const npm = await fakeNpm(directory, "installed-npm")
  const ready = path.join(directory, "staging-ready")
  const released = path.join(directory, "staging-released")
  const wrapper = path.join(directory, "staging-npm")
  await writeFile(wrapper, `#!${process.execPath}
const fs=require("node:fs"), cp=require("node:child_process");
fs.writeFileSync(${JSON.stringify(ready)}, "ready");
const until=Date.now()+15000, cell=new Int32Array(new SharedArrayBuffer(4));
while(!fs.existsSync(${JSON.stringify(released)})) { if(Date.now()>until)process.exit(2); Atomics.wait(cell,0,0,10); }
cp.execFileSync(${JSON.stringify(npm.npm)},process.argv.slice(2),{stdio:"inherit"});
`, { mode: 0o755 })
  return { npm: wrapper, calls: npm.calls, release: () => writeFile(released, "continue"), ready: async () => {
    const until = Date.now() + 10000
    while (!existsSync(ready)) {
      assert.ok(Date.now() < until, "npm did not reach the staging barrier")
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  } }
}

// A private runtime as an earlier release's setup left it: runtime `version`, and a file of its own.
async function oldInstall(folder, version = "1.19.3") {
  await mkdir(path.dirname(privateBinary(folder)), { recursive: true })
  await writeFile(privateBinary(folder), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 })
  await writeFile(path.join(folder, "package.json"), JSON.stringify({ name: "nurelcode-runtime", private: true, dependencies: { [RUNTIME.package]: `^${version}` } }))
}

const printed = async (folder) => (await promisify(execFile)(privateBinary(folder), ["--version"])).stdout.trim()
// What the runtime folder's parent holds besides the runtime and its lock: no staged or retired install.
const leftovers = async (folder) => (await readdir(path.dirname(folder))).filter((name) => name.startsWith(`${path.basename(folder)}.`) && !name.startsWith(`${path.basename(folder)}.lock`))

test("a launcher whose real command line names its managed runtime never counts itself, while another process still does", async (t) => {
  for (const kind of ["self", "peer", "alias"]) await t.test(kind === "self" ? "only the invoking launcher" : kind === "alias" ? "a genuine peer on an intermediate alias" : "a genuine peer holds the shared data until it exits", async (t) => {
    const directory = await temporary(t)
    const folder = path.join(directory, "runtime")
    const npm = await fakeNpm(directory, "npm")
    await pinRuntime({ folder, npm: npm.npm })
    const home = path.join(directory, "home")
    await sharedRuntime(home)
    const middle = path.join(directory, "runtime-middle")
    const alias = path.join(directory, "runtime-launch")
    if (kind === "alias") {
      await symlink(folder, middle, "dir")
      await symlink(middle, alias, "dir")
    }
    const selected = kind === "alias" ? alias : folder
    const result = await promisify(execFile)(process.execPath, [fileURLToPath(new URL("./fixtures/runtime-launch-self.mjs", import.meta.url)), "--runtime", privateBinary(selected)], {
      cwd: home, env: { ...process.env, NUREL_LAUNCH_SELF_FOLDER: selected, NUREL_LAUNCH_SELF_HOME: home, NUREL_LAUNCH_SELF_PEER: kind === "self" ? "no" : "yes", NUREL_LAUNCH_SELF_PEER_ROOT: kind === "alias" ? middle : folder }, timeout: 20000,
    })
    assert.deepEqual(JSON.parse(result.stdout), { migrated: true, genuinePeerHeldMigration: kind !== "self" })
  })
})

for (const mode of ["failed upgrade", "busy installation", "external selection"]) test(`a retired runtime cannot copy the database or enter the launch callback after ${mode}`, async (t) => {
  const directory = await temporary(t)
  const folder = path.join(directory, "runtime")
  await oldInstall(folder, "1.4.3")
  const offline = await fakeNpm(directory, "offline", { fails: true })
  const data = { HOME: path.join(directory, "home") }
  const database = runtimeDatabase(data)
  await mkdir(path.dirname(database.shared), { recursive: true })
  await writeFile(database.shared, "owned pre-upgrade session database")
  const launches = []
  const session = mode === "busy installation" ? spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"],
    { argv0: path.join(folder, "bin", "nurelcode"), stdio: "ignore" }) : undefined
  if (session) await once(session, "spawn")
  try {
    await assert.rejects(withRuntimeLaunch(privateBinary(folder), path.join(directory, "version.json"), () => launches.push("launched"),
      { folder: mode === "external selection" ? path.join(directory, "managed") : folder, npm: offline.npm, data }), /Runtime 1\.4\.3 has no compatible NurelCode backend profile/)
    assert.deepEqual(launches, [])
    assert.equal(existsSync(database.own), false, "an unsupported backend cannot copy a user's database")
    assert.equal(await readFile(database.shared, "utf8"), "owned pre-upgrade session database")
    assert.equal(await printed(folder), "1.4.3", "the refusal preserves the installed files")
    if (mode !== "failed upgrade") assert.deepEqual(await offline.calls(), [], "a live or external runtime is never changed")
    if (session) assert.equal(session.exitCode, null, "the existing session stays alive")
  } finally {
    if (session) {
      const exited = once(session, "exit")
      session.kill("SIGTERM")
      await exited
    }
  }
})

test("setup installs the pinned runtime with its plugin API and SDK at the same version, and a runtime at the pin is left alone", async (t) => {
  const directory = await temporary(t)
  const folder = path.join(directory, "checkout", ".nurel", "runtime")
  const npm = await fakeNpm(directory, "npm")
  const lines = []
  await pinRuntime({ folder, npm: npm.npm, log: (line) => lines.push(line) })
  assert.equal(await printed(folder), RUNTIME.version)
  assert.deepEqual(lines, [`Installing the runtime (${RUNTIME.version}) privately…`])
  const [call] = await npm.calls()
  assert.deepEqual(JSON.parse(await readFile(path.join(folder, "package.json"), "utf8")).allowScripts, { [`${RUNTIME.package}@${RUNTIME.version}`]: true })
  assert.ok(call.includes("--save-exact"), "the install records the exact pin")
  assert.deepEqual(call.slice(-3), [RUNTIME.package, RUNTIME.pluginPackage, RUNTIME.sdkPackage].map((name) => `${name}@${RUNTIME.version}`))
  for (const name of [RUNTIME.pluginPackage, RUNTIME.sdkPackage])
    assert.equal(JSON.parse(await readFile(path.join(folder, "node_modules", name, "package.json"), "utf8")).version, RUNTIME.version, name)
  assert.deepEqual(await leftovers(folder), [])
  await pinRuntime({ folder, npm: npm.npm, log: (line) => lines.push(line) })
  assert.equal((await npm.calls()).length, 1, "nothing is installed again")
  assert.equal(lines.length, 1)
})

test("an older private runtime is upgraded in place, and an upgrade that fails leaves it installed and running", async (t) => {
  const directory = await temporary(t)
  const folder = path.join(directory, "runtime")
  await oldInstall(folder)
  const offline = await fakeNpm(directory, "offline", { fails: true })
  // npm's output, which names the runtime's packages, is kept in a file; the reason is NurelCode's.
  const offlineFailure = await pinRuntime({ folder, npm: offline.npm }).then(() => undefined, (error) => error)
  assert.equal(offlineFailure.message, `npm install failed: npm could not reach its registry (ENOTFOUND); npm's output is in ${folder}-install.log`)
  assert.match(await readFile(`${folder}-install.log`, "utf8"), /npm error network request to https:\/\/registry\.npmjs\.org\/.* failed/)
  assert.equal(await printed(folder), "1.19.3")
  assert.deepEqual(await leftovers(folder), [], "the half-finished install is removed")
  const wrong = await fakeNpm(directory, "wrong", { printed: "1.19.2" })
  await assert.rejects(pinRuntime({ folder, npm: wrong.npm }), new RegExp(`npm installed runtime 1\\.19\\.2, not ${RUNTIME.version.replaceAll(".", "\\.")}`))
  assert.equal(await printed(folder), "1.19.3")
  assert.deepEqual(await leftovers(folder), [])
  await assert.rejects(pinRuntime({ folder, npm: path.join(directory, "missing-npm") }), /^Error: npm install failed: npm could not be started \(ENOENT\); npm's output is in /)
  assert.equal(await printed(folder), "1.19.3")
  const npm = await fakeNpm(directory, "npm")
  const lines = []
  await pinRuntime({ folder, npm: npm.npm, log: (line) => lines.push(line) })
  assert.equal(await printed(folder), RUNTIME.version)
  assert.deepEqual(lines, [`Upgrading the private runtime from 1.19.3 to ${RUNTIME.version}…`])
  assert.equal(existsSync(`${folder}-install.log`), false, "an install that worked leaves no failure's output behind")
  assert.equal(JSON.parse(await readFile(path.join(folder, "package.json"), "utf8")).dependencies[RUNTIME.package], RUNTIME.version)
  assert.deepEqual(await leftovers(folder), [], "with nothing running from it, the old install is removed")
})

test("setup leaves the private runtime as it is while a session runs from it, and upgrades it once none does", async (t) => {
  const directory = await temporary(t)
  const folder = path.join(directory, "runtime")
  await oldInstall(folder)
  // A session's process as ps lists it: the private runtime's path, whichever install it started from.
  const session = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { argv0: path.join(folder, "bin", "nurelcode"), stdio: "ignore" })
  t.after(() => session.kill("SIGKILL"))
  await once(session, "spawn")
  const npm = await fakeNpm(directory, "npm")
  const lines = []
  assert.deepEqual(await pinRuntime({ folder, npm: npm.npm, log: (line) => lines.push(line) }), { deferred: true })
  assert.equal(await printed(folder), "1.19.3", "the runtime a session runs is not swapped under it")
  assert.deepEqual(lines, [`NurelCode sessions still run on runtime 1.19.3 here, so it stays until they end; the first launch after that (or setup then) upgrades it to ${RUNTIME.version}.`])
  assert.deepEqual([await leftovers(folder), (await npm.calls()).length], [[], 0], "nothing is installed meanwhile")
  session.kill("SIGKILL")
  await once(session, "exit")
  await pinRuntime({ folder, npm: npm.npm })
  assert.equal(await printed(folder), RUNTIME.version)
  assert.deepEqual(await leftovers(folder), [])
  assert.equal((await npm.calls()).length, 1)
})

test("a launch upgrades the private runtime first, runs the installed one and says why when it cannot, and leaves any other runtime alone", async (t) => {
  const directory = await temporary(t)
  const folder = path.join(directory, "runtime")
  const cache = path.join(directory, "runtime-version.json")
  await oldInstall(folder)
  const offline = await fakeNpm(directory, "offline", { fails: true })
  const lines = []
  const failed = await upgradeForLaunch(privateBinary(folder), cache, { folder, npm: offline.npm, log: (line) => lines.push(line) })
  assert.match(failed, new RegExp(`^The runtime upgrade to ${RUNTIME.version.replaceAll(".", "\\.")} failed \\(npm install failed: npm could not reach its registry \\(ENOTFOUND\\); npm's output is in \\S+-install\\.log\\); this launch runs 1\\.19\\.3, which NurelCode still supports, and the next one tries again\\.$`))
  assert.ok(!failed.includes("\n"), "one line")
  assert.deepEqual(lines, [`Upgrading the private runtime from 1.19.3 to ${RUNTIME.version}…`])
  assert.equal(await printed(folder), "1.19.3")
  // While a session runs on the installed runtime, a launch runs it too: the pinned runtime would
  // migrate the storage that session uses.
  const npm = await fakeNpm(directory, "npm")
  const session = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { argv0: path.join(folder, "bin", "nurelcode"), stdio: "ignore" })
  t.after(() => session.kill("SIGKILL"))
  await once(session, "spawn")
  assert.equal(await upgradeForLaunch(privateBinary(folder), cache, { folder, npm: npm.npm }),
    `NurelCode sessions still run on runtime 1.19.3 here, so this launch runs it too; the first launch after they end upgrades it to the pinned ${RUNTIME.version} (./setup.sh upgrades it now).`)
  assert.deepEqual(await npm.calls(), [])
  session.kill("SIGKILL")
  await once(session, "exit")
  assert.equal(await upgradeForLaunch(privateBinary(folder), cache, { folder, npm: npm.npm }), undefined)
  assert.equal(await printed(folder), RUNTIME.version)
  assert.equal(await upgradeForLaunch(privateBinary(folder), cache, { folder, npm: npm.npm }), undefined)
  assert.equal((await npm.calls()).length, 1, "a launch on the pinned runtime installs nothing")
  // A runtime named elsewhere (--runtime, the launcher's NURELCODE_RUNTIME) runs as it is.
  const elsewhere = path.join(directory, "elsewhere")
  await oldInstall(elsewhere)
  assert.equal(await upgradeForLaunch(privateBinary(elsewhere), cache, { folder, npm: npm.npm }), undefined)
  assert.equal(await printed(elsewhere), "1.19.3")
  assert.equal((await npm.calls()).length, 1)
  // A private runtime that is gone is installed again.
  await rm(folder, { recursive: true })
  assert.equal(await upgradeForLaunch(privateBinary(folder), cache, { folder, npm: npm.npm }), undefined)
  assert.equal(await printed(folder), RUNTIME.version)
  assert.ok(!existsSync(`${folder}.next`))
})

// A process that has `file` open, as a runtime has its session database, until it is killed.
async function holding(t, file) {
  const holder = spawn(process.execPath, ["-e", `require("node:fs").openSync(${JSON.stringify(file)}, "r"); process.stdout.write("open"); setInterval(() => {}, 60000)`], { stdio: ["ignore", "pipe", "ignore"] })
  t.after(() => holder.kill("SIGKILL"))
  await once(holder.stdout, "data")
  return { pid: holder.pid, close: () => { holder.kill("SIGKILL"); return once(holder, "exit") } }
}

const keptShared = (pid) => `The runtime's shared session database is open in process ${pid}, so this launch keeps NurelCode's sessions there; the first launch after it closes copies them to NurelCode's own database and leaves the shared one as it is.`

test("NurelCode's sessions are copied to a database of their own once, with its log, and stay in the shared one while a runtime has it open", async (t) => {
  const directory = await temporary(t)
  const env = { HOME: path.join(directory, "home") }
  const { shared, own } = runtimeDatabase(env)
  await mkdir(path.dirname(shared), { recursive: true })
  await writeFile(shared, "database")
  await writeFile(`${shared}-wal`, "log")
  // What a copy that stopped part way left: an index of no database this copy makes, which would be read with it.
  await mkdir(path.dirname(own), { recursive: true })
  await writeFile(`${own}-shm`, "stale index")
  const runtime = await holding(t, shared)
  assert.equal(await moveRuntimeDatabase(env), keptShared(runtime.pid))
  assert.equal(existsSync(own), false, "nothing is copied while a runtime has it open")
  assert.equal(runtimeDatabase(env).active, shared, "this launch keeps the shared database")
  await runtime.close()
  const lines = []
  assert.equal(await moveRuntimeDatabase(env, (line) => lines.push(line)), undefined)
  assert.deepEqual(lines, ["Copying NurelCode's sessions to a database of their own (once; the runtime's shared one stays as it is)…"])
  assert.deepEqual((await readdir(path.dirname(own))).sort(), ["opencode.db", "opencode.db-wal"], "the copy and its log, nothing left over")
  assert.deepEqual([await readFile(own, "utf8"), await readFile(`${own}-wal`, "utf8")], ["database", "log"])
  assert.deepEqual([await readFile(shared, "utf8"), await readFile(`${shared}-wal`, "utf8")], ["database", "log"], "the shared one stays as it was")
  assert.equal(runtimeDatabase(env).active, own)
  // Copied once: what another runtime writes to the shared database later is its own.
  await writeFile(shared, "another runtime's sessions")
  assert.equal(await moveRuntimeDatabase(env), undefined)
  assert.equal(await readFile(own, "utf8"), "database")
  // A new install has no shared database to bring along.
  const fresh = { HOME: path.join(directory, "fresh") }
  assert.equal(await moveRuntimeDatabase(fresh), undefined)
  assert.equal(existsSync(runtimeDatabase(fresh).own), false, "the runtime makes its database itself")
})


// A session database as the runtime leaves it, having applied the schema `migrations`.
function migrated(file, migrations) {
  const database = new DatabaseSync(file)
  database.exec(`PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS migration (id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS session (id text PRIMARY KEY)`)
  for (const name of migrations) database.prepare("INSERT OR IGNORE INTO migration VALUES (?, 0)").run(name)
  database.close()
}

// A runtime as npm installs it: its Node.js launcher, and its platform's binary, which embeds the schema
// `migrations` it applies as the runtime's own build does.
async function shippedRuntime(directory, name, migrations) {
  const modules = path.join(directory, name, "node_modules")
  const launcher = path.join(modules, "opencode-ai", "bin", "opencode")
  const binary = path.join(modules, `opencode-${process.platform}-${process.arch}`, "bin", "opencode")
  await Promise.all([launcher, binary].map((file) => mkdir(path.dirname(file), { recursive: true })))
  await writeFile(launcher, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  await writeFile(binary, Buffer.concat([Buffer.alloc(2 * 1048576), Buffer.from(migrations.map((id) => `var m={id:"${id}",up(e){return e}};`).join(""))]), { mode: 0o755 })
  return launcher
}

const SCHEMA = ["20260127222353_familiar_lady_ursula", "20260622202450_simplify_session_input"]

test("a runtime of another version opens the database as the schema allows: the same schema runs without a copy, a new one is snapshotted first, an older one is refused unless allowed", async (t) => {
  const directory = await temporary(t)
  const env = { HOME: path.join(directory, "home") }
  const { own } = runtimeDatabase(env)
  const record = path.join(path.dirname(own), "database-runtime.json")
  await mkdir(path.dirname(own), { recursive: true })
  migrated(own, SCHEMA)
  const patch = await shippedRuntime(directory, "patch", SCHEMA)
  const lines = []
  const log = (line) => lines.push(line)
  // A database opened before versions were recorded is taken to be the running version's.
  assert.equal(await guardDatabase(env, { version: "1.19.4", executable: patch }), undefined)
  assert.equal(JSON.parse(await readFile(record, "utf8")).version, "1.19.4")
  // A patch of the same schema, up or down (a checkout on 1.19.6 and one on 1.19.4 share the home): no copy, no refusal.
  assert.equal(await guardDatabase(env, { version: "1.19.6", executable: patch }, log), undefined)
  assert.equal(await guardDatabase(env, { version: "1.19.4", executable: patch }, log), undefined)
  assert.deepEqual(lines, ["Runtime 1.19.4 is older than runtime 1.19.6, which opened the session database last; both use the same schema, so it runs."])
  assert.equal(JSON.parse(await readFile(record, "utf8")).version, "1.19.4")
  assert.equal(existsSync(`${own}.snapshot`), false, "no copy of a database whose schema does not change")
  // A runtime that changes the schema: snapshotted first, which needs the database closed.
  const next = await shippedRuntime(directory, "next", [...SCHEMA, "20270101000000_next"])
  const runtime = await holding(t, own)
  await assert.rejects(guardDatabase(env, { version: "1.20.0", executable: next }), new RegExp(`it changes the session database's schema, which runtime 1\\.19\\.4 opened last.*process ${runtime.pid} has it open`))
  await runtime.close()
  // What an interrupted snapshot left is never one, and goes.
  await writeFile(`${own}.snapshot.partial`, "half a copy")
  lines.length = 0
  assert.equal(await guardDatabase(env, { version: "1.20.0", executable: next }, log), `${own}.snapshot`)
  assert.match(lines.join(), /^Keeping a snapshot of the session database \(\d+ MiB\) before runtime 1\.20\.0 changes its schema \(runtime 1\.19\.4 opened it last\)/)
  assert.deepEqual((await readdir(path.dirname(own))).filter((name) => name.includes("snapshot")), ["opencode.db.snapshot"])
  const snapshot = new DatabaseSync(`${own}.snapshot`, { readOnly: true })
  assert.deepEqual(snapshot.prepare("SELECT id FROM migration ORDER BY id").all().map((row) => row.id), SCHEMA, "the whole database, its log folded in")
  snapshot.close()
  // The runtime migrates it as it opens it.
  migrated(own, ["20270101000000_next"])
  // The older schema's runtime does not know that change: refused, saying how to go on and how to go back.
  const refusal = (error) => {
    assert.match(error.message, /^NurelCode did not start runtime 1\.19\.4: the session database .* has 1 schema change runtime 1\.19\.4 does not know \(20270101000000_next\), from runtime 1\.20\.0, which opened it last/)
    assert.match(error.message, /launch with --allow-older-runtime \(or NURELCODE_ALLOW_OLDER_RUNTIME=1\)/)
    return true
  }
  await assert.rejects(guardDatabase(env, { version: "1.19.4", executable: patch }), (error) => refusal(error)
    && error.message.includes(`quit every NurelCode session, remove ${own}-wal and ${own}-shm, and copy ${own}.snapshot over ${own}.`))
  // A snapshot no longer there is not named.
  await rename(`${own}.snapshot`, `${own}.moved`)
  await assert.rejects(guardDatabase(env, { version: "1.19.4", executable: patch }), (error) => refusal(error) && !error.message.includes(".snapshot"))
  await rename(`${own}.moved`, `${own}.snapshot`)
  // Allowed explicitly, it runs, saying the risk.
  lines.length = 0
  assert.equal(await guardDatabase({ ...env, NURELCODE_ALLOW_OLDER_RUNTIME: "1" }, { version: "1.19.4", executable: patch }, log), undefined)
  assert.match(lines.join(), /^Runtime 1\.19\.4 runs on a session database it may not fully understand .* as --allow-older-runtime asked/)
  // The next schema change replaces the one snapshot kept.
  assert.equal(await guardDatabase(env, { version: "1.21.0", executable: await shippedRuntime(directory, "later", [...SCHEMA, "20270101000000_next", "20270202000000_later"]) }), `${own}.snapshot`)
  assert.deepEqual((await readdir(path.dirname(own))).filter((name) => name.includes("snapshot")), ["opencode.db.snapshot"])
  // A launch never starts an older runtime whose schema it cannot read on it.
  const folder = path.join(directory, "runtime")
  const npm = await fakeNpm(directory, "npm")
  await pinRuntime({ folder, npm: npm.npm })
  const started = []
  await assert.rejects(withRuntimeLaunch(privateBinary(folder), path.join(directory, "runtime-version.json"), async (notice, selected, database, folders, admit) => {
    await admit()
    started.push(true)
  }, { folder, npm: npm.npm, data: env }),
    new RegExp(`did not start runtime ${RUNTIME.version.replaceAll(".", "\\.")}: .*last opened by runtime 1\\.21\\.0, which is newer, and NurelCode cannot read which schema changes`))
  assert.deepEqual(started, [])
})

test("a snapshot copied where the disk cannot clone checks the room first and says what it needs, and leaves no partial copy", async (t) => {
  const directory = await temporary(t)
  const file = path.join(directory, "opencode.db")
  migrated(file, SCHEMA)
  const lines = []
  await assert.rejects(snapshotStore(file, `${file}.snapshot`, { clone: false, reserve: 1e18 }), /^Error: it needs [\d.]+ (?:GB|MB) free beside the database and [\d.]+ (?:GB|MB) is$/)
  assert.deepEqual((await readdir(directory)).filter((name) => name.includes("snapshot")), [])
  await snapshotStore(file, `${file}.snapshot`, { clone: false, log: (line) => lines.push(line) })
  assert.match(lines.join(), /^Copying \d+ MB…/)
  const snapshot = new DatabaseSync(`${file}.snapshot`, { readOnly: true })
  assert.equal(snapshot.prepare("SELECT COUNT(*) AS n FROM migration").get().n, SCHEMA.length)
  snapshot.close()
})

// Another process (a prune or a launch from another checkout) holding the database lock of the home
// `env` names for `ms`, or, without, taking it: its lines say when it held it and let it go.
function databaseLocker(t, env, ms) {
  const script = `const { withDatabaseLock } = await import(${JSON.stringify(new URL("../src/runtime.js", import.meta.url).href)})
await withDatabaseLock(${JSON.stringify(env)}, async () => { console.log("held " + Date.now()); await new Promise((resolve) => setTimeout(resolve, ${ms})) }, { operation: "test" })
console.log("released " + Date.now())`
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] })
  t.after(() => child.kill("SIGKILL"))
  const lines = []
  child.stdout.setEncoding("utf8").on("data", (text) => lines.push(...text.split("\n").filter(Boolean)))
  const at = async (word) => {
    while (!lines.some((line) => line.startsWith(word))) await new Promise((resolve) => setTimeout(resolve, 20))
    return Number(lines.find((line) => line.startsWith(word)).split(" ")[1])
  }
  return { at }
}

test("a launch from any checkout or runtime waits while another process holds the home's database lock, and holds it itself until its runtime has the database open", { timeout: 120000 }, async (t) => {
  const directory = await temporary(t)
  const env = { HOME: path.join(directory, "home") }
  const { own } = runtimeDatabase(env)
  await mkdir(path.dirname(own), { recursive: true })
  await writeFile(own, "sessions")
  // A runtime named with --runtime, from no checkout's install: it takes no install lock.
  const elsewhere = path.join(directory, "elsewhere")
  await oldInstall(elsewhere, RUNTIME.version)
  const prune = databaseLocker(t, env, 1500)
  const released = prune.at("released")
  await prune.at("held")
  const opened = path.join(directory, "opened")
  const later = { locker: undefined }
  const admittedAt = await withRuntimeLaunch(privateBinary(elsewhere), path.join(directory, "version.json"), async (notice, selected, database, folders, admit) => {
    const admitted = await admit()
    const at = Date.now()
    // The runtime opens its database a moment after it starts.
    const child = spawn(process.execPath, ["-e", `setTimeout(() => { require("node:fs").openSync(${JSON.stringify(own)}, "r"); require("node:fs").writeFileSync(${JSON.stringify(opened)}, String(Date.now())); setInterval(() => {}, 60000) }, 1500)`], { stdio: "ignore" })
    t.after(() => child.kill("SIGKILL"))
    await once(child, "spawn")
    // A prune asked for now waits for the runtime to have the database open.
    later.locker = databaseLocker(t, env, 0)
    admitted(child)
    return at
  }, { folder: path.join(directory, "runtime"), data: env })
  assert.ok(admittedAt >= await released, "admitted only once the other process let the lock go")
  assert.ok(await later.locker.at("held") >= Number(await readFile(opened, "utf8")), "the lock is held until the runtime has the database open")
})

// A home whose runtime folders hold what a stock runtime and earlier NurelCode versions left.
async function sharedRuntime(home) {
  const folders = runtimeFolders({ HOME: home })
  const files = {
    [path.join(folders.data.shared, "snapshot", "project", "HEAD")]: "ref", [path.join(folders.data.shared, "storage", "session_diff", "ses.json")]: "[]",
    [path.join(folders.data.shared, "tool-output", "tool_1")]: "output", [path.join(folders.data.shared, "worktree", "project", "feature", ".git")]: "gitdir",
    [path.join(folders.data.shared, RUNTIME_FILES.log)]: "old log", [path.join(folders.data.shared, "opencode.db")]: "stale sessions",
    [path.join(folders.data.shared, "auth.json")]: "logins", [path.join(folders.cache.shared, "bin", "rg")]: "rg",
    [path.join(folders.cache.shared, "packages", "plugin", "package.json")]: "{}", [path.join(folders.cache.shared, "models.json")]: "{}",
  }
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, text, { mode: 0o644 })
  }
  return folders
}

test("the runtime's data and cache move to NurelCode's own folders once, its logins copied, and stay shared while a runtime has them in use", async (t) => {
  const directory = await temporary(t)
  const env = { HOME: path.join(directory, "home") }
  const folders = await sharedRuntime(env.HOME)
  const shared = (...names) => path.join(folders.data.shared, ...names)
  const own = (...names) => path.join(folders.data.own, ...names)
  // A runtime appending to the shared log: nothing moves, and this launch's runtime keeps the shared folders.
  const appending = await open(shared(RUNTIME_FILES.log), "a")
  assert.equal(await moveRuntimeData(env), undefined, "nothing to say: the shared folders serve as they did")
  await appending.close()
  assert.equal(existsSync(folders.data.own), false)
  assert.equal(await readFile(shared("snapshot", "project", "HEAD"), "utf8"), "ref")
  const kept = runtimeEnv(env, { cwd: "/project", ownFolders: true })
  assert.deepEqual([kept.XDG_DATA_HOME, kept.XDG_CACHE_HOME], [undefined, undefined], "never an empty data folder: undo and logins stay reachable")
  assert.equal(kept.XDG_STATE_HOME, path.dirname(folders.state.own))

  const lines = []
  assert.equal(await moveRuntimeData(env, (line) => lines.push(line)), undefined)
  assert.deepEqual(lines, ["Moving the runtime's data to NurelCode's own folder (once; its logins are copied and stay as they are)…"])
  assert.deepEqual((await readdir(folders.data.own)).sort(), ["auth.json", "snapshot", "storage", "tool-output"])
  assert.deepEqual([await readFile(own("snapshot", "project", "HEAD"), "utf8"), await readFile(own("storage", "session_diff", "ses.json"), "utf8"), await readFile(own("tool-output", "tool_1"), "utf8")], ["ref", "[]", "output"])
  assert.deepEqual((await readdir(folders.cache.own)).sort(), ["bin", "packages"])
  assert.deepEqual((await readdir(folders.data.shared)).sort(), ["auth.json", "log", "opencode.db", "worktree"], "the log, the stale database and git's worktrees stay")
  assert.deepEqual(await readdir(folders.cache.shared), ["models.json"])
  assert.ok((await readFile(own("auth.json"))).equals(await readFile(shared("auth.json"))), "logins copied byte for byte, a stock runtime keeps its own")
  assert.equal((await stat(own("auth.json"))).mode & 0o777, 0o600)
  assert.equal(existsSync(`${folders.data.own}.moving`), false)
  const moved = runtimeEnv(env, { cwd: "/project", ownFolders: true })
  assert.deepEqual([moved.XDG_DATA_HOME, moved.XDG_CACHE_HOME], [path.dirname(folders.data.own), path.dirname(folders.cache.own)])
  assert.equal(moved.OPENCODE_DB, runtimeDatabase(env).active, "the sessions stay where they were")

  // Once: what a stock runtime writes to the shared folder later is its own.
  await mkdir(shared("tool-output"))
  await writeFile(shared("tool-output", "tool_2"), "stock")
  assert.equal(await moveRuntimeData(env), undefined)
  assert.deepEqual(await readdir(own("tool-output")), ["tool_1"])
  assert.deepEqual(await readdir(shared("tool-output")), ["tool_2"])
})

test("the adapter's storage plan preserves every required data and cache entry and both login files", async (t) => {
  const directory = await temporary(t)
  const env = { HOME: path.join(directory, "home") }
  const folders = runtimeFolders(env)
  // Required on-disk entries are explicit here so omitting one from the backend description fails.
  for (const [root, names] of [[folders.data.shared, ["snapshot", "storage", "tool-output", "repos", "plans"]], [folders.cache.shared, ["bin", "packages"]]])
    for (const name of names) {
      await mkdir(path.join(root, name), { recursive: true })
      await writeFile(path.join(root, name, "owned-fixture"), name)
    }
  for (const name of ["auth.json", "mcp-auth.json"]) await writeFile(path.join(folders.data.shared, name), name)
  await moveRuntimeData(env)
  for (const [shared, own, names] of [[folders.data.shared, folders.data.own, ["snapshot", "storage", "tool-output", "repos", "plans"]], [folders.cache.shared, folders.cache.own, ["bin", "packages"]]])
    for (const name of names) {
      assert.equal(await readFile(path.join(own, name, "owned-fixture"), "utf8"), name)
      assert.equal(existsSync(path.join(shared, name)), false)
    }
  for (const name of ["auth.json", "mcp-auth.json"]) {
    assert.equal(await readFile(path.join(folders.data.shared, name), "utf8"), name)
    assert.equal(await readFile(path.join(folders.data.own, name), "utf8"), name)
    assert.equal((await stat(path.join(folders.data.own, name))).mode & 0o777, 0o600)
  }
})

test("a data move that fails part way puts everything back and the launch keeps the shared folders", async (t) => {
  const directory = await temporary(t)
  const env = { HOME: path.join(directory, "home") }
  const folders = await sharedRuntime(env.HOME)
  // The data folders are renamed first; the cache's then cannot be, into a folder this user cannot write.
  await mkdir(folders.cache.own, { recursive: true })
  await chmod(folders.cache.own, 0o500)
  await assert.rejects(moveRuntimeData(env), { code: "EACCES" })
  await chmod(folders.cache.own, 0o700)
  assert.deepEqual((await readdir(folders.data.shared)).sort(), ["auth.json", "log", "opencode.db", "snapshot", "storage", "tool-output", "worktree"])
  assert.deepEqual((await readdir(folders.cache.shared)).sort(), ["bin", "models.json", "packages"])
  assert.equal(await readFile(path.join(folders.data.shared, "snapshot", "project", "HEAD"), "utf8"), "ref")
  assert.deepEqual([existsSync(folders.data.own), existsSync(`${folders.data.own}.moving`)], [false, false])
  assert.equal(runtimeFolders(env).data.active, folders.data.shared)
})

// What a launch that stopped part way through a data move left (placeData's first renames): the
// shared snapshots in staging, the shared tools in NurelCode's own cache folder.
async function interruptedMove(home) {
  const folders = await sharedRuntime(home)
  await mkdir(`${folders.data.own}.moving`, { recursive: true })
  await mkdir(folders.cache.own, { recursive: true })
  await rename(path.join(folders.data.shared, "snapshot"), path.join(`${folders.data.own}.moving`, "snapshot"))
  await rename(path.join(folders.cache.shared, "bin"), path.join(folders.cache.own, "bin"))
  return folders
}

test("the next launch finishes a data move that stopped part way, with what it had staged", async (t) => {
  const directory = await temporary(t)
  const env = { HOME: path.join(directory, "home") }
  const folders = await interruptedMove(env.HOME)
  assert.equal(await moveRuntimeData(env), undefined)
  assert.equal(await readFile(path.join(folders.data.own, "snapshot", "project", "HEAD"), "utf8"), "ref")
  assert.deepEqual((await readdir(folders.data.own)).sort(), ["auth.json", "snapshot", "storage", "tool-output"])
  assert.deepEqual((await readdir(folders.cache.own)).sort(), ["bin", "packages"])
  assert.equal(existsSync(`${folders.data.own}.moving`), false)
  assert.equal(runtimeFolders(env).data.active, folders.data.own)
})

test("a retry that fails after a data move stopped part way puts back what the earlier one staged too", { skip: process.getuid?.() === 0 && "root reads an unreadable file" }, async (t) => {
  const directory = await temporary(t)
  const env = { HOME: path.join(directory, "home") }
  const folders = await interruptedMove(env.HOME)
  const auth = path.join(folders.data.shared, "auth.json")
  await chmod(auth, 0)
  await assert.rejects(moveRuntimeData(env), { code: "EACCES" })
  assert.deepEqual((await readdir(folders.data.shared)).sort(), ["auth.json", "log", "opencode.db", "snapshot", "storage", "tool-output", "worktree"])
  assert.deepEqual((await readdir(folders.cache.shared)).sort(), ["bin", "models.json", "packages"])
  assert.deepEqual([existsSync(folders.data.own), existsSync(`${folders.data.own}.moving`), existsSync(path.join(folders.cache.own, "bin"))], [false, false, false])
  const kept = runtimeEnv(env, { cwd: "/project", ownFolders: true })
  assert.equal(kept.XDG_DATA_HOME, undefined, "the runtime starts on the shared folder")
  assert.equal(await readFile(path.join(runtimeFolders(env).data.active, "snapshot", "project", "HEAD"), "utf8"), "ref", "with its undo")
})

test("a launch never starts the runtime on a shared data folder whose staged snapshots cannot go back, and says how to finish", { skip: process.getuid?.() === 0 && "root reads an unreadable file" }, async (t) => {
  const directory = await temporary(t)
  const folder = path.join(directory, "runtime")
  const npm = await fakeNpm(directory, "npm")
  await pinRuntime({ folder, npm: npm.npm })
  const env = { HOME: path.join(directory, "home") }
  const folders = await interruptedMove(env.HOME)
  const staging = `${folders.data.own}.moving`
  const launched = () => withRuntimeLaunch(privateBinary(folder), path.join(directory, "version.json"), async (...args) => args, { folder, npm: npm.npm, data: env })
  // A stock runtime made a snapshot folder again since: the staged one has no name to go back to.
  await mkdir(path.join(folders.data.shared, "snapshot", "later"), { recursive: true })
  const auth = path.join(folders.data.shared, "auth.json")
  await chmod(auth, 0)
  await assert.rejects(launched(), (error) => {
    assert.match(error.message, /EACCES/)
    assert.ok(error.message.includes(`mv ${path.join(staging, "snapshot")} ${path.join(folders.data.shared, "snapshot")}`), error.message)
    assert.ok(error.message.includes(`${path.join(folders.data.shared, "snapshot")}, which a runtime made again since`), error.message)
    return true
  })
  assert.equal(await readFile(path.join(staging, "snapshot", "project", "HEAD"), "utf8"), "ref", "nothing is lost")
  // While a NurelCode session runs, nothing moves and the launch says to end it.
  const session = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { argv0: path.join(folder, "bin", "nurelcode"), stdio: "ignore" })
  t.after(() => session.kill())
  await once(session, "spawn")
  await assert.rejects(launched(), /End the NurelCode sessions still running/)
  session.kill()
  await once(session, "exit")
  // Once the move can go through, it does: the earlier snapshots with it, the later ones stay shared.
  await chmod(auth, 0o600)
  assert.deepEqual((await launched()).slice(2, 4), [undefined, undefined])
  assert.equal(await readFile(path.join(folders.data.own, "snapshot", "project", "HEAD"), "utf8"), "ref")
  assert.deepEqual(await readdir(path.join(folders.data.shared, "snapshot")), ["later"])
})

test("a launch never starts the runtime while the folder a data move staged in cannot be read, and names it", { skip: process.getuid?.() === 0 && "root reads an unreadable folder" }, async (t) => {
  const directory = await temporary(t)
  const folder = path.join(directory, "runtime")
  const npm = await fakeNpm(directory, "npm")
  await pinRuntime({ folder, npm: npm.npm })
  const env = { HOME: path.join(directory, "home") }
  const folders = await interruptedMove(env.HOME)
  const staging = `${folders.data.own}.moving`
  const launches = []
  const launched = () => withRuntimeLaunch(privateBinary(folder), path.join(directory, "version.json"), async (...args) => launches.push(args), { folder, npm: npm.npm, data: env })
  // Unreadable, it may hold the snapshots the shared folder lacks: nothing proves it empty.
  await chmod(staging, 0)
  try {
    await assert.rejects(launched(), (error) => {
      assert.ok(error.message.includes(`cannot read ${staging} (EACCES)`), error.message)
      assert.ok(error.message.includes(`chmod u+rwx ${staging}`), error.message)
      return true
    })
    assert.deepEqual(launches, [], "no runtime starts")
  } finally {
    await chmod(staging, 0o700)
  }
  await launched()
  assert.equal(launches.length, 1)
  assert.equal(await readFile(path.join(folders.data.own, "snapshot", "project", "HEAD"), "utf8"), "ref", "once readable, the next launch finishes the move with it")
})

test("a NurelCode session from another checkout on the same home keeps the runtime's data shared, quietly, until it ends", async (t) => {
  const directory = await temporary(t)
  const folder = path.join(directory, "checkout", "runtime")
  const npm = await fakeNpm(directory, "npm")
  await pinRuntime({ folder, npm: npm.npm })
  const env = { HOME: path.join(directory, "home") }
  const folders = await sharedRuntime(env.HOME)
  const { own } = runtimeDatabase(env)
  await mkdir(path.dirname(own), { recursive: true })
  await writeFile(own, "sessions")
  // A runtime installed elsewhere names no path of this checkout's, but has NurelCode's own session
  // database open, as every NurelCode runtime on this home does while it runs.
  const session = await holding(t, own)
  const launched = () => withRuntimeLaunch(privateBinary(folder), path.join(directory, "version.json"), async (...args) => args, { folder, npm: npm.npm, data: env })
  assert.deepEqual((await launched()).slice(2, 4), [undefined, undefined], "admitted on the shared folders with nothing to say")
  assert.equal(existsSync(folders.data.own), false, "the session keeps its snapshots where it started")
  assert.equal(await readFile(path.join(folders.data.shared, "snapshot", "project", "HEAD"), "utf8"), "ref")
  await session.close()
  await launched()
  assert.equal(await readFile(path.join(folders.data.own, "snapshot", "project", "HEAD"), "utf8"), "ref", "the first launch after it ends moves them")
})

test("a launch starts the log of NurelCode's runtime afresh past 64 MiB, keeping the last one, and leaves a shared log as it is", async (t) => {
  const directory = await temporary(t)
  const env = { HOME: path.join(directory, "home") }
  const log = path.join(runtimeFolders(env).data.own, RUNTIME_FILES.log)
  await mkdir(path.dirname(log), { recursive: true })
  await writeFile(log, "")
  await truncate(log, 64 * 1048576 + 1)
  await writeFile(`${log}.1`, "older")
  await rotateRuntimeLog(env)
  assert.equal(existsSync(log), false, "the runtime starts a new one")
  assert.equal((await stat(`${log}.1`)).size, 64 * 1048576 + 1, "the last one replaces the older")
  await writeFile(log, "small")
  await rotateRuntimeLog(env)
  assert.equal(await readFile(log, "utf8"), "small")
  // A runtime still on the shared data folder: its log is another runtime's too.
  const other = { HOME: path.join(directory, "other") }
  const shared = path.join((await sharedRuntime(other.HOME)).data.shared, RUNTIME_FILES.log)
  await truncate(shared, 64 * 1048576 + 1)
  await rotateRuntimeLog(other)
  assert.equal((await stat(shared)).size, 64 * 1048576 + 1)
})

test("a launch of the private runtime moves its sessions under the install lock and hands the launch its reason to keep the shared database", async (t) => {
  const directory = await temporary(t)
  const folder = path.join(directory, "runtime")
  const cache = path.join(directory, "runtime-version.json")
  const npm = await fakeNpm(directory, "npm")
  await pinRuntime({ folder, npm: npm.npm })
  const env = { HOME: path.join(directory, "home") }
  const { shared, own } = runtimeDatabase(env)
  await mkdir(path.dirname(shared), { recursive: true })
  await writeFile(shared, "database")
  const launched = (options) => withRuntimeLaunch(privateBinary(folder), cache, async (notice, selected, database, data) => ({ notice, selected, database, data }), { folder, npm: npm.npm, ...options })
  const runtime = await holding(t, shared)
  assert.deepEqual(await launched({ data: env }), { notice: undefined, selected: privateBinary(folder), database: keptShared(runtime.pid), data: undefined })
  await runtime.close()
  // While a NurelCode session runs on the private runtime, its data folder is not moved under it: its
  // log is not held open between writes, so the session itself is what tells.
  const home = { HOME: path.join(directory, "sessions") }
  const data = await sharedRuntime(home.HOME)
  const session = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { argv0: path.join(folder, "bin", "nurelcode"), stdio: "ignore" })
  t.after(() => session.kill())
  await once(session, "spawn")
  assert.equal((await launched({ data: home })).data, undefined)
  assert.equal(existsSync(data.data.own), false, "the session keeps its snapshots where it started")
  session.kill()
  await once(session, "exit")
  await launched({ data: home })
  assert.equal(existsSync(data.data.own), true, "the first launch with no session running moves them")
  assert.deepEqual(await launched({}), { notice: undefined, selected: privateBinary(folder), database: undefined, data: undefined })
  assert.equal(existsSync(own), false, "a launch not given its environment moves nothing")
  // A runtime named elsewhere (--runtime, NURELCODE_RUNTIME) runs as it is, on the database it finds.
  const elsewhere = path.join(directory, "elsewhere")
  await oldInstall(elsewhere, RUNTIME.version)
  assert.deepEqual(await withRuntimeLaunch(privateBinary(elsewhere), cache, async (...args) => args.slice(0, 4), { folder, npm: npm.npm, data: env }), [undefined, privateBinary(elsewhere), undefined, undefined])
  assert.equal(existsSync(own), false)
  assert.deepEqual(await launched({ data: env }), { notice: undefined, selected: privateBinary(folder), database: undefined, data: undefined })
  assert.equal(await readFile(own, "utf8"), "database")
  assert.equal(runtimeFolders(env).data.active, runtimeFolders(env).data.own, "with nothing else to bring along, the data folder is NurelCode's too")
})

test("a second launch waits for staging and selects the installed pin inside the launch transaction", async (t) => {
  const directory = await temporary(t)
  const folder = path.join(directory, "runtime")
  await oldInstall(folder)
  const alias = path.join(directory, "runtime-alias")
  await symlink(privateBinary(folder), alias)
  const npm = await stagingNpm(directory)
  const selected = []
  const waiting = []
  const first = withRuntimeLaunch(privateBinary(folder), path.join(directory, "version-a.json"), async (notice) => {
    selected.push(["first", notice, await printed(folder)])
    return "first started"
  }, { folder, npm: npm.npm })
  await npm.ready()
  const second = withRuntimeLaunch(alias, path.join(directory, "version-b.json"), async (notice, executable = alias) => {
    selected.push(["second", notice, (await promisify(execFile)(executable, ["--version"])).stdout.trim()])
    return "second started"
  }, { folder, npm: npm.npm, log: (line) => waiting.push(line) })
  try {
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.deepEqual(selected, [], "neither launch may select an old runtime while staging is pending")
  } finally {
    await npm.release()
    assert.deepEqual(await Promise.all([first, second]), ["first started", "second started"])
  }
  assert.deepEqual(selected, [["first", undefined, RUNTIME.version], ["second", undefined, RUNTIME.version]])
  assert.equal((await npm.calls()).length, 1)
  assert.deepEqual(waiting, ["Waiting for another launch or setup to finish preparing the runtime…"], "a blocked launch says why once")
})

test("launches prepare side by side; one whose runtime another upgraded while it prepared starts nothing and is prepared again on the upgrade", async (t) => {
  const directory = await temporary(t)
  const folder = path.join(directory, "runtime")
  await oldInstall(folder)
  const offline = await fakeNpm(directory, "offline", { fails: true })
  const npm = await fakeNpm(directory, "npm")
  const preparing = Promise.withResolvers()
  const proceed = Promise.withResolvers()
  const state = { children: [], first: [], secondEntered: false }
  t.after(() => state.children.forEach((child) => child.kill("SIGKILL")))
  const start = async (admit) => {
    const admitted = await admit()
    if (!admitted) return "not started"
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { argv0: path.join(folder, "session"), stdio: "ignore" })
    state.children.push(child)
    await once(child, "spawn")
    admitted()
    return printed(folder)
  }
  const first = withRuntimeLaunch(privateBinary(folder), path.join(directory, "version-a.json"), async (notice, selected, database, folders, admit) => {
    state.first.push(notice)
    if (state.first.length === 1) {
      assert.match(notice, /upgrade.*failed/)
      preparing.resolve()
      await proceed.promise
    }
    return start(admit)
  }, { folder, npm: offline.npm })
  await preparing.promise
  const second = withRuntimeLaunch(privateBinary(folder), path.join(directory, "version-b.json"), async (notice, selected, database, folders, admit) => {
    state.secondEntered = true
    assert.equal(notice, undefined)
    return start(admit)
  }, { folder, npm: npm.npm })
  assert.equal(await second, RUNTIME.version, "the second launch neither waits for the first's preparation nor runs the old runtime")
  assert.equal(state.secondEntered, true)
  proceed.resolve()
  assert.equal(await first, RUNTIME.version, "the first launch starts the upgrade, never the runtime it had prepared for")
  assert.deepEqual(state.first.map((notice) => notice === undefined ? "pinned" : "old"), ["old", "pinned"], "it was prepared again once")
  assert.equal(state.children.length, 2, "nothing started for the stale preparation")
  assert.equal((await npm.calls()).length, 1)
})

test("a direct old session appearing during npm staging prevents an automatic swap", async (t) => {
  const directory = await temporary(t)
  const folder = path.join(directory, "runtime")
  await oldInstall(folder)
  const npm = await stagingNpm(directory)
  const first = withRuntimeLaunch(privateBinary(folder), path.join(directory, "version.json"), async (notice) => {
    assert.match(notice, /sessions still run on runtime 1\.19\.3/)
    assert.equal(await printed(folder), "1.19.3")
  }, { folder, npm: npm.npm })
  await npm.ready()
  const session = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { argv0: path.join(folder, "old-session"), stdio: "ignore" })
  t.after(() => session.kill("SIGKILL"))
  try {
    await once(session, "spawn")
  } finally {
    await npm.release()
    await first
  }
  assert.equal(await printed(folder), "1.19.3")
  assert.deepEqual(await leftovers(folder), [], "the staged pin was discarded without retiring the old runtime")
  const exited = once(session, "exit")
  session.kill("SIGKILL")
  await exited
})

test("a pinned binary is repaired when its supporting packages or exact dependency pins are incomplete", async (t) => {
  const directory = await temporary(t)
  const folder = path.join(directory, "runtime")
  await oldInstall(folder, RUNTIME.version)
  const npm = await fakeNpm(directory, "npm")
  const lines = []
  await pinRuntime({ folder, npm: npm.npm, log: (line) => lines.push(line) })
  for (const name of [RUNTIME.package, RUNTIME.pluginPackage, RUNTIME.sdkPackage]) {
    assert.equal(JSON.parse(await readFile(path.join(folder, "node_modules", name, "package.json"), "utf8")).version, RUNTIME.version)
    assert.equal(JSON.parse(await readFile(path.join(folder, "package.json"), "utf8")).dependencies[name], RUNTIME.version)
  }
  assert.deepEqual(lines, [`Repairing the private runtime (${RUNTIME.version})…`])
  await writeFile(path.join(folder, "node_modules", RUNTIME.sdkPackage, "package.json"), JSON.stringify({ version: "1.19.3" }))
  await pinRuntime({ folder, npm: npm.npm })
  assert.equal(JSON.parse(await readFile(path.join(folder, "node_modules", RUNTIME.sdkPackage, "package.json"), "utf8")).version, RUNTIME.version)
  await writeFile(path.join(folder, "node_modules", RUNTIME.sdkPackage, "package.json"), "null")
  await pinRuntime({ folder, npm: npm.npm })
  assert.equal(JSON.parse(await readFile(path.join(folder, "node_modules", RUNTIME.sdkPackage, "package.json"), "utf8")).version, RUNTIME.version)
  const manifest = JSON.parse(await readFile(path.join(folder, "package.json"), "utf8"))
  manifest.dependencies[RUNTIME.package] = `^${RUNTIME.version}`
  await writeFile(path.join(folder, "package.json"), JSON.stringify(manifest))
  await pinRuntime({ folder, npm: npm.npm })
  assert.equal(JSON.parse(await readFile(path.join(folder, "package.json"), "utf8")).dependencies[RUNTIME.package], RUNTIME.version)
  assert.equal((await npm.calls()).length, 4)
  await rm(path.join(folder, "node_modules", RUNTIME.sdkPackage, "package.json"))
  const offline = await fakeNpm(directory, "offline", { fails: true })
  await withRuntimeLaunch(privateBinary(folder), path.join(directory, "version.json"), async (notice) => {
    assert.match(notice, /runtime repair failed/)
    assert.equal(await printed(folder), RUNTIME.version)
    assert.equal(existsSync(path.join(folder, "node_modules", RUNTIME.sdkPackage, "package.json")), false, "a failed repair leaves the installed files unchanged")
  }, { folder, npm: offline.npm })
})

test("a staged runtime with mismatched supporting files never replaces the installed version", async (t) => {
  const directory = await temporary(t)
  const folder = path.join(directory, "runtime")
  await oldInstall(folder)
  const npm = await fakeNpm(directory, "npm", { sdkVersion: "1.19.3" })
  await assert.rejects(pinRuntime({ folder, npm: npm.npm }), /supporting files do not match/)
  assert.equal(await printed(folder), "1.19.3")
  assert.deepEqual(await leftovers(folder), [])
})

test("a launch repairs supporting files at the same runtime version while a session keeps running", async (t) => {
  const directory = await temporary(t)
  const folder = path.join(directory, "runtime")
  await oldInstall(folder, RUNTIME.version)
  const session = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { argv0: path.join(folder, "same-version-session"), stdio: "ignore" })
  t.after(() => session.kill("SIGKILL"))
  await once(session, "spawn")
  const npm = await fakeNpm(directory, "npm")
  await withRuntimeLaunch(privateBinary(folder), path.join(directory, "version.json"), async (notice) => {
    assert.equal(notice, undefined)
    assert.equal(await printed(folder), RUNTIME.version)
    assert.equal(JSON.parse(await readFile(path.join(folder, "node_modules", RUNTIME.sdkPackage, "package.json"), "utf8")).version, RUNTIME.version)
    assert.equal(session.exitCode, null)
  }, { folder, npm: npm.npm })
  assert.equal((await leftovers(folder)).length, 1, "the running session keeps its retired files")
  const exited = once(session, "exit")
  session.kill("SIGKILL")
  await exited
  await pinRuntime({ folder, npm: npm.npm })
  assert.deepEqual(await leftovers(folder), [])
  assert.equal((await npm.calls()).length, 1)
})

test("a linked private installation is kept for its physical-root session and selects the managed binary after a swap", async (t) => {
  const directory = await temporary(t)
  const physical = path.join(directory, "physical-install")
  const folder = path.join(directory, "runtime")
  await oldInstall(physical)
  await symlink(physical, folder, "dir")
  const session = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { argv0: path.join(physical, "old-session"), stdio: "ignore" })
  t.after(() => session.kill("SIGKILL"))
  await once(session, "spawn")
  const npm = await fakeNpm(directory, "npm")
  await withRuntimeLaunch(privateBinary(folder), path.join(directory, "version-a.json"), async (notice, executable = privateBinary(folder)) => {
    assert.match(notice, /sessions still run on runtime 1\.19\.3/)
    assert.equal((await promisify(execFile)(executable, ["--version"])).stdout.trim(), "1.19.3")
  }, { folder, npm: npm.npm })
  assert.deepEqual(await npm.calls(), [], "the physical-root session prevents a cross-version automatic upgrade")
  const exited = once(session, "exit")
  session.kill("SIGKILL")
  await exited
  await withRuntimeLaunch(privateBinary(physical), path.join(directory, "version-b.json"), async (notice, executable = privateBinary(physical)) => {
    assert.equal(notice, undefined)
    assert.equal(executable, privateBinary(folder), "the physical path originally named must not keep selecting the retired binary")
    assert.equal((await promisify(execFile)(executable, ["--version"])).stdout.trim(), RUNTIME.version)
  }, { folder, npm: npm.npm })
  assert.equal(await printed(physical), "1.19.3", "swapping a directory symlink does not destroy its external old target")
  const elsewhere = path.join(directory, "elsewhere")
  await oldInstall(elsewhere)
  await withRuntimeLaunch(privateBinary(elsewhere), path.join(directory, "version-c.json"), async (notice, executable = privateBinary(elsewhere)) => {
    assert.equal(notice, undefined)
    assert.equal(executable, privateBinary(elsewhere))
    assert.equal((await promisify(execFile)(executable, ["--version"])).stdout.trim(), "1.19.3")
  }, { folder, npm: npm.npm })
  assert.equal((await npm.calls()).length, 1, "a genuinely external runtime is left as selected")
})

test("a parent-directory alias keeps private ownership with a missing target and cyclic external aliases stay untouched", async (t) => {
  const directory = await temporary(t)
  const folder = path.join(directory, "runtime")
  const linked = path.join(directory, "linked")
  await symlink(folder, linked, "dir")
  const alias = privateBinary(linked)
  const npm = await fakeNpm(directory, "npm")
  await withRuntimeLaunch(alias, path.join(directory, "version.json"), async (notice, executable = alias) => {
    assert.equal(notice, undefined)
    assert.equal(executable, privateBinary(folder))
    assert.equal((await promisify(execFile)(executable, ["--version"])).stdout.trim(), RUNTIME.version)
  }, { folder, npm: npm.npm })
  const cycle = path.join(directory, "cycle")
  await symlink("cycle", cycle)
  await assert.rejects(withRuntimeLaunch(cycle, path.join(directory, "cycle-version.json"), () => assert.fail("an unreadable runtime cannot launch"),
    { folder, npm: npm.npm }), /Cannot read the runtime version/)
  assert.equal(await readlink(cycle), "cycle", "the refusal leaves the external alias untouched")
  assert.equal((await npm.calls()).length, 1, "an unusable external alias does not reinstall the private runtime")
})

for (const kind of ["runtime", "parent"]) test(`a multi-hop ${kind} link keeps an intermediate-target session on its runtime`, async (t) => {
  const directory = await temporary(t)
  const physical = path.join(directory, "physical", ...kind === "parent" ? ["runtime"] : [])
  const folder = path.join(directory, "linked", ...kind === "parent" ? ["runtime"] : [])
  const through = path.join(directory, "second", ...kind === "parent" ? ["runtime"] : [])
  await oldInstall(physical)
  // Relative targets retain each path as written; the session starts through the second target,
  // which is neither the first link's immediate target nor the final real path.
  await symlink("physical", path.join(directory, "second"), "dir")
  await symlink("second", path.join(directory, "first"), "dir")
  await symlink("first", path.join(directory, "linked"), "dir")
  const session = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { argv0: path.join(through, "old-session"), stdio: "ignore" })
  t.after(() => session.kill("SIGKILL"))
  await once(session, "spawn")
  const npm = await fakeNpm(directory, "npm")
  await withRuntimeLaunch(privateBinary(folder), path.join(directory, "version-a.json"), async (notice, executable) => {
    assert.match(notice, /sessions still run on runtime 1\.19\.3/)
    assert.equal((await promisify(execFile)(executable, ["--version"])).stdout.trim(), "1.19.3")
  }, { folder, npm: npm.npm })
  assert.deepEqual(await npm.calls(), [], "a session through an intermediate target prevents upgrading")
  const exited = once(session, "exit")
  session.kill("SIGKILL")
  await exited
  await withRuntimeLaunch(privateBinary(through), path.join(directory, "version-b.json"), async (notice, executable) => {
    assert.equal(notice, undefined)
    assert.equal(executable, privateBinary(folder))
    assert.equal((await promisify(execFile)(executable, ["--version"])).stdout.trim(), RUNTIME.version)
  }, { folder, npm: npm.npm })
  assert.equal((await npm.calls()).length, 1, "the upgrade proceeds once that session exits")
})
