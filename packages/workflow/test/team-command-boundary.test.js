import { test } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { realpath, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { randomUUID } from "node:crypto"
import { scheduler } from "node:timers/promises"
import { boundaries } from "./fixtures/command-boundary.js"

test("transient denied probes after pipe closure preserve clean foreground completion", async (t) => {
  const result = await simulatedCommand(t, { closed: true, transient: true })
  assert.equal(result.early.outcome, "returned")
  assert.equal(result.early.result.passed, true)
  assert.equal(result.early.result.background, false)
})

test("persistent denial after pipe closure stays explicitly unknown", async (t) => {
  const result = await simulatedCommand(t, { closed: true })
  assert.equal(result.early.code, "NUREL_COMMAND_CLEANUP_UNKNOWN")
})

test("an exited shell with denied inherited pipes settles before its command deadline", async (t) => {
  const result = await simulatedCommand(t, { closed: false })
  assert.equal(result.early.code, "NUREL_COMMAND_CLEANUP_UNKNOWN")
  assert.ok(result.calls.every((call) => call.at < 60000), "cleanup does not wait for the whole command deadline")
})

test("a denied group that becomes signalable is stopped and cannot pass as foreground-only", async (t) => {
  const result = await simulatedCommand(t, { closed: false, signalable: true })
  assert.equal(result.early.outcome, "returned")
  assert.equal(result.early.result.passed, false)
  assert.equal(result.early.result.background, true)
  assert.equal(result.calls.filter((call) => call.signal === "SIGKILL").length, 1)
})

// Execute the actual implementation with only its process and timer boundary
// replaced. No shell/group is created or signalled, and no host globals change.
async function simulatedCommand(t, { closed, transient = false, signalable = false }) {
  const id = randomUUID()
  const clock = { now: 100000, next: 0, timers: new Map() }
  const spawned = Promise.withResolvers()
  const calls = []
  const ownership = {}
  const state = { probes: 0, outcome: "pending" }
  boundaries.set(id, {
    spawn() {
      const child = new EventEmitter()
      child.pid = 4242
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      child.unref = () => {}
      ownership.child = child
      spawned.resolve()
      queueMicrotask(() => {
        child.emit("exit", 0, null)
        if (closed) child.emit("close", 0, null)
      })
      return child
    },
    process: { env: {}, kill(pid, signal) {
      calls.push({ at: clock.now - 100000, pid, signal })
      state.probes++
      if (signalable && state.probes > 1) {
        if (signal === "SIGKILL") { queueMicrotask(() => ownership.child.emit("close", 0, null)); return true }
        if (state.probes === 2) return true
        throw Object.assign(new Error("Synthetic empty group"), { code: "ESRCH" })
      }
      throw Object.assign(new Error("Synthetic OS result"), { code: transient && state.probes > 3 ? "ESRCH" : "EPERM" })
    } },
    Date: { now: () => clock.now },
    setTimeout(fn, delay) {
      const timer = ++clock.next
      clock.timers.set(timer, { at: clock.now + delay, fn })
      return timer
    },
    clearTimeout(timer) { clock.timers.delete(timer) },
  })
  t.after(() => boundaries.delete(id))
  const source = await readFile(new URL("../src/team-command.js", import.meta.url), "utf8")
  const spawning = source.replace(/^import \{ spawn \} from "node:child_process"\n/, "")
  assert.notEqual(spawning, source, "the process boundary import must be replaced")
  // The memory guard's wake only schedules this process's guards, of which none runs here: the real module.
  const guarded = spawning.replace(/^import \{ commandStarted \} from "\.\/memory-guard\.js"\n/m, "")
  assert.notEqual(guarded, spawning, "the memory guard import is the real module's")
  // The names of the registry's key variables, kept out of a command's environment, read no OS state here: the real module.
  const keys = guarded.replace(/^import \{ keyVariables \} from "\.\/keys\.js"\n/m, "")
  assert.notEqual(keys, guarded, "the key variables import is the real module's")
  const body = keys.replace(/^import \{ RUN_OUTCOME_VARIABLE \} from "\.\/cut-off\.js"\n/m, "")
  assert.notEqual(body, keys, "the headless run outcome import is the real module's")
  assert.doesNotMatch(body, /^import.*from "(?!node:fs\/promises|node:perf_hooks|node:path)/m, "unexpected OS boundary import")
  const prefix = `import { RUN_OUTCOME_VARIABLE } from ${JSON.stringify(new URL("../src/cut-off.js", import.meta.url).href)};\nimport { boundaries } from ${JSON.stringify(new URL("./fixtures/command-boundary.js", import.meta.url).href)};\nimport { commandStarted } from ${JSON.stringify(new URL("../src/memory-guard.js", import.meta.url).href)};\nimport { keyVariables } from ${JSON.stringify(new URL("../src/keys.js", import.meta.url).href)};\nconst { spawn, process, Date, setTimeout, clearTimeout } = boundaries.get(${JSON.stringify(id)});\n`
  const api = await import(`data:text/javascript;base64,${Buffer.from(prefix + body).toString("base64")}`)
  const completed = api.runBoundedCommand({ directory: await realpath(tmpdir()), command: "fixture only", deadline: clock.now + 60000, killDelayMs: 1, env: {} })
    .then((result) => { state.outcome = "returned"; state.result = result }, (error) => { state.outcome = "rejected"; state.code = error.code })
  await spawned.promise
  const advance = async (until) => {
    await scheduler.yield()
    for (;;) {
      const next = [...clock.timers].sort((a, b) => a[1].at - b[1].at)[0]
      if (!next || next[1].at > until) break
      clock.timers.delete(next[0])
      clock.now = next[1].at
      next[1].fn()
      await scheduler.yield()
    }
    clock.now = until
    await scheduler.yield()
  }
  await advance(102100)
  const early = { ...state }
  await advance(162100)
  await completed
  return { early, final: state, calls }
}
