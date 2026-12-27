import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, writeFile, readdir, rm, realpath, rename, stat, symlink, utimes } from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fork, spawn } from "node:child_process"
import { once } from "node:events"
import { fileURLToPath } from "node:url"
import { createServer } from "node:http"
import { saveRegistry, loadRegistry } from "../src/registry.js"
import { configureSlots } from "../src/slots.js"
import { claimSlots } from "../src/lease.js"
import { processStarted } from "../src/processes.js"
import { projectScope } from "../src/project-scope.js"
import { runtimeNotice, runtimeWarning, withDatabaseLock } from "../src/runtime.js"
import { RUNTIME } from "../src/engine/index.js"
import { exitCode, terminalRestore } from "../src/signals.js"
import { prepareTui } from "../src/tui-config.js"
import { noteLine } from "../src/launch-choice.js"
import { notesNotice } from "../src/ui/launch-notes-model.js"
import { brandSessionExit } from "../src/exit-branding.js"
import { relaunchArgs } from "../src/cli.js"
import { newRegistry } from "../src/endpoint-setup.js"
import { removeLast } from "./fixtures/remove-last.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
const entry = fileURLToPath(new URL("../src/entry.js", import.meta.url))

function pinned() {
  const data = structuredClone(example)
  Object.assign(data.providers.lan.models.glm, { id: "/weights/glm.gguf", context: 524288, contextMode: "manual" })
  data.providers.ollama.models.review = { id: "local-qwen", tools: true }
  data.specialists["code-review"].model = "ollama/review"
  return configureSlots(data, "code-review")
}

async function temporary(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-launch-"))
  removeLast(t, directory)
  return directory
}

async function execute(args, cwd, env = process.env, command = process.execPath) {
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
  const output = []
  const errors = []
  child.stdout.on("data", (chunk) => output.push(chunk))
  child.stderr.on("data", (chunk) => errors.push(chunk))
  const [code] = await once(child, "close")
  return { code, output: Buffer.concat(output).toString(), errors: Buffer.concat(errors).toString() }
}

test("TUI shutdown ownership comes from this launch and is bound to its launcher, including custom configs", async (t) => {
  for (const custom of [false, true]) {
    const env = { NUREL_WORKFLOW_RUNTIME_OWNERSHIP: "attached", NUREL_WORKFLOW_RUNTIME_PARENT: "1", ...(custom ? { OPENCODE_TUI_CONFIG: "/custom.json" } : {}) }
    const inherited = await prepareTui(pinned(), env)
    t.after(inherited.cleanup)
    assert.equal(inherited.env.NUREL_WORKFLOW_RUNTIME_OWNERSHIP, "unknown", "inherited metadata is never rebound as this launch's authority")
    assert.equal(inherited.env.NUREL_WORKFLOW_RUNTIME_PARENT, String(process.pid))
    const attached = await prepareTui(pinned(), env, true, undefined, [], { runtimeOwnership: "attached" })
    t.after(attached.cleanup)
    assert.equal(attached.env.NUREL_WORKFLOW_RUNTIME_OWNERSHIP, "attached")
    assert.equal(attached.env.NUREL_WORKFLOW_RUNTIME_PARENT, String(process.pid))
    assert.equal(attached.tuiConfig === undefined, custom)
  }
})

test("team shutdown presence is created for this TUI launch and cleared for headless runs", async (t) => {
  const directory = await temporary(t)
  const filename = path.join(directory, "registry.json")
  const executable = path.join(directory, "presence-runtime.cjs")
  await saveRegistry(filename, pinned())
  await writeFile(executable, [
    "#!" + process.execPath,
    "if (process.argv.includes('--version')) { console.log(" + JSON.stringify(RUNTIME.version) + "); process.exit(0) }",
    "const fs = require('node:fs'); const path = require('node:path'); const presence = process.env.NUREL_WORKFLOW_TEAM_PRESENCE;",
    "process.stdout.write(JSON.stringify({presence: presence ?? null, version: presence ? fs.readFileSync(path.join(presence, 'version'), 'utf8') : null}));",
  ].join("\n"), { mode: 0o700 })
  for (const args of [[], ["--", "run", "fixture"]]) {
    const result = await execute([entry, "--registry", filename, "--workspace", directory, "--runtime", executable, "--skip-checks", "--no-status", ...args],
      directory, { ...process.env, NUREL_WORKFLOW_TEAM_PRESENCE: "/inherited-presence" })
    assert.equal(result.code, 0, result.errors)
    const recorded = JSON.parse(result.output)
    if (!args.length) {
      assert.equal(typeof recorded.presence, "string")
      assert.notEqual(recorded.presence, "/inherited-presence")
      assert.equal(recorded.version, "nurel-team-exit-1\n")
    }
    if (args.length) assert.deepEqual(recorded, { presence: null, version: null }, "a nested headless run never inherits another TUI's exit authority")
  }
})

test("a launch waiting for the database cannot start a runtime with a retired project identity", { timeout: 30000 }, async (t) => {
  const directory = await temporary(t)
  const env = { HOME: directory, PATH: process.env.PATH, NURELCODE_KEY_STORE: "file" }
  const filename = path.join(directory, "registry.json")
  const executable = path.join(directory, "runtime.cjs")
  await saveRegistry(filename, pinned())
  await writeFile(executable, `#!${process.execPath}
if (process.argv.includes("--version")) console.log("${RUNTIME.version}")
else require("node:fs").writeFileSync("started", "unexpected")
`, { mode: 0o700 })
  const scope = await projectScope(directory, env, true)
  const result = {}
  await withDatabaseLock(env, async () => {
    const child = spawn(process.execPath, [entry, "--registry", filename, "--workspace", directory, "--runtime", executable,
      "--skip-checks", "--no-status"], { cwd: directory, env, stdio: ["ignore", "ignore", "pipe"] })
    t.after(() => { if (child.exitCode === null) child.kill() })
    const waiting = Promise.withResolvers()
    result.errors = ""
    child.stderr.on("data", (chunk) => {
      result.errors += chunk
      if (result.errors.includes("finish with the session database")) waiting.resolve()
    })
    result.exit = once(child, "close")
    await Promise.race([waiting.promise, result.exit])
    assert.match(result.errors, /finish with the session database/)
    await rm(scope.file)
  }, { operation: "clear project" })
  assert.deepEqual(await result.exit, [1, null])
  assert.match(result.errors, /Project identity changed during startup/)
  assert.equal(existsSync(path.join(directory, "started")), false)
})

test("slot leases keep one file per launcher, warn about every live holder and drop exited ones", async (t) => {
  const directory = await temporary(t)
  const data = pinned()
  const leases = path.join(directory, "slot-leases")
  const slot0 = path.join(leases, "192.168.231.21_8080-slot-0")
  const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"])
  t.after(() => sleeper.kill())
  const first = await claimSlots(data, "/projects/a", { pid: process.pid, directory: leases })
  assert.deepEqual(first.warnings, [])
  assert.deepEqual((await readdir(leases)).sort(), ["192.168.231.21_8080-slot-0", "192.168.231.21_8080-slot-1"])
  assert.deepEqual(await readdir(slot0), [`${process.pid}.json`])
  // A second live launcher is warned about the first; neither overwrites the other.
  const second = await claimSlots(data, "/projects/b", { pid: sleeper.pid, directory: leases })
  assert.equal(second.warnings.length, 2)
  assert.match(second.warnings[0], new RegExp(`Slot 0 on 192\\.168\\.231\\.21:8080 is also pinned by nurelcode pid ${process.pid} \\(/projects/a\\)`))
  assert.deepEqual((await readdir(slot0)).sort(), [`${process.pid}.json`, `${sleeper.pid}.json`].sort())
  // Once the second releases, a third launcher still sees the first (review finding F7).
  await second.release()
  const third = await claimSlots(data, "/projects/c", { pid: 2147483001, directory: leases })
  assert.match(third.warnings[0], new RegExp(`pid ${process.pid} \\(/projects/a\\)`))
  await third.release()
  // Exited holders are removed rather than reported.
  const exited = spawn(process.execPath, ["-e", ""])
  await once(exited, "exit")
  await claimSlots(data, "/projects/old", { pid: exited.pid, directory: leases })
  await first.release()
  assert.deepEqual((await claimSlots(data, "/projects/d", { pid: process.pid, directory: leases })).warnings, [])
  assert.deepEqual(await readdir(slot0), [`${process.pid}.json`])
  const unpinned = structuredClone(example)
  unpinned.providers.lan.models.glm.id = "glm"
  assert.deepEqual((await claimSlots(unpinned, directory, { directory: path.join(directory, "other") })).warnings, [])
  await assert.rejects(readdir(path.join(directory, "other")), { code: "ENOENT" })
})

test("a slot lease whose pid another process has taken since is removed, not reported; one naming its holder's start is reported", async (t) => {
  const directory = await temporary(t)
  const data = pinned()
  const leases = path.join(directory, "slot-leases")
  const slot0 = path.join(leases, "192.168.231.21_8080-slot-0")
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"])
  const recycled = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"])
  t.after(() => { holder.kill(); recycled.kill() })
  await Promise.all([once(holder, "spawn"), once(recycled, "spawn")])
  const held = await claimSlots(data, "/projects/held", { pid: holder.pid, directory: leases })
  assert.equal(JSON.parse(await readFile(path.join(slot0, `${holder.pid}.json`), "utf8")).start, await processStarted(holder.pid), "the record names its holder's start")
  // The lease of a launcher that died long ago, whose pid the running process took.
  await writeFile(path.join(slot0, `${recycled.pid}.json`), JSON.stringify({ pid: recycled.pid, start: 1000, workspace: "/projects/old" }))
  const claimed = await claimSlots(data, "/projects/new", { pid: 2147483001, directory: leases })
  assert.match(claimed.warnings[0], new RegExp(`pinned by nurelcode pid ${holder.pid} \\(/projects/held\\)\\.`))
  assert.doesNotMatch(claimed.warnings.join("\n"), /projects\/old/)
  assert.deepEqual((await readdir(slot0)).sort(), [`${holder.pid}.json`, "2147483001.json"].sort())
  await Promise.all([held.release(), claimed.release()])
})

test("concurrent slot claims warn every launcher except at most the first publisher", { timeout: 15000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-lease-race-"))
  const children = []
  t.after(async () => {
    await Promise.all(children.filter((child) => child.exitCode === null && child.signalCode === null).map(async (child) => {
      const closed = once(child, "close")
      child.kill("SIGKILL")
      await closed
    }))
    await rm(directory, { recursive: true, force: true })
  })
  for (const trial of [0, 1, 2]) {
    const leases = path.join(directory, String(trial))
    const contenders = Array.from({ length: 8 }, () => fork(new URL("./fixtures/lease-race.mjs", import.meta.url), [leases], { stdio: ["ignore", "ignore", "inherit", "ipc"] }))
    children.push(...contenders)
    await Promise.all(contenders.map((child) => once(child, "message")))
    const results = contenders.map((child) => once(child, "message"))
    for (const child of contenders) child.send({ claim: true })
    const reports = (await Promise.all(results)).map(([report]) => report)
    assert.ok(reports.filter((report) => !report.warnings.length).length <= 1, JSON.stringify(reports))
    for (const report of reports) {
      assert.equal(report.pid, contenders.find((child) => child.pid === report.pid)?.pid)
      if (!report.warnings.length) continue
      assert.equal(report.warnings.length, 1)
      assert.ok(contenders.some((child) => child.pid !== report.pid && report.warnings[0].includes(`pid ${child.pid} (`)), report.warnings[0])
    }
    for (const [index, report] of reports.entries()) {
      for (const other of reports.slice(index + 1)) {
        assert.ok(report.warnings.some((warning) => warning.includes(`pid ${other.pid} (`)) || other.warnings.some((warning) => warning.includes(`pid ${report.pid} (`)), `Both ${report.pid} and ${other.pid} missed each other`)
      }
    }
    const slot = path.join(leases, "fixture.invalid_8090-slot-0")
    assert.deepEqual((await readdir(slot)).sort(), contenders.map((child) => `${child.pid}.json`).sort())
    const closed = contenders.map((child) => once(child, "close"))
    for (const child of contenders) child.send({ release: true })
    assert.deepEqual((await Promise.all(closed)).map(([code]) => code), contenders.map(() => 0))
    assert.deepEqual(await readdir(slot), [])
  }
})

test("unavailable advisory lease storage does not block launch", async (t) => {
  const directory = await temporary(t)
  const filename = path.join(directory, "workflow.json")
  const executable = path.join(directory, "recorder.cjs")
  // Only slot leases are optional. The same state directory now also
  // holds the required project identity for Connect erasure.
  const state = path.join(directory, "state")
  const leases = path.join(state, "nurelcode", "slot-leases")
  await mkdir(path.dirname(leases), { recursive: true })
  await saveRegistry(filename, pinned())
  await writeFile(leases, "not a directory")
  await writeFile(executable, `#!${process.execPath}\nif (process.argv.includes("--version")) { console.log("${RUNTIME.version}"); process.exit(0) }\nprocess.stdout.write('launched')\n`, { mode: 0o700 })
  const result = await execute([entry, "--registry", filename, "--workspace", directory, "--opencode", executable, "--skip-checks", "--no-status"], directory, { ...process.env, XDG_STATE_HOME: state })
  assert.equal(result.code, 0, result.errors)
  assert.equal(result.output, "launched")
  assert.equal(await readFile(leases, "utf8"), "not a directory")
  const { projectScope } = await import("../src/project-scope.js")
  assert.ok((await projectScope(directory, { ...process.env, XDG_STATE_HOME: state })).id)
})

test("runtime version is checked once per executable build and any version but the pin produces a one-line warning", async (t) => {
  const directory = await temporary(t)
  const executable = path.join(directory, "opencode")
  const calls = path.join(directory, "calls")
  const cache = path.join(directory, "runtime-version.json")
  const runtime = (version) => writeFile(executable, `#!${process.execPath}\nrequire("node:fs").appendFileSync(${JSON.stringify(calls)}, "x")\nconsole.log(${JSON.stringify(version)})\n`, { mode: 0o700 })
  await runtime(RUNTIME.version)
  assert.equal(await runtimeWarning(executable, cache), undefined)
  assert.equal(await runtimeWarning(executable, cache), undefined)
  assert.equal(await readFile(calls, "utf8"), "x")
  await runtime("1.18.34-next")
  assert.match(await runtimeWarning(executable, cache), /Runtime 1\.18\.34-next has no compatible NurelCode backend profile/)
  assert.equal(await readFile(calls, "utf8"), "xx")
  assert.match(await runtimeWarning(path.join(directory, "missing"), cache), /Cannot read the runtime version/)
  // A runtime NurelCode still supports, other than the pin, runs with a warning, another patch of the pin's minor version
  // included (the strings NurelCode matches were measured on the pin alone); one newer than every profile runs as the newest.
  await runtime("1.19.3")
  assert.match(await runtimeWarning(executable, cache), /^Runtime 1\.19\.3 is not a version NurelCode was tested with; it runs as runtime 1\.19, so /)
  await runtime("1.27.10")
  assert.match(await runtimeWarning(executable, cache), /Runtime 1\.27\.10 is not a version NurelCode was tested with; it runs as runtime 1\.19, the newest NurelCode knows/)
  // The private runtime from setup is upgraded by the next launch (src/runtime.js upgradeForLaunch).
  assert.equal(runtimeNotice("1.19.3", path.join(directory, "node_modules", ".bin", "opencode"), directory),
    `The private runtime is 1.19.3, not NurelCode's pinned ${RUNTIME.version}; it still runs, and the next launch or ./setup.sh upgrades it.`)
  assert.equal(runtimeNotice(RUNTIME.version, path.join(directory, "node_modules", ".bin", "opencode"), directory), undefined)
})

test("an atomic runtime replacement invalidates the version cache even at the same size and timestamp", async (t) => {
  const directory = await temporary(t)
  const executable = path.join(directory, "runtime")
  const next = path.join(directory, "next")
  const cache = path.join(directory, "version.json")
  await writeFile(executable, `#!/bin/sh\necho 1.4.3${" ".repeat(RUNTIME.version.length - "1.4.3".length)}\n`, { mode: 0o700 })
  await writeFile(next, `#!/bin/sh\necho ${RUNTIME.version}\n`, { mode: 0o700 })
  const timestamp = new Date("2026-01-01T00:00:00Z")
  await utimes(executable, timestamp, timestamp)
  await utimes(next, timestamp, timestamp)
  const before = await stat(executable)
  assert.match(await runtimeWarning(executable, cache), /Runtime 1\.4\.3/)
  await rename(executable, path.join(directory, "retired"))
  await rename(next, executable)
  const after = await stat(executable)
  assert.equal(after.size, before.size)
  assert.equal(after.mtimeMs, before.mtimeMs)
  assert.notEqual(after.ino, before.ino)
  assert.equal(await runtimeWarning(executable, cache), undefined, "the selected runtime is now the pin")
})

test("launch warnings reach the TUI, signal exits keep shell status, and exit titles drop control bytes", async (t) => {
  const notes = [{ group: "models", text: "Shared slot warning" }]
  const ui = await prepareTui(pinned(), {}, true, "/tmp/registry.json", notes)
  t.after(ui.cleanup)
  assert.deepEqual(JSON.parse(await readFile(ui.tuiConfig, "utf8")).plugin[0][1].warnings, notes)
  const custom = await prepareTui(pinned(), { OPENCODE_TUI_CONFIG: "/custom.json" }, true, "/tmp/registry.json", notes)
  assert.deepEqual(JSON.parse(custom.env.NUREL_WORKFLOW_WARNINGS), notes)
  assert.equal(exitCode(0, null), 0)
  assert.equal(exitCode(3, null), 3)
  assert.equal(exitCode(null, "SIGTERM"), 143)
  assert.equal(exitCode(null, "SIGHUP"), 129)
  const banner = "\n█▀▀█ █▀▀█ █▀▀█ █▀▀▄\nrow\nrow\n\n  Session   Fix \x1b]52;c;ZXZpbA==\x07clipboard\n  Continue  opencode -s ses_abc123\n\n"
  const branded = brandSessionExit(banner, { color: false })
  assert.match(branded, /Session {3}Fix \]52;c;ZXZpbA==clipboard/)
  assert.doesNotMatch(branded, /[\x07\x1b]/)
})

test("flags-only shortcut launches run, holds slot leases while running and releases them on exit", async (t) => {
  const directory = await temporary(t)
  const filename = path.join(directory, "workflow.json")
  const executable = path.join(directory, "recorder.cjs")
  await saveRegistry(filename, pinned())
  const leases = path.join(directory, "state", "nurelcode", "slot-leases")
  await writeFile(executable, `#!${process.execPath}\nif (process.argv.includes("--version")) { console.log("${RUNTIME.version}"); process.exit(0) }\nconst fs = require("node:fs")\nconst root = ${JSON.stringify(leases)}\nprocess.stdout.write(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), pwd: process.env.PWD, leases: fs.readdirSync(root).sort().map((slot) => [slot, fs.readdirSync(root + "/" + slot)]) }))\n`, { mode: 0o700 })
  for (const args of [
    ["--registry", filename, "--workspace", directory, "--opencode", executable, "--skip-checks", "--no-status"],
    ["--registry", filename, "--opencode", executable, "--skip-checks", "--no-status", "--", "--log-level", "DEBUG"],
  ]) {
    const result = await execute([entry, ...args], directory, { ...process.env, XDG_STATE_HOME: path.join(directory, "state") })
    assert.equal(result.code, 0, result.errors)
    const recorded = JSON.parse(result.output)
    assert.deepEqual(recorded.args, args.includes("--") ? ["--log-level", "DEBUG"] : [])
    assert.equal(await realpath(recorded.cwd), await realpath(directory))
    // A runtime finds its project through PWD, so it names the workspace, not the launcher's directory.
    assert.equal(await realpath(recorded.pwd), await realpath(directory))
    assert.deepEqual(recorded.leases.map(([slot, files]) => [slot, files.length]), [["192.168.231.21_8080-slot-0", 1], ["192.168.231.21_8080-slot-1", 1]])
    assert.deepEqual(await Promise.all((await readdir(leases)).map((slot) => readdir(path.join(leases, slot)))), [[], []])
  }
  // Run options alone launch too (test/cli-args.test.js); -h still shows the commands.
  const help = await execute([entry, "--registry", filename, "--skip-checks", "-h"], directory)
  assert.equal(help.code, 0, help.errors)
  assert.match(help.output, /NurelCode — coding with a team of agents/)
  assert.match(help.output, /nurelcode help \[TOPIC\]/)
})

test("a UI that names its session in the relaunch file has nurelcode start again on that session", async (t) => {
  const directory = await temporary(t)
  const filename = path.join(directory, "workflow.json")
  const executable = path.join(directory, "recorder.cjs")
  const runs = path.join(directory, "runs.jsonl")
  await saveRegistry(filename, pinned())
  // The first run asks for a restart as the UI's Restart now does; the second only records its arguments.
  await writeFile(executable, `#!${process.execPath}\nconst fs = require("node:fs")\nif (process.argv.includes("--version")) { console.log(${JSON.stringify(RUNTIME.version)}); process.exit(0) }
const first = !fs.existsSync(${JSON.stringify(runs)})\nfs.appendFileSync(${JSON.stringify(runs)}, JSON.stringify(process.argv.slice(2)) + "\\n")
if (first) fs.writeFileSync(process.env.NUREL_WORKFLOW_RELAUNCH, "ses_0relaunchfixture000000000\\n")\n`, { mode: 0o700 })
  // What a launcher that was killed left: the launch removes it.
  const killed = spawn("true", { stdio: "ignore" })
  await once(killed, "exit")
  await mkdir(path.join(directory, `nurelcode-live-${killed.pid}-k1ll3d`, "inside"), { recursive: true })
  await writeFile(path.join(directory, `nurelcode-refusals-${killed.pid}-0f8c.jsonl`), "")
  const result = await execute([entry, "--registry", filename, "--workspace", directory, "--opencode", executable, "--skip-checks", "-c"], directory,
    { ...process.env, XDG_STATE_HOME: path.join(directory, "state"), TMPDIR: directory })
  assert.equal(result.code, 0, result.errors)
  assert.deepEqual((await readdir(directory)).filter((name) => /^nurel(?:code-live|code-refusals|-tui)-/.test(name)), [], "neither the killed launcher's files nor the launches' own are left")
  assert.deepEqual((await readFile(runs, "utf8")).trim().split("\n").map((line) => JSON.parse(line)), [["--continue"], ["--session", "ses_0relaunchfixture000000000"]],
    "--continue gives way to the session the UI named, and the restarted runtime asks for nothing more")
  assert.deepEqual((await readdir(directory)).filter((name) => name.startsWith("nurelcode-relaunch-")), [], "the relaunch file is gone")
  assert.deepEqual(relaunchArgs(["run", "-s", "ses_old", "--", "--log-level", "DEBUG"], "ses_new"), ["run", "-s", "ses_old", "--session", "ses_new", "--", "--log-level", "DEBUG"])
  assert.deepEqual(relaunchArgs(["--", "-s", "ses_old", "--port", "4096", "--session=ses_old", "-c"], "ses_new"), ["--session", "ses_new", "--", "--port", "4096"],
    "a session or --continue passed through to the runtime goes: it refuses a second session")
  assert.deepEqual(relaunchArgs(["--continue"], ""), ["--continue"], "an empty file (a main model added) starts it as it was started")
  assert.deepEqual(relaunchArgs(["-c"], "--help"), ["-c"], "only a session ID is passed on")
  assert.deepEqual(relaunchArgs(["--allow-all", "-c"], "ses_new"), ["--allow-all", "--session", "ses_new"], "/restart keeps allow-all for the session")
})

// The runtime ends leaving a service its agent started, which ignores SIGTERM: the launcher's cleanup
// stops it over its grace period. A Ctrl-C meanwhile must not kill the launcher halfway through.
test("a signal while the launcher cleans up after its runtime neither kills it nor leaves its agents' services running", { skip: process.platform !== "darwin" && "the service is found by the marker ps shows on macOS", timeout: 90000 }, async (t) => {
  const directory = await realpath(await temporary(t))
  const filename = path.join(directory, "workflow.json")
  const executable = path.join(directory, "runtime.cjs")
  const service = path.join(directory, "service.pid")
  await saveRegistry(filename, pinned())
  await writeFile(executable, `#!${process.execPath}\nif (process.argv.includes("--version")) { console.log(${JSON.stringify(RUNTIME.version)}); process.exit(0) }
const fs = require("node:fs"), { spawn } = require("node:child_process")
import(${JSON.stringify(new URL("../src/services.js", import.meta.url).href)}).then((services) => {
  const marker = services.serviceMarker({ project: fs.realpathSync(process.cwd()), kind: "agent", session: "ses_main", call: "call_1", owner: process.env.NUREL_LAUNCHER.split(" ").at(-1) })
  const left = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", env: { ...process.env, [services.SERVICE_VARIABLE]: marker } })
  left.unref()
  fs.writeFileSync(${JSON.stringify(service)}, String(left.pid))
  process.exit(3)
})\n`, { mode: 0o700 })
  const launcher = spawn(process.execPath, [entry, "--registry", filename, "--workspace", directory, "--opencode", executable, "--skip-checks", "--no-status"],
    { cwd: directory, env: { ...process.env, XDG_STATE_HOME: path.join(directory, "state") }, stdio: ["ignore", "pipe", "pipe"] })
  const errors = []
  launcher.stderr.on("data", (chunk) => errors.push(chunk))
  const exited = once(launcher, "exit")
  t.after(() => launcher.kill("SIGKILL"))
  for (const deadline = Date.now() + 30000; !existsSync(service) && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 20))
  const left = Number(await readFile(service, "utf8"))
  t.after(() => { try { process.kill(left, "SIGKILL") } catch {} })
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(launcher.exitCode, null, "the launcher is still cleaning up")
  launcher.kill("SIGINT")
  const [code, signal] = await exited
  assert.deepEqual([code, signal], [3, null], Buffer.concat(errors).toString())
  assert.match(Buffer.concat(errors).toString(), /Stopped 1 process your agents left running: node \(pid \d+\)\./)
  assert.throws(() => process.kill(left, 0), { code: "ESRCH" }, "the service was stopped")
})

test("--allow-all, or NURELCODE_ALLOW_ALL=1, launches main without permission prompts, says so once and marks the UI; never saved", async (t) => {
  const directory = await temporary(t)
  const filename = path.join(directory, "workflow.json")
  const executable = path.join(directory, "recorder.cjs")
  await saveRegistry(filename, pinned())
  const saved = await readFile(filename, "utf8")
  await writeFile(executable, `#!${process.execPath}\nif (process.argv.includes("--version")) { console.log("${RUNTIME.version}"); process.exit(0) }\nconst fs = require("node:fs")
const tui = JSON.parse(fs.readFileSync(process.env.OPENCODE_TUI_CONFIG, "utf8")).plugin[0][1]
process.stdout.write("RECORDED" + JSON.stringify({ main: JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).agent.nurel.permission, marker: tui.allowAll ?? null, variable: process.env.NUREL_WORKFLOW_ALLOW_ALL ?? null, warnings: tui.warnings }))\n`, { mode: 0o700 })
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "NURELCODE_ALLOW_ALL"))
  const launch = async (args, env = {}) => {
    const result = await execute([entry, "--registry", filename, "--workspace", directory, "--opencode", executable, "--skip-checks", ...args], directory,
      { ...inherited, XDG_STATE_HOME: path.join(directory, "state"), ...env })
    assert.equal(result.code, 0, result.errors)
    return { ...JSON.parse(result.output.slice(result.output.indexOf("RECORDED") + 8)), errors: result.errors }
  }
  const notice = "Allow-all: main runs without permission prompts this session (coders keep their limits)"
  const plain = await launch([])
  assert.deepEqual([plain.main.external_directory["*"], plain.main.bash["sudo *"], plain.main.browser_install, plain.marker, plain.variable], ["ask", "ask", "ask", null, null])
  assert.doesNotMatch(plain.errors, /Allow-all/)
  // nurelcode --allow-all launches without run, as the installed shortcut is used.
  for (const [args, env] of [[["--allow-all"]], [["run"], { NURELCODE_ALLOW_ALL: "1" }]]) {
    const all = await launch(args, env)
    assert.deepEqual([all.main.external_directory["*"], all.main.bash["sudo *"], all.main.browser_install, all.main.read["*.env"]], ["allow", "allow", "allow", "allow"], args.join(" "))
    assert.deepEqual([all.marker, all.variable, all.warnings[0]], [true, "1", { group: "session", kind: "context", text: notice }], "the UI marks it and shows the notice")
    // The mode the user chose asks nothing of them: the sidebar counts its note muted, not amber.
    assert.deepEqual(notesNotice(all.warnings.slice(0, 1)), { text: "1 launch note · /notes", color: "textMuted" })
    assert.equal(all.errors.split("\n").filter((line) => line === notice).length, 1, "the shell hears it once")
  }
  assert.equal(await readFile(filename, "utf8"), saved, "the registry is never changed")
  const refused = await execute([entry, "--registry", filename, "agents", "--allow-all"], directory, inherited)
  assert.equal(refused.code, 1)
  assert.match(refused.errors, /--allow-all applies to run, config, not agents/)
})

test("a launch keeps Claude Code and other external skills out of the coordinator's prompt unless the user opts in", async (t) => {
  const directory = await temporary(t)
  const filename = path.join(directory, "workflow.json")
  const executable = path.join(directory, "recorder.cjs")
  await saveRegistry(filename, pinned())
  await writeFile(executable, `#!${process.execPath}\nif (process.argv.includes("--version")) { console.log("${RUNTIME.version}"); process.exit(0) }\nprocess.stdout.write(JSON.stringify({ skills: process.env.OPENCODE_DISABLE_EXTERNAL_SKILLS ?? null }))\n`, { mode: 0o700 })
  const launch = async (env) => {
    const result = await execute([entry, "--registry", filename, "--workspace", directory, "--opencode", executable, "--skip-checks", "--no-status"], directory, { ...env, XDG_STATE_HOME: path.join(directory, "state") })
    assert.equal(result.code, 0, result.errors)
    return JSON.parse(result.output).skills
  }
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "OPENCODE_DISABLE_EXTERNAL_SKILLS"))
  assert.equal(await launch(inherited), "true")
  assert.equal(await launch({ ...inherited, OPENCODE_DISABLE_EXTERNAL_SKILLS: "false" }), "false", "the user's own choice wins")
})

// A cloned repository's opencode.json and .opencode/{plugin,command,agent} would load their plugins
// and MCP servers at launch, before any prompt: the runtime reads them only on --project-config. Its
// AGENTS.md, which the runtime reads only with that configuration, still reaches the prompt.
test("a launch outside this checkout loads no project runtime config unless --project-config, and keeps the project's AGENTS.md", async (t) => {
  const directory = await temporary(t)
  const project = path.join(directory, "project")
  const filename = path.join(directory, "workflow.json")
  const executable = path.join(directory, "recorder.cjs")
  await mkdir(path.join(project, ".git"), { recursive: true })
  await mkdir(path.join(project, "src"))
  await writeFile(path.join(project, "AGENTS.md"), "Run the tests.\n")
  await writeFile(path.join(project, "opencode.json"), JSON.stringify({ plugin: ["file:///nonexistent/planted.js"] }))
  await saveRegistry(filename, pinned())
  await writeFile(executable, `#!${process.execPath}\nif (process.argv.includes("--version")) { console.log("${RUNTIME.version}"); process.exit(0) }\nprocess.stdout.write(JSON.stringify({ project: process.env.OPENCODE_DISABLE_PROJECT_CONFIG ?? null, instructions: JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).instructions ?? null }))\n`, { mode: 0o700 })
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "OPENCODE_DISABLE_PROJECT_CONFIG"))
  const launch = async (workspace, env, extra = []) => {
    const result = await execute([entry, "--registry", filename, "--workspace", workspace, "--opencode", executable, "--skip-checks", "--no-status", ...extra], workspace, { ...env, XDG_STATE_HOME: path.join(directory, "state") })
    assert.equal(result.code, 0, result.errors)
    return JSON.parse(result.output)
  }
  const agents = [path.join(await realpath(project), "AGENTS.md")]
  assert.deepEqual(await launch(project, inherited), { project: "true", instructions: agents })
  assert.deepEqual(await launch(path.join(project, "src"), inherited), { project: "true", instructions: agents }, "found from a subfolder up to the repository's top")
  assert.deepEqual(await launch(project, inherited, ["--project-config"]), { project: "false", instructions: agents }, "the explicit opt-in")
  assert.deepEqual(await launch(project, { ...inherited, OPENCODE_DISABLE_PROJECT_CONFIG: "false" }), { project: "false", instructions: agents }, "the user's own choice wins")
})

test("an offline optional vision server warns in the TUI while a required one blocks launch", async (t) => {
  const directory = await temporary(t)
  // The server first reports a loading model, as a restarted llama.cpp does.
  const loading = { remaining: 1 }
  const server = createServer((request, response) => {
    response.setHeader("content-type", "application/json")
    if (request.url === "/health" && loading.remaining-- > 0) {
      response.statusCode = 503
      return response.end(JSON.stringify({ error: { message: "Loading model", code: 503 } }))
    }
    if (request.url === "/api/tags") return response.end(JSON.stringify({ models: [{ name: "qwen2.5vl:32b" }] }))
    if (request.url === "/api/show") return response.end(JSON.stringify({ capabilities: ["completion", "vision", "thinking"] }))
    response.end(JSON.stringify(request.url === "/v1/models" ? { data: [{ id: "/weights/glm.gguf" }] } : [0, 1].map((id) => ({ id, n_ctx: 524288 }))))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const data = pinned()
  data.providers.lan.baseURL = `http://127.0.0.1:${server.address().port}/v1`
  data.providers.ollama.baseURL = "http://127.0.0.1:9/v1"
  data.providers.ollama.models.vision = { id: "qwen2.5vl:32b", vision: true, context: 32768, contextMode: "manual", output: 4096 }
  data.specialists["code-review"].enabled = false
  Object.assign(data.specialists["image-to-text"], { enabled: true, optional: true, model: "ollama/vision" })
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, data)
  const executable = path.join(directory, "recorder.cjs")
  await writeFile(executable, `#!${process.execPath}\nif (process.argv.includes("--version")) { console.log("${RUNTIME.version}"); process.exit(0) }\nconst fs = require("node:fs")\nconst tui = JSON.parse(fs.readFileSync(process.env.OPENCODE_TUI_CONFIG, "utf8"))\nprocess.stdout.write("RECORDED" + JSON.stringify({ warnings: tui.plugin[0][1].warnings, mcp: JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).mcp.workflow.enabled }))\n`, { mode: 0o700 })
  const env = { ...process.env, XDG_STATE_HOME: path.join(directory, "state") }
  const launched = await execute([entry, "--registry", filename, "--workspace", directory, "--opencode", executable], directory, env)
  assert.equal(launched.code, 0, launched.errors)
  assert.match(launched.errors, new RegExp(`Waiting for 127\\.0\\.0\\.1:${server.address().port} to finish loading its model`))
  const recorded = JSON.parse(launched.output.slice(launched.output.indexOf("RECORDED") + 8))
  assert.equal(recorded.mcp, true)
  assert.equal(recorded.warnings.length, 1)
  assert.match(recorded.warnings[0].text, /Optional ollama\/vision is unavailable \(Cannot reach http:\/\/127\.0\.0\.1:9\/api\/tags/)
  assert.deepEqual([recorded.warnings[0].group, recorded.warnings[0].server, recorded.warnings[0].models], ["models", "127.0.0.1:9", ["ollama/vision"]])
  assert.match(launched.errors, /^Optional ollama\/vision is unavailable \(Cannot reach http:\/\/127\.0\.0\.1:9\/api\/tags[^\n]*$/m, "the terminal hears it as one line")
  // A required specialist that is down no longer stops the launch: the session is where
  // models and settings can be changed, so it starts and says what is unreachable.
  data.specialists["image-to-text"].optional = false
  await saveRegistry(filename, data)
  const unreachable = await execute([entry, "--registry", filename, "--workspace", directory, "--opencode", executable], directory, env)
  assert.equal(unreachable.code, 0, unreachable.errors)
  const warned = JSON.parse(unreachable.output.slice(unreachable.output.indexOf("RECORDED") + 8))
  assert.match(noteLine(warned.warnings[0]), /ollama\/vision \(used by [^)]*\) cannot be used: Cannot reach http:\/\/127\.0\.0\.1:9\/api\/tags[^\n]*move them in \/agents/)
  assert.doesNotMatch(noteLine(warned.warnings[0]), /\(the main model\)/)
  // A reachable vision helper that thinks by default warns, so its descriptions are not silently empty.
  data.providers.ollama.baseURL = `http://127.0.0.1:${server.address().port}/v1`
  await saveRegistry(filename, data)
  const thinking = await execute([entry, "--registry", filename, "--workspace", directory, "--opencode", executable], directory, env)
  assert.equal(thinking.code, 0, thinking.errors)
  assert.deepEqual(JSON.parse(thinking.output.slice(thinking.output.indexOf("RECORDED") + 8)).warnings.map((note) => note.text.replace(/\(.*/, "")), ["ollama/vision: Ollama reports a thinking model; image descriptions can spend the whole output budget thinking. Set its body.reasoning_effort \"none\" "])
})

test("nurelcode goal shows the ledger and records the user's decisions without needing a registry", async (t) => {
  const { proposeGoalChange, loadGoal } = await import("../src/goal.js")
  const directory = await temporary(t)
  const missing = path.join(directory, "missing-registry.json")
  const empty = await execute([entry, "goal", "--workspace", directory, "--registry", missing], directory)
  assert.equal(empty.code, 0, empty.errors)
  assert.match(empty.output, /No goal yet\. The coordinator proposes one when you state a goal/)
  await proposeGoalChange(directory, { action: "goal", payload: { statement: "Ship a safe login flow", criteria: ["Login rejects SQL injection"] }, reason: "User request", by: "nurel" })
  const accepted = await execute([entry, "goal", "accept", "P1", "--workspace", directory, "--registry", missing], directory)
  assert.equal(accepted.code, 0, accepted.errors)
  assert.match(accepted.output, /Accepted P1\./)
  await proposeGoalChange(directory, { action: "add", payload: { text: "Audit log" }, reason: "Compliance", by: "nurel" })
  const rejected = await execute([entry, "goal", "reject", "P2", "--reason", "Later milestone", "--workspace", directory, "--registry", missing], directory)
  assert.equal(rejected.code, 0, rejected.errors)
  const ledger = await loadGoal(directory)
  assert.deepEqual(ledger.proposals.map((item) => [item.id, item.status, item.decidedBy]), [["P1", "accepted", "user"], ["P2", "rejected", "user"]])
  const shown = await execute([entry, "goal", "--workspace", directory, "--registry", missing], directory)
  assert.match(shown.output, /^\[Goal ledger snapshot G1 r\d+/)
  assert.match(shown.output, /"id": "C1",\n\s+"state": "open"/)
  const again = await execute([entry, "goal", "accept", "P1", "--workspace", directory, "--registry", missing], directory)
  assert.equal(again.code, 1)
  assert.match(again.errors, /P1 was already accepted/)
})

test("nurelcode lessons decides working rules apart from the goal; a ledger with lesson proposals from before still works", async (t) => {
  const { applyProjectChange, loadGoal } = await import("../src/goal.js")
  const { loadLessons } = await import("../src/lessons.js")
  const directory = await temporary(t)
  const missing = path.join(directory, "missing-registry.json")
  const run = (...args) => execute([entry, ...args, "--workspace", directory, "--registry", missing], directory)
  assert.match((await run("lessons")).output, /^No lessons yet\. Main adds a working rule when a task teaches the team something/)
  // A project's ledger as the previous release left it: a goal change and two lesson proposals, decided in /goal then.
  const at = "2026-10-20T10:00:00.000Z"
  await mkdir(path.join(directory, ".nurel"), { recursive: true })
  await writeFile(path.join(directory, ".nurel", "goal.json"), JSON.stringify({ version: 1, revision: 4,
    goal: { id: "G1", statement: "Ship the login flow", constraints: [], nonGoals: [], status: "active", createdAt: at, nextCriterion: 0 }, criteria: [],
    proposals: [
      { id: "P1", action: "add", payload: { text: "Login rejects SQL injection" }, reason: "Security", by: "nurel", at, status: "pending", goal: "G1" },
      { id: "P2", action: "lesson", payload: { text: "Coders: never rename, create, or switch git branches in a task worktree.", roles: ["coder"] }, reason: "Task-859b1a6c froze after its coder renamed the branch", by: "nurel", at, status: "pending", goal: null },
      { id: "P3", action: "lesson", payload: { text: "Run the workflow tests from packages/workflow." }, reason: "A coder ran them from the root", by: "nurel", at, status: "pending", goal: null },
    ],
    checkpoints: [], history: [{ at, by: "nurel", change: 'proposed P2: lesson "Coders: never rename, create, or switch git branches in a task worktree."' }], counters: { goal: 1, proposal: 3, evidence: 0 } }, null, 2))

  const goal = await run("goal")
  assert.equal(goal.code, 0, goal.errors)
  assert.deepEqual(JSON.parse(goal.output.slice(goal.output.indexOf("{"), goal.output.lastIndexOf("}") + 1)).pending.map((item) => item.id), ["P1"], "the goal lists only its own change")
  assert.match(goal.output, /Awaiting user confirmation: P1 add "Login rejects SQL injection"\n/)
  assert.match(goal.output, /\n2 proposed lessons \(working rules for the team, not goal changes\) await you: nurelcode lessons\n$/)
  const listed = await run("lessons", "list")
  assert.equal(listed.code, 0, listed.errors)
  assert.equal(listed.output, [
    "Lessons (.nurel/lessons.md) · 0/12,000 characters", "  None yet.", "", "Proposed earlier, awaiting you:",
    "  P2 a working rule for coders: Coders: never rename, create, or switch git branches in a task worktree.",
    "     Why: Task-859b1a6c froze after its coder renamed the branch · proposed by nurel", "     nurelcode lessons accept P2 [--text TEXT] · nurelcode lessons reject P2",
    "  P3 a working rule for main, coders and reviewers: Run the workflow tests from packages/workflow.",
    "     Why: A coder ran them from the root · proposed by nurel", "     nurelcode lessons accept P3 [--text TEXT] · nurelcode lessons reject P3", ""].join("\n"))

  const wrong = await run("lessons", "accept", "P1")
  assert.equal(wrong.code, 1)
  assert.match(wrong.errors, /P1 is a goal change, not a lesson; decide it in \/goal or with nurelcode goal accept\|reject P1/)
  // The old way still takes a lesson's id, and says where lessons are decided now.
  const old = await run("goal", "accept", "P2")
  assert.equal(old.code, 0, old.errors)
  assert.equal(old.errors, "Note: P2 is a lesson, not a goal change. Decide lessons with nurelcode lessons accept|reject P2; goal accept|reject still takes them for now.\n")
  assert.match(old.output, /^Accepted P2\. Main gets the lesson in its next session/)
  const reworded = await run("lessons", "accept", "P3", "--text", "Run npm test from packages/workflow.")
  assert.equal(reworded.code, 0, reworded.errors)
  assert.equal(reworded.output, "Accepted P3 · a working rule for main, coders and reviewers: Run npm test from packages/workflow.\nMain gets it in its next session, coders and reviewers with their next task.\n")
  assert.deepEqual((await loadLessons(directory)).map((item) => [item.id, item.roles, item.text]), [
    ["L1", ["coder"], "Coders: never rename, create, or switch git branches in a task worktree."], ["L2", ["main", "coder", "reviewer"], "Run npm test from packages/workflow."]])
  const ledger = await loadGoal(directory)
  ledger.proposals.push({ id: "P4", action: "lesson", payload: { text: "Prefer small commits." }, reason: "Reviews were slow", by: "nurel", at, status: "pending", goal: null })
  ledger.counters.proposal = 4
  await writeFile(path.join(directory, ".nurel", "goal.json"), JSON.stringify(ledger))
  const rejected = await run("lessons", "reject", "P4", "--reason", "Covered by the tiers")
  assert.equal(rejected.code, 0, rejected.errors)
  assert.equal(rejected.output, "Rejected P4 · a working rule for main, coders and reviewers: Prefer small commits.\nThe lessons are unchanged.\n")
  assert.deepEqual((await loadGoal(directory)).proposals.map((item) => [item.id, item.status]), [["P1", "pending"], ["P2", "accepted"], ["P3", "accepted"], ["P4", "rejected"]])
  const after = await run("lessons")
  assert.match(after.output, /^Lessons \(\.nurel\/lessons\.md\) · \d+\/12,000 characters\n  L1 \(coder\) Coders: never rename[^\n]*\n  L2 \(main, coder, reviewer\) Run npm test from packages\/workflow\.\n\nPrompt budget per role \(pinned first, then each task's matches, then the newest\):\n  main     \d+\/2,500 characters · 2 of 2 lessons\n  coder    \d+\/2,500 characters · 2 of 2 lessons\n  reviewer \d+\/2,500 characters · 1 of 1 lesson\n$/)
  // Tags and pins show beside each rule; the registry's lessons block sets the room and the budgets.
  await writeFile(path.join(directory, ".nurel", "lessons.md"), "# Project lessons\n\n- [L1] (coder) {pinned, web} Run web tests from web/.\n")
  // A line written by hand reaches no prompt until the user accepts it.
  assert.match((await run("lessons")).output, /L1 \[hand-added, not accepted\] \(coder\) pinned #web Run web tests from web\/\./)
  assert.equal((await run("lessons", "accept", "L1")).code, 0)
  const limits = path.join(directory, "limits.json")
  await writeFile(limits, JSON.stringify({ version: 1, lessons: { store: 3000, prompt: 1000 } }))
  const tagged = await execute([entry, "lessons", "--workspace", directory, "--registry", limits], directory)
  assert.equal(tagged.output, ["Lessons (.nurel/lessons.md) · 53/3,000 characters", "  L1 (coder) pinned #web Run web tests from web/.", "",
    "Prompt budget per role (pinned first, then each task's matches, then the newest):",
    "  main     53/1,000 characters · 1 of 1 lesson · 1 pinned", "  coder    26/1,000 characters · 1 of 1 lesson · 1 pinned", "  reviewer 0/1,000 characters · 0 of 0 lessons", ""].join("\n"))
  // Main's own lessons apply at once; the list shows them newest first, and undo takes one back.
  await applyProjectChange(directory, { action: "lesson", payload: { text: "Keep commits small." }, reason: "Reviews were slow", by: "nurel" })
  const changed = await run("lessons")
  assert.match(changed.output, /^Changed by main, newest first \(nurelcode lessons undo CHANGE\):\n  P5 \w{3} \d+, \d\d:\d\d L2 a working rule for main, coders and reviewers: Keep commits small\.\n     Why: Reviews were slow\n\nLessons /)
  const undone = await run("lessons", "undo", "P5")
  assert.equal(undone.output, "Undid P5. New tasks go without it, and main's next session.\n")
  assert.deepEqual((await loadLessons(directory)).map((item) => item.id), ["L1"])
  const misplaced = await run("goal", "accept", "P1", "--text", "x")
  assert.equal(misplaced.code, 1)
  assert.match(misplaced.errors, /--text applies to goal confirm, lessons accept, not goal accept/)
})

test("a slot allocation doctor verified is kept for the launch when the later context read fails", async (t) => {
  const directory = await temporary(t)
  const reads = { slots: 0, failed: 0 }
  const server = createServer((request, response) => {
    response.setHeader("content-type", "application/json")
    if (request.url === "/v1/models") return response.end(JSON.stringify({ data: [{ id: "/weights/glm.gguf" }] }))
    // Doctor's read succeeds; every later read of the allocation fails, as a busy server's can.
    if ((request.url.startsWith("/slots") && reads.slots++ > 0) || request.url.startsWith("/props")) {
      reads.failed++
      response.statusCode = 500
      return response.end(JSON.stringify({ error: { message: "busy" } }))
    }
    if (request.url.startsWith("/slots")) return response.end(JSON.stringify([0, 1].map((id) => ({ id, n_ctx: 393216 }))))
    response.end("{}")
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const data = pinned()
  data.providers.lan.baseURL = `http://127.0.0.1:${server.address().port}/v1`
  data.specialists["code-review"].enabled = false
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, data)
  const executable = path.join(directory, "recorder.cjs")
  await writeFile(executable, `#!${process.execPath}\nif (process.argv.includes("--version")) { console.log("${RUNTIME.version}"); process.exit(0) }\nprocess.stdout.write("RECORDED" + JSON.stringify(JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).provider.lan.models.glm.limit))\n`, { mode: 0o700 })
  const launched = await execute([entry, "--registry", filename, "--workspace", directory, "--opencode", executable], directory, { ...process.env, XDG_STATE_HOME: path.join(directory, "state") })
  assert.equal(launched.code, 0, launched.errors)
  assert.ok(reads.failed > 0, "the launch read the allocation again after doctor, and that read failed")
  assert.equal(JSON.parse(launched.output.slice(launched.output.indexOf("RECORDED") + 8)).context, 393216)
})

test("a run within minutes of one whose checks all passed reuses them, until the registry changes", async (t) => {
  const directory = await temporary(t)
  const reads = { models: 0 }
  const server = createServer((request, response) => {
    response.setHeader("content-type", "application/json")
    if (request.url === "/v1/models") reads.models++
    response.end(JSON.stringify(request.url === "/v1/models" ? { data: [{ id: "/weights/glm.gguf" }] } : [0, 1].map((id) => ({ id, n_ctx: 393216 }))))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const data = pinned()
  data.providers.lan.baseURL = `http://127.0.0.1:${server.address().port}/v1`
  data.specialists["code-review"].enabled = false
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, data)
  const executable = path.join(directory, "recorder.cjs")
  await writeFile(executable, `#!${process.execPath}\nif (process.argv.includes("--version")) { console.log("${RUNTIME.version}"); process.exit(0) }\n`, { mode: 0o700 })
  const run = async () => {
    const before = reads.models
    const launched = await execute([entry, "--registry", filename, "--workspace", directory, "--opencode", executable], directory, { ...process.env, XDG_STATE_HOME: path.join(directory, "state") })
    assert.equal(launched.code, 0, launched.errors)
    return { models: reads.models - before, errors: launched.errors, checks: JSON.parse(launched.output.slice(launched.output.indexOf("["), launched.output.indexOf("]\n") + 1)) }
  }
  const first = await run()
  assert.ok(first.models > 0)
  assert.doesNotMatch(first.errors, /reused/)
  const second = await run()
  assert.match(second.errors, /Model checks from \d+ s ago reused/)
  assert.ok(second.models < first.models, "the models were not checked again")
  assert.deepEqual(second.checks, first.checks, "a script reads the same checks")
  await saveRegistry(filename, { ...await loadRegistry(filename), specialists: { ...data.specialists, "code-review": { ...data.specialists["code-review"], description: "Changed" } } })
  const third = await run()
  assert.doesNotMatch(third.errors, /reused/, "a changed registry is checked again")
  assert.equal(third.models, first.models)
})

test("a headless run's standard output is the runtime's alone: the checks and context limits go to standard error", async (t) => {
  const directory = await temporary(t)
  const server = createServer((request, response) => {
    response.setHeader("content-type", "application/json")
    response.end(JSON.stringify(request.url === "/v1/models" ? { data: [{ id: "/weights/glm.gguf" }] } : [0, 1].map((id) => ({ id, n_ctx: 393216 }))))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const data = pinned()
  data.providers.lan.baseURL = `http://127.0.0.1:${server.address().port}/v1`
  data.specialists["code-review"].enabled = false
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, data)
  const executable = path.join(directory, "events.cjs")
  await writeFile(executable, `#!${process.execPath}\nif (process.argv.includes("--version")) { console.log("${RUNTIME.version}"); process.exit(0) }\nprocess.stdout.write('{"type":"text"}\\n')\n`, { mode: 0o700 })
  const record = path.join(directory, "record")
  const launched = await execute([entry, "run", "--registry", filename, "--workspace", directory, "--opencode", executable, "--record", record, "--", "run", "--format", "json", "Say hi"], directory,
    { ...process.env, XDG_STATE_HOME: path.join(directory, "state") })
  assert.equal(launched.code, 0, launched.errors)
  assert.equal(launched.output, '{"type":"text"}\n', "a line parser reads the event stream alone")
  assert.match(launched.errors, /"model": "lan\/glm"/, "the checks are still shown")
  assert.match(launched.errors, /"context": 393216/, "and the context limits")
  assert.equal(await readFile(path.join(record, "transcript.jsonl"), "utf8"), launched.output, "the record's transcript is what standard output printed")
  // A plain launch without a terminal still prints its checks on standard output, for scripts.
  const plain = await execute([entry, "--registry", filename, "--workspace", directory, "--opencode", executable], directory, { ...process.env, XDG_STATE_HOME: path.join(directory, "state") })
  assert.match(plain.output, /^\[\n/)
})

test("a launch records the thinking levels Ollama advertises, so /effort offers them", async (t) => {
  const directory = await temporary(t)
  const server = createServer((request, response) => {
    response.setHeader("content-type", "application/json")
    if (request.url === "/api/tags") return response.end(JSON.stringify({ models: [{ name: "muse-glimmer:latest" }] }))
    if (request.url === "/api/show") return response.end(JSON.stringify({ capabilities: ["completion", "tools", "thinking"], thinking: { values: [false, "low", "high", "max"], default: "high" } }))
    response.end(JSON.stringify(request.url === "/v1/models" ? { data: [{ id: "/weights/glm.gguf" }] } : [0, 1].map((id) => ({ id, n_ctx: 524288 }))))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const data = pinned()
  data.providers.lan.baseURL = `http://127.0.0.1:${server.address().port}/v1`
  data.providers.ollama.baseURL = `http://127.0.0.1:${server.address().port}/v1`
  data.providers.ollama.models.glimmer = { id: "muse-glimmer:latest", tools: true, context: 32768, contextMode: "manual" }
  data.specialists["code-review"].enabled = false
  data.specialists["muse-review"] = { kind: "agent", enabled: true, model: "ollama/glimmer", description: "Review" }
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, data)
  const executable = path.join(directory, "recorder.cjs")
  await writeFile(executable, `#!${process.execPath}\nif (process.argv.includes("--version")) { console.log("${RUNTIME.version}"); process.exit(0) }\n`, { mode: 0o700 })
  const launched = await execute([entry, "--registry", filename, "--workspace", directory, "--opencode", executable], directory, { ...process.env, XDG_STATE_HOME: path.join(directory, "state") })
  assert.equal(launched.code, 0, launched.errors)
  assert.deepEqual((await loadRegistry(filename)).providers.ollama.models.glimmer.effort, { levels: ["none", "low", "high", "max"], default: "high", transport: "openai", source: "ollama" })
})

test("over SSH outside tmux or screen, launch suggests keeping the session alive", async (t) => {
  const directory = await temporary(t)
  const filename = path.join(directory, "workflow.json")
  const executable = path.join(directory, "recorder.cjs")
  await saveRegistry(filename, pinned())
  await writeFile(executable, `#!${process.execPath}\nif (process.argv.includes("--version")) { console.log("${RUNTIME.version}"); process.exit(0) }\nprocess.stdout.write("launched")\n`, { mode: 0o700 })
  const args = [entry, "--registry", filename, "--workspace", directory, "--opencode", executable, "--skip-checks", "--no-status"]
  const plain = { ...process.env, XDG_STATE_HOME: path.join(directory, "state") }
  for (const key of ["SSH_CONNECTION", "TMUX", "STY"]) delete plain[key]
  const remote = await execute(args, directory, { ...plain, SSH_CONNECTION: "10.0.0.2 51000 10.0.0.1 22" })
  assert.match(remote.errors, /Running over SSH[\s\S]*tmux or screen/)
  const inTmux = await execute(args, directory, { ...plain, SSH_CONNECTION: "10.0.0.2 51000 10.0.0.1 22", TMUX: "/tmp/tmux-1/default,1,0" })
  assert.doesNotMatch(inTmux.errors, /Running over SSH/)
  assert.doesNotMatch((await execute(args, directory, plain)).errors, /Running over SSH/)
})

// Runs a command with a terminal for its stdin, stdout and stderr, as a user's launch has, and
// returns what it wrote there and how it exited.
const terminal = `
import os, pty, select, signal, sys, time
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
out = b""
deadline = time.time() + 60
while time.time() < deadline:
    if select.select([fd], [], [], 0.2)[0]:
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            chunk = b""
        if not chunk:
            break
        out += chunk
if time.time() >= deadline:
    os.kill(pid, signal.SIGKILL)
status = os.waitpid(pid, 0)[1]
sys.stdout.write(out.decode(errors="replace"))
sys.stdout.write("\\nCHILD-EXIT %d\\n" % os.waitstatus_to_exitcode(status))
`

test("in a terminal the TUI starts before any server is checked, and the checks finish beside it", { skip: !existsSync("/usr/bin/python3") && "python3 is needed to drive a terminal" }, async (t) => {
  const directory = await temporary(t)
  const started = path.join(directory, "started")
  // Main's server loads its model until the runtime has started: a launch that checked its
  // servers first would wait for it forever.
  const server = createServer((request, response) => {
    response.setHeader("content-type", "application/json")
    if (!existsSync(started)) {
      response.statusCode = 503
      return response.end(JSON.stringify({ error: { message: "Loading model", code: 503 } }))
    }
    if (request.url === "/health") return response.end(JSON.stringify({ status: "ok" }))
    response.end(JSON.stringify(request.url === "/v1/models" ? { data: [{ id: "/weights/glm.gguf" }] } : [0, 1].map((id) => ({ id, n_ctx: 393216 }))))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const data = pinned()
  data.providers.lan.baseURL = `http://127.0.0.1:${server.address().port}/v1`
  // A helper whose server is down is reported as unreachable; the launch still goes ahead.
  data.providers.ollama.baseURL = "http://127.0.0.1:9/v1"
  data.providers.ollama.models.vision = { id: "qwen2.5vl:32b", vision: true, context: 32768, contextMode: "manual", output: 4096 }
  Object.assign(data.specialists["image-to-text"], { enabled: true, model: "ollama/vision" })
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, data)
  // The runtime records the connection record it starts with and, once the checks finish, the last one.
  const executable = path.join(directory, "recorder.cjs")
  await writeFile(executable, `#!${process.execPath}
if (process.argv.includes("--version")) { console.log("${RUNTIME.version}"); process.exit(0) }
const fs = require("node:fs")
fs.writeFileSync(${JSON.stringify(started)}, "")
const file = process.env.NUREL_WORKFLOW_CONNECTION
const read = () => { try { return JSON.parse(fs.readFileSync(file, "utf8")) } catch { return undefined } }
const first = read()
const option = JSON.parse(fs.readFileSync(process.env.OPENCODE_TUI_CONFIG, "utf8")).plugin[0][1].connection
const timer = setInterval(() => {
  const last = read()
  if (!last?.done) return
  clearInterval(timer)
  process.stdout.write("RECORDED" + JSON.stringify({ terminal: process.stdout.isTTY === true, option: option === file, first, last,
    context: JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).provider.lan.models.glm.limit.context }) + "END")
}, 50)
`, { mode: 0o700 })
  const launch = async () => {
    const result = await execute(["-I", "-c", terminal, process.execPath, entry, "--registry", filename, "--workspace", directory, "--opencode", executable], directory,
      { ...process.env, XDG_STATE_HOME: path.join(directory, "state") }, "/usr/bin/python3")
    assert.equal(result.code, 0, result.errors)
    assert.match(result.output, /CHILD-EXIT 0/, result.output)
    return JSON.parse(result.output.match(/RECORDED(.*?)END/s)[1].replace(/\r?\n/g, ""))
  }
  const first = await launch()
  assert.equal(first.terminal, true)
  assert.equal(first.option, true, "the TUI plugin is told where the record is")
  // The runtime started while main's server was still being checked (a down one can fail meanwhile).
  assert.equal(first.first.done, false)
  assert.deepEqual([first.first.agents.nurel.state, first.first.agents["code-review"].state], ["connecting", "connecting"])
  assert.deepEqual(Object.fromEntries(Object.entries(first.last.agents).map(([id, agent]) => [id, agent.state])), { nurel: "ready", "code-review": "ready", "image-to-text": "unreachable" })
  assert.match(first.last.agents["image-to-text"].reason, /Cannot reach http:\/\/127\.0\.0\.1:9\/api\/tags/)
  assert.match(first.last.warnings.map(noteLine).join("\n"), /ollama\/vision \(used by [^)]*\) cannot be used: Cannot reach/)
  // The session started with the configured context; the server's smaller allocation applies from the next start.
  assert.equal(first.context, 524288)
  assert.match(first.last.warnings.map(noteLine).join("\n"), /lan\/glm's server now allocates 393,216 tokens and this session started with 524,288; restart nurelcode/)
  const second = await launch()
  assert.equal(second.context, 393216, "the next launch starts with the limit read last time")
  assert.doesNotMatch(second.last.warnings.map(noteLine).join("\n"), /allocates/)
  assert.deepEqual(await readdir(path.join(directory, ".nurel", "connect")), [], "each launch removes its record when it ends")
})

test("a first plain launch in a terminal starts the registry init makes and opens the UI's onboarding; elsewhere it says how to set one up", { skip: !existsSync("/usr/bin/python3") && "python3 is needed to drive a terminal" }, async (t) => {
  const directory = await temporary(t)
  const project = path.join(directory, "project")
  await mkdir(project)
  // A fresh checkout: the runtime is installed, setup never ran, so the shared registry is missing.
  const filename = path.join(directory, "checkout", ".nurel", "workflow.json")
  const record = path.join(directory, "launched.json")
  const executable = path.join(directory, "recorder.cjs")
  await writeFile(executable, `#!${process.execPath}
if (process.argv.includes("--version")) { console.log("${RUNTIME.version}"); process.exit(0) }
const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT)
require("node:fs").writeFileSync(${JSON.stringify(record)}, JSON.stringify({ terminal: process.stdout.isTTY === true, providers: config.provider, enabled: config.enabled_providers }))
`, { mode: 0o700 })
  // The installed nurelcode: no arguments, the checkout's registry, no developer setting or saved key.
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(NURELCODE_|NUREL_|OPENCODE_)/.test(key))),
    NURELCODE_REGISTRY: filename, NURELCODE_RUNTIME: executable, NURELCODE_KEY_STORE: "file",
    XDG_STATE_HOME: path.join(directory, "state"), XDG_CONFIG_HOME: path.join(directory, "config") }
  const inTerminal = (...args) => execute(["-I", "-c", terminal, process.execPath, entry, ...args], project, env, "/usr/bin/python3")
  const guidance = `No NurelCode settings at ${filename} yet: add a model server with nurelcode endpoint add URL --main, or a nurel gateway with nurelcode connect URL, or start nurelcode in a terminal and set one up there`
  // Without a terminal, and in one for a headless run or a command that needs a model, nothing is created.
  const scripted = await execute([entry], project, env)
  assert.equal(scripted.code, 1)
  assert.equal(scripted.errors, `${guidance}\n`)
  for (const args of [["--", "run", "hello"], ["doctor"]]) {
    const refused = await inTerminal(...args)
    assert.match(refused.output, /CHILD-EXIT 1/, args.join(" "))
    assert.ok(refused.output.replace(/\r?\n/g, "").includes(guidance), `${args.join(" ")}: ${refused.output}`)
  }
  await assert.rejects(stat(filename), { code: "ENOENT" })
  assert.equal(existsSync(record), false)
  const launched = await inTerminal()
  assert.match(launched.output, /CHILD-EXIT 0/, launched.output)
  assert.deepEqual(await loadRegistry(filename), await newRegistry(), "the registry init makes, with no model server")
  assert.equal((await stat(filename)).mode & 0o777, 0o600)
  // The runtime started in the terminal on the onboarding configuration: no model server, the UI adds one.
  assert.deepEqual(JSON.parse(await readFile(record, "utf8")), { terminal: true, providers: {}, enabled: [] })
  for (const [name, flag] of [["help", "--help"], ["version", "--version"]]) await t.test(`runtime ${name} does not create first-launch settings`, async () => {
    const missing = path.join(directory, `print-${name}.json`)
    const result = await inTerminal("--registry", missing, "--", flag)
    t.diagnostic(JSON.stringify({ flag, registryCreated: existsSync(missing), childExit: result.output.match(/CHILD-EXIT (\d+)/)?.[1] }))
    assert.equal(existsSync(missing), false, `Runtime ${name} is not an interactive onboarding launch`)
  })
})

test("after the runtime ends, mouse, focus and paste reports are off; a killed or crashed one also leaves the alternate screen", () => {
  const clean = terminalRestore(0)
  for (const mode of ["1000", "1002", "1003", "1006", "1004", "2004"]) assert.ok(clean.includes(`\x1b[?${mode}l`), mode)
  assert.ok(!clean.includes("\x1b[?1049l") && !clean.includes("\x1b[<u"), "a clean exit keeps its exit screen and the shell's key modes")
  for (const ended of [terminalRestore(null, "SIGKILL"), terminalRestore(null, "SIGHUP"), terminalRestore(1)])
    assert.ok(ended.startsWith(clean) && ended.includes("\x1b[?1049l") && ended.includes("\x1b[<u") && ended.includes("\x1b[?25h"))
})

test("the runtime's error output goes to a launch log, not over the screen, and its end is printed after it exits", async (t) => {
  const directory = await temporary(t)
  const filename = path.join(directory, "workflow.json")
  const executable = path.join(directory, "recorder.cjs")
  const state = path.join(directory, "state")
  await saveRegistry(filename, pinned())
  await writeFile(executable, `#!${process.execPath}\nif (process.argv.includes("--version")) { console.log("${RUNTIME.version}"); process.exit(0) }\nprocess.stdout.write('launched')\nprocess.stderr.write('TypeError: boom\\n    at evaluate (worker.js:1:1)\\n')\nif (!process.env.NUREL_RUNTIME_LOG) process.exit(3)\n`, { mode: 0o700 })
  const result = await execute([entry, "--registry", filename, "--workspace", directory, "--opencode", executable, "--skip-checks", "--no-status"], directory, { ...process.env, XDG_STATE_HOME: state })
  assert.equal(result.code, 0, result.errors)
  assert.equal(result.output, "launched", "nothing of it reaches the screen while the runtime runs")
  const logs = await readdir(path.join(state, "nurelcode", "runtime-logs"))
  assert.equal(logs.length, 1)
  assert.match(result.errors, new RegExp(`The runtime reported:\\nTypeError: boom\\n {4}at evaluate \\(worker\\.js:1:1\\)\\nFull log: .*${logs[0]}`))
})

// The runtime works in the workspace's real path, and plugins know main's own Instance by it: a
// workspace named through a link (macOS's /tmp is /private/tmp) would leave main without the image
// library's tools.
test("a workspace given through a link launches as its real folder", async (t) => {
  const directory = await realpath(await temporary(t))
  const project = path.join(directory, "project")
  await mkdir(project)
  const link = path.join(directory, "linked")
  await symlink(project, link, "dir")
  const data = pinned()
  delete data.providers.openrouter
  const registry = path.join(directory, "workflow.json")
  await saveRegistry(registry, data)
  const home = path.join(directory, "home")
  const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: path.join(home, "config"), XDG_DATA_HOME: path.join(home, "data"),
    XDG_STATE_HOME: path.join(home, "state"), XDG_CACHE_HOME: path.join(home, "cache"), NURELCODE_KEY_STORE: "file" }
  const result = await execute([entry, "config", "--registry", registry, "--workspace", link], directory, env)
  assert.equal(result.code, 0, result.errors)
  const config = JSON.parse(result.output.slice(result.output.indexOf("{")))
  const options = (name) => config.plugin.find(([url]) => url.endsWith(`/${name}`))[1]
  assert.deepEqual([options("image-library-plugin.js").workspace, options("goal-plugin.js").workspace], [project, project])
  assert.equal(config.mcp.workflow.command.at(-1), project)
})
