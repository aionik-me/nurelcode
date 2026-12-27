import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { commandGroups, guardDecision, pageBytes, processTable, startMemoryGuard } from "../src/memory-guard.js"
import servicesPlugin from "../src/services-plugin.js"
import { runBoundedCommand } from "../src/team-command.js"
import { removeLast } from "./fixtures/remove-last.js"

const GB = 1024 ** 3

test("a command group over its cap is stopped, the runtime's own group never, and the largest goes when memory runs low", () => {
  const table = [
    { pid: 100, ppid: 1, pgid: 100, rss: 2 * GB }, // the runtime
    { pid: 101, ppid: 100, pgid: 100, rss: 1 * GB }, // a helper in the runtime's own group
    { pid: 200, ppid: 100, pgid: 200, rss: 0.1 * GB }, { pid: 201, ppid: 200, pgid: 200, rss: 9 * GB }, // a runaway test under a shell
    { pid: 300, ppid: 100, pgid: 300, rss: 3 * GB }, { pid: 400, ppid: 100, pgid: 400, rss: 1 * GB },
    { pid: 900, ppid: 1, pgid: 900, rss: 20 * GB }, // another program of the user's
  ]
  assert.deepEqual(guardDecision(commandGroups(table, 100), { cap: 8 * GB, available: 40 * GB, low: 2 * GB }).map((group) => [group.pgid, group.reason]), [[200, "cap"]])
  assert.deepEqual(guardDecision(commandGroups(table, 100), { cap: 8 * GB, available: 1 * GB, low: 2 * GB }).map((group) => [group.pgid, group.reason]), [[200, "cap"], [300, "low"]])
  assert.deepEqual(guardDecision(commandGroups(table, 100), { cap: 16 * GB, available: undefined, low: 2 * GB }), [], "without a reading of available memory only the cap applies")
  // A process in the runtime's own group (an MCP server) is judged alone, signalled alone; a stray of
  // an agent's call reparented to init is judged with its group.
  const shared = [...table.filter((entry) => entry.pid !== 101), { pid: 101, ppid: 100, pgid: 100, rss: 9 * GB }]
  const strays = [{ pid: 700, ppid: 1, pgid: 650, rss: 5 * GB }, { pid: 701, ppid: 700, pgid: 650, rss: 5 * GB }]
  assert.deepEqual(guardDecision(commandGroups(shared, 100, strays), { cap: 8 * GB, available: 40 * GB, low: 2 * GB }).map((group) => [group.target, group.leader, group.pids, group.reason]),
    [[-200, 200, [200, 201], "cap"], [101, 101, [101], "cap"], [-650, 650, [700, 701], "cap"]])
})

test("a server an agent's call left running after its shell ended is still judged by its call's marker, and stopped over its cap", { timeout: 180000 }, async (t) => {
  const { serviceMarker, SERVICE_VARIABLE } = await import("../src/services.js")
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-guard-stray-")))
  removeLast(t, folder)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== SERVICE_VARIABLE))
  const marker = serviceMarker({ project: folder, kind: "agent", session: "ses_stray", call: "call_serve", owner: "4242:1700000000" })
  const stopped = []
  const guard = startMemoryGuard({ settings: { capShare: 0.25, lowShare: 0, intervalMs: 100, graceMs: 500, strayMs: 200 }, total: 800 * 1024 ** 2, project: folder, owner: "4242:1700000000",
    onStop: (group) => stopped.push(group) })
  t.after(() => guard.stop())
  // The call's shell sends a server to the background and ends: the server is no longer under this process.
  const code = "const kept = []; setTimeout(() => setInterval(() => kept.length < 40 && kept.push(Buffer.alloc(20e6, 1)), 20), 1500)"
  const shell = spawn("/bin/sh", ["-c", `'${process.execPath}' -e '${code}' >/dev/null 2>&1 & echo $!`], { detached: true, stdio: ["ignore", "pipe", "ignore"], cwd: folder, env: { ...env, [SERVICE_VARIABLE]: marker } })
  // The shell's exit can be heard before its output is read: waited for from the start, never missed.
  const exited = once(shell, "exit")
  const [out] = await once(shell.stdout, "data")
  const server = Number(String(out).trim())
  t.after(() => { try { process.kill(-shell.pid, "SIGKILL") } catch {} })
  await exited
  // Each look for strays reads every process's environment (ps -E), which takes seconds on a loaded
  // machine: the stop is waited for, with room for many such looks.
  guard.wake()
  const end = Date.now() + 120000
  while (!stopped.length && Date.now() < end) await setTimeout(100)
  assert.deepEqual(stopped.map((group) => [group.target, group.pids.includes(server)]), [[-shell.pid, true]], "stopped with its group, though no longer under the runtime")
  const { takeStops } = await import("../src/memory-guard.js")
  assert.deepEqual(takeStops({ session: "ses_stray" }).map((stop) => stop.target), [-shell.pid], "its agent is told, by its marker")
})

// The stop note names the command that ran: read once it was stopped, a real note named only
// "(python3.13)", the bare name an exiting process shows.
test("an idle guard never looks at the process table; a runaway command started then is stopped with its whole group, named by the command it ran, and the guard idles again", { timeout: 60000 }, async (t) => {
  const looks = []
  const stopped = []
  const guard = startMemoryGuard({ settings: { capShare: 0.25, lowShare: 0, intervalMs: 100, graceMs: 500 }, total: 800 * 1024 ** 2,
    table: (...args) => { looks.push(Date.now()); return processTable(...args) }, onStop: (group, why) => stopped.push([group.pgid, why, group.command]) })
  t.after(() => guard.stop())
  await setTimeout(600)
  assert.equal(looks.length, 0, "nothing runs: no process table is read")
  // It grows by 20 MB every 20 ms, in its own process group as every bounded command.
  const code = "const kept = []; setInterval(() => kept.push(Buffer.alloc(20e6, 1)), 20)"
  const groups = []
  const result = await runBoundedCommand({ directory: await realpath(tmpdir()), command: `'${process.execPath}' -e '${code}'`, deadline: Date.now() + 20000 }, { onSpawn: (pgid) => groups.push(pgid) })
  assert.equal(result.passed, false)
  assert.equal(stopped[0][0], groups[0])
  assert.match(stopped[0][1], /^used \d+\.\d GB of memory, over the 0\.2 GB one command may use$/)
  assert.ok(stopped[0][2].includes(code), stopped[0][2])
  await setTimeout(2000)
  const seen = looks.length
  await setTimeout(600)
  assert.equal(looks.length, seen, "once nothing runs, the guard looks no more")
})

test("each shell command the runtime runs wakes the guard, which looks until nothing runs", { timeout: 30000 }, async (t) => {
  const looks = []
  const guard = startMemoryGuard({ settings: { capShare: 0.5, lowShare: 0, intervalMs: 50, graceMs: 500 }, table: (...args) => { looks.push(Date.now()); return processTable(...args) } })
  t.after(() => guard.stop())
  const workspace = await realpath(tmpdir())
  const hooks = await servicesPlugin({}, { workspace })
  await hooks["shell.env"]({ cwd: workspace }, { env: {} })
  await setTimeout(1000)
  assert.ok(looks.length > 0, "a command was started: the guard looks")
  const seen = looks.length
  await setTimeout(400)
  assert.equal(looks.length, seen, "nothing ran: the guard is idle again")
})

// An agent's Bash call gives what it starts a marker naming its session (src/services-plugin.js). The
// guard reads it, and where each process works, before the stop, and keeps the stop until whoever
// ran it is told, once. A command whose processes show no marker (macOS hides the environment of its
// own programs and of signed apps such as Blender) is told by where it works.
test("a stopped command is kept for the agent that ran it, by its call's marker or else where it works, and told once", { timeout: 60000 }, async (t) => {
  const { takeStops } = await import("../src/memory-guard.js")
  const { serviceMarker, SERVICE_VARIABLE } = await import("../src/services.js")
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-guard-")))
  removeLast(t, folder)
  // This run may itself be an agent's command, whose marker its children would carry.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== SERVICE_VARIABLE))
  const stopped = []
  const guard = startMemoryGuard({ settings: { capShare: 0.25, lowShare: 0, intervalMs: 100, graceMs: 500 }, total: 800 * 1024 ** 2, onStop: (group) => stopped.push(group) })
  t.after(() => guard.stop())
  const runaway = async (marker) => {
    const child = spawn(process.execPath, ["-e", "const kept = []; setInterval(() => kept.push(Buffer.alloc(20e6, 1)), 20)"], { detached: true, stdio: "ignore", cwd: folder,
      env: marker ? { ...env, [SERVICE_VARIABLE]: marker } : env })
    t.after(() => { try { process.kill(-child.pid, "SIGKILL") } catch {} })
    // The guard sleeps until a command starts; the runtime's shell hook wakes it for an agent's call.
    guard.wake()
    assert.match(String(await Promise.race([once(child, "exit").then(([, signal]) => signal), setTimeout(20000, "still running")])), /SIGTERM|SIGKILL/)
    return child
  }
  const marked = await runaway(serviceMarker({ project: folder, kind: "agent", session: "ses_coder", call: "call_render" }))
  assert.equal(stopped.at(-1).processes.find((item) => item.pid === marked.pid)?.cwd, folder, "its processes are read before the stop")
  assert.deepEqual(takeStops({ session: "ses_other", folder }), [], "a marked command is told by its marker, not by where it works")
  assert.deepEqual(takeStops({ session: "ses_coder", folder: path.join(folder, "elsewhere") }).map((stop) => [stop.pgid, stop.why]), [[marked.pid, stopped.at(-1).why]])
  assert.deepEqual(takeStops({ session: "ses_coder", folder }), [], "it is told once")
  const plain = await runaway()
  assert.deepEqual(takeStops({ session: "ses_coder", folder: path.join(folder, "elsewhere") }), [], "without a marker, only where it works tells")
  assert.deepEqual(takeStops({ session: "ses_coder", folder }).map((stop) => stop.pgid), [plain.pid])
})

// The runtime stands in here: it starts the guard and a command that ignores SIGTERM in a group of its
// own, then exits as soon as the guard has asked the command to stop, well within its grace period.
test("a stopped command that ignores SIGTERM is killed when the runtime exits within the grace period", { timeout: 60000 }, async (t) => {
  const script = `
import { spawn } from "node:child_process"
const { startMemoryGuard } = await import(${JSON.stringify(new URL("../src/memory-guard.js", import.meta.url).href)})
const command = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" })
process.stdout.write(command.pid + "\\n")
const guard = startMemoryGuard({ settings: { capShare: 0.25, lowShare: 0, intervalMs: 100, graceMs: 60000 }, total: 40 * 1024 ** 2, onStop: () => process.exit(0) })
guard.wake()`
  const runtime = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] })
  const output = { text: "" }
  runtime.stdout.on("data", (chunk) => { output.text += chunk })
  t.after(() => {
    runtime.kill("SIGKILL")
    const pid = Number(output.text.trim())
    if (pid) try { process.kill(-pid, "SIGKILL") } catch {}
  })
  const [code] = await once(runtime, "exit")
  assert.equal(code, 0, "the runtime exited once the guard stopped the command")
  const command = Number(output.text.trim())
  for (const deadline = Date.now() + 5000; Date.now() < deadline && running(command);) await setTimeout(50)
  assert.equal(running(command), false, "the command was killed, not left running")
})

// /proc counts resident memory in pages, 16 or 64 KB on some arm64 kernels: taken for 4 KB there,
// the cap almost never fired.
test("resident memory on Linux is counted in the kernel's own page size", async (t) => {
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-pages-")))
  removeLast(t, folder)
  const getconf = (name, text) => writeFile(path.join(folder, name), `#!/bin/sh\n${text}\n`, { mode: 0o755 }).then(() => path.join(folder, name))
  assert.equal(await pageBytes(await getconf("sixteen", "echo 16384")), 16384)
  assert.equal(await pageBytes(await getconf("sixty-four", "echo 65536")), 65536)
  assert.equal(await pageBytes(await getconf("broken", "exit 1")), 4096, "a getconf that cannot tell gives 4 KB")
  assert.equal(await pageBytes(path.join(folder, "missing")), 4096)
  const asked = path.join(folder, "asked")
  const counted = await getconf("counted", `echo x >> ${asked}; echo 16384`)
  await Promise.all([pageBytes(counted), pageBytes(counted), pageBytes(counted)])
  assert.equal((await readFile(asked, "utf8")).trim().split("\n").length, 1, "asked once")
})

function running(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test("on Linux the guard reads only the runtime and its descendants, never every process on the machine", { skip: process.platform !== "linux" }, async (t) => {
  const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" })
  t.after(() => { try { process.kill(-child.pid, "SIGKILL") } catch {} })
  const table = await processTable("linux", process.pid)
  assert.equal(table[0].pid, process.pid)
  assert.ok(table.some((entry) => entry.pid === child.pid && entry.ppid === process.pid && entry.pgid === child.pid))
  assert.ok(table.every((entry) => entry.pid === process.pid || table.some((parent) => parent.pid === entry.ppid)), "every other entry descends from the runtime")
  assert.ok(!table.some((entry) => entry.pid === 1))
})
