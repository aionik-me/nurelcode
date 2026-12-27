import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, readdir, realpath, utimes, writeFile } from "node:fs/promises"
import { hostname, tmpdir } from "node:os"
import path from "node:path"
import { clearStaleLocks, runtimeTemp, strayProcesses, sweepLaunchLeftovers, sweepRuntimeTemp } from "../src/runtime-leftovers.js"
import { processStarted } from "../src/processes.js"
import { removeLast } from "./fixtures/remove-last.js"

async function folder(t) {
  const made = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-leftovers-")))
  removeLast(t, made)
  return made
}

// A process that runs until the test ends, and one that has ended: its pid names no process now.
async function running(t, command = "sleep", args = ["60"]) {
  const child = spawn(command, args, { stdio: "ignore" })
  t.after(() => child.kill("SIGKILL"))
  await once(child, "spawn")
  return child
}

async function ended() {
  const child = spawn("true", { stdio: "ignore" })
  await once(child, "exit")
  return child.pid
}

// The locks folder of NurelCode's runtime, in its own state folder under `state` (runtimeFolders).
const lockFolder = (state) => path.join(state, "nurelcode", "runtime", "opencode", "locks")

// A lock folder as the runtime's Flock leaves it: meta.json and a heartbeat, or nothing (one cut short).
async function lock(state, name, meta, { age = 0 } = {}) {
  const directory = path.join(lockFolder(state), `${name}.lock`)
  await mkdir(directory, { recursive: true })
  if (meta) {
    await writeFile(path.join(directory, "meta.json"), JSON.stringify({ token: `token-${name}`, hostname: hostname(), createdAt: new Date().toISOString(), ...meta }, null, 2))
    await writeFile(path.join(directory, "heartbeat"), "")
  }
  const when = new Date(Date.now() - age)
  await utimes(directory, when, when)
  return directory
}

const present = async (directory) => (await readdir(path.dirname(directory))).includes(path.basename(directory))

test("a stale runtime lock is cleared before the runtime starts; one a live process holds, or another machine's, stays", async (t) => {
  const state = await folder(t)
  const live = await running(t)
  const liveStart = await processStarted(live.pid)
  assert.ok(Math.abs(liveStart - Date.now()) < 5000, "a process's start reads as when it started")
  assert.equal(await processStarted(await ended()), undefined)
  const killed = await ended()
  const locks = {
    killed: await lock(state, "killed", { pid: killed }),
    held: await lock(state, "held", { pid: live.pid, createdAt: new Date(liveStart + 3000).toISOString() }),
    // Wall-clock metadata cannot distinguish pid reuse from a clock adjustment for a live owner.
    ambiguous: await lock(state, "ambiguous", { pid: live.pid, createdAt: new Date(liveStart - 3600000).toISOString() }),
    remote: await lock(state, "remote", { pid: await ended(), hostname: `not-${hostname()}` }),
    empty: await lock(state, "empty", undefined, { age: 60000 }),
    starting: await lock(state, "starting", undefined),
    breaking: await lock(state, "breaking", { pid: await ended() }),
  }
  // Another process breaking this lock now holds its breaker: it is left to that process.
  await mkdir(`${locks.breaking}.breaker`)
  const lines = await clearStaleLocks({ env: { HOME: state, XDG_STATE_HOME: state } })
  assert.deepEqual(Object.fromEntries(await Promise.all(Object.entries(locks).map(async ([name, directory]) => [name, await present(directory)]))),
    { killed: false, held: true, ambiguous: true, remote: true, empty: true, starting: true, breaking: true })
  assert.deepEqual(lines, [`cleared a stale runtime lock: its holder, pid ${killed}, is gone`])
  assert.ok(!(await readdir(lockFolder(state))).some((name) => name.endsWith(".breaker") && name !== "breaking.lock.breaker"), "no breaker is left behind")
  assert.deepEqual(await clearStaleLocks({ env: { HOME: state, XDG_STATE_HOME: path.join(state, "none") } }), [], "a machine without runtime locks has nothing to clear")
})

test("runtime lock cleanup preserves incomplete or unreadable ownership and a live holder with old metadata", async (t) => {
  const state = await folder(t)
  const live = await lock(state, "live", { pid: process.pid, createdAt: "2000-01-01T00:00:00.000Z" })
  const empty = await lock(state, "initializing", undefined, { age: 60000 })
  const invalid = await lock(state, "invalid", undefined, { age: 60000 })
  await writeFile(path.join(invalid, "meta.json"), "{")
  await lock(state, "zero", { pid: 0 })
  await lock(state, "negative", { pid: -1 })
  await lock(state, "no-token", { pid: await ended(), token: "" })
  const before = await readdir(lockFolder(state))
  assert.deepEqual(await clearStaleLocks({ env: { HOME: state, XDG_STATE_HOME: state } }), [])
  assert.deepEqual(await readdir(lockFolder(state)), before)
  assert.equal(await present(live), true)
  // A paused acquisition resumes its exclusive writes in the same directory.
  await writeFile(path.join(empty, "heartbeat"), "", { flag: "wx" })
  await writeFile(path.join(empty, "meta.json"), JSON.stringify({ token: "resumed", pid: process.pid, hostname: hostname(), createdAt: new Date().toISOString() }), { flag: "wx" })
  assert.equal(await present(empty), true)
})

test("the runtime's temporary folder keeps what a live process has loaded and what a starting runtime just unpacked", async (t) => {
  const cache = await folder(t)
  const temp = await runtimeTemp({ XDG_CACHE_HOME: cache })
  assert.equal(temp, path.join(cache, "nurelcode", "runtime-tmp"))
  const old = new Date(Date.now() - 600000)
  const file = async (name, { at = old, size = 1000 } = {}) => {
    await writeFile(path.join(temp, name), Buffer.alloc(size))
    await utimes(path.join(temp, name), at, at)
    return path.join(temp, name)
  }
  await file(".9afbebfbe2eaedd7-00000000.so", { size: 4096 })
  await file(".1bdfdd3dfda696f8-00000001.dylib", { size: 2048 })
  const loaded = await file(".fee5fdcf7bf3ebbd-00000000.so")
  const fresh = await file(".bcf9fd3ebdadfbff-00000001.so", { at: new Date() })
  const other = await file("bun-install-cache.tmp")
  // A library mapped by a live process, as a runtime maps what Bun unpacked for it.
  const mapper = spawn("python3", ["-I", "-c", "import mmap,sys,time; f=open(sys.argv[1],'rb'); m=mmap.mmap(f.fileno(),0,prot=mmap.PROT_READ); print('mapped', flush=True); time.sleep(60)", loaded], { stdio: ["ignore", "pipe", "inherit"] })
  t.after(() => mapper.kill("SIGKILL"))
  await once(mapper.stdout, "data")
  assert.deepEqual(await sweepRuntimeTemp(temp), { removed: 2, bytes: 6144 })
  assert.deepEqual((await readdir(temp)).toSorted(), [loaded, fresh, other].map((item) => path.basename(item)).toSorted())
  mapper.kill("SIGKILL")
  await once(mapper, "exit")
  assert.deepEqual(await sweepRuntimeTemp(temp), { removed: 1, bytes: 1000 }, "once its process is gone, a library goes")
  await assert.rejects(sweepRuntimeTemp(temp, { inUse: async () => { throw new Error("lsof is not installed") }, now: Date.now() + 3600000 }), /lsof is not installed/,
    "nothing is removed when what is in use cannot be told")
  assert.deepEqual((await readdir(temp)).toSorted(), [fresh, other].map((item) => path.basename(item)).toSorted())
})

test("current Bun temp library names are swept with the same age and in-use protections as legacy names", async (t) => {
  const temp = await runtimeTemp({ XDG_CACHE_HOME: await folder(t) })
  const now = 1700000000000
  const retired = [".9afbebfbe2eaedd7-00000000.so", ".1bdfdd3dfda696f8-00000001.dylib",
    ".bun-501-c22f2ef692948d9e.node", ".bun-501-295fc1275a70d982.dylib", ".bun-501-16420b9addb170.dylib", ".bun-1000-1.so"]
  const loaded = ".bun-501-ffee998877665544.dylib"
  const fresh = ".bun-501-ffee998877665545.node"
  const loading = ".bun-501-abcdef.so"
  const other = ["bun-install-cache.tmp", ".bun-501-not-a-hash.node", ".bun-501-deadbeef.txt", ".bun-501-12345678901234567.so",
    ".bun--deadbeef.node", ".bun-abc-deadbeef.node", ".bun-501-.node", ".bun-501-deadbeef.node.backup"]
  await Promise.all([...retired, loaded, fresh, loading, ...other].map(async (name) => {
    await writeFile(path.join(temp, name), Buffer.alloc(1000))
    const at = new Date(now - (name === fresh ? 0 : name === loading ? 60000 : 600000))
    await utimes(path.join(temp, name), at, at)
  }))
  const inspected = []
  assert.deepEqual(await sweepRuntimeTemp(temp, { now, inUse: async (directory) => {
    inspected.push(directory)
    return new Set([path.join(temp, loaded)])
  } }), { removed: retired.length, bytes: retired.length * 1000 })
  assert.deepEqual(inspected, [temp])
  assert.deepEqual((await readdir(temp)).toSorted(), [loaded, fresh, loading, ...other].toSorted())
  assert.deepEqual(await sweepRuntimeTemp(temp, { now, inUse: async () => new Set() }), { removed: 1, bytes: 1000 }, "a library is eligible once it is no longer in use")
  assert.deepEqual((await readdir(temp)).toSorted(), [fresh, loading, ...other].toSorted())
})

test("what a launch that ended abruptly left in a temporary folder goes at the next launch; a running launch's, and anything else, stays", async (t) => {
  const [temp, hosts] = [await folder(t), await folder(t)]
  const [gone, live] = [await ended(), process.pid]
  const files = (pid) => [`nurelcode-refusals-${pid}-0f8c.jsonl`, `nurelcode-relaunch-${pid}-0f8c`, `nurelcode-run-${pid}-0f8c.jsonl`]
  const folders = (pid) => [`nurelcode-live-${pid}-a1B2c3`, `nurel-tui-${pid}-x9Y8z7`]
  const others = ["nurelcode-live-a1B2c3", "nurel-native-abc", `nurelcode-clipboard-${gone}-x`, `other-${gone}-file`]
  await Promise.all([...files(gone), ...files(live), ...others].map((name) => writeFile(path.join(temp, name), "")))
  await Promise.all([...folders(gone), ...folders(live)].map((name) => mkdir(path.join(temp, name, "inside"), { recursive: true })))
  await mkdir(path.join(hosts, `nurelcode-live-${gone}-h0st01`))
  assert.equal(await sweepLaunchLeftovers([temp, hosts, path.join(temp, "missing")]), 6)
  assert.deepEqual((await readdir(temp)).toSorted(), [...files(live), ...folders(live), ...others].toSorted())
  assert.deepEqual(await readdir(hosts), [])
})

// A process named as NurelCode's whose parent has exited, as a launcher killed outright leaves its runtime.
async function orphan(t) {
  const shell = spawn("/bin/sh", ["-c", `"$0" -e 'process.title = "nurelcode"; setInterval(() => {}, 1000)' >/dev/null 2>&1 & echo $!`, process.execPath], { stdio: ["ignore", "pipe", "inherit"] })
  const output = { text: "" }
  shell.stdout.on("data", (chunk) => { output.text += chunk })
  await once(shell, "close")
  const pid = Number(output.text.trim())
  t.after(() => { try { process.kill(pid, "SIGKILL") } catch {} })
  return pid
}

test("doctor lists NurelCode's processes nothing started any more, a host by its project with host stop, the rest with kill", { skip: process.platform === "win32" }, async (t) => {
  const home = await folder(t)
  const [host, left] = [await orphan(t), await orphan(t)]
  const hosts = path.join(home, ".local", "state", "nurelcode", "hosts")
  await mkdir(hosts, { recursive: true })
  await writeFile(path.join(hosts, "0123456789abcdef.json"), JSON.stringify({ v: 1, workspace: "/work/my project", pid: host, started: await processStarted(host) }))
  // ps shows the title once the process has set it.
  const listed = await (async function look(deadline) {
    const text = await strayProcesses({ env: { HOME: home } })
    return text.includes(`pid ${left}:`) && text.includes(`pid ${host}:`) || Date.now() > deadline ? text : look(deadline)
  })(Date.now() + 10000)
  assert.match(listed, /^NurelCode processes nothing started any more \(\d+\):\n/)
  assert.ok(listed.includes(`  pid ${host}: the host for /work/my project; nurelcode host stop '/work/my project' stops it\n`), listed)
  assert.ok(listed.includes(`  pid ${left}: a launcher\n`), listed)
  assert.match(listed, new RegExp(`\\n  Stop (?:it|them) with: kill (?:\\d+ )*${left}(?: \\d+)*\\n$`))
  assert.doesNotMatch(listed.split("\n").at(-2), new RegExp(`\\b${host}\\b`), "the host is stopped with host stop")
  assert.equal(await strayProcesses({ env: { HOME: home }, run: async () => `${process.pid} 1 /usr/bin/ssh -S /tmp/nurelcode.sock\n${left + 1} 4242 nurelcode\n` }), "", "neither another program nor one whose parent runs")
  // A fixture's runtime, by the path it was started by, which doctor never shows.
  const runtime = await strayProcesses({ env: { HOME: home }, run: async () => `  ${left + 2}     1 /work/.nurel/runtime/node_modules/.bin/opencode serve --port 1\n` })
  assert.equal(runtime, `NurelCode processes nothing started any more (1):\n  pid ${left + 2}: a runtime\n  Stop it with: kill ${left + 2}\n`)
})

test("current Bun temp library names remain when their in-use state cannot be established", async (t) => {
  const temp = await runtimeTemp({ XDG_CACHE_HOME: await folder(t) })
  const file = path.join(temp, ".bun-501-16420b9addb170.dylib")
  await writeFile(file, "private fixture library")
  await utimes(file, new Date(0), new Date(0))
  await assert.rejects(sweepRuntimeTemp(temp, { inUse: async () => { throw new Error("in-use inspection unavailable") } }), /in-use inspection unavailable/)
  assert.deepEqual(await readdir(temp), [path.basename(file)])
})
