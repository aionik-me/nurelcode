import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { processIdentity, processStarted } from "../src/processes.js"
import { runtimeEnv } from "../src/engine/index.js"
import { LAUNCHER_VARIABLE, RELAUNCH_VARIABLE, watchLaunchers } from "../src/signals.js"

// A process standing in for a launcher, with its identity as the launcher names itself to its runtime.
async function launcher(t) {
  const child = spawn("sleep", ["60"], { stdio: "ignore" })
  t.after(() => child.kill("SIGKILL"))
  await once(child, "spawn")
  return { child, identity: `${child.pid}:${await processStarted(child.pid)}` }
}

// A process standing in for the runtime: it loads the plugin as the runtime does and runs until a
// signal ends it, saying which.
function runtime(t, launchers) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    for (const signal of ["SIGHUP", "SIGTERM"]) process.on(signal, () => { process.stdout.write(signal); process.exit(0) })
    const plugin = (await import(${JSON.stringify(new URL("../src/launcher-plugin.js", import.meta.url).href)})).default
    await plugin({ directory: process.cwd() }, {})
    await plugin({ directory: process.cwd() }, {})
    process.stdout.write("loaded ")
    setInterval(() => {}, 1000)`], { env: { ...process.env, [LAUNCHER_VARIABLE]: launchers }, stdio: ["ignore", "pipe", "pipe"] })
  t.after(() => child.kill("SIGKILL"))
  const output = { text: "" }
  child.stdout.on("data", (chunk) => { output.text += chunk })
  return { child, output, exited: once(child, "exit") }
}

test("a runtime ends with its launcher killed outright, and of a launch /restart started again with the first launcher, and runs on while they live", async (t) => {
  const first = await launcher(t)
  const relaunched = await launcher(t)
  const watched = runtime(t, `${first.identity} ${relaunched.identity}`)
  await delay(2500)
  assert.equal(watched.child.exitCode, null, "while every launcher lives (tmux detached, a relaunch waiting) the runtime runs")
  assert.equal(watched.output.text, "loaded ")
  first.child.kill("SIGKILL")
  const started = Date.now()
  const [code] = await watched.exited
  assert.equal(code, 0)
  assert.equal(watched.output.text, "loaded SIGHUP", "it ends as a closed terminal ends it")
  // Without the watch the runtime would never end; it looks once a second (src/signals.js watchLaunchers).
  assert.ok(Date.now() - started < 5000, `it ended ${Date.now() - started} ms after its launcher, within five of the watch's looks`)
})

test("a launcher's pid taken by another process counts as gone; a start that cannot be read now does not", async (t) => {
  const live = await launcher(t)
  const pid = Number(live.identity.split(":")[0])
  const gone = { calls: 0 }
  const stop = watchLaunchers(`${pid}:${Number(live.identity.split(":")[1]) - 3600000}`, () => { gone.calls += 1 }, { intervalMs: 10 })
  t.after(stop)
  const unread = { calls: 0 }
  t.after(watchLaunchers(live.identity, () => { unread.calls += 1 }, { intervalMs: 10, started: async () => undefined }))
  await delay(400)
  assert.deepEqual([gone.calls, unread.calls], [1, 0])
  assert.equal(typeof watchLaunchers("", () => {}), "function", "no launcher named, nothing watched")
})

test("the runtime's environment names only the launchers given; inherited ones never reach a runtime of another launch", () => {
  const inherited = { PATH: "/usr/bin", [LAUNCHER_VARIABLE]: "1:2", [RELAUNCH_VARIABLE]: "1:2" }
  const plain = runtimeEnv(inherited, { cwd: "/tmp" })
  assert.equal(plain[LAUNCHER_VARIABLE], undefined)
  assert.equal(plain[RELAUNCH_VARIABLE], undefined)
  assert.equal(runtimeEnv(inherited, { cwd: "/tmp", launchers: "10:20 30:40" })[LAUNCHER_VARIABLE], "10:20 30:40")
})

test("an exited launcher still waiting to be reaped counts as gone", { timeout: 10000 }, async (t) => {
  // A parent deliberately keeps its exited child unreaped until stdin closes. Node reaps its own
  // children immediately, so a private parent is needed to exercise an actual zombie launcher.
  const parent = spawn("python3", ["-I", "-c", `
import os,signal,sys
pid=os.fork()
if pid==0:
    signal.pause()
    os._exit(0)
print(pid,flush=True)
try:
    for line in sys.stdin:
        if line.strip()=="exit": os.kill(pid,signal.SIGKILL)
finally:
    try: os.kill(pid,signal.SIGKILL)
    except ProcessLookupError: pass
    os.waitpid(pid,0)
`], { stdio: ["pipe", "pipe", "inherit"] })
  const exited = once(parent, "exit")
  t.after(async () => { parent.stdin.end(); await exited })
  const [output] = await once(parent.stdout, "data")
  const pid = Number(String(output).trim())
  assert.ok(Number.isSafeInteger(pid) && pid > 0)
  const identity = `${pid}:${await processStarted(pid)}`
  parent.stdin.write("exit\n")
  const execute = promisify(execFile)
  const state = async () => (await execute("ps", ["-o", "stat=", "-p", String(pid)])).stdout.trim()
  for (const _ of Array.from({ length: 30 })) {
    if ((await state()).startsWith("Z")) break
    await delay(10)
  }
  assert.match(await state(), /^Z/, "the owned child really exited but its parent has not reaped it")
  assert.doesNotThrow(() => process.kill(pid, 0), "kill(pid, 0) alone still reports a zombie as present")
  const gone = Promise.withResolvers()
  t.after(watchLaunchers(identity, () => gone.resolve(true), { intervalMs: 10 }))
  assert.equal(await Promise.race([gone.promise, delay(1000).then(() => false)]), true, "an unreaped launcher cannot keep its runtime alive")
})

test("stopping a launcher watch prevents a late identity check from ending the runtime", { timeout: 5000 }, async (t) => {
  const live = await launcher(t)
  const entered = Promise.withResolvers()
  const result = Promise.withResolvers()
  const state = { calls: 0 }
  const stop = watchLaunchers(live.identity, () => { state.calls += 1 }, { intervalMs: 1, started: () => {
    entered.resolve()
    return result.promise
  } })
  t.after(stop)
  await entered.promise
  stop()
  result.resolve(1)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(state.calls, 0, "a stopped watcher ignores an identity check already in flight")
})

test("a stopped live launcher and an unreadable identity are kept alive", { timeout: 5000 }, async (t) => {
  const live = await launcher(t)
  live.child.kill("SIGSTOP")
  const observed = Promise.withResolvers()
  const unread = Promise.withResolvers()
  const calls = []
  t.after(watchLaunchers(live.identity, () => calls.push("stopped"), { intervalMs: 10, identify: async (pid) => {
    const current = await processIdentity(pid)
    observed.resolve(current)
    return current
  } }))
  t.after(watchLaunchers(live.identity, () => calls.push("unreadable"), { intervalMs: 10, identify: async () => {
    unread.resolve()
    return undefined
  } }))
  assert.match((await observed.promise).state, /^T/, "a genuinely paused owned launcher is still alive")
  await unread.promise
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(calls, [])
})

test("a launcher whose identity read fails has ended only when its pid is then no process", { timeout: 5000 }, async (t) => {
  const { launcherEnded } = await import("../src/signals.js")
  // ps fails for a process that exits as it reads: the pid, looked at again, is no process.
  const exiting = await launcher(t)
  const exited = once(exiting.child, "exit")
  assert.equal(await launcherEnded(exiting.identity, { identify: async () => {
    exiting.child.kill("SIGKILL")
    await exited
    return undefined
  } }), true)
  // A read that fails while the launcher still runs tells nothing.
  const live = await launcher(t)
  assert.equal(await launcherEnded(live.identity, { identify: async () => undefined }), false)
  assert.equal(await launcherEnded(live.identity), false)
})
