import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { HOST } from "../src/lock.js"
import { processStarted } from "../src/processes.js"
import { SERVICE_VARIABLE, markedProcesses, projectKey, serviceMarker, stopService } from "../src/services.js"
import { stopLeftovers, stopSessionLeftovers } from "../src/team-services.js"
import { readTeamLog } from "../src/team-log.js"
import { team } from "./fixtures/team-mail.js"
import { removeLast } from "./fixtures/remove-last.js"

// A stop sends a signal only on the evidence of the process as it is just then: its pid, its start
// and state, and whose it is. Every process here is a real child of this test, read by the real ps
// and lsof and sent real signals; nothing else is signalled.
const supported = ["darwin", "linux"].includes(process.platform) ? false : "reads processes with ps, lsof or /proc"
const execute = promisify(execFile)
const run = async (command, args) => (await execute(command, args, { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } })
  .catch((error) => { if (command === "lsof" && error.code === 1) return error; throw error })).stdout

async function scratch(t) {
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-stop-identity-")))
  removeLast(t, folder)
  return folder
}

// A child marked as an agent's Bash call of `root`'s project, working in `cwd` (root, by default), that
// reports each TERM it is sent; `onTerm` is what it does then instead of exiting.
async function owned(t, root, { cwd = root, session = "ses_agent", owner = "", onTerm } = {}) {
  const child = spawn(process.execPath, ["-e", `${onTerm ? `process.on("SIGTERM", () => { ${onTerm}; process.stdout.write("term\\n") });` : ""} setInterval(() => {}, 1000); process.stdout.write("up\\n")`],
    { cwd, env: { ...process.env, [SERVICE_VARIABLE]: serviceMarker({ project: root, kind: "agent", session, call: "call_1", owner }) }, stdio: ["ignore", "pipe", "inherit"] })
  const exited = once(child, "exit")
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await exited })
  const lines = []
  child.stdout.on("data", (chunk) => lines.push(...String(chunk).split("\n").filter(Boolean)))
  await once(child.stdout, "data")
  const listed = (await markedProcesses(projectKey(root))).find((item) => item.pid === child.pid)
  assert.ok(listed, "the owned child is listed")
  return { child, listed, lines, exited, running: () => child.exitCode === null && child.signalCode === null }
}

test("no TERM to a pid that another process took while its ownership was checked, and no KILL to one that moved to another project after TERM", { skip: supported, timeout: 20000 }, async (t) => {
  const root = await scratch(t)
  // Reused: while the (slow, as the team's are) ownership check runs, the pid comes to read as a
  // process that started later. The child itself stays the one listed, so a signal sent anyway reaches it.
  const reused = await owned(t, root)
  const state = { checked: false }
  const proc = process.platform === "linux" ? await scratch(t) : undefined
  if (proc) {
    const pid = String(reused.child.pid)
    await symlink("/proc/uptime", path.join(proc, "uptime"))
    await mkdir(path.join(proc, pid))
    for (const name of ["cmdline", "cwd", "environ", "fd"]) await symlink(`/proc/${pid}/${name}`, path.join(proc, pid, name))
    await writeFile(path.join(proc, pid, "stat"), await readFile(`/proc/${pid}/stat`, "utf8"))
  }
  const later = async (command, args) => {
    const text = await run(command, args)
    if (!state.checked || command !== "ps" || !args.includes("pid=,stat=,lstart=")) return text
    return text.replace(new RegExp(`^(\\s*${reused.child.pid}\\s+\\S+\\s+).*$`, "m"), "$1Thu Jan  1 00:00:00 2099")
  }
  const result = await stopService({ pid: reused.child.pid, process: reused.listed }, {
    ...proc ? { proc } : { run: later },
    allowed: async (current) => {
      state.checked = true
      if (proc) {
        const statPath = path.join(proc, String(reused.child.pid), "stat")
        const raw = await readFile(statPath, "utf8")
        const close = raw.lastIndexOf(")")
        const fields = raw.slice(close + 2).split(" ")
        fields[19] = String(Number(fields[19]) + 10000)
        await writeFile(statPath, `${raw.slice(0, close + 2)}${fields.join(" ")}`)
      }
      return current.cwd === root
    },
  })
  assert.deepEqual(result, { stopped: true, forced: false, gone: true }, "the process listed is gone from its pid")
  await delay(200)
  assert.equal(reused.running(), true, "the process now at the pid got no TERM")
  // Foreign after TERM: it outlives TERM and moves to another project, so it is no longer NurelCode's.
  const elsewhere = await scratch(t)
  const moved = await owned(t, root, { onTerm: `process.chdir(${JSON.stringify(elsewhere)})` })
  const asked = []
  const outcome = await stopService({ pid: moved.child.pid, process: moved.listed }, { graceMs: 500, allowed: (current) => {
    asked.push(current.cwd)
    return current.cwd === root
  } })
  assert.deepEqual(outcome, { stopped: false, forced: false, refused: true })
  assert.deepEqual(asked, [root, elsewhere], "asked again of the process as it was after TERM")
  assert.deepEqual(moved.lines, ["up", "term"], "TERM only")
  assert.equal(moved.running(), true, "never killed")
})

test("no KILL to the process of a task that resumed while it was given time to stop after TERM", { skip: supported, timeout: 30000 }, async (t) => {
  const setup = await team(t)
  const root = setup.store.workspace
  // Its coder's turn ended with the launch that ran it: the task waits, its runner gone.
  const dead = spawn(process.execPath, ["-e", ""])
  await once(dead, "exit")
  const runners = setup.store.records("runners")
  await runners.write(`${setup.task.id}.json`, { pid: dead.pid, host: HOST, status: "released", releasedAt: Date.now() - 60000 })
  await mkdir(setup.task.worktree, { recursive: true })
  // Marked for the project, as the runtime marks every command of its agents, by a launch (1:1) that has ended.
  const leftover = await owned(t, root, { cwd: setup.task.worktree, session: "ses_coder", owner: "1:1", onTerm: "void 0" })
  // Ends with the test, so a TERM that never comes fails the test instead of holding its file open.
  const resumed = (async () => {
    while (!leftover.lines.includes("term") && !t.signal.aborted) await delay(20)
    // A live process takes up the coder's runner again: its task resumed.
    await runners.write(`${setup.task.id}.json`, { pid: process.pid, host: HOST, status: "active", token: "resumed" })
  })()
  await stopLeftovers(setup.store, { sweep: true })
  await resumed
  await delay(200)
  assert.deepEqual(leftover.lines, ["up", "term"], "TERM, then nothing more")
  assert.equal(leftover.running(), true, "the resumed task's process was not killed")
  const notes = (await readTeamLog(setup.store.directory)).filter((entry) => entry.type === "note" && /pid|process/.test(entry.detail ?? ""))
  assert.match(notes.at(-1)?.detail ?? "", /^Could not stop .*no longer what it was stopped for, so it was not killed$/)
})

test("the children of a leader that had exited are noted as one stopped tree, not one note each", { skip: supported, timeout: 20000 }, async (t) => {
  const setup = await team(t)
  const root = setup.store.workspace
  // An agent's Bash call in a process group of its own (its leader) starts two servers and ends;
  // they go on under launchd, in that group.
  const leader = spawn(process.execPath, ["-e", `const { spawn } = require("node:child_process")
    const servers = [0, 1].map(() => spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }))
    servers.forEach((server) => server.unref())
    process.stdout.write(servers.map((server) => server.pid).join(" "))`],
  { cwd: root, detached: true, stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, [SERVICE_VARIABLE]: serviceMarker({ project: root, kind: "agent", session: "ses_coord", call: "call_1", owner: "1:1" }) } })
  const ended = once(leader, "exit")
  const [chunk] = await once(leader.stdout, "data")
  const servers = String(chunk).trim().split(" ").map(Number)
  // Should the test fail before they are stopped, each is killed while its pid is still that server.
  const starts = new Map(await Promise.all(servers.map(async (pid) => [pid, await processStarted(pid)])))
  t.after(async () => {
    for (const pid of servers) if (starts.get(pid) !== undefined && await processStarted(pid) === starts.get(pid)) process.kill(pid, "SIGKILL")
  })
  await ended
  const listed = async () => (await markedProcesses(projectKey(root))).filter((item) => servers.includes(item.pid))
  // Linux may hand them to a subreaper (systemd --user) rather than to init.
  for (let waited = 0; waited < 3000 && (await listed()).some((item) => item.ppid === leader.pid); waited += 50) await delay(50)
  assert.deepEqual((await listed()).map((item) => [item.ppid === leader.pid, item.group]), servers.map(() => [false, leader.pid]), "both left their ended parent, in the ended call's group")
  await stopLeftovers(setup.store, { sweep: true })
  const notes = (await readTeamLog(setup.store.directory)).filter((entry) => entry.type === "note" && /^(Stopped|Could not stop)/.test(entry.detail ?? ""))
  assert.equal(notes.length, 1, JSON.stringify(notes.map((entry) => entry.detail)))
  assert.match(notes[0].detail, /^Stopped main's process \d+ \(.*, 2 processes\) left running by a NurelCode session that has ended$/)
  for (const pid of servers) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" })
})

test("at quit, one tree's note holds both of an ended call's servers while the line says which one stopped and which one could not be", { skip: supported, timeout: 20000 }, async (t) => {
  const setup = await team(t)
  const root = setup.store.workspace
  const elsewhere = await scratch(t)
  // One server exits on TERM; the other outlives it and moves to another project, so it is not killed.
  const leader = spawn(process.execPath, ["-e", `const { spawn } = require("node:child_process")
    const servers = [${JSON.stringify("setInterval(() => {}, 1000)")}, ${JSON.stringify(`process.on("SIGTERM", () => process.chdir(${JSON.stringify(elsewhere)})); setInterval(() => {}, 1000)`)}]
      .map((script) => spawn(process.execPath, ["-e", script], { stdio: "ignore" }))
    servers.forEach((server) => server.unref())
    process.stdout.write(servers.map((server) => server.pid).join(" "))`],
  { cwd: root, detached: true, stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, [SERVICE_VARIABLE]: serviceMarker({ project: root, kind: "agent", session: "ses_coord", call: "call_1", owner: "1:1" }) } })
  const ended = once(leader, "exit")
  const [chunk] = await once(leader.stdout, "data")
  const [plain, moving] = String(chunk).trim().split(" ").map(Number)
  const starts = new Map(await Promise.all([plain, moving].map(async (pid) => [pid, await processStarted(pid)])))
  t.after(async () => {
    for (const pid of [plain, moving]) if (starts.get(pid) !== undefined && await processStarted(pid) === starts.get(pid)) process.kill(pid, "SIGKILL")
  })
  await ended
  for (let waited = 0; waited < 3000 && (await markedProcesses(projectKey(root))).some((item) => item.ppid === leader.pid); waited += 50) await delay(50)
  const line = await stopSessionLeftovers(root, "1:1")
  assert.equal(line, `Stopped 1 process your agents left running: node (pid ${plain}). Could not stop node (pid ${moving}), which your agents left running: stop it by pid.`)
  assert.throws(() => process.kill(plain, 0), { code: "ESRCH" })
  assert.equal(await processStarted(moving), starts.get(moving), "the server that moved to another project still runs")
  const notes = (await readTeamLog(setup.store.directory)).filter((entry) => entry.type === "note" && /^(Stopped|Could not stop)/.test(entry.detail ?? ""))
  assert.equal(notes.length, 1, JSON.stringify(notes.map((entry) => entry.detail)))
  assert.match(notes[0].detail, /^Could not stop main's process \d+ \(.*, 2 processes\) when NurelCode exited: it outlived TERM and was then no longer what it was stopped for, so it was not killed$/)
})
