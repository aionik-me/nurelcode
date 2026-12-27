import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, readFile } from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { alive } from "../src/lock.js"
import { withRuntimeFixture } from "../src/runtime-sandbox.js"
import { processTable } from "../src/processes.js"
import { removeLast } from "./fixtures/remove-last.js"

const available = process.platform !== "win32" && spawnSync("python3", ["--version"]).status === 0
const driver = fileURLToPath(new URL("../src/runtime-probe/terminal.py", import.meta.url))
const program = fileURLToPath(new URL("./fixtures/terminal-child.py", import.meta.url))

for (const mode of ["ready", "leak", "early-exit", "timeout", "overflow", "input", "cancel", "courtesy", "deadline"]) test(`runtime-managed terminal ${mode} reaps its owned program`, {
  skip: available ? false : "POSIX PTY and Python 3 are required for terminal probes", timeout: 25000,
}, async (t) => {
  const controller = new AbortController()
  const owned = []
  t.after(async () => {
    controller.abort()
    await Promise.all(owned.map(stopOwned))
  })
  const auditing = ["ready", "leak"].includes(mode)
  await withRuntimeFixture({ name: t.name, timeout: 23000, signal: AbortSignal.any([t.signal, controller.signal]), topology: auditing }, async ({ directory, run, topology }) => {
    await mkdir(path.join(directory, "home"))
    const token = randomUUID()
    const pidfile = path.join(directory, "child.json")
    if (mode === "timeout") t.after(async () => {
      const record = await readFile(pidfile, "utf8").then(JSON.parse, (error) => { if (error.code === "ENOENT") return; throw error })
      if (record) { assert.equal(record.token, token); await stopOwned(record) }
    })
    const pending = run("python3", ["-I", driver, "100", "30", "0.05", "--timeout", mode === "timeout" ? "0.2" : "20", "--until", "TERMINAL CHILD READY", ...auditing ? ["--topology"] : [], "--",
      "python3", "-I", program, mode, pidfile, token], { cwd: directory, env: { HOME: path.join(directory, "home"), PATH: process.env.PATH, TERM: "xterm-256color" } },
    { name: mode, timeout: mode === "deadline" ? 3500 : 10000, cleanupMs: 5000, anyExit: true, terminal: auditing })
      .then((value) => ({ value }), (error) => ({ error }))
    try {
      const until = Date.now() + 5000
      while (mode !== "timeout") {
        const record = await readFile(pidfile, "utf8").then(JSON.parse, (error) => { if (error.code === "ENOENT") return; throw error })
        if (record) {
          assert.equal(record.token, token)
          owned.push(record)
          break
        }
        assert.ok(Date.now() < until, "the real owned program must start")
        await delay(10)
      }
      if (mode === "courtesy") {
        const until = Date.now() + 5000
        while (await readFile(`${pidfile}.courtesy`, "utf8").catch((error) => { if (error.code === "ENOENT") return; throw error }) !== token) {
          assert.ok(Date.now() < until, "the helper must reach its real exit-key phase")
          await delay(10)
        }
      }
      if (mode === "cancel" || mode === "courtesy") controller.abort()
      const result = await pending
      const status = result.value?.stderr.trim() ? JSON.parse(result.value.stderr.trim().split("\n").at(-1)) : undefined
      // A deadline may expire before the program executes its first instruction;
      // its actual spawned PID is still owned and must be reaped.
      if (mode === "timeout") {
        assert.ok(Number.isSafeInteger(status?.pid) && status.pid > 0, result.error?.message)
        owned.push({ pid: status.pid, token })
      }
      assert.equal(alive(owned[0].pid), false, "the managed helper must reap its program before its run settles")
      if (mode === "deadline") {
        assert.match(result.error?.message ?? "", /exceeded its .* deadline/)
        return
      }
      assert.ok(result.value, result.error?.message)
      assert.ok(status)
      assert.equal(status.pid, owned[0].pid)
      assert.equal(status.exit, ["ready", "leak", "early-exit"].includes(mode) ? 0 : -9)
      assert.equal(result.value.code, ["ready", "leak", "early-exit"].includes(mode) ? 0 : ["cancel", "courtesy"].includes(mode) ? 143 : 1)
      if (["ready", "leak", "early-exit"].includes(mode)) assert.match(result.value.stdout, /TERMINAL CHILD READY/)
      if (auditing) {
        assert.equal(status.forced, false)
        assert.equal(status.topology.error, null)
        const report = await topology.finish()
        assert.equal(report.ok, mode === "ready", report.detail)
        if (mode === "leak") {
          const descendant = JSON.parse(await readFile(`${pidfile}.descendant`, "utf8"))
          assert.equal(descendant.token, token)
          assert.ok(status.topology.beforeCleanup.some((row) => row.pid === descendant.pid), "natural parent exit cannot hide a descendant behind helper cleanup")
          assert.deepEqual(report.leftovers, [], "the helper has already removed the child, but C21 must still fail")
          assert.ok(!(await processTable()).some((row) => row.pid === descendant.pid && !row.state.startsWith("Z")))
          removeLast(t, directory)
        }
      }
      if (mode === "overflow") {
        assert.equal(status.overflow, true)
        assert.equal(Buffer.byteLength(result.value.stdout), 4 * 1024 * 1024)
      }
      if (mode === "input") assert.ok(status.errors.length, "the real PTY input queue must become unwritable")
      if (mode === "timeout") assert.equal(status.timedOut, true)
    } finally {
      controller.abort()
      await pending
    }
  })
})

// The baseline tests intentionally expose a leak. Reap only a proven fixture
// process, matching its unique argv token before signalling its private group.
async function stopOwned(record) {
  if (!alive(record.pid)) return
  assert.ok(execFileSync("ps", ["-p", String(record.pid), "-o", "command="], { encoding: "utf8" }).includes(record.token))
  try { process.kill(-record.pid, "SIGKILL") } catch (error) { if (error.code !== "ESRCH") throw error }
  const until = Date.now() + 3000
  while (alive(record.pid) && Date.now() < until) await delay(10)
  assert.equal(alive(record.pid), false, "the outer control must reap its exposed baseline child")
}
