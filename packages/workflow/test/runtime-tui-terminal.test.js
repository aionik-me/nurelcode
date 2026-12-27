import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { alive } from "../src/lock.js"
import { withRuntimeFixture } from "../src/runtime-sandbox.js"

const available = process.platform !== "win32" && spawnSync("python3", ["--version"]).status === 0
const driver = fileURLToPath(new URL("../src/runtime-probe/tui-terminal.py", import.meta.url))
const program = fileURLToPath(new URL("./fixtures/terminal-child.py", import.meta.url))
const screenProgram = fileURLToPath(new URL("./fixtures/probe-screen.py", import.meta.url))

for (const mode of ["cancel", "deadline", "overflow", "input", "early-exit", "screen", "channel-screen"]) test(`runtime-managed TUI probe ${mode} reaps its owned program`, {
  skip: available ? false : "POSIX PTY and Python 3 are required for terminal probes", timeout: 25000,
}, async (t) => {
  const controller = new AbortController()
  const owned = []
  t.after(async () => {
    controller.abort()
    await Promise.all(owned.map(stopOwned))
  })
  await withRuntimeFixture({ name: t.name, timeout: 23000, signal: AbortSignal.any([t.signal, controller.signal]) }, async ({ directory, run }) => {
    await mkdir(path.join(directory, "home"))
    const token = randomUUID()
    const pidfile = path.join(directory, "child.json")
    // Overflow must reach the unchanged 4 MiB quota even on a busy test host.
    const pending = run("python3", ["-I", driver, ...mode === "channel-screen" ? ["--channel", "--topology"] : [], "--", "python3", "-I", mode.endsWith("screen") ? screenProgram : program, mode, pidfile, token],
      { cwd: directory, env: { HOME: path.join(directory, "home"), PATH: process.env.PATH, TERM: "xterm-256color" } },
      { name: mode, timeout: mode === "deadline" ? 3500 : mode === "overflow" ? 18000 : 10000, cleanupMs: 5000, anyExit: true })
      .then((value) => ({ value }), (error) => ({ error }))
    try {
      const until = Date.now() + 5000
      while (!owned.length) {
        const record = await readFile(pidfile, "utf8").then(JSON.parse, (error) => { if (error.code === "ENOENT") return; throw error })
        if (record) {
          assert.equal(record.token, token)
          owned.push(record)
          break
        }
        assert.ok(Date.now() < until, "the real owned program must start")
        await setTimeout(10)
      }
      if (mode === "channel-screen") {
        await setTimeout(500)
        await assert.rejects(readFile(`${pidfile}.early`), { code: "ENOENT" }, "the channel wait must precede every chat key")
        await writeFile(`${pidfile}.channel`, token)
      }
      if (mode.endsWith("screen")) {
        const until = Date.now() + 5000
        while (await readFile(`${pidfile}.screen`, "utf8").catch((error) => { if (error.code === "ENOENT") return; throw error }) !== token) {
          assert.ok(Date.now() < until, "the helper must capture the real home screen before cancellation")
          await setTimeout(10)
        }
      }
      if (["cancel", "screen", "channel-screen"].includes(mode)) controller.abort()
      const result = await pending
      assert.equal(alive(owned[0].pid), false, "the managed TUI helper must reap its program before its run settles")
      if (mode === "deadline") {
        assert.match(result.error?.message ?? "", /exceeded its .* deadline/)
        return
      }
      assert.ok(result.value, result.error?.message)
      const status = JSON.parse(result.value.stderr.trim().split("\n").at(-1))
      assert.equal(status.pid, owned[0].pid)
      assert.equal(status.exit, mode === "early-exit" ? 0 : -9)
      assert.equal(result.value.code, ["cancel", "screen", "channel-screen"].includes(mode) ? 143 : 1)
      if (["cancel", "screen", "channel-screen"].includes(mode)) assert.equal(status.signal, 15)
      if (mode === "channel-screen") {
        assert.equal(status.topology.error, null)
        assert.equal(status.topology.group, owned[0].pid)
        assert.ok(status.topology.beforeCleanup.some((row) => row.pid === owned[0].pid), "record the forced program before cleanup reaps it")
      }
      if (mode === "overflow") {
        assert.equal(status.overflow, true)
        assert.equal(status.capturedBytes, 4 * 1024 * 1024)
      }
      if (mode === "input") assert.ok(status.errors.length, "the real PTY input queue must become unwritable")
      if (mode === "early-exit") assert.ok(status.error, "a program exiting before the TUI flow completes must fail")
      if (mode.endsWith("screen")) {
        const home = JSON.parse(result.value.stdout.trim().split("\n")[0])
        assert.equal(home.screen, "home")
        assert.equal(home.found, true)
        assert.equal(home.lines[3].trimEnd(), "abc123")
        assert.equal(home.lines[4].trimEnd(), "wide:界Z e")
        assert.equal(home.lines[5].trimEnd(), "XYZ")
        assert.equal(home.lines[6].slice(157), "abc")
        assert.equal(home.lines[7].trimEnd(), "abcd")
        if (mode === "channel-screen") assert.equal(home.lines[8].trimEnd(), "PROBE-CHANNEL-DONE")
      }
    } finally {
      controller.abort()
      await pending
    }
  })
})

// Retained baseline controls expose a leak; only stop the fixture whose unique
// argv token proves that its private process group belongs to this test.
async function stopOwned(record) {
  if (!alive(record.pid)) return
  assert.ok(execFileSync("ps", ["-p", String(record.pid), "-o", "command="], { encoding: "utf8" }).includes(record.token))
  try { process.kill(-record.pid, "SIGKILL") } catch (error) { if (error.code !== "ESRCH") throw error }
  const until = Date.now() + 3000
  while (alive(record.pid) && Date.now() < until) await setTimeout(10)
  assert.equal(alive(record.pid), false, "the outer control must reap its exposed baseline child")
}
