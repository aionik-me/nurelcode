import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, utimes, writeFile } from "node:fs/promises"
import path from "node:path"
import { PassThrough } from "node:stream"
import { setImmediate } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { commandHelp } from "../src/help.js"
import { RUNTIME } from "../src/engine/index.js"
import { saveRegistry } from "../src/registry.js"
import { listingLines, pickSession } from "../src/session-picker.js"
import { hostFiles } from "../src/host.js"
import { launcherState } from "../src/signals.js"
import { processStarted } from "../src/processes.js"
import { hostFolder } from "../src/companion-ssh.js"
import { createScreen } from "../src/ui/terminal-screen.js"
import { launcherScript } from "../src/shortcut.js"
import { removeLast } from "./fixtures/remove-last.js"
import { team } from "./fixtures/team-mail.js"

const entry = fileURLToPath(new URL("../src/entry.js", import.meta.url))
const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
const NOW = Date.now()

// A machine standing in for both the Mac and HOST: a home of its own with NurelCode's session database
// (the runtime's session table, as much of it as the host reads), a registry whose model servers are a
// closed loopback port, a stand-in runtime that serves and attaches as the runtime does, and nurelcode
// installed there by setup's own launcher script. Short paths: ssh's sockets must fit macOS's 104 bytes.
async function machine(t) {
  const root = await realpath(await mkdtemp("/tmp/nr-"))
  const [home, hostBin, macBin, mac, projA, projB, worktree] = ["home", "host-bin", "mac-bin", "mac", "projA", "projB", "wt"].map((name) => path.join(root, name))
  await Promise.all([home, hostBin, macBin, mac, projA, projB, worktree].map((folder) => mkdir(folder, { recursive: true, mode: 0o700 })))
  // Hosts the test started end with it, a failed test's too: the stand-in runtime ends once its
  // launcher is gone, and a host once its record or project is (src/host.js watchHostRecord).
  t.after(async () => {
    const hosts = path.join(home, ".local", "state", "nurelcode", "hosts")
    const records = await Promise.all((await readdir(hosts).catch(() => [])).filter((item) => item.endsWith(".json"))
      .map((name) => readFile(path.join(hosts, name), "utf8").then(JSON.parse).catch(() => ({}))))
    // The host's own stop verifies its saved identity before signalling a possibly reused pid.
    for (const record of records.filter((item) => typeof item.workspace === "string"))
      await run(["--registry", registry, "host", "stop", "--yes", record.workspace], { ...env, PATH: `${hostBin}:/usr/bin:/bin` })
    // One the stop refused (its start could not be read under load) or left running goes with its
    // whole group, its runtime too, while its pid is still that host.
    for (const record of records.filter((item) => Number.isSafeInteger(item.pid) && item.started !== undefined))
      if (await launcherState(`${record.pid}:${record.started}`) === "running") try { process.kill(-record.pid, "SIGKILL") } catch {}
    await rm(root, { recursive: true, force: true })
  })
  const data = structuredClone(example)
  Object.assign(data.providers.lan.models.glm, { id: "glm", context: 131072, contextMode: "manual" })
  delete data.providers.openrouter
  for (const provider of Object.values(data.providers)) {
    provider.baseURL = "http://127.0.0.1:9/v1"
    delete provider.apiKeyEnv
  }
  data.specialists = Object.fromEntries(Object.entries(data.specialists).filter(([, item]) => !item.model?.startsWith("openrouter/")))
  const registry = path.join(root, "workflow.json")
  await saveRegistry(registry, data)
  await seedSessions(path.join(home, ".local", "share", "nurelcode", "runtime", "opencode.db"), [
    { id: "ses_a", directory: projA, title: "Fix the scroll state", updated: NOW - 120000 },
    { id: "ses_a1", parent: "ses_a", directory: projA, title: "Child session - 2026-11-01T10:00:00.000Z", updated: NOW - 1000 },
    { id: "ses_w1", parent: "ses_a1", directory: worktree, title: "coder", updated: NOW },
    { id: "ses_b", directory: projB, title: "New session - 2026-11-01T10:00:00.000Z", updated: NOW - 3 * 3600000 },
    { id: "ses_old", directory: projA, title: "Archived work", updated: NOW - 60000, archived: NOW },
  ])
  const runtimeLog = path.join(root, "runtime.jsonl")
  const busy = path.join(root, "busy.json")
  const restart = path.join(root, "restart")
  // Quitting with "End this session", as the terminal UI asks for it (src/tui-app.jsx).
  const end = path.join(root, "end")
  const slow = path.join(root, "slow")
  const toggle = path.join(root, "toggle")
  const hold = path.join(root, "hold")
  // A UI that ran for 25 hours, as its run's attach record (dated at the attach's start) shows it.
  const aged = path.join(root, "aged")
  const screen = path.join(root, "screen")
  const runtime = path.join(root, "runtime.cjs")
  await writeFile(runtime, `#!${process.execPath}
const fs = require("fs"), http = require("http")
const args = process.argv.slice(2)
if (args.includes("--version")) {
  // A slow start, as a runtime upgrade makes one.
  if (fs.existsSync(${JSON.stringify(slow)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500)
  console.log(${JSON.stringify(RUNTIME.version)})
  process.exit(0)
}
const record = (entry) => fs.appendFileSync(${JSON.stringify(runtimeLog)}, JSON.stringify(entry) + "\\n")
const auth = "Basic " + Buffer.from(process.env.OPENCODE_SERVER_USERNAME + ":" + process.env.OPENCODE_SERVER_PASSWORD).toString("base64")
// Ends with its launcher, as the runtime does, and with the test.
const parent = process.ppid
setInterval(() => { if (process.ppid !== parent || !fs.existsSync(${JSON.stringify(root)})) process.exit(0) }, 100)
if (args[0] === "serve") {
  // A second host waits until this runtime has actually opened the shared session database.
  if (process.env.TEST_SESSION_FILE) fs.openSync(process.env.TEST_SESSION_FILE, "r")
  http.createServer((request, response) => {
    if (request.headers.authorization !== auth) { response.statusCode = 401; return response.end() }
    if (!request.url.startsWith("/session/status?")) { response.statusCode = 404; return response.end() }
    response.setHeader("content-type", "application/json")
    response.end(fs.existsSync(${JSON.stringify(busy)}) ? fs.readFileSync(${JSON.stringify(busy)}) : "{}")
  }).listen(Number(args[args.indexOf("--port") + 1]), args[args.indexOf("--hostname") + 1], () => record({ mode: "serve", args, pid: process.pid, cwd: process.cwd(), inherited: process.env.NURELCODE_HOST_RECORD ?? null, theme: process.env.NURELCODE_THEME ?? null, token: process.env.NURELCODE_COMPANION_TOKEN ?? null,
    // Whether the configuration it serves is a terminal UI's (the live-config plugin's launch.terminal).
    terminal: JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).plugin.find((entry) => Array.isArray(entry) && entry[0].endsWith("/live-config-plugin.js"))?.[1].launch.terminal ?? null }))
} else if (args[0] === "attach") {
  // The terminal UI's exit hook (src/team-exit.js), installed from this UI's environment as the plugin
  // does: on quit it would run each disposer it registered.
  const disposers = []
  const exit = import(${JSON.stringify(new URL("../src/team-exit.js", import.meta.url).href)}).then((teamExit) => teamExit.installTeamExit(
    { lifecycle: { onDispose: (dispose) => disposers.push(dispose) }, kv: { get: () => ({}) } }, process.env.NUREL_WORKSPACE,
    { ownership: process.env.NUREL_WORKFLOW_RUNTIME_OWNERSHIP, parentPID: process.env.NUREL_WORKFLOW_RUNTIME_PARENT, presence: process.env.NUREL_WORKFLOW_TEAM_PRESENCE }))
  Promise.all([fetch(args[1] + "/session/status?directory=" + encodeURIComponent(args[args.indexOf("--dir") + 1]), { headers: { authorization: auth } }), exit]).then(([response]) => {
    // The look it starts in: the runtime's theme and the plugin's look in its TUI config, and the glyphs asked for.
    const tui = process.env.OPENCODE_TUI_CONFIG ? JSON.parse(fs.readFileSync(process.env.OPENCODE_TUI_CONFIG, "utf8")) : undefined
    const options = tui?.plugin[0][1] ?? {}
    // What the UI has on screen, as the plugin keeps it for the attach of the same run after a drop.
    if (options.screen && fs.existsSync(${JSON.stringify(screen)})) { fs.writeFileSync(options.screen, fs.readFileSync(${JSON.stringify(screen)})); fs.rmSync(${JSON.stringify(screen)}) }
    // A UI ended by a signal says so.
    process.on("SIGTERM", () => { record({ mode: "ended", pid: process.pid, signal: "SIGTERM" }); process.exit(143) })
    record({ mode: "attach", at: Date.now(), pid: process.pid, draft: options.draft ?? null, kept: options.screen ?? null, args, cwd: process.cwd(), status: response.status, tuiConfig: process.env.OPENCODE_TUI_CONFIG, workspace: process.env.NUREL_WORKSPACE, relaunch: process.env.NUREL_WORKFLOW_RELAUNCH,
      theme: tui?.theme ?? null, look: tui?.plugin[0][1].look ?? null, glyphs: process.env.NURELCODE_GLYPHS ?? null,
      opened: tui?.plugin[0][1].open ?? null, host: tui?.plugin[0][1].host ?? null, state: process.env.XDG_STATE_HOME,
      settings: (() => { try { return JSON.parse(fs.readFileSync(require("path").join(process.env.XDG_STATE_HOME, "opencode", "kv.json"), "utf8")) } catch { return null } })(),
      ownership: process.env.NUREL_WORKFLOW_RUNTIME_OWNERSHIP, parent: process.env.NUREL_WORKFLOW_RUNTIME_PARENT, ppid: String(process.ppid), exitHooks: disposers.length,
      // Whether the saved key a provider reads reached it, never the key.
      keyed: process.env.NUREL_HOST_FIXTURE_KEY === "host-fixture-key", hosted: process.env.NURELCODE_HOSTED_UI ?? null, token: process.env.NURELCODE_COMPANION_TOKEN ?? null })
    // /restart, as the terminal UI asks for it: the session on screen in the relaunch file, then quit.
    if (fs.existsSync(${JSON.stringify(restart)})) { fs.rmSync(${JSON.stringify(restart)}); fs.writeFileSync(process.env.NUREL_WORKFLOW_RELAUNCH, tui.plugin[0][1].open) }
    if (fs.existsSync(${JSON.stringify(end)})) { fs.rmSync(${JSON.stringify(end)}); fs.writeFileSync(process.env.NUREL_WORKFLOW_RELAUNCH, "!stop") }
    // The user changes a setting in this UI, as the runtime saves it: its whole settings file again.
    if (fs.existsSync(${JSON.stringify(toggle)})) {
      fs.rmSync(${JSON.stringify(toggle)})
      const file = require("path").join(process.env.XDG_STATE_HOME, "opencode", "kv.json")
      fs.writeFileSync(file + ".tmp", JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), timestamps: "show" }))
      fs.renameSync(file + ".tmp", file)
    }
    if (options.screen && fs.existsSync(${JSON.stringify(aged)})) {
      fs.rmSync(${JSON.stringify(aged)})
      const started = new Date(Date.now() - 25 * 3600000)
      fs.utimesSync(options.screen.replace(/\\.screen\\.json$/, ".json"), started, started)
    }
    // A UI that stays on until it is ended, once.
    if (fs.existsSync(${JSON.stringify(hold)})) return fs.rmSync(${JSON.stringify(hold)})
    process.exit(0)
  })
}
`, { mode: 0o755 })
  await writeFile(path.join(hostBin, "nurelcode"), launcherScript({ runtime, registry, node: process.execPath, entry }), { mode: 0o755 })
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:XDG_|SSH_|TMUX$|STY$|NURELCODE_|NUREL_)/.test(name)))
  Object.assign(env, { HOME: home, NURELCODE_KEY_STORE: "file", NURELCODE_COMPANION_FAKE: mac, SHELL: "/usr/bin/false" })
  const runs = async () => (await readFile(runtimeLog, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line))
  const hostRecord = async (folder) => {
    const hosts = path.join(home, ".local", "state", "nurelcode", "hosts")
    for (const name of (await readdir(hosts).catch(() => [])).filter((item) => item.endsWith(".json"))) {
      const record = JSON.parse(await readFile(path.join(hosts, name), "utf8"))
      if (record.workspace === folder) return record
    }
    return undefined
  }
  return { root, home, hostBin, macBin, mac, projA, projB, worktree, registry, runtime, busy, restart, end, slow, toggle, hold, aged, screen, env, runs, hostRecord }
}

// The runtime's session table with the columns the host reads. node:sqlite may need its flag here.
function seedSessions(file, rows) {
  execFileSync("mkdir", ["-p", path.dirname(file)])
  execFileSync(process.execPath, ["--experimental-sqlite", "--disable-warning=ExperimentalWarning", "-e", `
const { DatabaseSync } = require("node:sqlite")
const database = new DatabaseSync(process.argv[1])
database.exec("CREATE TABLE session (id text PRIMARY KEY, project_id text NOT NULL, parent_id text, directory text NOT NULL, title text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, time_archived integer)")
const insert = database.prepare("INSERT INTO session VALUES (?, 'project', ?, ?, ?, ?, ?, ?)")
for (const row of JSON.parse(process.argv[2])) insert.run(row.id, row.parent ?? null, row.directory, row.title, row.updated, row.updated, row.archived ?? null)
database.close()`, file, JSON.stringify(rows)])
}

// More sessions in a table seedSessions made.
function addSessions(file, rows) {
  execFileSync(process.execPath, ["--experimental-sqlite", "--disable-warning=ExperimentalWarning", "-e", `
const { DatabaseSync } = require("node:sqlite")
const database = new DatabaseSync(process.argv[1])
const insert = database.prepare("INSERT INTO session VALUES (?, 'project', ?, ?, ?, ?, ?, ?)")
for (const row of JSON.parse(process.argv[2])) insert.run(row.id, row.parent ?? null, row.directory, row.title, row.updated, row.updated, row.archived ?? null)
database.close()`, file, JSON.stringify(rows)])
}

async function run(args, env, { input, cwd } = {}) {
  const child = spawn(process.execPath, [entry, ...args], { env, cwd, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] })
  if (input !== undefined) child.stdin.end(input)
  const output = { stdout: "", stderr: "" }
  child.stdout.on("data", (chunk) => { output.stdout += chunk })
  child.stderr.on("data", (chunk) => { output.stderr += chunk })
  const [code] = await once(child, "close")
  return { code, ...output }
}

// What `read` finds once it finds anything, asked every 50 ms for at most 20 s.
async function until(read) {
  for (const deadline = Date.now() + 20000; Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 50))) {
    const found = await read()
    if (found) return found
  }
  throw new Error("Not found within 20 s")
}

const answersWith = async (record, password) => (await fetch(`${record.url}/session/status?directory=${encodeURIComponent(record.workspace)}`,
  { headers: { authorization: `Basic ${Buffer.from(`nurelcode:${password}`).toString("base64")}` } })).status

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// A stand-in ssh: the shared connection (ControlMaster=yes) holds its socket until it is ended;
// -O forward -R links the remote socket to the companion's, as sshd's listener would reach it; a
// command through the shared connection runs on this machine as HOST's shell runs it, with HOST's PATH.
// nurelcode ssh's own connection (ControlMaster=auto) holds its socket while its command runs.
// Files in the test's folder script a bad network: "drop" makes the next session (an attach, or
// nurelcode ssh's command) lose its connection once it ran, as a reset link does, its shared connection
// ending with it; "raw" makes that session leave the terminal raw and on the alternate screen, as a
// terminal UI cut off does (or with what it holds written, when anything); "late" makes a process it
// started write on to its output after the drop; "then" holds what every
// connection after the drop fails with, and "refuse" what each connection fails with now; "stall" makes
// every connection after the drop wait at its sign-in (a password asked for) until it is ended;
// "created" holds sessions the dropped session started; "linger" makes the next attach lose its link
// once its UI kept its screen, while it runs on, as an attach does whose sshd has not noticed yet.
// Each call's arguments are a line of ssh.jsonl, and each exit appends which path ended it,
// { pid, exit, reason, signal, command }: ssh answers 255 for many causes, and a 255 in a run that
// should pass names its own (sshTail).
async function standInSsh(box, hostPath) {
  const log = sshLog(box)
  const database = path.join(box.home, ".local", "share", "nurelcode", "runtime", "opencode.db")
  await writeFile(path.join(box.macBin, "ssh"), `#!${process.execPath}
const fs = require("fs"), net = require("net"), path = require("path"), { spawn, spawnSync } = require("child_process")
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n")
let ended = { reason: "finished", signal: null }
process.on("exit", (code) => fs.existsSync(${JSON.stringify(box.root)}) && fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, exit: code, ...ended, command: args.at(-1)?.slice(0, 160) }) + "\\n"))
const end = (status, reason, signal = null) => {
  ended = { reason, signal }
  process.exit(status)
}
const file = (name) => path.join(${JSON.stringify(box.root)}, name)
const option = (name) => args.find((arg, index) => args[index - 1] === "-o" && arg.startsWith(name + "="))?.slice(name.length + 1)
const master = option("ControlPath")
// What a command NurelCode sent asks HOST's sh to run (src/companion-ssh.js remoteScript), printf's escapes read.
const sent = (args.at(-1) ?? "").replace(/\\\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)))
// With -t the command's error output joins its output, as the terminal sshd gives it carries both.
const run = (command) => {
  const result = spawnSync("/bin/sh", ["-c", command], { stdio: args.includes("-t") ? ["inherit", "inherit", 1] : "inherit", env: { ...process.env, PATH: ${JSON.stringify(hostPath)} } })
  // A signal or failed spawn has no exit status; keep its cause before mapping it to ssh's failure.
  if (result.status === null) process.stderr.write("stand-in ssh: command has no exit status " + JSON.stringify({ signal: result.signal, error: result.error?.code ?? null }) + "\\n")
  return result
}
// The link going: what the session had started stays, the terminal is left as it was, later connections fail as told.
const drop = () => {
  fs.rmSync(file("drop"))
  if (fs.existsSync(file("then"))) fs.renameSync(file("then"), file("refuse"))
  if (fs.existsSync(file("stall"))) fs.renameSync(file("stall"), file("stalled"))
  if (fs.existsSync(file("created"))) spawnSync(${JSON.stringify(process.execPath)}, ["--experimental-sqlite", "--disable-warning=ExperimentalWarning", "-e", \`
const { DatabaseSync } = require("node:sqlite")
const database = new DatabaseSync(${JSON.stringify(database)})
const insert = database.prepare("INSERT INTO session VALUES (?, 'project', NULL, ?, ?, ?, ?, NULL)")
for (const row of JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))) insert.run(row.id, row.directory, row.title, row.updated, row.updated)
database.close()\`, file("created")])
  if (fs.existsSync(file("raw"))) {
    spawnSync("stty", ["raw", "-echo"], { stdio: ["inherit", "ignore", "ignore"] })
    process.stdout.write(fs.readFileSync(file("raw"), "utf8") || "\\x1b[?1049h\\x1b[?1000h")
  }
  // A process the session started holds its output open past the drop, writing on until it cannot.
  if (fs.existsSync(file("late"))) spawn(process.execPath, ["-e", "process.stdout.on('error', () => process.exit(0)); const each = setInterval(() => process.stdout.write('LATE.'), 100); setTimeout(() => clearInterval(each), 3000)"],
    { stdio: ["ignore", "inherit", "ignore"], detached: true }).unref()
}
const refused = () => {
  if (!fs.existsSync(file("refuse"))) return
  process.stderr.write(fs.readFileSync(file("refuse"), "utf8"))
  end(255, "refused, as the test's refuse file says")
}
if (option("ControlMaster") === "yes") {
  if (args.at(-1) === "nowhere") { console.error("ssh: Could not resolve hostname nowhere: nodename nor servname provided, or not known"); end(255, "unknown host") }
  refused()
  fs.writeFileSync(file("master.pid"), String(process.pid))
  setInterval(() => { if (!fs.existsSync(${JSON.stringify(box.root)})) end(0, "the test's folder is gone") }, 100)
  // Still signing in (a password asked for): no shared connection yet, until ssh is ended.
  const server = fs.existsSync(file("stalled")) ? undefined : net.createServer().listen(master)
  process.on("SIGTERM", () => server ? server.close(() => end(0, "shared connection stopped", "SIGTERM")) : end(255, "stopped while signing in", "SIGTERM"))
  // A closed terminal's hangup ends ssh -N with 255, saying nothing.
  process.on("SIGHUP", () => end(255, "shared connection hung up", "SIGHUP"))
  process.on("SIGUSR1", () => { process.stderr.write("Read from remote host box: Connection reset by peer\\r\\n"); server.close(() => end(255, "shared connection reset by an attach's drop", "SIGUSR1")) })
} else if (option("ControlMaster") === "auto") {
  refused()
  const server = net.createServer().listen(master)
  // Signed in: the companion sees the connection before the command runs.
  setTimeout(() => {
    const result = run(args.at(-1))
    if (fs.existsSync(file("drop"))) {
      drop()
      process.stderr.write("Connection to box closed by remote host.\\r\\n")
      server.close(() => end(255, "dropped after its command, as the test's drop file says"))
      return
    }
    server.close(() => end(result.status ?? 255, result.status === null ? "its command has no exit status" : "its command ended", result.signal ?? result.error?.code ?? null))
  }, 400)
} else if (args.includes("-O")) {
  if (args.includes("-R")) { const [target, socket] = args[args.indexOf("-R") + 1].split(":"); fs.symlinkSync(socket, target) }
} else {
  if (!fs.existsSync(master)) { console.error("stand-in ssh: no shared connection"); end(255, "no shared connection at " + master) }
  // OpenSSH's client of a shared connection ends with 255 on a hangup, Ctrl+C or TERM, whatever HOST's
  // command does, and with a terminal (-t) always says so last.
  for (const name of ["SIGHUP", "SIGINT", "SIGTERM"]) process.on(name, () => end(255, "signalled", name))
  process.on("exit", () => { if (args.includes("-t")) fs.writeSync(2, "Shared connection to box closed.\\r\\n") })
  const command = spawn("/bin/sh", ["-c", args.at(-1)], { stdio: args.includes("-t") ? ["inherit", "inherit", 1] : "inherit", env: { ...process.env, PATH: ${JSON.stringify(hostPath)} } })
  if (sent.includes("set -- 'host' 'attach'") && fs.existsSync(file("linger"))) {
    fs.rmSync(file("linger"))
    const kept = setInterval(() => {
      if (fs.existsSync(file("screen"))) return
      clearInterval(kept)
      fs.appendFileSync(file("lingering"), String(command.pid) + "\\n")
      process.kill(Number(fs.readFileSync(file("master.pid"), "utf8")), "SIGUSR1")
      process.stderr.write("Read from remote host box: Connection reset by peer\\r\\n")
      end(255, "attach lost its link once its UI kept its screen, as the test's linger file says")
    }, 50)
  }
  command.once("exit", (status, signal) => {
    if (sent.includes("set -- 'host' 'attach'") && fs.existsSync(file("drop"))) {
      drop()
      process.kill(Number(fs.readFileSync(file("master.pid"), "utf8")), "SIGUSR1")
      process.stderr.write("Read from remote host box: Connection reset by peer\\r\\n")
      end(255, "attach dropped, as the test's drop file says")
    }
    end(status ?? 255, status === null ? "its command was signalled" : "its command ended", signal)
  })
}
`, { mode: 0o755 })
  return async () => (await readFile(log, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((entry) => Array.isArray(entry))
}

const sshLog = (box) => path.join(box.root, "ssh.jsonl")

// What a command NurelCode sent asks HOST's sh to run (src/companion-ssh.js remoteScript): what printf
// prints back, its escapes read.
const sent = (command) => command.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(Number.parseInt(octal, 8)))

// The stand-in ssh's last calls and exits, for an assertion's message.
async function sshTail(box) {
  const lines = (await readFile(sshLog(box), "utf8").catch(() => "")).split("\n").filter(Boolean)
  return `\nssh.jsonl, last ${Math.min(lines.length, 12)} of ${lines.length} lines:\n${lines.slice(-12).join("\n")}`
}

// SESSIONS_LOG on the stand-in Mac: its lines, and its file mode.
async function sessionsLog(box) {
  const file = path.join(box.home, ".local", "state", "nurelcode", "ssh-sessions.log")
  const text = await readFile(file, "utf8")
  return { text, mode: (await stat(file)).mode & 0o777, ended: text.split("\n").filter((line) => line.includes(" class=")), diagnosed: text.split("\n").filter((line) => line.includes(" diagnosis ")) }
}

// The run a line of SESSIONS_LOG belongs to.
const runOf = (line) => / run=([0-9a-f]{8}) /.exec(line)?.[1]

const KEEPALIVE = ["-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4", "-o", "TCPKeepAlive=yes", "-o", "ConnectTimeout=10"]
const masters = (calls) => calls.filter((args) => args.includes("ControlMaster=yes") || args.includes("ControlMaster=auto"))

test("host list --json lists the newest root sessions with their projects, from the session database alone", async (t) => {
  const box = await machine(t)
  const listed = await run(["host", "list", "--json"], box.env)
  assert.equal(listed.code, 0, listed.stderr)
  const listing = JSON.parse(listed.stdout)
  assert.equal(listing.v, 1)
  assert.equal(listing.home, box.home)
  assert.equal(listing.runs, true, "its attach takes nurelcode remote's run")
  assert.deepEqual(listing.sessions.map((session) => [session.id, session.title, session.directory, session.working, session.host]),
    [["ses_a", "Fix the scroll state", box.projA, 0, false], ["ses_b", "", box.projB, 0, false]], "archived and child sessions are left out; a placeholder title is none")
  assert.deepEqual(listing.projects.map((project) => [project.directory, project.updated, project.host]), [[box.projA, NOW - 120000, null], [box.projB, NOW - 3 * 3600000, null]])
  const text = await run(["host", "list"], box.env)
  assert.match(text.stdout, /^1 {2}Fix the scroll state +.*projA +2 min ago$/m)
  assert.match(text.stdout, /^2 {2}\(untitled\) +.*projB +3 h ago$/m)
  // It lists every project's sessions: a folder named there is refused, never dropped.
  const named = await run(["host", "list", "/nonexistent"], box.env)
  assert.equal(named.code, 1)
  assert.match(named.stderr, /host list takes no folder, not "\/nonexistent": it lists the sessions of every project on this machine/)
})

test("a run's file older than a day goes at the next run's attach even when it cannot be read, and another user's ~NAME is refused, never taken as a folder", async (t) => {
  const box = await machine(t)
  const hosts = path.join(box.home, ".local", "state", "nurelcode", "hosts")
  await mkdir(hosts, { recursive: true })
  const damaged = path.join(hosts, "run-0badc0de.json")
  const fresh = path.join(hosts, "run-0badc0df.json")
  await writeFile(damaged, "{\"v\": 1, \"pid\":")
  await writeFile(fresh, "{\"v\": 1, \"pid\":")
  const days = new Date(Date.now() - 2 * 86400000)
  await utimes(damaged, days, days)
  const attached = await run(["--registry", box.registry, "host", "attach", "--run", "12345678", "--new", box.projA], { ...box.env, NURELCODE_RUNTIME: box.runtime })
  assert.equal(attached.code, 0, attached.stderr)
  assert.equal(existsSync(damaged), false, "the old unreadable run file is gone")
  assert.equal(existsSync(fresh), true, "a recent one may still be mid-write: it stays")
  const other = await run(["host", "status", "~somebody-else/project"], box.env)
  assert.equal(other.code, 1)
  assert.match(other.stderr, /^~somebody-else\/project: NurelCode cannot tell where ~somebody-else is on this machine; name the folder by its full path\n/)
})

test("host attach refuses a missing parent or an archived session, a scripted -c or -s refuses beside the host serving it, and host list says why it cannot read the database", async (t) => {
  const box = await machine(t)
  const database = path.join(box.home, ".local", "share", "nurelcode", "runtime", "opencode.db")
  addSessions(database, [{ id: "ses_lost", parent: "ses_missing", directory: box.projA, title: "Orphan", updated: NOW }])
  const child = await run(["--registry", box.registry, "host", "attach", "--session", "ses_lost"], box.env)
  assert.equal(child.code, 1)
  assert.match(child.stderr, /parent session is missing/)
  const archived = await run(["--registry", box.registry, "host", "attach", "--session", "ses_old"], box.env)
  assert.match(archived.stderr, /Session ses_old is archived/)
  // A host of projA runs (this process stands for its launch).
  const record = hostFiles(box.projA, box.env).record
  await mkdir(path.dirname(record), { recursive: true })
  await writeFile(record, JSON.stringify({ v: 1, workspace: box.projA, pid: process.pid, started: await processStarted(process.pid), url: "http://127.0.0.1:9" }))
  for (const args of [["run", "-c", "--workspace", box.projA], ["run", "-s", "ses_a", "--workspace", box.projB], ["run", "--workspace", box.projA, "--", "run", "-c", "hello"]]) {
    const beside = await run(["--registry", box.registry, ...args], box.env)
    assert.equal(beside.code, 1, args.join(" "))
    assert.match(beside.stderr, /NurelCode's host for .*projA runs \(pid \d+\) and serves .*a second runtime on it would overwrite the host's replies/, args.join(" "))
  }
  await rm(record)
  // A session whose folder was moved or removed is listed, saying so.
  addSessions(database, [{ id: "ses_moved", directory: path.join(box.root, "moved-away"), title: "Before the move", updated: NOW - 1000 }])
  const moved = await run(["host", "list", "--json"], box.env)
  assert.deepEqual(JSON.parse(moved.stdout).sessions.map((session) => [session.id, session.gone ?? false]), [["ses_moved", true], ["ses_a", false], ["ses_b", false]])
  assert.match((await run(["host", "list"], box.env)).stdout, /^1 {2}Before the move .*moved-away +just now +folder gone$/m)
  await writeFile(database,"not a database at all, and long enough to be read as one".repeat(100))
  const listed = await run(["host", "list", "--json"], box.env)
  assert.equal(listed.code, 0, listed.stderr)
  const listing = JSON.parse(listed.stdout)
  assert.deepEqual(listing.sessions, [])
  assert.match(listing.problem, /^NurelCode's session database could not be read: /)
  const text = await run(["host", "list"], box.env)
  assert.match(text.stderr, /NurelCode's session database could not be read/)
})

test("host status reports working coders even when the main session is idle", async (t) => {
  const box = await machine(t)
  const project = await team(t)
  const started = await run(["--registry", box.registry, "host", "start", project.workspace], { ...box.env, NURELCODE_RUNTIME: box.runtime })
  assert.equal(started.code, 0, started.stderr)
  const status = await run(["host", "status", project.workspace], box.env)
  assert.match(status.stdout, /1 coder task working/)
  const kept = await run(["host", "stop", project.workspace], box.env)
  assert.match(kept.stderr, /Nothing stopped: 1 coder task is working/)
})

test("host start is idempotent and loopback-only; attach runs the terminal UI on the session; the host outlives it, restarts for /restart, and stops", async (t) => {
  const box = await machine(t)
  const started = await run(["--registry", box.registry, "host", "start", box.projA], { ...box.env, NURELCODE_RUNTIME: box.runtime })
  assert.equal(started.code, 0, started.stderr)
  assert.match(started.stdout, /NurelCode's host for .*projA started on 127\.0\.0\.1:\d+ \(pid \d+\)/)
  const record = await box.hostRecord(box.projA)
  assert.ok(record && alive(record.pid), "its record names a live launch")
  const serving = (await box.runs()).filter((item) => item.mode === "serve")
  assert.deepEqual(serving.map((item) => item.args.slice(0, 3)), [["serve", "--hostname", "127.0.0.1"]], "one server, on loopback only")
  assert.equal(serving[0].cwd, box.projA)
  assert.equal(serving[0].inherited, null, "what names the host's record reaches no process under it")
  // It serves NurelCode's terminal UIs, where every model choice goes through NurelCode: main's turn
  // runs on main as saved, never on a model the runtime's prompt remembers (src/live-config-plugin.js).
  assert.equal(serving[0].terminal, true)
  assert.equal(await answersWith(record, record.password), 200)
  assert.equal(await answersWith(record, "guess"), 401, "only those holding its password")
  // A second start, a status and a list find the same host.
  const again = await run(["--registry", box.registry, "host", "start", box.projA], { ...box.env, NURELCODE_RUNTIME: box.runtime })
  assert.match(again.stdout, new RegExp(`runs on 127\\.0\\.0\\.1:${record.port} \\(pid ${record.pid}\\)`))
  assert.equal((await box.runs()).filter((item) => item.mode === "serve").length, 1, "the second start reused the first")
  await writeFile(box.busy, JSON.stringify({ ses_a1: { type: "busy" } }))
  const status = await run(["host", "status", box.projA], box.env)
  assert.match(status.stdout, /runs on 127\.0\.0\.1:\d+ .*1 session working/)
  const listing = JSON.parse((await run(["host", "list", "--json"], box.env)).stdout)
  assert.deepEqual(listing.sessions.map((session) => [session.id, session.working, session.host]), [["ses_a", 1, true], ["ses_b", 0, false]], "the subagent at work counts for its root session")
  assert.deepEqual(listing.projects[0].host, { up: true, tasks: 0 })
  // The terminal UI attaches to that host on the session, and its quitting leaves the host running.
  const attached = await run(["--registry", box.registry, "host", "attach", "--session", "ses_a"], { ...box.env, NURELCODE_RUNTIME: box.runtime })
  assert.equal(attached.code, 0, attached.stderr)
  const ui = (await box.runs()).filter((item) => item.mode === "attach")
  // The plugin opens the session (src/tui.jsx), so the UI draws before the host has answered for it.
  assert.deepEqual(ui.map((item) => [item.args, item.opened]), [[["attach", record.url, "--dir", box.projA], "ses_a"]])
  assert.deepEqual(ui[0].host, { agents: 1 }, "the subagent at work, which its loading view counts")
  assert.match(record.url, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(ui[0].status, 200, "it reached the host with the password from its environment, never its command line")
  assert.equal(ui[0].workspace, box.projA)
  assert.ok(ui[0].tuiConfig && ui[0].relaunch, "it starts with NurelCode's terminal UI plugin and a relaunch file of its own")
  // Its attach gives it attached ownership bound to that attach as its parent, never the host launch's own.
  assert.equal(ui[0].ownership, "attached")
  assert.equal(ui[0].parent, ui[0].ppid, "bound to the attach that started it")
  assert.notEqual(ui[0].parent, String(record.pid))
  assert.equal(ui[0].exitHooks, 0, "quitting it neither waits out a team drain nor stops the host's team")
  // What the host's UIs read lives beside its record, which no cleaning of temporary folders reaches.
  const hosts = path.join(box.home, ".local", "state", "nurelcode", "hosts")
  assert.equal(path.dirname(path.dirname(ui[0].tuiConfig)), hosts)
  assert.equal(path.dirname(record.env.NUREL_WORKFLOW_LIVE), hosts)
  assert.ok(alive(record.pid), "the host outlives its terminal UI")
  assert.equal(await answersWith(record, record.password), 200)
  // /restart: the host starts again and the UI comes back on that session.
  await writeFile(box.restart, "")
  const restarted = await run(["--registry", box.registry, "host", "attach", "--session", "ses_a"], { ...box.env, NURELCODE_RUNTIME: box.runtime })
  assert.equal(restarted.code, 0, restarted.stderr)
  const next = await box.hostRecord(box.projA)
  assert.notEqual(next.pid, record.pid, "a new host")
  assert.ok(!alive(record.pid), "the old one ended")
  assert.deepEqual((await box.runs()).filter((item) => item.mode === "attach").slice(-2).map((item) => [item.args, item.opened]), [
    [["attach", record.url, "--dir", box.projA], "ses_a"], [["attach", next.url, "--dir", box.projA], "ses_a"]])
  assert.equal((await box.runs()).filter((item) => item.mode === "attach").at(-1).hosted, "1", "an attached UI knows it is a host's: quitting it asks whether the session goes on")
  // Quit with "End this session": the attach stops the host and its agents, and says so.
  await writeFile(box.end, "")
  const ended = await run(["--registry", box.registry, "host", "attach", "--session", "ses_a"], { ...box.env, NURELCODE_RUNTIME: box.runtime })
  assert.equal(ended.code, 0, ended.stderr)
  assert.match(ended.stdout + ended.stderr, /Ended NurelCode's session for .*projA: its host and agents have stopped\. nurelcode starts it again on this session\./)
  assert.ok(!alive(next.pid), "the host ended with the session")
  assert.equal(await box.hostRecord(box.projA), undefined, "its record went with it")
  const restartedHost = await run(["--registry", box.registry, "host", "start", box.projA], { ...box.env, NURELCODE_RUNTIME: box.runtime })
  assert.equal(restartedHost.code, 0, restartedHost.stderr)
  const fresh = await box.hostRecord(box.projA)
  const own = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version
  assert.equal(fresh.nurelcode.version, own, "the host records the NurelCode build it runs")
  // A mismatched host without a verifiable local release stays up and no UI is opened.
  const recordFile = path.join(hosts, (await readdir(hosts)).find((name) => /^[0-9a-f]{16}\.json$/.test(name)))
  await writeFile(`${recordFile}.tmp`, JSON.stringify({ ...fresh, nurelcode: { version: "0.6.0", commit: "0".repeat(40) } }))
  await rename(`${recordFile}.tmp`, recordFile)
  const mismatched = await run(["--registry", box.registry, "host", "attach", "--session", "ses_a"], { ...box.env, NURELCODE_RUNTIME: box.runtime })
  assert.notEqual(mismatched.code, 0)
  assert.match(mismatched.stderr, new RegExp(`runs NurelCode 0\\.6\\.0 \\(000000000000\\), and this is ${own.replace(/\./g, "\\.")}.*matching terminal UI could not be verified.*agents are still running.*run nurelcode host stop .*projA`))
  assert.ok(alive(fresh.pid), "the host is left running")
  // A session at work: without a terminal to confirm in, the host stops only with --yes, at once.
  const kept = await run(["host", "stop", box.projA], box.env)
  assert.equal(kept.code, 1)
  assert.match(kept.stderr, /^Nothing stopped: 1 session is working in the host for .*projA: there is no terminal to confirm in; run it again with --yes to go ahead\.\n$/)
  assert.ok(alive(fresh.pid), "the host still runs")
  const stopped = await run(["host", "stop", box.projA, "--yes"], box.env)
  assert.match(stopped.stdout, /Stopped NurelCode's host for .*projA/)
  assert.ok(!alive(fresh.pid))
  assert.equal(await box.hostRecord(box.projA), undefined, "its record went with it")
  assert.deepEqual((await readdir(hosts)).filter((name) => /^nurel(?:code-live|-tui)-/.test(name)), [], "and its folders")
  const down = await run(["host", "status", box.projA], box.env)
  assert.equal(down.code, 1)
  assert.match(down.stdout, /No NurelCode host runs for .*projA; nurelcode host start starts one/)
})

test("a plain nurelcode in a terminal attaches to the project's host, started in the background, on the session last on screen there; the next finds the same host", { skip: !existsSync("/usr/bin/python3") && "python3 is needed to drive a terminal" }, async (t) => {
  const box = await machine(t)
  const database = path.join(box.home, ".local", "share", "nurelcode", "runtime", "opencode.db")
  // A newer session in the project than the one on screen there last, and an archived one named on screen elsewhere.
  addSessions(database, [{ id: "ses_c", directory: box.projA, title: "Newer, never on screen", updated: NOW + 1000 }])
  const kept = hostFiles(box.projA, box.env).screen
  await mkdir(path.dirname(kept), { recursive: true })
  await writeFile(kept, JSON.stringify({ v: 1, session: "ses_a", draft: "", held: false }))
  const launch = async (...args) => {
    const shown = await inTerminal({ ...box, env: { ...box.env, NURELCODE_RUNTIME: box.runtime } }, ["--registry", box.registry, "run", "--workspace", box.projA, ...args])
    return (await box.runs()).filter((item) => item.mode === "attach").at(-1)
  }
  // The UI the first launch runs moves to ses_c, as the plugin keeps it.
  await writeFile(box.screen, JSON.stringify({ v: 1, session: "ses_c", draft: "", held: false }))
  const first = await launch()
  const record = await box.hostRecord(box.projA)
  assert.ok(record && alive(record.pid), "the launch started the project's host, which outlives its UI")
  assert.deepEqual([first.args, first.opened, first.kept], [["attach", record.url, "--dir", box.projA], "ses_a", kept], "the session last on screen, not the newest; its UI keeps what it shows")
  assert.equal(first.ownership, "attached")
  const second = await launch()
  assert.deepEqual([second.args, second.opened], [["attach", record.url, "--dir", box.projA], "ses_c"], "the same host, on the session the last UI left on screen")
  assert.equal((await box.runs()).filter((item) => item.mode === "serve").length, 1, "one host for the project, never a second NurelCode beside it")
  await writeFile(kept, JSON.stringify({ v: 1, session: "ses_old", draft: "", held: false }))
  assert.equal((await launch()).opened, "ses_c", "an archived session on screen is passed over for the newest")
  await writeFile(kept, JSON.stringify({ v: 1, session: "ses_a1", draft: "", held: false }))
  assert.equal((await launch()).opened, "ses_a", "a saved child returns to its own main chat even if another is newer")
  assert.equal((await launch("-s", "ses_a1")).opened, "ses_a", "the child ID printed by older exit screens works")
  assert.equal((await launch("-s", "ses_w1")).opened, "ses_a", "a nested worktree child follows the whole parent chain")
  assert.equal((await launch("-s", "ses_a")).opened, "ses_a", "-s opens the session it names on the same host")
  assert.equal((await box.runs()).filter((item) => item.mode === "serve").length, 1)
})

test("host attach gives its terminal UI the keys saved on this machine, as the host gives its server, so the UI's own checks of the providers have them", async (t) => {
  const box = await machine(t)
  const data = JSON.parse(await readFile(box.registry, "utf8"))
  data.providers.lan.apiKeyEnv = "NUREL_HOST_FIXTURE_KEY"
  await saveRegistry(box.registry, data)
  // Saved before the host starts; neither the attach's shell nor the host's has it.
  const saved = await run(["key", "set", "NUREL_HOST_FIXTURE_KEY"], box.env, { input: "host-fixture-key\n" })
  assert.equal(saved.code, 0, saved.stderr)
  const attached = await run(["--registry", box.registry, "host", "attach", "--session", "ses_a"], { ...box.env, NURELCODE_RUNTIME: box.runtime })
  assert.equal(attached.code, 0, attached.stderr)
  assert.deepEqual((await box.runs()).filter((item) => item.mode === "attach").map((item) => item.keyed), [true])
  assert.doesNotMatch(attached.stdout + attached.stderr + await readFile(path.join(box.root, "runtime.jsonl"), "utf8"), /host-fixture-key/)
})

test("host attach starts its UI in the theme the attach asks for, else this machine's with a note why; this machine's choice stays", async (t) => {
  const box = await machine(t)
  const config = path.join(box.home, ".config", "nurelcode")
  const themes = path.join(config, "runtime", "opencode", "themes")
  await mkdir(themes, { recursive: true })
  await Promise.all(["castle-keep", "paper"].map((name) => writeFile(path.join(themes, `${name}.json`), "{}")))
  await writeFile(path.join(config, "theme.json"), JSON.stringify({ theme: "paper" }))
  const attach = (env) => run(["--registry", box.registry, "host", "attach", "--session", "ses_a"], { ...box.env, NURELCODE_RUNTIME: box.runtime, ...env })
  // The first attach starts the host too, which takes none of the look this attach asked for.
  for (const env of [{ NURELCODE_THEME: "castle-keep", NURELCODE_GLYPHS: "basic" }, { NURELCODE_THEME: "gone" }, {}]) {
    const attached = await attach(env)
    assert.equal(attached.code, 0, attached.stderr)
  }
  const ui = (await box.runs()).filter((item) => item.mode === "attach")
  assert.deepEqual(ui.map((item) => [item.theme, item.look.name, item.look.design.glyphs.tier ?? null, item.glyphs, item.look.note ?? null]), [
    ["castle-keep", "castle-keep", "basic", "basic", null],
    ["paper", "paper", null, null, "Your theme gone is not on this machine, so this session shows Paper. /themes changes it."],
    ["paper", "paper", null, null, null],
  ], "the runtime and the plugin start in the theme asked for, else this machine's with a note, else this machine's")
  assert.deepEqual((await box.runs()).filter((item) => item.mode === "serve").map((item) => item.theme), [null], "the host keeps no attach's look")
  const record = await box.hostRecord(box.projA)
  assert.ok(ui.every((item) => item.tuiConfig !== record.tuiConfig && path.dirname(path.dirname(item.tuiConfig)) === path.dirname(path.dirname(record.tuiConfig))), "each attach starts on a copy of its own, beside the host's")
  assert.ok(ui.every((item) => !existsSync(item.tuiConfig)), "removed once its UI ended")
  assert.equal(JSON.parse(await readFile(record.tuiConfig, "utf8")).theme, "paper", "the host's own stays")
  assert.deepEqual(JSON.parse(await readFile(path.join(config, "theme.json"), "utf8")), { theme: "paper" }, "and so does this machine's choice")
})

test("host attach starts its UI in the look settings the attach brings, on a state folder of its own; only what the user changed there comes back", async (t) => {
  const box = await machine(t)
  const state = path.join(box.home, ".local", "state", "nurelcode", "runtime", "opencode")
  await mkdir(state, { recursive: true })
  await writeFile(path.join(state, "kv.json"), JSON.stringify({ sidebar: "hide", tool_details_visibility: false, timestamps: "hide", theme: "paper" }))
  await writeFile(path.join(state, "prompt-history.jsonl"), "{}\n")
  const attach = (env) => run(["--registry", box.registry, "host", "attach", "--session", "ses_a"], { ...box.env, NURELCODE_RUNTIME: box.runtime, ...env })
  // The Mac's sidebar and tool details; a setting that is no look setting, or a value with more than a word, is dropped.
  await writeFile(box.toggle, "")
  const carried = await attach({ NURELCODE_LOOK: "sidebar=auto,tool_details_visibility=true,theme=castle-keep,timestamps=a;b" })
  assert.equal(carried.code, 0, carried.stderr)
  const same = await attach({ NURELCODE_LOOK: "sidebar=hide" })
  assert.equal(same.code, 0, same.stderr)
  const ui = (await box.runs()).filter((item) => item.mode === "attach")
  assert.deepEqual(ui[0].settings, { sidebar: "auto", tool_details_visibility: true, timestamps: "hide", theme: "paper" }, "the UI starts in the Mac's look")
  assert.notEqual(path.dirname(ui[0].state), path.dirname(state), "on a state folder of its own")
  assert.notEqual(ui[1].state, path.dirname(state), "even unchanged settings need isolated project history")
  assert.deepEqual(JSON.parse(await readFile(path.join(state, "kv.json"), "utf8")), { sidebar: "hide", tool_details_visibility: false, timestamps: "show", theme: "paper" },
    "this machine keeps its own sidebar and tool details; the timestamps the user turned on in that UI came back")
  assert.equal(await readFile(path.join(state, "prompt-history.jsonl"), "utf8"), "{}\n")
  assert.ok(!existsSync(ui[0].state), "its folder went with it")
})

test("a host that ends while a UI is attached is started again on the same session; one stopped on purpose ends the attach", async (t) => {
  const box = await machine(t)
  const env = { ...box.env, NURELCODE_RUNTIME: box.runtime }
  await writeFile(box.hold, "")
  const attaching = run(["--registry", box.registry, "host", "attach", "--session", "ses_a"], env)
  const first = await until(async () => (await box.runs()).find((item) => item.mode === "attach"))
  const record = await box.hostRecord(box.projA)
  process.kill(record.pid, "SIGKILL")
  const attached = await attaching
  assert.equal(attached.code, 0, attached.stderr)
  assert.match(attached.stderr, /NurelCode's host for .*projA ended while it ran \(its log: .*\); starting it again on this session…/)
  const next = await box.hostRecord(box.projA)
  assert.notEqual(next.pid, record.pid, "a new host")
  const ui = (await box.runs()).filter((item) => item.mode === "attach")
  assert.deepEqual(ui.map((item) => [item.args[1], item.opened]), [[record.url, "ses_a"], [next.url, "ses_a"]], "the UI comes back on the same session")
  assert.equal(first.opened, "ses_a")
  await writeFile(box.hold, "")
  const again = run(["--registry", box.registry, "host", "attach", "--session", "ses_a"], env)
  await until(async () => (await box.runs()).filter((item) => item.mode === "attach").length === 3)
  assert.equal((await run(["host", "stop", box.projA], box.env)).code, 0)
  const stopped = await again
  assert.equal(stopped.code, 0, stopped.stderr)
  assert.match(stopped.stderr, /NurelCode's host for .*projA was stopped, so this terminal UI ended; nurelcode host attach starts it again\./)
  assert.equal((await box.runs()).filter((item) => item.mode === "attach").length, 3, "not attached again")
  assert.equal(await box.hostRecord(box.projA), undefined)
  assert.doesNotMatch(attached.stderr + stopped.stderr, /opencode/i)
})

// Nothing can attach to a host or stop it once its record is gone, nor use it once its project is:
// two such hosts of a test that failed ran on, detached, for 17 days.
test("a host ends by itself, its runtime too, once its record is gone or its project folder is", async (t) => {
  const box = await machine(t)
  const env = { ...box.env, NURELCODE_RUNTIME: box.runtime }
  const files = (project) => hostFiles(project, { HOME: box.home })
  for (const [project, remove, why] of [
    [box.projA, () => rm(files(box.projA).record), /NurelCode's host ends: its record .* no longer names it\./],
    // The host still writes in the folder while it goes (ENOTEMPTY): the removal is tried again.
    [box.projB, () => rm(box.projB, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }), /NurelCode's host ends: its project folder .*projB is gone\./],
  ]) {
    const started = await run(["--registry", box.registry, "host", "start", project], env)
    assert.equal(started.code, 0, started.stderr)
    const record = await box.hostRecord(project)
    const server = (await box.runs()).filter((item) => item.mode === "serve").at(-1)
    assert.ok(alive(record.pid) && alive(server.pid))
    await remove()
    await until(async () => !alive(record.pid) && !alive(server.pid))
    assert.match(await readFile(files(project).log, "utf8"), why)
  }
})

test("the look an attach carries, and what the user changed in its UI, outlive a host that ended under the UI and a /restart after it", async (t) => {
  const box = await machine(t)
  const state = path.join(box.home, ".local", "state", "nurelcode", "runtime", "opencode")
  await mkdir(state, { recursive: true })
  await writeFile(path.join(state, "kv.json"), JSON.stringify({ sidebar: "hide", timestamps: "hide" }))
  // The first UI: the user turns the timestamps on in it, and it stays on until its host ends.
  await Promise.all([writeFile(box.toggle, ""), writeFile(box.hold, "")])
  const attaching = run(["--registry", box.registry, "host", "attach", "--session", "ses_a"], { ...box.env, NURELCODE_RUNTIME: box.runtime, NURELCODE_LOOK: "sidebar=auto,timestamps=hide" })
  await until(async () => (await box.runs()).find((item) => item.mode === "attach"))
  // The UI the host's next start brings asks for /restart.
  await writeFile(box.restart, "")
  process.kill((await box.hostRecord(box.projA)).pid, "SIGKILL")
  const attached = await attaching
  assert.equal(attached.code, 0, attached.stderr)
  assert.match(attached.stderr, /ended while it ran .*starting it again on this session…[\s\S]*Restarting NurelCode's host/)
  const ui = (await box.runs()).filter((item) => item.mode === "attach")
  assert.deepEqual(ui.map((item) => [item.opened, item.settings]), [
    ["ses_a", { sidebar: "auto", timestamps: "hide" }],
    ["ses_a", { sidebar: "auto", timestamps: "show" }],
    ["ses_a", { sidebar: "auto", timestamps: "show" }],
  ], "each UI the attach starts again keeps the carried sidebar and the timestamps the user turned on")
  assert.ok(ui.every((item) => path.dirname(item.state) !== path.dirname(state)), "each on a state folder of its own")
  assert.deepEqual(JSON.parse(await readFile(path.join(state, "kv.json"), "utf8")), { sidebar: "hide", timestamps: "show" }, "this machine keeps its own sidebar")
})

test("a start cut off while it waits is waited for by the next, never doubled, and a record whose pid another process took is no host", async (t) => {
  const box = await machine(t)
  const env = { ...box.env, NURELCODE_RUNTIME: box.runtime }
  const file = hostFiles(box.projA, { HOME: box.home }).record
  // The record of a host gone in a reboot, whose pid another process has now: it started later.
  const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"])
  t.after(() => other.kill("SIGKILL"))
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  await writeFile(file, JSON.stringify({ v: 1, workspace: box.projA, pid: other.pid, started: 1000, port: 9, url: "http://127.0.0.1:9", password: "old" }))
  await writeFile(box.slow, "")
  const first = spawn(process.execPath, [entry, "--registry", box.registry, "host", "start", box.projA], { env, stdio: "ignore" })
  const deadline = Date.now() + 30000
  while (JSON.parse(await readFile(file, "utf8").catch(() => "{}")).starting !== true && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
  // Its connection dropped: the start ends while its launch goes on.
  first.kill("SIGKILL")
  await once(first, "exit")
  const second = await run(["--registry", box.registry, "host", "start", box.projA], env)
  assert.equal(second.code, 0, second.stderr)
  assert.match(second.stderr, /Waiting for NurelCode's host for .*projA to start/)
  assert.equal((await box.runs()).filter((item) => item.mode === "serve").length, 1, "one host, the first start's")
  const record = await box.hostRecord(box.projA)
  assert.equal(await answersWith(record, record.password), 200)
  assert.ok(alive(other.pid), "the process that took the old pid was left alone")
})

test("host stop signals a host only while its pid is still that process: a pid another process took, or one whose start cannot be told, is left alone", async (t) => {
  const root = await realpath(await mkdtemp("/tmp/nr-"))
  removeLast(t, root)
  // Processes of the test's own stand in for hosts, in a state folder of the test's own.
  const probe = `
const { spawn } = require("child_process")
const host = import(${JSON.stringify(new URL("../src/host.js", import.meta.url).href)})
const processes = import(${JSON.stringify(new URL("../src/processes.js", import.meta.url).href)})
const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
const outcome = async (name, recorded) => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve(signal ?? code)))
  const { hostFiles, publishHost, stopHost } = await host
  const started = await (await processes).processStarted(child.pid)
  const workspace = require("path").join(process.env.XDG_STATE_HOME, name)
  const file = hostFiles(workspace).record
  require("fs").mkdirSync(require("path").dirname(file), { recursive: true })
  await publishHost(file, { workspace, pid: child.pid, ...recorded(started) })
  const error = await stopHost({ workspace, pid: child.pid, ...recorded(started) }).then(() => undefined, (failure) => failure.message)
  const running = alive(child.pid) && await Promise.race([exited.then(() => false), new Promise((resolve) => setTimeout(resolve, 300, true))])
  child.kill("SIGKILL")
  return { running, recordKept: require("fs").existsSync(file), error }
}
;(async () => {
  const results = {
    own: await outcome("own", (started) => ({ started })),
    taken: await outcome("taken", (started) => ({ started: started - 3600000 })),
    untold: await outcome("untold", () => ({})),
  }
  process.stdout.write(JSON.stringify(results))
})()`
  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, ["-e", probe], { env: { ...process.env, XDG_STATE_HOME: root, HOME: root }, stdio: ["ignore", "pipe", "pipe"] })
    const output = { stdout: "", stderr: "" }
    child.stdout.on("data", (chunk) => { output.stdout += chunk })
    child.stderr.on("data", (chunk) => { output.stderr += chunk })
    child.once("close", () => resolve(output))
  })
  const results = JSON.parse(result.stdout || "{}")
  assert.deepEqual(results.own, { running: false, recordKept: false }, result.stderr)
  assert.deepEqual(results.taken, { running: true, recordKept: false }, "the record of a host whose pid another process took goes; that process is not signalled")
  assert.match(result.stderr, /belongs to another process now: the host has ended, and that process was left alone\./)
  assert.equal(results.untold.running, true)
  assert.equal(results.untold.recordKept, true)
  assert.match(results.untold.error, /its start time cannot be confirmed, so nothing was signalled\. Check it with ps -p \d+, end it yourself if it is the host, then run nurelcode host stop again\./)
})

test("nurelcode remote --session lists HOST's sessions over one shared connection, forwards the companion, attaches over ssh, and leaves the host running", async (t) => {
  const box = await machine(t)
  const calls = await standInSsh(box, `${box.hostBin}:/usr/bin:/bin`)
  const env = { ...box.env, PATH: `${box.macBin}:/usr/bin:/bin` }
  // The Mac's saved theme and glyphs, which HOST's terminal UI starts in.
  await mkdir(path.join(box.home, ".config", "nurelcode", "runtime", "opencode", "themes"), { recursive: true })
  await writeFile(path.join(box.home, ".config", "nurelcode", "runtime", "opencode", "themes", "castle-keep.json"), "{}")
  await writeFile(path.join(box.home, ".config", "nurelcode", "theme.json"), JSON.stringify({ theme: "castle-keep", glyphs: "basic" }))
  // The Mac's look settings: its sidebar and tool details go along, its model and theme picks never.
  await mkdir(path.join(box.home, ".local", "state", "nurelcode", "runtime", "opencode"), { recursive: true })
  await writeFile(path.join(box.home, ".local", "state", "nurelcode", "runtime", "opencode", "kv.json"), JSON.stringify({ sidebar: "hide", theme: "paper", tool_details_visibility: true, "nurel.welcome": true }))
  const remote = await run(["remote", "--session", "ses_b", "me@box", "-p", "2222"], env)
  assert.equal(remote.code, 0, remote.stderr + await sshTail(box))
  const record = await box.hostRecord(box.projB)
  assert.ok(record && alive(record.pid), "the host runs on after the client left")
  assert.equal(await answersWith(record, record.password), 200)
  const ui = (await box.runs()).filter((item) => item.mode === "attach")
  assert.deepEqual(ui.map((item) => [item.args, item.opened]), [[["attach", record.url, "--dir", box.projB], "ses_b"]])
  assert.deepEqual(ui.map((item) => [item.theme, item.look.name, item.glyphs]), [["castle-keep", "castle-keep", "basic"]], "HOST's UI starts in the Mac's theme and glyphs")
  const ssh = await calls()
  const folder = path.join(box.home, ".local", "state", "nurelcode", "mac-companion")
  const master = ssh[0][ssh[0].indexOf("-o", 2) + 1].slice("ControlPath=".length)
  assert.deepEqual(ssh[0], ["-o", "ControlMaster=yes", "-o", `ControlPath=${master}`, "-o", "ControlPersist=no", "-N", "-p", "2222", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4", "-o", "TCPKeepAlive=yes", "-o", "ConnectTimeout=10", "me@box"], "one shared connection, with ssh's own options and keepalives")
  assert.equal(path.dirname(master), folder)
  const through = ssh.slice(1)
  assert.ok(through.every((args) => args.includes(`ControlPath=${master}`) && args.includes("ControlMaster=no")), "everything else goes through it")
  assert.ok(through.some((args) => sent(args.at(-1)).includes("set -- 'host' 'list' '--json'\n")), "HOST answered host list")
  assert.ok(through.filter((args) => !args.includes("-O")).every((args) => /^sh -c 'eval "\$\(printf '\\''[A-Za-z0-9 _.,:/=+\\]*'\\''\)"' [\w-]+$/.test(args.at(-1))), "HOST's login shell is handed sh -c and one quoted word, whatever it is")
  const forwarded = through.find((args) => args.includes("-R"))
  assert.match(forwarded[forwarded.indexOf("-R") + 1], new RegExp(`^${box.home}/\\.local/state/nurelcode/companion/[0-9a-f]{12}\\.sock:${folder}/ssh-\\d+\\.sock$`), "the companion is forwarded as with nurelcode ssh")
  const attach = through.find((args) => sent(args.at(-1)).includes("set -- 'host' 'attach'"))
  // The run, as its log names it, goes along: after a drop HOST reopens what this run had on screen.
  const named = runOf((await sessionsLog(box)).ended[0])
  assert.ok(sent(attach.at(-1)).includes(`set -- 'host' 'attach' '--run' '${named}' '--session' 'ses_b'\n`), sent(attach.at(-1)))
  assert.ok(sent(attach.at(-1)).includes("export 'NURELCODE_THEME=castle-keep'\nexport 'NURELCODE_GLYPHS=basic'\nexport 'NURELCODE_LOOK=sidebar=hide,tool_details_visibility=true'\nexport 'NURELCODE_COMPANION_TOKEN="), "set for that one command, in any login shell")
  // The companion's token reaches only the UI this run started, never the host its agents run in.
  const token = /'NURELCODE_COMPANION_TOKEN=([\w-]{32})'/.exec(sent(attach.at(-1)))?.[1]
  assert.deepEqual([ui[0].token, (await box.runs()).filter((item) => item.mode === "serve").map((item) => item.token)], [token, [null]])
  assert.deepEqual((await readdir(folder)).filter((name) => name.endsWith(".token")), [], "its copy for nurelcode send goes with the run")
  assert.deepEqual(attach.slice(4, -1), ["-p", "2222", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4", "-o", "TCPKeepAlive=yes", "-o", "ConnectTimeout=10", "me@box"])
  assert.ok(!existsSync(master), "the shared connection ended with the client")
  assert.doesNotMatch(remote.stdout + remote.stderr, /opencode/i)
})

test("nurelcode remote's picker in a terminal resumes the session whose number was typed", { skip: !existsSync("/usr/bin/python3") && "python3 is needed to drive a terminal" }, async (t) => {
  const box = await machine(t)
  await standInSsh(box, `${box.hostBin}:/usr/bin:/bin`)
  // A terminal that types 2 and Enter once the picker shows.
  const terminal = `
import os, pty, select, sys, time
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
out, typed, deadline = b"", False, time.time() + 90
while time.time() < deadline:
    if select.select([fd], [], [], 0.2)[0]:
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            chunk = b""
        if not chunk:
            break
        out += chunk
        if not typed and b"choose a session" in out and b"New session in a project" in out:
            os.write(fd, b"2\\r")
            typed = True
status = os.waitpid(pid, 0)[1]
sys.stdout.write(out.decode(errors="replace"))
sys.stdout.write("\\nCHILD-EXIT %d\\n" % os.waitstatus_to_exitcode(status))
`
  const child = spawn("/usr/bin/python3", ["-c", terminal, process.execPath, entry, "remote", "box"], { env: { ...box.env, PATH: `${box.macBin}:/usr/bin:/bin` }, stdio: ["ignore", "pipe", "pipe"] })
  const output = []
  child.stdout.on("data", (chunk) => output.push(chunk))
  child.stderr.on("data", (chunk) => output.push(chunk))
  await once(child, "close")
  const shown = Buffer.concat(output).toString().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
  assert.match(shown, /CHILD-EXIT 0/, shown)
  assert.match(shown, /NurelCode on box: choose a session/)
  assert.match(shown, /1 {2}Fix the scroll state/)
  assert.match(shown, /2 {2}\(untitled\) +.*projB/)
  assert.match(shown, /3 {2}New session in a project…/)
  assert.doesNotMatch(shown, /opencode/i)
  const record = await box.hostRecord(box.projB)
  assert.deepEqual((await box.runs()).filter((item) => item.mode === "attach").map((item) => [item.args, item.opened]), [[["attach", record.url, "--dir", box.projB], "ses_b"]])
})

// nurelcode ARGS in a terminal that types each step's keys once the step's text shows after the keys
// typed before: what the terminal showed (escape sequences out), and how NurelCode ended.
async function typedInTerminal(box, args, steps, cwd) {
  const terminal = `
import json, os, pty, select, sys, time
steps = json.loads(sys.argv[1])
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[2], sys.argv[2:])
out, seen, deadline = b"", 0, time.time() + 90
while time.time() < deadline:
    if select.select([fd], [], [], 0.2)[0]:
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            chunk = b""
        if not chunk:
            break
        out += chunk
        if steps and steps[0][0].encode() in out[seen:]:
            seen = len(out)
            os.write(fd, steps.pop(0)[1].encode())
else:
    os.kill(pid, 9)
status = os.waitpid(pid, 0)[1]
sys.stdout.write(out.decode(errors="replace"))
sys.stdout.write("\\nCHILD-EXIT %d\\n" % os.waitstatus_to_exitcode(status))
`
  const child = spawn("/usr/bin/python3", ["-c", terminal, JSON.stringify(steps), process.execPath, entry, ...args], { cwd, env: { ...box.env, PATH: `${box.macBin}:/usr/bin:/bin` }, stdio: ["ignore", "pipe", "pipe"] })
  const output = []
  child.stdout.on("data", (chunk) => output.push(chunk))
  child.stderr.on("data", (chunk) => output.push(chunk))
  await once(child, "close")
  return Buffer.concat(output).toString().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
}

test("nurelcode remote's picker offers to create a new session's folder that doesn't exist on HOST yet, and starts the session there", { skip: !existsSync("/usr/bin/python3") && "python3 is needed to drive a terminal" }, async (t) => {
  const box = await machine(t)
  const calls = await standInSsh(box, `${box.hostBin}:/usr/bin:/bin`)
  const shown = await typedInTerminal(box, ["remote", "box"], [["New session in a project", "3\r"], ["Project folder on box", "~/fresh/app\r"], ["Create it? [Y/n]", "\r"]])
  assert.match(shown, /CHILD-EXIT 0/, shown)
  assert.match(shown, /~\/fresh\/app doesn't exist on box\. Create it\? \[Y\/n\] /)
  const folder = path.join(box.home, "fresh", "app")
  assert.equal((await stat(folder)).mode & 0o777, 0o755)
  const record = await box.hostRecord(folder)
  assert.deepEqual((await box.runs()).filter((item) => item.mode === "attach").map((item) => [item.args, item.opened]), [[["attach", record.url, "--dir", folder], null]], "a new session, in the folder made for it")
  const attach = (await calls()).find((args) => sent(args.at(-1)).includes("set -- 'host' 'attach'"))
  assert.match(sent(attach.at(-1)), new RegExp(`set -- 'host' 'attach' '--run' '[0-9a-f]{8}' '--new' '--' '${folder}'\n`), "host attach gets the folder as it was made, and makes none")
  assert.doesNotMatch(shown, /opencode/i)
})

test("nurelcode remote takes ~name/ as another user's home, which it does not look up on HOST: --dir and the picker say so, and no folder named ~name is made", { skip: !existsSync("/usr/bin/python3") && "python3 is needed to drive a terminal" }, async (t) => {
  const box = await machine(t)
  const calls = await standInSsh(box, `${box.hostBin}:/usr/bin:/bin`)
  const refused = await run(["remote", "--dir", "~bob/app", "box"], { ...box.env, PATH: `${box.macBin}:/usr/bin:/bin` })
  assert.equal(refused.code, 1, refused.stderr + await sshTail(box))
  assert.equal(refused.stderr, "~bob/app is in another user's home (~bob), which nurelcode remote does not look up on box: give that folder in full\n")
  assert.deepEqual(await calls().catch(() => []), [], "refused before connecting")
  const shown = await typedInTerminal(box, ["remote", "box"], [["New session in a project", "3\r"], ["Project folder on box", "~bob/app\r"],
    ["give that folder in full; type another folder.", "~/mine\r"], ["Create it? [Y/n]", "\r"]])
  assert.match(shown, /CHILD-EXIT 0/, shown)
  assert.ok(!existsSync(path.join(box.home, "~bob")), "no folder named ~bob")
  assert.ok(await box.hostRecord(path.join(box.home, "mine")), "the folder typed after it")
})

test("nurelcode remote's picker keeps asking for a replacement folder after n and Enter, instead of opening the default", { skip: !existsSync("/usr/bin/python3") && "python3 is needed to drive a terminal" }, async (t) => {
  const box = await machine(t)
  await standInSsh(box, `${box.hostBin}:/usr/bin:/bin`)
  const shown = await typedInTerminal(box, ["remote", "box"], [["New session in a project", "3\r"], ["Project folder on box", "~/declined\r"],
    ["Create it? [Y/n]", "n\r"], ["Project folder on box", "~/chosen/app\r"], ["Create it? [Y/n]", "\r"]])
  assert.match(shown, /CHILD-EXIT 0/, shown)
  const folder = path.join(box.home, "chosen", "app")
  assert.ok(await box.hostRecord(folder), "a host starts in the replacement the user typed")
  assert.ok(!existsSync(path.join(box.home, "declined")), "no folder was made for the declined choice")
  assert.deepEqual((await box.runs()).filter((item) => item.mode === "attach").map((item) => item.args.at(-1)), [folder], "the old default was never attached")
})

test("when the command on HOST fails, the Mac's last line says why in HOST's own words, in a terminal too, after the restore that could clear them", async (t) => {
  const box = await machine(t)
  const calls = await standInSsh(box, `${box.hostBin}:/usr/bin:/bin`)
  const missing = path.join(box.root, "nothere")
  const why = `${missing} does not exist on this machine: create it first, or name another folder (nurelcode remote's New session offers to create it)`
  const piped = await run(["remote", "--dir", missing, "box"], { ...box.env, PATH: `${box.macBin}:/usr/bin:/bin` })
  assert.equal(piped.code, 1, piped.stderr + await sshTail(box))
  assert.ok(piped.stderr.endsWith(`nurelcode remote: NurelCode's terminal UI on box ended (remote command failed, exit 1). box said:\n  ${why}\n`), piped.stderr)
  assert.ok(!existsSync(missing), "an attach makes no folder")
  if (!existsSync("/usr/bin/python3")) return
  const told = await inTerminal(box, ["remote", "--dir", missing, "box"])
  const summary = told.lines.findIndex((line) => line.startsWith("nurelcode remote: NurelCode's terminal UI on box ended (remote command failed, exit 1). box said:"))
  assert.ok(summary > 0, told.lines.join("\n"))
  assert.equal(told.lines[summary + 1], `  ${why}`)
  // In a terminal HOST's error output came with the rest of its output (ssh -t), not on ssh's own.
  assert.ok((await calls()).filter((args) => sent(args.at(-1)).includes("set -- 'host' 'attach'")).at(-1).includes("-t"))
  assert.doesNotMatch(told.written, /opencode/i)
})

test("nurelcode remote says, in one line with the next step, when HOST lacks NurelCode or runs one too old to host", async (t) => {
  const box = await machine(t)
  const empty = path.join(box.root, "empty-bin")
  await mkdir(empty)
  await standInSsh(box, `${empty}:/usr/bin:/bin`)
  const env = { ...box.env, PATH: `${box.macBin}:/usr/bin:/bin` }
  const missing = await run(["remote", "--new", "box"], env)
  assert.equal(missing.code, 1, missing.stderr + await sshTail(box))
  assert.equal(missing.stderr, "NurelCode isn't installed on box: run ./install in a NurelCode checkout there (nurelcode ssh box opens a shell there with your Mac's companion).\n")
  await writeFile(path.join(empty, "nurelcode"), `#!/bin/sh
case "$1" in
  version) echo "NurelCode 0.7.0-beta.120 (runtime 1.19.4)" ;;
  *) echo "Unknown command: $1" >&2; exit 1 ;;
esac
`, { mode: 0o755 })
  const old = await run(["remote", "--new", "box"], env)
  assert.equal(old.code, 1, old.stderr + await sshTail(box))
  assert.equal(old.stderr, "box runs NurelCode 0.7.0-beta.120; run nurelcode update there.\n")
  // A newer NurelCode there lists its sessions in a format this one does not read: it is this Mac's to update.
  await writeFile(path.join(empty, "nurelcode"), `#!/bin/sh
case "$1" in
  version) echo "NurelCode 99.0.0 (runtime 9.9.9)" ;;
  host) echo '{"v":2,"home":"/home/me","sessions":{},"projects":{}}' ;;
esac
`, { mode: 0o755 })
  const ours = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version
  const newer = await run(["remote", "--new", "box"], env)
  assert.equal(newer.code, 1, newer.stderr + await sshTail(box))
  assert.equal(newer.stderr, `box runs a newer NurelCode (99.0.0) than this Mac (${ours}): run nurelcode update here.\n`)
  // ssh's own failure is ssh's to tell, with its exit code.
  const unreachable = await run(["remote", "--new", "nowhere"], env)
  assert.equal(unreachable.code, 255, unreachable.stderr + await sshTail(box))
  assert.equal(unreachable.stderr, "ssh: Could not resolve hostname nowhere: nodename nor servname provided, or not known\n")
})

test("a lost connection: nurelcode remote reconnects, attaches the same session on the host that kept running, forwards the companion again, and logs why each connection ended", async (t) => {
  const box = await machine(t)
  const calls = await standInSsh(box, `${box.hostBin}:/usr/bin:/bin`)
  await writeFile(path.join(box.root, "drop"), "")
  const key = path.join(box.root, "id_secret_key")
  const remote = await run(["remote", "--session", "ses_b", "box", "-i", key], { ...box.env, PATH: `${box.macBin}:/usr/bin:/bin` })
  assert.equal(remote.code, 0, remote.stderr + await sshTail(box))
  assert.match(remote.stderr, /Connection to box lost \(connection reset\)\. NurelCode keeps running there in its host, no tmux needed\. Reconnecting in 0\.25s… \(Ctrl\+C stops\)\n/)
  assert.match(remote.stderr, /box: tmux .* · 1 NurelCode host running · /, "what still runs on HOST, looked at after the drop")
  assert.match(remote.stderr, /Reconnected to box; resuming the session\.\n/)
  const record = await box.hostRecord(box.projB)
  const runs = await box.runs()
  assert.deepEqual(runs.filter((item) => item.mode === "attach").map((item) => [item.args, item.opened]), [1, 2].map(() => [["attach", record.url, "--dir", box.projB], "ses_b"]), "the same session, attached twice")
  assert.equal(runs.filter((item) => item.mode === "serve").length, 1, "on the one host, which outlived the drop")
  const ssh = await calls()
  assert.equal(masters(ssh).length, 2, "a new shared connection after the drop")
  assert.ok(masters(ssh).every((args) => KEEPALIVE.every((option) => args.includes(option))), "each with keepalives")
  assert.equal(ssh.filter((args) => args.includes("-R")).length, 2, "the companion forwarded on each connection")
  const log = await sessionsLog(box)
  assert.equal(log.ended.length, 2, log.text)
  // The drop is no end of the run, which reconnected after it: the quit is.
  assert.match(log.ended[0], /^\d{4}-\d\d-\d\dT\S+Z host=box command=remote run=[0-9a-f]{8} duration=\d+s end=exit:255 class=lost reason=connection-reset then=reconnect$/)
  assert.match(log.ended[1], /host=box command=remote run=[0-9a-f]{8} duration=\d+s end=exit:0 class=quit reason=exit-0 then=end$/)
  assert.equal(log.diagnosed.length, 1)
  assert.match(log.diagnosed[0], /host=box command=remote run=[0-9a-f]{8} diagnosis tmux=\S+ hosts=1 linger=\S+ kill-user-processes=\S+ oom=\S+/)
  assert.deepEqual([...new Set([...log.ended, ...log.diagnosed].map(runOf))], [runOf(log.ended[0])], "every line names the one run")
  assert.equal(log.mode, 0o600)
  assert.ok(![record.password, "id_secret_key", key].some((secret) => log.text.includes(secret)), "no password, key or option in the log")
  assert.doesNotMatch(remote.stdout + remote.stderr, /opencode/i)
})

test("after a drop, the session the UI had on screen is the one attached again, even one it started after the first attach", async (t) => {
  const box = await machine(t)
  await standInSsh(box, `${box.hostBin}:/usr/bin:/bin`)
  await writeFile(path.join(box.root, "drop"), "")
  // The terminal UI made this session before the link went, and kept it as the one on its screen.
  await writeFile(path.join(box.root, "created"), JSON.stringify([{ id: "ses_new", directory: box.projA, title: "Started before the drop", updated: Date.now() + 1000 }]))
  await writeFile(box.screen, JSON.stringify({ v: 1, session: "ses_new", draft: "", held: false }))
  const remote = await run(["remote", "--new", "--dir", box.projA, "box"], { ...box.env, PATH: `${box.macBin}:/usr/bin:/bin` })
  assert.equal(remote.code, 0, remote.stderr + await sshTail(box))
  const record = await box.hostRecord(box.projA)
  assert.deepEqual((await box.runs()).filter((item) => item.mode === "attach").map((item) => [item.args, item.opened]),
    [[["attach", record.url, "--dir", box.projA], null], [["attach", record.url, "--dir", box.projA], "ses_new"]])
})

test("a remote reconnect on an older review screen restores main without transferring a child draft", async (t) => {
  const box = await machine(t)
  await standInSsh(box, `${box.hostBin}:/usr/bin:/bin`)
  await writeFile(path.join(box.root, "drop"), "")
  await writeFile(box.screen, JSON.stringify({ v: 1, session: "ses_a1", draft: "child only", held: false }))
  const remote = await run(["remote", "--new", "--dir", box.projA, "box"], { ...box.env, PATH: `${box.macBin}:/usr/bin:/bin` })
  assert.equal(remote.code, 0, remote.stderr + await sshTail(box))
  const last = (await box.runs()).filter((item) => item.mode === "attach").at(-1)
  assert.deepEqual([last.opened, last.draft], ["ses_a", null])
})

test("a run attached for over a day keeps what its UI had on screen for the attach after a drop", async (t) => {
  const box = await machine(t)
  await standInSsh(box, `${box.hostBin}:/usr/bin:/bin`)
  await writeFile(path.join(box.root, "drop"), "")
  await writeFile(box.aged, "")
  await writeFile(box.screen, JSON.stringify({ v: 1, session: "ses_a", draft: "a day's thought", held: false }))
  const remote = await run(["remote", "--new", "--dir", box.projA, "box"], { ...box.env, PATH: `${box.macBin}:/usr/bin:/bin` })
  assert.equal(remote.code, 0, remote.stderr + await sshTail(box))
  assert.deepEqual((await box.runs()).filter((item) => item.mode === "attach").map((item) => [item.opened, item.draft]),
    [[null, null], ["ses_a", { text: "a day's thought", held: false }]])
})

test("after a drop nurelcode remote attaches at once, and says what its look at HOST found when the run ends", async (t) => {
  const box = await machine(t)
  // A slow look: HOST's tmux takes 2 s to answer.
  const slow = path.join(box.root, "slow-bin")
  await mkdir(slow)
  await writeFile(path.join(slow, "tmux"), "#!/bin/sh\nsleep 2\nexit 1\n", { mode: 0o755 })
  await standInSsh(box, `${slow}:${box.hostBin}:/usr/bin:/bin`)
  await writeFile(path.join(box.root, "drop"), "")
  const remote = await run(["remote", "--session", "ses_b", "box"], { ...box.env, PATH: `${box.macBin}:/usr/bin:/bin` })
  assert.equal(remote.code, 0, remote.stderr)
  const attached = (await box.runs()).filter((item) => item.mode === "attach")
  const log = await sessionsLog(box)
  assert.equal(log.diagnosed.length, 1, log.text)
  const looked = Date.parse(log.diagnosed[0].split(" ")[0])
  assert.ok(attached[1].at < looked, `the attach after the drop began ${attached[1].at - looked} ms after the look ended, not before`)
  assert.match(remote.stderr, /Connection to box lost \(connection reset\)\. NurelCode keeps running there in its host, no tmux needed\. Reconnecting in 0\.25s… \(Ctrl\+C stops\)\n/)
  // Said once the run ended, never over the UI the attach draws.
  assert.ok(remote.stderr.indexOf("box: tmux") > remote.stderr.indexOf("Reconnected to box; resuming the session.\n"), remote.stderr)
})

test("after a drop the attach of the same run ends the one sshd kept, its UI too, and reopens exactly the session and the unsent draft that UI had on screen", { timeout: 120000 }, async (t) => {
  const box = await machine(t)
  await standInSsh(box, `${box.hostBin}:/usr/bin:/bin`)
  // The first UI stays on, switches to ses_a and holds a draft; its link goes quiet while it runs on.
  await writeFile(box.hold, "")
  await writeFile(box.screen, JSON.stringify({ v: 1, session: "ses_a", draft: "half a thought", held: false }))
  await writeFile(path.join(box.root, "linger"), "")
  const remote = await run(["remote", "--session", "ses_b", "box"], { ...box.env, PATH: `${box.macBin}:/usr/bin:/bin` })
  assert.equal(remote.code, 0, remote.stderr)
  const runs = await box.runs()
  const attached = runs.filter((item) => item.mode === "attach")
  assert.deepEqual(attached.map((item) => [item.opened, item.draft]), [["ses_b", null], ["ses_a", { text: "half a thought", held: false }]])
  assert.deepEqual(runs.filter((item) => item.mode === "ended").map((item) => [item.pid, item.signal]), [[attached[0].pid, "SIGTERM"]], "the UI the drop left running was ended")
  const lingering = Number((await readFile(path.join(box.root, "lingering"), "utf8")).trim())
  assert.ok(!alive(lingering) && !alive(attached[0].pid), "no attach of the run before the drop is left running")
})

test("a sign-in refused after a drop is not retried, and the user is told why", async (t) => {
  const box = await machine(t)
  const calls = await standInSsh(box, `${box.hostBin}:/usr/bin:/bin`)
  await writeFile(path.join(box.root, "drop"), "")
  await writeFile(path.join(box.root, "then"), "me@box: Permission denied (publickey).\r\n")
  const remote = await run(["remote", "--session", "ses_b", "box"], { ...box.env, PATH: `${box.macBin}:/usr/bin:/bin` })
  assert.equal(remote.code, 255, remote.stderr + await sshTail(box))
  assert.match(remote.stderr, /me@box: Permission denied \(publickey\)\.\r\nnurelcode remote: box refused the sign-in \(permission denied\); not reconnecting\. NurelCode keeps running on box; nurelcode remote box reconnects\.\n$/)
  assert.equal(masters(await calls()).length, 2, "one try after the drop, no more")
  const log = await sessionsLog(box)
  assert.deepEqual(log.ended.map((line) => / class=(\S+) reason=(\S+) then=(\S+)$/.exec(line).slice(1).join(" ")), ["lost connection-reset reconnect", "auth permission-denied end"])
})

test("nurelcode ssh: keepalives yield to the user's own, a normal end or a refused sign-in is never retried, and --reconnect runs the command again after a drop", async (t) => {
  const box = await machine(t)
  const calls = await standInSsh(box, `${box.hostBin}:/usr/bin:/bin`)
  const env = { ...box.env, PATH: `${box.macBin}:/usr/bin:/bin` }
  const quit = await run(["ssh", "--reconnect", "-o", "ServerAliveInterval=5", "-oconnecttimeout 3", "box", "true"], env)
  assert.equal(quit.code, 0, quit.stderr + await sshTail(box))
  const first = (await calls())[0]
  assert.deepEqual(first.slice(first.indexOf("ControlPersist=no") + 1), ["-o", "ServerAliveInterval=5", "-oconnecttimeout 3", "-o", "ServerAliveCountMax=4", "-o", "TCPKeepAlive=yes", "box", "true"],
    "the user's ServerAliveInterval and ConnectTimeout stand; NurelCode adds only the others")
  assert.doesNotMatch(quit.stderr, /lost|Reconnecting/)
  await writeFile(path.join(box.root, "refuse"), "me@box: Permission denied (publickey).\r\n")
  const refused = await run(["ssh", "--reconnect", "box", "true"], env)
  assert.equal(refused.code, 255, refused.stderr + await sshTail(box))
  assert.equal(refused.stderr, "me@box: Permission denied (publickey).\r\n", "ssh's own words, and no retry")
  await rm(path.join(box.root, "refuse"))
  await writeFile(path.join(box.root, "drop"), "")
  const lost = await run(["ssh", "box", "true"], env)
  assert.equal(lost.code, 255, lost.stderr + await sshTail(box))
  assert.match(lost.stderr, /Connection to box closed by remote host\.\r\nnurelcode ssh: connection to box lost \(closed by the remote host\) after \d+s\. nurelcode ssh --reconnect runs the command again by itself after a drop\.\n$/)
  await writeFile(path.join(box.root, "drop"), "")
  const back = await run(["ssh", "--reconnect", "box", "echo attached"], env)
  assert.equal(back.code, 0, back.stderr + await sshTail(box))
  assert.equal(back.stdout.match(/attached/g)?.length, 2, "the command ran again on the new connection")
  assert.match(back.stderr, /Connection to box lost \(closed by the remote host\)\. Reconnecting in 0\.25s… \(Ctrl\+C stops\)\n/)
  assert.match(back.stdout + back.stderr, /box: tmux .* · no NurelCode host running · /, "what runs on HOST, after the drop")
  assert.equal(masters(await calls()).length, 5, "one connection each, two for the drop with --reconnect")
  const log = await sessionsLog(box)
  // The run without --reconnect ended lost; the one with it went on after its drop, and quit.
  assert.deepEqual(log.ended.map((line) => / command=(\S+) .* class=(\S+) .* then=(\S+)$/.exec(line).slice(1).join(" ")), ["ssh quit end", "ssh auth end", "ssh lost end", "ssh lost reconnect", "ssh quit end"])
  const runs = log.ended.map(runOf)
  assert.equal(new Set(runs).size, 4, "four runs")
  assert.equal(runs[3], runs[4], "the drop --reconnect made good and the quit after it are one run")
  assert.equal(log.diagnosed.length, 1)
  assert.equal(runOf(log.diagnosed[0]), runs[4], "the look at HOST after the drop is that run's")
  assert.equal(log.mode, 0o600)
})

// nurelcode ARGS in a terminal (a pseudo-terminal) where `typed` is typed as soon as it starts.
// Resolves what NurelCode wrote to it, and the screen that left below the command line, as a terminal
// that keeps one saved cursor for both screens shows it.
async function inTerminal(box, args, typed = "") {
  const terminal = `
import os, pty, select, signal, sys
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[2], sys.argv[2:])
os.write(fd, sys.argv[1].encode("latin-1"))
out = b""
while True:
    if not select.select([fd], [], [], 15)[0]:
        os.kill(pid, signal.SIGKILL)
        break
    try:
        chunk = os.read(fd, 65536)
    except OSError:
        chunk = b""
    if not chunk:
        break
    out += chunk
os.waitpid(pid, 0)
sys.stdout.buffer.write(out)
`
  const child = spawn("/usr/bin/python3", ["-c", terminal, typed, process.execPath, entry, ...args], { env: { ...box.env, PATH: `${box.macBin}:/usr/bin:/bin` }, stdio: ["ignore", "pipe", "inherit"] })
  const output = []
  child.stdout.on("data", (chunk) => output.push(chunk))
  await once(child, "close")
  const written = Buffer.concat(output).toString()
  const screen = createScreen({ cols: 200, rows: 24 })
  screen.write(`$ nurelcode ${args.join(" ")}\r\n`)
  screen.write(written)
  return { written, lines: screen.text() }
}

test("after a drop in a terminal, tmux's screen goes and NurelCode's message starts at the top, wherever tmux saved its cursor; after a plain shell it follows HOST's output", { skip: !existsSync("/usr/bin/python3") && "python3 is needed to drive a terminal" }, async (t) => {
  const box = await machine(t)
  await standInSsh(box, `${box.hostBin}:/usr/bin:/bin`)
  // tmux: the alternate screen (named with another mode), a scroll region above its status line, and its cursor saved with ESC 7 low down.
  const tmux = "\x1b[?1049;25h\x1b[1;23r\x1b[2J\x1b[Hpane\x1b[24;1H[0] bash\x1b[20;5H\x1b7\x1b[?1000h"
  await writeFile(path.join(box.root, "drop"), "")
  await writeFile(path.join(box.root, "raw"), tmux)
  const told = await inTerminal(box, ["ssh", "box", "true"])
  const entered = told.written.lastIndexOf("\x1b[?1049;25h")
  assert.ok(entered >= 0 && told.written.indexOf("\x1b[?1049l\x1b[0m\x1b[r\x1b[H\x1b[2J", entered) > entered, told.written)
  assert.match(told.lines[0], /^nurelcode ssh: connection to box lost \(closed by the remote host\) after \d+s\./, told.lines.join("\n"))
  assert.ok(!told.lines.some((line) => /pane|\[0\] bash/.test(line)), "tmux's screen is gone")
  // A plain shell on HOST wrote to the shell's screen: what follows goes below it, and nothing is erased.
  await writeFile(path.join(box.root, "drop"), "")
  await writeFile(path.join(box.root, "raw"), "box$ ls\r\nfile\r\nbox$ ")
  const plain = await inTerminal(box, ["ssh", "box", "true"])
  const after = plain.written.slice(plain.written.indexOf("box$ ls"))
  assert.ok(after.includes("\x1b[0m\x1b7\x1b[r\x1b8\r"), JSON.stringify(plain.written))
  assert.doesNotMatch(after, /\x1b\[\?1049l|\x1b\[[0-3]?J|\x1b\[H/, "no screen left, cleared or homed")
  assert.deepEqual(plain.lines.slice(0, 5), ["$ nurelcode ssh box true", "box$ ls", "file", "box$ Connection to box closed by remote host.", ""], "ssh's last words after HOST's prompt, as ssh prints them")
  assert.match(plain.lines[5], /^nurelcode ssh: connection to box lost/, plain.lines.join("\n"))
})

test("nurelcode ssh reads nothing the user types, and what a dropped connection still sends never reaches the terminal once it is put back", { skip: !existsSync("/usr/bin/python3") && "python3 is needed to drive a terminal" }, async (t) => {
  const box = await machine(t)
  await standInSsh(box, `${box.hostBin}:/usr/bin:/bin`)
  const typed = path.join(box.root, "typed")
  await writeFile(path.join(box.root, "drop"), "")
  await writeFile(path.join(box.root, "raw"), "box$ ")
  await writeFile(path.join(box.root, "late"), "")
  // Typed before NurelCode has started: it all reaches the command ssh runs. Run again after the drop, it reads nothing.
  const told = await inTerminal(box, ["ssh", "--reconnect", "box", `test -f ${typed} || head -n 1 > ${typed}`], "typed ahead\r")
  assert.equal(await readFile(typed, "utf8"), "typed ahead\n", told.written)
  const restored = told.written.indexOf("\x1b[0m\x1b7\x1b[r\x1b8\r")
  assert.ok(restored > 0, told.written)
  assert.ok(told.written.lastIndexOf("LATE.", restored) > 0, "the late writer wrote while ssh's output was still passed on")
  assert.ok(!told.written.includes("LATE.", restored), `nothing after the terminal was put back, through the reconnect: ${JSON.stringify(told.written.slice(restored))}`)
  assert.match(told.written.slice(restored), /Connection to box lost \(closed by the remote host\)\. Reconnecting in 0\.25s/)
})

test("Ctrl+C while nurelcode remote waits to reconnect stops it, with the terminal out of raw mode and off the alternate screen", { skip: !existsSync("/usr/bin/python3") && "python3 is needed to drive a terminal" }, async (t) => {
  const box = await machine(t)
  await standInSsh(box, `${box.hostBin}:/usr/bin:/bin`)
  await writeFile(path.join(box.root, "drop"), "")
  await writeFile(path.join(box.root, "raw"), "")
  await writeFile(path.join(box.root, "then"), "ssh: connect to host box port 22: Connection refused\r\n")
  // A terminal that, once the wait after the first retry is announced, reads its own modes and types
  // Ctrl+C. It holds its own end of the terminal open and reads until NurelCode has ended, so nothing
  // printed last is lost.
  const terminal = `
import fcntl, os, pty, select, sys, termios, time
fd, slave = pty.openpty()
pid = os.fork()
if pid == 0:
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    for target in (0, 1, 2):
        os.dup2(slave, target)
    os.close(fd)
    os.execv(sys.argv[1], sys.argv[1:])
out, modes, status, deadline = b"", "", None, time.time() + 60
while time.time() < deadline:
    if status is None:
        ended, code = os.waitpid(pid, os.WNOHANG)
        if ended:
            status = code
    if select.select([fd], [], [], 0.1)[0]:
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            chunk = b""
        out += chunk
        # The terminal hung up once NurelCode, its session leader, ended: all it printed is read.
        if not chunk:
            if status is not None:
                break
            time.sleep(0.05)
        if not modes and b"Still no connection" in out:
            lflag = termios.tcgetattr(fd)[3]
            modes = "icanon=%d echo=%d isig=%d" % (bool(lflag & termios.ICANON), bool(lflag & termios.ECHO), bool(lflag & termios.ISIG))
            os.write(fd, b"\\x03")
    elif status is not None:
        break
sys.stdout.write(out.decode(errors="replace"))
sys.stdout.write("\\nMODES %s\\nCHILD-EXIT %s\\n" % (modes, "none" if status is None else os.waitstatus_to_exitcode(status)))
`
  const child = spawn("/usr/bin/python3", ["-c", terminal, process.execPath, entry, "remote", "--session", "ses_b", "box"], { env: { ...box.env, PATH: `${box.macBin}:/usr/bin:/bin` }, stdio: ["ignore", "pipe", "pipe"] })
  const output = []
  child.stdout.on("data", (chunk) => output.push(chunk))
  child.stderr.on("data", (chunk) => output.push(chunk))
  await once(child, "close")
  const shown = Buffer.concat(output).toString()
  assert.match(shown, /MODES icanon=1 echo=1 isig=1/, shown)
  assert.match(shown, /CHILD-EXIT 130/, shown)
  const left = shown.lastIndexOf("\x1b[?1049h")
  assert.ok(left >= 0 && shown.indexOf("\x1b[?1049l", left) > left && shown.indexOf("\x1b[?1000l", left) > left, "the alternate screen and mouse reports are turned off after the drop")
  assert.ok(shown.includes("\x1b[?1049l\x1b[0m\x1b[r\x1b[H\x1b[2J", left), "off the alternate screen HOST was on, the scroll region reset, at the top of a clear screen")
  assert.match(shown, /Stopped reconnecting to box\. NurelCode keeps running on box; nurelcode remote box reconnects\./)
  const log = await sessionsLog(box)
  assert.deepEqual(log.ended.map((line) => / end=(\S+) class=(\S+) .* then=(\S+)$/.exec(line).slice(1).join(" ")), ["exit:255 lost reconnect", "exit:255 unreachable reconnect", "signal:SIGINT quit end"], "the run ended where the user stopped it")
  assert.equal(new Set(log.ended.map(runOf)).size, 1)
})

test("stopping nurelcode remote while it signs in again after a drop ends the run once, in the log too, and leaves no connection behind", async (t) => {
  const box = await machine(t)
  const calls = await standInSsh(box, `${box.hostBin}:/usr/bin:/bin`)
  await writeFile(path.join(box.root, "drop"), "")
  await writeFile(path.join(box.root, "stall"), "")
  const child = spawn(process.execPath, [entry, "remote", "--session", "ses_b", "box"], { env: { ...box.env, PATH: `${box.macBin}:/usr/bin:/bin` }, stdio: ["ignore", "pipe", "pipe"] })
  const output = { stderr: "" }
  child.stderr.on("data", (chunk) => { output.stderr += chunk })
  const closed = once(child, "close")
  // The new connection signs in once its ssh runs: the second shared connection, its pid written over the first's, which ended with the drop.
  const signing = Number(await until(async () => {
    const pid = await readFile(path.join(box.root, "master.pid"), "utf8").catch(() => "")
    return masters(await calls().catch(() => [])).length === 2 && pid && alive(Number(pid)) ? pid : undefined
  }))
  child.kill("SIGTERM")
  const [code] = await closed
  assert.equal(code, 143, output.stderr)
  assert.match(output.stderr, /\nStopped reconnecting to box\. NurelCode keeps running on box; nurelcode remote box reconnects\.\n$/)
  assert.ok(!alive(signing), "the connection that was signing in ended with it")
  const log = await sessionsLog(box)
  assert.deepEqual(log.ended.map((line) => / end=(\S+) class=(\S+) .* then=(\S+)$/.exec(line).slice(1).join(" ")), ["exit:255 lost reconnect", "signal:SIGTERM quit end"], log.text)
  assert.equal(new Set(log.ended.map(runOf)).size, 1)
})

test("closing the terminal nurelcode remote attached in ends the run as the user's quit: no lost connection, no reconnect, nothing left running", { skip: !existsSync("/usr/bin/python3") && "python3 is needed to drive a terminal" }, async (t) => {
  const box = await machine(t)
  const calls = await standInSsh(box, `${box.hostBin}:/usr/bin:/bin`)
  // HOST's UI stays on, as it does until the user quits it.
  await writeFile(box.hold, "")
  // A terminal window NurelCode runs in, closed once HOST's UI has started: the shell there passes
  // the hangup on to its job, NurelCode with its ssh runs. Then NurelCode has 20 s to end by itself.
  const terminal = `
import fcntl, os, pty, signal, sys, termios, time
fd, slave = pty.openpty()
pid = os.fork()
if pid == 0:
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    for target in (0, 1, 2):
        os.dup2(slave, target)
    os.close(fd)
    os.execv(sys.argv[2], sys.argv[2:])
os.close(slave)
os.set_blocking(fd, False)
deadline = time.time() + 60
while time.time() < deadline and b'"mode":"attach"' not in (open(sys.argv[1], "rb").read() if os.path.exists(sys.argv[1]) else b""):
    try:
        os.read(fd, 65536)
    except OSError:
        pass
    time.sleep(0.05)
os.close(fd)
os.killpg(pid, signal.SIGHUP)
status, deadline = None, time.time() + 20
while status is None and time.time() < deadline:
    ended, code = os.waitpid(pid, os.WNOHANG)
    status = code if ended else None
    time.sleep(0.05)
if status is None:
    os.killpg(pid, signal.SIGKILL)
    os.waitpid(pid, 0)
sys.stdout.write("CHILD-EXIT %s\\n" % ("still-running" if status is None else os.waitstatus_to_exitcode(status)))
`
  const child = spawn("/usr/bin/python3", ["-c", terminal, path.join(box.root, "runtime.jsonl"), process.execPath, entry, "remote", "--session", "ses_b", "box"], { env: { ...box.env, PATH: `${box.macBin}:/usr/bin:/bin` }, stdio: ["ignore", "pipe", "inherit"] })
  const output = []
  child.stdout.on("data", (chunk) => output.push(chunk))
  await once(child, "close")
  assert.doesNotMatch(Buffer.concat(output).toString(), /still-running/, "NurelCode ended with its terminal")
  assert.equal(masters(await calls()).length, 1, "no connection made again for a terminal that is gone")
  const log = await sessionsLog(box)
  assert.deepEqual(log.ended.map((line) => / end=(\S+) class=(\S+) reason=(\S+) then=(\S+)$/.exec(line).slice(1).join(" ")), ["exit:255 quit SIGHUP end"], log.text)
  assert.ok(await box.hostRecord(box.projB), "the host on HOST runs on")
})

// Linux's tools as HOST has them, for the look after a drop: logind ends the user's processes at
// logout without linger, tmux has no server, and the journal holds out-of-memory kills.
async function linuxTools(box, journal) {
  const bin = path.join(box.root, "linux-bin")
  await mkdir(bin, { recursive: true })
  await writeFile(path.join(bin, "loginctl"), `#!/bin/sh
case "$1" in
  show-user) echo no ;;
  show-session) echo yes ;;
esac
`, { mode: 0o755 })
  await writeFile(path.join(bin, "tmux"), "#!/bin/sh\necho \"no server running on /tmp/tmux-1000/default\" >&2\nexit 1\n", { mode: 0o755 })
  await writeFile(path.join(bin, "journalctl"), `#!/bin/sh\ncat <<'EOF'\n${journal}\nEOF\n`, { mode: 0o755 })
  return bin
}

test("nurelcode remote --doctor tells, in a few lines, whether logind, tmux, NurelCode's hosts, the out-of-memory killer or the link itself explain a drop, and the fix to run there", async (t) => {
  const box = await machine(t)
  const uid = String(process.getuid())
  const bin = await linuxTools(box, [
    "2026-11-01T14:01:30+0000 box kernel: e1000e 0000:00:1f.6 eno1: NIC Link is Down",
    "2026-11-01T14:02:11+0000 box kernel: Out of memory: Killed process 4242 (blender) total-vm:9000kB, anon-rss:8000kB, UID:" + uid + " pgtables:100kB",
    "2026-11-01T14:03:00+0000 box kernel: Out of memory: Killed process 4243 (postgres) total-vm:9000kB, UID:" + (Number(uid) + 1) + " pgtables:100kB",
    "2026-11-01T14:05:00+0000 box sshd[901]: Read error from remote host 10.0.0.2 port 51400: Connection reset by peer",
  ].join("\n"))
  await standInSsh(box, `${bin}:${box.hostBin}:/usr/bin:/bin`)
  // An attach of a nurelcode remote run that runs (this process stands in for it), and one that ended.
  const hosts = path.join(box.home, ".local", "state", "nurelcode", "hosts")
  await mkdir(hosts, { recursive: true })
  await writeFile(path.join(hosts, "run-0123abcd.json"), JSON.stringify({ v: 1, pid: process.pid, started: 1, workspace: box.projA, session: null }))
  await writeFile(path.join(hosts, "run-0123abcd.screen.json"), JSON.stringify({ v: 1, pid: process.pid, session: null }))
  await writeFile(path.join(hosts, "run-4567cdef.json"), JSON.stringify({ v: 1, pid: 2147483001, started: 1, workspace: box.projA, session: null }))
  const user = execFileSync("id", ["-un"], { encoding: "utf8" }).trim()
  const doctor = await run(["remote", "--doctor", "box"], { ...box.env, PATH: `${box.macBin}:/usr/bin:/bin` })
  assert.equal(doctor.code, 0, doctor.stderr + await sshTail(box))
  const [summary, link, advice, ...rest] = doctor.stdout.split("\n")
  assert.equal(summary, "box: tmux server not running · no NurelCode host running · logind KillUserProcesses=yes, linger off · 1 out-of-memory kill in 24 h (blender; last at 14:02)")
  // This host's sshd settings (and on Linux its real /proc/uptime) are read as HOST's would be; the journal stand-in answers for the last hour too.
  const hasProcUptime = existsSync("/proc/uptime")
  const uptimePrefix = hasProcUptime ? "up (?:\\d+s|\\d+m \\d+s|\\d+h \\d+m) · " : ""
  assert.match(link, new RegExp(`^box: ${uptimePrefix}sshd sends (?:no keepalives|keepalives every \\d+ s)[^·]* · 1 NurelCode UI attached · in the last hour: link down 1× \\(last 14:01\\), connection reset 1× \\(last 14:05\\)$`))
  assert.equal(advice, `box ends your processes when your last session there closes, tmux and NurelCode's hosts included. To keep them running, run on box: sudo loginctl enable-linger ${user}`)
  assert.deepEqual(rest, [""])
  const log = await sessionsLog(box)
  assert.match(log.diagnosed[0], new RegExp(`host=box command=remote run=[0-9a-f]{8} diagnosis tmux=0 hosts=0 linger=no kill-user-processes=yes oom=1 oom-names=blender uptime=${hasProcUptime ? "\\d+" : "unknown"} client-alive=\\S+ attaches=1 link-down=1 sshd-timeout=0 reset=1$`))
  assert.deepEqual(log.ended.map((line) => / class=(\S+) reason=(\S+) then=(\S+)$/.exec(line).slice(1).join(" ")), ["quit doctor end"])
  // A journal the user may not read: unknown, never a guess; and the look stays one fast command.
  const hidden = await linuxTools(box, "Hint: You are currently not seeing messages from other users and the system.")
  const { DIAGNOSIS, readDiagnosis } = await import("../src/ssh-session.js")
  // Measured against the same look at a journal the user can read, at the same moment: a look that
  // waited or retried on the refusal would take several times as long, whatever the machine's load.
  const look = (tools) => {
    const started = performance.now()
    const output = execFileSync("/bin/sh", ["-c", DIAGNOSIS, "nurelcode-doctor"], { encoding: "utf8", timeout: 30000, env: { PATH: `${tools}:/usr/bin:/bin`, HOME: box.home } })
    return { output, ms: performance.now() - started }
  }
  const readable = look(bin)
  const { output: looked, ms } = look(hidden)
  assert.ok(ms < 3 * readable.ms + 250, `the look took ${Math.round(ms)} ms, against ${Math.round(readable.ms)} ms with a journal it may read`)
  assert.match(readDiagnosis(looked, "box").lines[0], /out-of-memory kills: unknown \(no permission\)$/)
})

test("the picker moves with the arrow keys, takes a number, asks for a new session's folder, and stops reading keys when it is done", async () => {
  const listing = { v: 1, home: "/home/me", projects: [{ directory: "/home/me/app", updated: NOW - 60000, host: { up: true, tasks: 2 } }, { directory: "/srv/api", updated: NOW - 7200000, host: null }],
    sessions: [{ id: "ses_1", title: "Fix the scroll state", directory: "/home/me/app", updated: NOW - 60000, working: 2, host: true },
      { id: "ses_2", title: "", directory: "/home/me/app", updated: NOW - 3600000, working: 0, host: true },
      { id: "ses_3", title: "Add OAuth", directory: "/srv/api", updated: NOW - 3 * 86400000, working: 0, host: false }] }
  const lines = listingLines(listing, NOW)
  assert.match(lines[0], /^1 {2}Fix the scroll state +~\/app +1 min ago +● 2 working {2}host up, 2 coder tasks working$/)
  assert.match(lines[1], /^2 {2}\(untitled\) +~\/app +1 h ago$/, "the host is marked once per project")
  assert.match(lines[2], /^3 {2}Add OAuth +\/srv\/api +3 d ago$/)
  const pick = async (keys) => {
    const input = new PassThrough()
    const output = new PassThrough()
    const written = []
    output.on("data", (chunk) => written.push(chunk))
    const picked = pickSession({ input, output, listing, destination: "box", defaultFolder: "~/app", now: NOW })
    input.write(keys)
    const choice = await picked
    assert.equal(input.listenerCount("data"), 0, "no key is read after the choice")
    assert.ok(input.isPaused())
    return { choice, shown: Buffer.concat(written).toString() }
  }
  assert.deepEqual((await pick("\x1b[B\x1b[B\r")).choice, { session: "ses_3" })
  assert.deepEqual((await pick("\x1b[A\x1b[A\r")).choice, { session: "ses_3" }, "up from the first wraps past the new-session entry")
  assert.deepEqual((await pick("2\r")).choice, { session: "ses_2" })
  const fresh = await pick("4\r\r")
  assert.deepEqual(fresh.choice, { folder: "~/app" }, "Enter takes the folder used last")
  assert.match(fresh.shown, /4 {2}New session in a project…/)
  assert.match(fresh.shown, /Project folder on box \[~\/app\]: /)
  assert.deepEqual((await pick("4\r~/code/x\x7fy\r")).choice, { folder: "~/code/y" })
  assert.equal((await pick("\x1b")).choice, undefined)
  assert.equal((await pick("\x03")).choice, undefined)
})

test("the picker fits its terminal: a long list shows a window around the selected session, and no row is wider than the screen", async () => {
  const { cellWidth } = await import("../src/ui/cells.js")
  const listing = { v: 1, home: "/home/me", projects: [{ directory: "/home/me/app", updated: NOW, host: null }],
    sessions: Array.from({ length: 33 }, (_, index) => ({ id: `ses_${index + 1}`, title: index === 4 ? "修复滚动状态的问题并添加更多的测试用例以及文档" : `Session ${index + 1}`,
      directory: index === 4 ? "/home/me/项目/前端/应用程序" : "/home/me/app", updated: NOW - index * 60000, working: 0, host: false })) }
  const lines = listingLines(listing, NOW)
  assert.equal(cellWidth(lines[4].slice(0, lines[4].indexOf("~"))), 2 + 2 + 36 + 2, "a wide title is cut by the cells it takes, not its characters")
  assert.match(lines[4], /~\/项目\/前端\/应用程序|…/)
  for (const [columns, rows] of [[80, 24], [60, 16], [40, 10]]) {
    const input = new PassThrough()
    const output = Object.assign(new PassThrough(), { isTTY: true, columns, rows })
    const written = []
    output.on("data", (chunk) => written.push(chunk))
    const picked = pickSession({ input, output, listing, destination: "box", now: NOW })
    input.write("\x1b[A")
    await new Promise((resolve) => setTimeout(resolve, 70))
    input.write("\x1b")
    assert.equal(await picked, undefined)
    const frames = Buffer.concat(written).toString().split(/\x1b\[\d+A/)
    const last = frames.at(-1).split("\n").filter(Boolean).map((row) => row.replace(/\x1b\[[0-9;]*[A-Za-z]/g, ""))
    assert.ok(last.length <= rows - 4, `${columns}x${rows}: ${last.length} rows drawn`)
    assert.ok(last.every((row) => cellWidth(row) < columns), `${columns}x${rows}: a row wider than the screen`)
    assert.match(last.find((row) => row.startsWith("›")), /New session in a project/, "up from the first is the last entry, in view")
    assert.equal(last.at(-1), `  ↑ ${34 - (last.length - 1)} more · ↓ 0 more`.slice(0, columns - 1), "and how many more are above it")
  }
})

test("the picker takes a key whose bytes arrive split between reads, and a lone Esc only once nothing follows it", async () => {
  const listing = { v: 1, home: "/home/me", projects: [{ directory: "/home/me/app", updated: NOW, host: null }],
    sessions: ["ses_1", "ses_2", "ses_3"].map((id, index) => ({ id, title: id, directory: "/home/me/app", updated: NOW - index * 60000, working: 0, host: false })) }
  // Each part is its own read, as a terminal or an ssh connection may deliver it.
  const pick = async (parts) => {
    const input = new PassThrough()
    const output = new PassThrough()
    output.resume()
    const picked = pickSession({ input, output, listing, destination: "box", now: NOW })
    for (const part of parts) {
      input.write(part)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    return picked
  }
  assert.deepEqual(await pick(["\x1b", "[B\r"]), { session: "ses_2" }, "Down split after its Esc")
  assert.deepEqual(await pick(["\x1b[", "B\r"]), { session: "ses_2" }, "Down split after its bracket")
  assert.deepEqual(await pick(["\x1bO", "B", "\r"]), { session: "ses_2" }, "the application cursor keys' Down, split")
  assert.deepEqual(await pick(["\x1b[B\x1b", "[B", "\r"]), { session: "ses_3" })
  assert.deepEqual(await pick(["\x1b[1;", "2B\r"]), { session: "ses_1" }, "a sequence that is no arrow moves nothing, even split")
  assert.equal(await pick(["\x1b"]), undefined, "Esc alone leaves, once nothing follows it")
})

// HOST's shell as a command through the shared connection reaches it, here: { code, stdout, stderr }.
async function thisMachine(options, command) {
  const child = spawn("/bin/sh", ["-c", command], { stdio: ["ignore", "pipe", "pipe"] })
  const output = { stdout: "", stderr: "" }
  child.stdout.on("data", (chunk) => { output.stdout += chunk })
  child.stderr.on("data", (chunk) => { output.stderr += chunk })
  const [code] = await once(child, "close")
  return { code, ...output }
}

test("hostFolder tells a folder, a missing one and what cannot be one, and makes a missing one (0755, parents too) only when asked", async (t) => {
  const root = await realpath(await mkdtemp("/tmp/nr-"))
  removeLast(t, root)
  await writeFile(path.join(root, "notes.txt"), "")
  const shown = (folder) => folder.startsWith(`${root}/`) ? `~${folder.slice(root.length)}` : folder
  const at = (name, create) => hostFolder(thisMachine, path.join(root, name), { destination: "box", shown, create })
  assert.deepEqual(await at("", false), { folder: root })
  assert.deepEqual(await at("code/app", false), { missing: "~/code/app" })
  assert.ok(!existsSync(path.join(root, "code")), "a look makes nothing")
  assert.deepEqual(await at("code/app", true), { folder: path.join(root, "code/app") })
  assert.equal((await stat(path.join(root, "code/app"))).mode & 0o777, 0o755)
  assert.deepEqual(await at("code/app", true), { folder: path.join(root, "code/app") }, "one made already is just a folder")
  assert.deepEqual(await at("notes.txt", true), { refused: "~/notes.txt exists on box but is not a folder; type another folder." })
  assert.deepEqual(await at("notes.txt/a/b", true), { refused: "~/notes.txt/a/b can't be created on box: ~/notes.txt is not a folder; type another folder." })
  assert.ok(!existsSync(path.join(root, "notes.txt.d")))
  if (process.getuid?.() !== 0) {
    await mkdir(path.join(root, "locked"), { mode: 0o555 })
    assert.deepEqual(await at("locked/app", true), { refused: "~/locked/app can't be created on box: you can't write in ~/locked; type another folder." })
  }
  // No answer from HOST's shell: why, and another try.
  const silent = await hostFolder(async () => ({ code: 255, stdout: "", stderr: "mux_client_request_session: read from master failed: Broken pipe\n" }), path.join(root, "x"), { destination: "box", shown })
  assert.deepEqual(silent, { refused: "Could not look for ~/x on box: mux_client_request_session: read from master failed: Broken pipe; type the folder again, or another." })
})

test("the picker offers once to create a new session's folder that doesn't exist yet: Enter or y creates it, n or a folder that cannot be one asks for a folder again", async (t) => {
  const root = await realpath(await mkdtemp("/tmp/nr-"))
  removeLast(t, root)
  await writeFile(path.join(root, "notes.txt"), "")
  const listing = { v: 1, home: root, projects: [], sessions: [] }
  const shown = (folder) => folder.startsWith(`${root}/`) ? `~${folder.slice(root.length)}` : folder
  // As nurelcode remote places a typed folder: ~ is HOST's home.
  const place = (folder, create) => hostFolder(thisMachine, path.posix.resolve(root, folder.replace(/^~(?=$|\/)/, root)), { destination: "box", shown, create })
  // Every key at once: the keys after a folder's Enter wait for HOST's answer.
  const pick = async (keys) => {
    const input = new PassThrough()
    const output = new PassThrough()
    const written = []
    output.on("data", (chunk) => written.push(chunk))
    const picked = pickSession({ input, output, listing, destination: "box", place, now: NOW })
    input.write(keys)
    const choice = await picked
    assert.equal(input.listenerCount("data"), 0, "no key is read after the choice")
    return { choice, shown: Buffer.concat(written).toString() }
  }
  const created = await pick("\r~/code/app\r\r")
  assert.deepEqual(created.choice, { folder: path.join(root, "code/app") })
  assert.ok(created.shown.endsWith("Project folder on box: ~/code/app\n~/code/app doesn't exist on box. Create it? [Y/n] \n"), JSON.stringify(created.shown))
  assert.equal((await stat(path.join(root, "code/app"))).mode & 0o777, 0o755)
  const declined = await pick("\r~/other\rn~/code/app2\rY")
  assert.deepEqual(declined.choice, { folder: path.join(root, "code/app2") })
  assert.match(declined.shown, /~\/other doesn't exist on box\. Create it\? \[Y\/n\] n\nProject folder on box: ~\/code\/app2\n~\/code\/app2 doesn't exist on box\. Create it\? \[Y\/n\] y\n$/)
  assert.ok(!existsSync(path.join(root, "other")), "no is never a folder made")
  const refused = await pick("\r~/notes.txt\r~/notes.txt/sub\r~/code\r")
  assert.deepEqual(refused.choice, { folder: path.join(root, "code") }, "an existing folder is taken at once")
  assert.match(refused.shown, /Project folder on box: ~\/notes\.txt\n~\/notes\.txt exists on box but is not a folder; type another folder\.\nProject folder on box: ~\/notes\.txt\/sub\n~\/notes\.txt\/sub can't be created on box: ~\/notes\.txt is not a folder; type another folder\.\nProject folder on box: ~\/code\n$/)
  assert.equal((await pick("\r~/gone\r\x1b")).choice, undefined, "Esc at the question leaves, making nothing")
  assert.ok(!existsSync(path.join(root, "gone")))
})

// A picker with real streams and a controlled asynchronous answer from HOST, never a connection.
function folderPicker(t, place) {
  const input = new PassThrough()
  const output = new PassThrough()
  const written = []
  const calls = []
  const state = { settled: false }
  output.on("data", (chunk) => written.push(chunk))
  t.after(() => { input.destroy(); output.destroy() })
  const choice = pickSession({ input, output, listing: { v: 1, home: "/fixture", projects: [], sessions: [] }, destination: "box", defaultFolder: "/fixture/previous",
    place: (folder, create) => { calls.push({ folder, create }); return place(folder, create) } }).then((value) => { state.settled = true; return value })
  return { input, choice, calls, state, text: () => Buffer.concat(written).toString() }
}

test("the picker treats Enter after n as that answer's newline, including split CRLF, and still accepts a second Enter", async (t) => {
  for (const [parts, defaultChosen] of [[["n\r"], false], [["n\r\n"], false], [["n", "\r", "\n"], false], [["n", "\r\n"], false], [["n"], false], [["n\r\r"], true]]) {
    const box = folderPicker(t, async (folder, create) => folder === "/fixture/new" && !create ? { missing: folder } : { folder })
    box.input.write("\r/fixture/new\r")
    await setImmediate()
    for (const part of parts) { box.input.write(part); await setImmediate() }
    const settledAfterAnswer = box.state.settled
    if (!settledAfterAnswer) box.input.write("/fixture/other\r")
    const choice = await box.choice
    assert.equal(settledAfterAnswer, defaultChosen, JSON.stringify(parts))
    assert.deepEqual(choice, { folder: defaultChosen ? "/fixture/previous" : "/fixture/other" })
    assert.equal(box.calls.some((call) => call.create), false, "a declined folder is never created")
    assert.equal(box.input.listenerCount("data"), 0)
  }
})

test("the picker cancels a pending folder check or creation before its reply and leaves the next input owner alone", async (t) => {
  for (const cancel of ["\x03", "\x1b", "\x1b\x03"]) {
    for (const outcome of ["folder", "missing", "error", "creating"]) {
      const held = Promise.withResolvers()
      const box = folderPicker(t, async (folder, create) => outcome === "creating" && !create ? { missing: folder } : held.promise)
      box.input.write(outcome === "creating" ? "\r/fixture/new\ry" : "\r/fixture/new\r")
      await setImmediate()
      assert.equal(box.calls.length, outcome === "creating" ? 2 : 1)
      box.input.write(cancel)
      if (cancel === "\x1b") await new Promise((resolve) => setTimeout(resolve, 80))
      await setImmediate()
      const settledBeforeReply = box.state.settled
      const textBeforeReply = box.text()
      const forwarded = []
      const nextOwner = (chunk) => forwarded.push(String(chunk))
      box.input.on("data", nextOwner)
      box.input.resume()
      if (outcome === "error") held.reject(new Error("Fixture lookup failed"))
      else held.resolve(outcome === "missing" ? { missing: "/fixture/new" } : { folder: "/fixture/new" })
      await setImmediate()
      const choice = await box.choice
      const pausedAfterReply = box.input.isPaused()
      box.input.write("next")
      await setImmediate()
      box.input.removeListener("data", nextOwner)
      assert.equal(settledBeforeReply, true, `${JSON.stringify(cancel)} ${outcome}: cancellation never waits for HOST`)
      assert.equal(choice, undefined)
      assert.equal(box.text(), textBeforeReply, "a late answer never redraws the closed picker")
      assert.equal(pausedAfterReply, false, "a late answer never pauses the next view's input")
      assert.deepEqual(forwarded, ["next"])
      assert.equal(box.input.listenerCount("data"), 0)
    }
  }
})

test("the picker honors a lone Esc already received when a pending lookup replies", async (t) => {
  const held = Promise.withResolvers()
  const box = folderPicker(t, async () => held.promise)
  box.input.write("\r/fixture/new\r")
  await setImmediate()
  box.input.write("\x1b")
  held.resolve({ folder: "/fixture/new" })
  assert.equal(await box.choice, undefined)
  assert.equal(box.input.listenerCount("data"), 0)
})

test("the picker keeps complete and split arrow keys harmless while a folder check is pending", async (t) => {
  const held = Promise.withResolvers()
  const box = folderPicker(t, async (folder, create) => create ? { folder } : held.promise)
  box.input.write("\r/fixture/new\r")
  await setImmediate()
  box.input.write("\x1b[B\x1b")
  await new Promise((resolve) => setTimeout(resolve, 10))
  box.input.write("[Ay")
  const settledBeforeReply = box.state.settled
  held.resolve({ missing: "/fixture/new" })
  assert.deepEqual(await box.choice, { folder: "/fixture/new" })
  assert.equal(settledBeforeReply, false)
  assert.deepEqual(box.calls.map((call) => call.create), [false, true])
})

test("the picker clears the old escape wait when a reply arrives between two split arrow keys", async (t) => {
  const held = Promise.withResolvers()
  const box = folderPicker(t, async () => held.promise)
  box.input.write("\r/fixture/new\r")
  await setImmediate()
  box.input.write("\x1b")
  held.resolve({ folder: "/fixture/new" })
  await new Promise((resolve) => setTimeout(resolve, 20))
  box.input.write("[B\x1b")
  await new Promise((resolve) => setTimeout(resolve, 40))
  const settledBeforeTail = box.state.settled
  box.input.write("[A")
  assert.deepEqual(await box.choice, { folder: "/fixture/new" })
  assert.equal(settledBeforeTail, false, "the first Esc's timer cannot cancel the second key")
})

test("what remote and host show the user names NurelCode, never the runtime", () => {
  for (const topic of ["remote", "host"]) assert.doesNotMatch(commandHelp([topic], ""), /opencode/i)
})

// A host's session titles, folders and agent names come over the network: printed, they never move
// the cursor, clear the screen or start a new line.
test("the session list prints what the host says without control characters", () => {
  const listing = { v: 1, home: "/home/me", projects: [{ directory: "/home/me/app\x1b[2J", updated: NOW, host: null }],
    sessions: [{ id: "ses_1", title: "Fix\x1b]0;owned\x07 it\nsecond line", directory: "/home/me/app\x1b[2J", updated: NOW - 60000, working: "agent\r\x1b[1A", host: false }] }
  const [line] = listingLines(listing, NOW)
  assert.doesNotMatch(line, /[\x00-\x1f\x7f-\x9f]/)
  assert.match(line, /^1 {2}Fix\]0;owned it/)
})

test("local host attach --new stays in the selected project even with newer sessions elsewhere", async (t) => {
  const box = await machine(t)
  const env = { ...box.env, NURELCODE_RUNTIME: box.runtime }
  const args = ["--registry", box.registry, "host", "attach", "--new"]
  const wrong = await run([...args, "--session", "ses_a"], env, { cwd: box.projB })
  assert.match(wrong.stderr, /Choose --new or --session/)
  const conflict = await run(["host", "attach", "--session", "ses_a", box.projB], env)
  assert.equal(conflict.code, 1)
  assert.match(conflict.stderr, /belongs to/)
  assert.deepEqual(await box.runs(), [])
  const result = await run(args, env, { cwd: box.projB })
  assert.equal(result.code, 0, result.stderr)
  const attach = (await box.runs()).find((item) => item.mode === "attach")
  assert.equal(attach.args.at(-1), box.projB)
  assert.equal(attach.opened, null)
})

test("a plain subfolder launch waits for consent before opening any host or session", { skip: !existsSync("/usr/bin/python3") }, async (t) => {
  const box = await machine(t)
  const child = path.join(box.projA, "new project")
  await mkdir(child)
  await mkdir(path.join(box.projA, ".nurel"), { recursive: true })
  const env = { ...box.env, NURELCODE_RUNTIME: box.runtime, TEST_SESSION_FILE: path.join(box.home, ".local/share/nurelcode/runtime/opencode.db") }
  const launch = (keys, args = []) => typedInTerminal({ ...box, env },
    ["--registry", box.registry, ...args], [["Esc cancels.", keys]], child)
  const cancel = await launch("\x1b")
  assert.match(cancel, /Where do you want to work\?/, cancel)
  assert.match(cancel, /CHILD-EXIT 0/, cancel)
  assert.deepEqual(await box.runs(), [])
  assert.deepEqual(await readdir(child), [])
  const parent = await launch("2\r", ["-c"])
  assert.match(parent, /CHILD-EXIT 0/, parent)
  const here = await launch("1\r")
  assert.match(here, /CHILD-EXIT 0/, here)
  assert.deepEqual((await box.runs()).filter((item) => item.mode === "attach").map((item) => [item.args.at(-1), item.opened]),
    [[box.projA, "ses_a"], [child, null]])
})
