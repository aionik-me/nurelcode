import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, readFile } from "node:fs/promises"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { alive } from "../src/lock.js"
import { withRuntimeFixture } from "../src/runtime-sandbox.js"

const available = process.platform !== "win32" && spawnSync("python3", ["--version"]).status === 0

test("runtime-managed TUI erase stays inside the visible columns", {
  skip: available ? false : "POSIX PTY and Python 3 are required for terminal probes", timeout: 25000,
}, async (t) => {
  const controller = new AbortController()
  const owned = []
  t.after(async () => {
    controller.abort()
    for (const record of owned) {
      if (!alive(record.pid)) continue
      assert.ok(execFileSync("ps", ["-p", String(record.pid), "-o", "command="], { encoding: "utf8" }).includes(record.token))
      try { process.kill(-record.pid, "SIGKILL") } catch (error) { if (error.code !== "ESRCH") throw error }
      const until = Date.now() + 3000
      while (alive(record.pid) && Date.now() < until) await setTimeout(10)
      assert.equal(alive(record.pid), false, "the outer control must reap its owned screen program")
    }
  })
  await withRuntimeFixture({ name: t.name, timeout: 23000, signal: AbortSignal.any([t.signal, controller.signal]) }, async ({ directory, run }) => {
    await mkdir(path.join(directory, "home"))
    const token = randomUUID()
    const pidfile = path.join(directory, "child.json")
    const pending = run("python3", ["-I", fileURLToPath(new URL("../src/runtime-probe/tui-terminal.py", import.meta.url)), "--", "python3", "-I",
      fileURLToPath(new URL("./fixtures/probe-erase.py", import.meta.url)), pidfile, token],
      { cwd: directory, env: { HOME: path.join(directory, "home"), PATH: process.env.PATH, TERM: "xterm-256color" } },
      { name: "erase", timeout: 10000, cleanupMs: 5000, anyExit: true }).then((value) => ({ value }), (error) => ({ error }))
    try {
      const until = Date.now() + 5000
      while (!owned.length || await readFile(`${pidfile}.screen`, "utf8").catch((error) => { if (error.code === "ENOENT") return; throw error }) !== token) {
        if (!owned.length) {
          const record = await readFile(pidfile, "utf8").then(JSON.parse, (error) => { if (error.code === "ENOENT") return; throw error })
          if (record) { assert.equal(record.token, token); owned.push(record) }
        }
        assert.ok(Date.now() < until, "the real helper must capture the owned program's screen")
        await setTimeout(10)
      }
      controller.abort()
      const result = await pending
      assert.equal(alive(owned[0].pid), false, "the helper must reap its owned program before settling")
      assert.ok(result.value, result.error?.message)
      assert.equal(result.value.code, 143)
      const home = JSON.parse(result.value.stdout.trim().split("\n")[0])
      assert.equal(home.screen, "home")
      assert.equal(home.found, true)
      assert.equal(home.lines[3].length, home.columns, "erase-to-start must not allocate past the viewport")
      assert.equal(home.lines[3], " ".repeat(home.columns))
      assert.equal(home.lines[4].trimEnd(), "keep")
      assert.equal(home.lines[5], " ".repeat(home.columns))
      assert.equal(home.lines[6].trimEnd(), "left")
    } finally {
      controller.abort()
      await pending
    }
  })
})
