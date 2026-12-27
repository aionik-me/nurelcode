import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { plannedSetup, processGroupGone, runBoundedCommand, runSetup, validCommandResult } from "../src/team-command.js"
import { limitRun } from "../src/headless-run.js"
import { RUN_OUTCOME_VARIABLE } from "../src/cut-off.js"
import { removeLast } from "./fixtures/remove-last.js"

async function fixture(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-command-")))
  removeLast(t, directory)
  const run = (command, options = {}) => runBoundedCommand({ directory, command, deadline: Date.now() + 5000, ...options })
  return { directory, run }
}

test("configured setup/test commands run in the exact private directory with bounded output and exit evidence", async (t) => {
  const { directory, run } = await fixture(t)
  const result = await run("pwd; printf 'test failure' >&2; exit 7")
  assert.equal(result.passed, false)
  assert.equal(result.code, 7)
  assert.equal(result.stdout.trim(), directory)
  assert.equal(result.stderr, "test failure")
  const huge = await run("yes data | head -c 100000", { maxOutputBytes: 256 })
  assert.equal(huge.passed, true)
  assert.equal(Buffer.byteLength(huge.stdout), 256)
  assert.equal(huge.truncated, true)
})

test("a timeout kills only the owned shell group and cannot report green", { timeout: 10000 }, async (t) => {
  const { directory, run } = await fixture(t)
  const result = await run("sleep 2; echo escaped > late", { deadline: Date.now() + 80, killDelayMs: 30 })
  assert.equal(result.passed, false)
  assert.equal(result.timedOut, true)
  await delay(120)
  await assert.rejects(readFile(path.join(directory, "late")), /ENOENT/)
  assert.equal((await run("printf alive")).passed, true)
})

test("a headless wall stop reaches concurrent detached renders and preserves the runtime's signal handling", { skip: process.platform === "win32", timeout: 15000 }, async (t) => {
  const { directory } = await fixture(t)
  const sibling = spawn("sleep", ["12"], { stdio: "ignore" })
  t.after(() => sibling.kill())
  for (const handled of [false, true]) {
    const source = `
      import assert from "node:assert/strict"
      import { runBoundedCommand } from "${new URL("../src/team-command.js", import.meta.url).href}"
      const counts = () => ["exit", "SIGTERM", "SIGINT", "SIGHUP"].map((event) => process.listenerCount(event))
      const run = (command, onSpawn) => runBoundedCommand({ command, directory: process.cwd(), deadline: Date.now() + 8000 }, { onSpawn })
      if (${handled}) process.once("SIGTERM", () => process.exit(37))
      const before = counts()
      await run("true")
      assert.deepEqual(counts(), before)
      const groups = []
      const ready = (id) => { if (groups.push(id) === 2) console.log(JSON.stringify(groups)) }
      await Promise.all([run("trap '' TERM; exec sleep 6", ready), run("exec sleep 6", ready)])
    `
    const runtime = spawn(process.execPath, ["--input-type=module", "-e", source], { cwd: directory,
      env: { ...process.env, [RUN_OUTCOME_VARIABLE]: path.join(directory, "outcome") }, stdio: ["ignore", "pipe", "inherit"] })
    const ended = once(runtime, "close")
    const groups = JSON.parse(await Promise.race([once(runtime.stdout, "data").then(([data]) => data.toString()), ended.then(() => assert.fail("runtime exited before starting renders"))]))
    limitRun(runtime, Date.now() + 100)
    assert.deepEqual(await ended, handled ? [37, null] : [null, "SIGTERM"])
    assert.equal(runtime.limited, true)
    for (const pid of groups) {
      const until = Date.now() + 1500
      while (!await processGroupGone(pid, until) && Date.now() < until) await delay(20)
      assert.equal(await processGroupGone(pid), true, "no render still running after its owner stopped")
    }
    assert.equal(sibling.exitCode, null)
    assert.equal(sibling.signalCode, null)
  }
})

test("abort is observed before launch and while a command runs", { timeout: 10000 }, async (t) => {
  const { directory, run } = await fixture(t)
  const stopped = new AbortController()
  stopped.abort(new Error("cancelled before launch"))
  await assert.rejects(run("echo escaped > before", { signal: stopped.signal }), /cancelled before launch/)
  await assert.rejects(readFile(path.join(directory, "before")), /ENOENT/)
  const controller = new AbortController()
  const pending = run("printf ready > running; sleep 2; echo escaped > after", { signal: controller.signal, killDelayMs: 30 })
  const completion = pending.then((result) => ({ result }), (error) => ({ error }))
  // Abort a running shell rather than assuming it has started within 80 ms.
  let ready = false
  try {
    const deadline = Date.now() + 4000
    while (Date.now() < deadline) {
      ready = await readFile(path.join(directory, "running"), "utf8").then((value) => value === "ready", (error) => { if (error.code === "ENOENT") return false; throw error })
      if (ready) break
      await delay(10)
    }
  } finally {
    controller.abort()
    await completion
  }
  const observed = await completion
  if (observed.error) throw observed.error
  const result = observed.result
  assert.equal(ready, true, "the shell was running before abort")
  assert.equal(result.aborted, true)
  assert.equal(result.timedOut, false)
  assert.equal(result.passed, false)
  await assert.rejects(readFile(path.join(directory, "after")), /ENOENT/)
})

for (const kind of ["error", "frozen", "undefined"]) test(`a spawn observer that throws ${kind} still joins its command group`, { timeout: 5000 }, async (t) => {
  const setup = await fixture(t)
  const owner = { pid: 0 }
  const original = kind === "undefined" ? undefined : kind === "frozen" ? Object.freeze(new Error("observer frozen")) : new Error("observer failed")
  t.after(() => {
    if (!owner.pid) return
    try { process.kill(-owner.pid, "SIGKILL") } catch (error) { if (error.code !== "ESRCH") throw error }
  })
  const ended = await runBoundedCommand({ directory: setup.directory, command: "sleep 0.25; echo escaped > observer-late", deadline: Date.now() + 3000 },
    { onSpawn: (pid) => { owner.pid = pid; throw original } }).then(() => ({ rejected: false }), (error) => ({ rejected: true, error }))
  assert.equal(ended.rejected, true)
  assert.equal(ended.error, original)
  assert.ok(Number.isInteger(owner.pid) && owner.pid > 1)
  assert.throws(() => process.kill(-owner.pid, 0), (error) => error.code === "ESRCH", "rejection confirms the owned group is gone")
  await delay(350)
  await assert.rejects(readFile(path.join(setup.directory, "observer-late")), /ENOENT/)
})

test("a member that ends a moment after the command, as a server its test stopped, was not left running", { timeout: 10000 }, async (t) => {
  const { run } = await fixture(t)
  const result = await run("(sleep 0.2) >/dev/null 2>&1 & exit 0")
  assert.equal(result.background, false)
  assert.equal(result.passed, true)
  assert.ok(result.elapsedMs >= 150, `the run waited for the member to end (${result.elapsedMs} ms)`)
})

test("a member still there a second after the command was left running and is stopped", { timeout: 10000 }, async (t) => {
  const { directory, run } = await fixture(t)
  const result = await run("(sleep 1.6; echo escaped > late) >/dev/null 2>&1 & exit 0", { killDelayMs: 30 })
  assert.equal(result.background, true)
  assert.equal(result.passed, false)
  await delay(800)
  await assert.rejects(readFile(path.join(directory, "late")), /ENOENT/)
})

test("a denial first seen during the grace is unconfirmed cleanup at once, not when a survivor's pipes close", { timeout: 30000 }, async (t) => {
  const { directory } = await fixture(t)
  const kill = process.kill
  const owned = { group: undefined }
  t.after(() => {
    process.kill = kill
    if (owned.group) kill(-owned.group, "SIGKILL")
  })
  // The group answers at foreground exit, then denies every probe while a member holds its output.
  const probes = { count: 0 }
  process.kill = (pid, signal) => {
    if (pid < 0 && ++probes.count > 1) throw Object.assign(new Error("simulated denied group"), { code: "EPERM" })
    return kill(pid, signal)
  }
  // The survivor's pipes close when its 20 s sleep ends; the answer comes at the grace, well before.
  const started = Date.now()
  await assert.rejects(runBoundedCommand({ directory, command: "(sleep 20) & exit 0", deadline: Date.now() + 60000 }, { onSpawn: (group) => { owned.group = group } }),
    (error) => error.code === "NUREL_COMMAND_CLEANUP_UNKNOWN")
  assert.ok(Date.now() - started < 10000, `rejected after ${Date.now() - started} ms, not when the member's pipes closed`)
})

test("a shell with a same-group background writer is refused or explicitly cleanup-unknown", { timeout: 10000 }, async (t) => {
  const { directory, run } = await fixture(t)
  let result
  try { result = await run("(sleep 2; echo escaped > background) >/dev/null 2>&1 & exit 0", { killDelayMs: 30 }) } catch (error) {
    assert.equal(error.code, "NUREL_COMMAND_CLEANUP_UNKNOWN")
    t.diagnostic("Original process-group cleanup was denied; no stopped-descendant claim is made")
    return
  }
  assert.equal(result.code, 0)
  assert.equal(result.passed, false)
  assert.equal(result.background, true)
  await delay(120)
  await assert.rejects(readFile(path.join(directory, "background")), /ENOENT/)
})

test("a confirmed TERM-ignoring command is escalated and still cannot mutate after abort", { timeout: 10000 }, async (t) => {
  const { directory, run } = await fixture(t)
  const controller = new AbortController()
  const running = run("trap '' TERM; printf ready > ready; while :; do sleep 1; done; echo escaped > ignored", { signal: controller.signal, killDelayMs: 30 })
  const completion = running.then((result) => ({ result }), (error) => ({ error }))
  // The deadline test above covers timeouts. Here prove the trap is installed
  // before interrupting, rather than assuming shell startup takes under60ms.
  let ready = false
  try {
    for (let attempt = 0; attempt < 400; attempt++) {
      ready = await readFile(path.join(directory, "ready"), "utf8").then((value) => value === "ready", (error) => { if (error.code === "ENOENT") return false; throw error })
      if (ready) break
      await delay(10)
    }
  } finally { controller.abort() }
  const observed = await completion
  if (observed.error) throw observed.error
  const result = observed.result
  assert.equal(ready, true, "the fixture reached its TERM-ignoring state")
  assert.equal(result.aborted, true)
  assert.equal(result.passed, false)
  assert.equal(result.killedBy, "SIGKILL")
  await assert.rejects(readFile(path.join(directory, "ignored")), /ENOENT/)
})

test("aborting a command with a TERM-ignoring child joins its original group before returning", { timeout: 10000 }, async (t) => {
  const setup = await fixture(t)
  await writeFile(path.join(setup.directory, "parent.mjs"), `import { spawn } from "node:child_process"
import { writeFileSync } from "node:fs"
const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000)"], { stdio: ["ignore", "pipe", "ignore"] })
child.stdout.once("data", () => writeFileSync(${JSON.stringify(path.join(setup.directory, "child-ready"))}, String(child.pid)))
setInterval(() => {}, 1000)
`)
  const controller = new AbortController()
  const owner = {}
  const command = [process.execPath, path.join(setup.directory, "parent.mjs")].map((value) => `'${value.replaceAll("'", "'\\''")}'`).join(" ")
  const completion = runBoundedCommand({ directory: setup.directory, command, deadline: Date.now() + 5000, signal: controller.signal, killDelayMs: 30 },
    { onSpawn: (pid) => { owner.pid = pid } }).then((result) => ({ result }), (error) => ({ error }))
  const child = { pid: null }
  try {
    for (const until = Date.now() + 4000; Date.now() < until;) {
      child.pid = await readFile(path.join(setup.directory, "child-ready"), "utf8").then(Number, (error) => { if (error.code === "ENOENT") return null; throw error })
      if (child.pid) break
      await delay(10)
    }
  } finally {
    controller.abort()
    await completion
  }
  const observed = await completion
  if (observed.error) throw observed.error
  assert.ok(child.pid, "the child's TERM handler was installed before abort")
  assert.equal(observed.result.aborted, true)
  assert.equal(observed.result.passed, false)
  assert.equal(await processGroupGone(owner.pid, Date.now()), true, "the original group is already absent when the command returns")
  assert.throws(() => process.kill(child.pid, 0), { code: "ESRCH" }, "the TERM-ignoring child has been reaped")
})

test("denied process cleanup returns an explicit unknown outcome instead of hanging or reporting green", { timeout: 10000 }, async (t) => {
  const { run } = await fixture(t)
  const kill = process.kill
  let ownedPID
  t.after(() => {
    process.kill = kill
    if (ownedPID) try { kill(-ownedPID, "SIGKILL") } catch (error) { if (error.code !== "ESRCH") throw error }
  })
  process.kill = (pid, signal) => {
    if (pid < 0) { ownedPID = -pid; throw Object.assign(new Error("simulated denied owned-group cleanup"), { code: "EPERM" }) }
    return kill(pid, signal)
  }
  await assert.rejects(run("sleep 20", { deadline: Date.now() + 40, killDelayMs: 10 }), (error) => {
    assert.equal(error.code, "NUREL_COMMAND_CLEANUP_UNKNOWN")
    assert.equal(error.processGroupPID, ownedPID)
    assert.notEqual(ownedPID, process.pid)
    return true
  })
})


test("a group that answers EPERM only while its exited members are reaped is clean cleanup, not unknown", { timeout: 10000 }, async (t) => {
  const { run } = await fixture(t)
  const kill = process.kill
  t.after(() => { process.kill = kill })
  const denied = { left: 3 }
  // macOS answers EPERM for a group of exited, unreaped members; it then empties (ESRCH).
  process.kill = (pid, signal) => {
    if (pid < 0 && denied.left > 0) { denied.left--; throw Object.assign(new Error("simulated unreaped group"), { code: "EPERM" }) }
    return kill(pid, signal)
  }
  const result = await run("true", { deadline: Date.now() + 5000 })
  assert.equal(result.passed, true)
  assert.equal(result.background, false)
  assert.equal(denied.left, 0, "the denied probes were retried until the group emptied")
})

test("pre-spawn abort, deadline and validation failures carry definite non-start evidence", async (t) => {
  const { run } = await fixture(t)
  const controller = new AbortController()
  controller.abort(new Error("stopped before launch"))
  for (const options of [{ signal: controller.signal }, { deadline: Date.now() - 1 }, { directory: "missing" }, { maxOutputBytes: -1 }]) {
    await assert.rejects(run("printf never", options), (error) => error.code === "NUREL_COMMAND_NOT_STARTED" && error.started === false)
  }
})

test("setup/test environment omits model credentials and agent socket unless explicitly allowed", async (t) => {
  const { directory, run } = await fixture(t)
  const env = { PATH: process.env.PATH, OPENAI_API_KEY: "fake-model-key", ANTHROPIC_API_KEY: "fake-model-key", SSH_AUTH_SOCK: "fake-agent-socket", NPM_TOKEN: "fake-build-token" }
  const command = 'printf "%s,%s,%s,%s" "${OPENAI_API_KEY-unset}" "${ANTHROPIC_API_KEY-unset}" "${SSH_AUTH_SOCK-unset}" "$NPM_TOKEN"'
  const filtered = await run(command, { env })
  assert.equal(filtered.stdout, "unset,unset,unset,fake-build-token")
  assert.equal(filtered.completionScope, "foreground-and-original-process-group")
  const explicit = await run(command, { env, allowEnv: ["SSH_AUTH_SOCK"] })
  assert.equal(explicit.stdout, "unset,unset,fake-agent-socket,fake-build-token")
  // The keys the registry's providers read (a gateway's, any --key-env) and those taken from the key store.
  const registry = path.join(directory, "registry.json")
  await writeFile(registry, JSON.stringify({ providers: { gateway: { apiKeyEnv: "NUREL_CONNECT_KEY" }, lan: { apiKeyEnv: "LAN_SERVER_KEY" } } }))
  const named = await run("env | cut -d= -f1 | sort", { registry, env: { ...env, NUREL_CONNECT_KEY: "fake-gateway-key", LAN_SERVER_KEY: "fake-lan-key", STORED_ONLY_KEY: "fake-stored-key",
    NURELCODE_SAVED_KEYS: `STORED_ONLY_KEY:${"0".repeat(16)}` } })
  assert.deepEqual(named.stdout.split("\n").filter((name) => /KEY|TOKEN|SOCK/.test(name)), ["NPM_TOKEN", "NURELCODE_SAVED_KEYS"])
})

test("a setup whose target the checkout lacks is skipped with a note; npm ci without a lockfile installs without writing one; anything else runs as given", async (t) => {
  const { directory } = await fixture(t)
  const skipped = (command, name) => ({ skip: `The setup \`${command}\` was skipped: this checkout has no ${name}.` })
  // A fresh project: one project's npm --prefix web ci failed every task here before its coder ran.
  for (const [command, name] of [["npm --prefix web ci", "web/package.json"], ["npm ci --prefix=web", "web/package.json"], ["npm ci", "package.json"],
    ["npm install", "package.json"], ["pnpm install --frozen-lockfile", "package.json"], ["pnpm -C web i", "web/package.json"], ["yarn", "package.json"],
    ["yarn --cwd web install --frozen-lockfile", "web/package.json"], ["cd web && npm ci", "web"], ["pip install -r requirements.txt", "requirements.txt"],
    ["python3 -m pip install -r requirements-dev.txt", "requirements-dev.txt"], ["pip install -e .", "pyproject.toml"]])
    assert.deepEqual(await plannedSetup(directory, command), skipped(command, name), command)
  for (const command of ["npm install three", "pnpm add vite", "make deps", "npm ci && npm run build", "pip install requests", "uv sync", "npm ci $FLAGS", "npm --registry https://x.invalid ci"])
    assert.deepEqual(await plannedSetup(directory, command), { command }, command)
  await mkdir(path.join(directory, "web"))
  await writeFile(path.join(directory, "web/package.json"), "{}")
  assert.deepEqual(await plannedSetup(directory, "npm --prefix web ci"), { command: "npm --prefix web install --no-package-lock",
    note: "The setup ran `npm --prefix web install --no-package-lock` in place of `npm --prefix web ci`: this checkout has no web/package-lock.json." })
  assert.deepEqual(await plannedSetup(directory, "cd web && npm ci"), { command: "cd web && npm install --no-package-lock",
    note: "The setup ran `cd web && npm install --no-package-lock` in place of `cd web && npm ci`: this checkout has no web/package-lock.json." })
  assert.deepEqual(await plannedSetup(directory, "pnpm --dir web install --frozen-lockfile"), { command: "pnpm --dir web install",
    note: "The setup ran `pnpm --dir web install` in place of `pnpm --dir web install --frozen-lockfile`: this checkout has no web/pnpm-lock.yaml." })
  assert.deepEqual(await plannedSetup(directory, "npm --prefix web install"), { command: "npm --prefix web install" })
  await writeFile(path.join(directory, "web/package-lock.json"), "{}")
  assert.deepEqual(await plannedSetup(directory, "npm --prefix web ci"), { command: "npm --prefix web ci" })
  await writeFile(path.join(directory, "requirements.txt"), "")
  await writeFile(path.join(directory, "setup.py"), "")
  assert.deepEqual(await plannedSetup(directory, "pip install -r requirements.txt -e ."), { command: "pip install -r requirements.txt -e ." })

  // runSetup runs nothing for a skip, yet hands every caller a passing result; a changed form runs.
  const runs = []
  const run = async (input) => { runs.push(input.command); return runBoundedCommand(input) }
  const skip = await runSetup(run, { directory, command: "npm ci", deadline: Date.now() + 5000 })
  assert.deepEqual([validCommandResult(skip), skip.passed, skip.note, runs], [true, true, "The setup `npm ci` was skipped: this checkout has no package.json.", []])
  const ran = await runSetup(run, { directory, command: "npm ci", deadline: Date.now() + 5000 }, { command: "printf installed", note: "changed" })
  assert.deepEqual([ran.passed, ran.stdout, ran.note, runs], [true, "installed", "changed", ["printf installed"]])
})

test("L74 Item 9: runBoundedCommand runs under an explicit absolute shell and refuses invalid shell paths", async (t) => {
  const { run } = await fixture(t)
  const bash = await run("set -o pipefail && false | true", { shell: "/bin/bash" })
  assert.equal(bash.passed, false)
  assert.equal(bash.code, 1)
  await assert.rejects(run("true", { shell: "bash" }), (error) => error.code === "NUREL_COMMAND_NOT_STARTED")
})
