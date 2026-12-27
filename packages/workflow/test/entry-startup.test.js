import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFile, realpath } from "node:fs/promises"
import { setTimeout } from "node:timers/promises"
import { alive } from "../src/lock.js"

import { launchOwned } from "./fixtures/entry-launch.js"

for (const mode of ["direct", "exit", "passthrough", "environment", "SIGINT", "SIGTERM", "SIGHUP", "invalid"]) test(`installed entry ${mode} preserves the CLI launch boundary`, {
  skip: process.platform === "win32" ? "POSIX owned process groups are required for these launch controls" : false, timeout: 30000,
}, async (t) => {
  const owned = await launchOwned(t, mode)
  if (mode === "invalid") {
    const result = await owned.result
    assert.equal(result.code, 1)
    assert.match(result.errors, /Unknown option.*entry-invalid/)
    assert.doesNotMatch(result.errors, /at .*cli\.js/)
    return
  }
  const until = Date.now() + 15000
  const record = await (async () => {
    while (Date.now() < until) {
      const record = await readFile(owned.ready, "utf8").then(JSON.parse, (error) => { if (error.code === "ENOENT") return; throw error })
      if (record) return record
      assert.equal(owned.state.closed, false, owned.state.errors.join(""))
      await setTimeout(10)
    }
    assert.fail("the actual owned runtime must start")
  })()
  assert.equal(record.token, owned.token)
  if (mode.startsWith("SIG")) owned.child.kill(mode)
  const result = await owned.result
  assert.equal(alive(record.pid), false, "the actual owned runtime must have exited before the launcher settles")
  assert.equal(result.code, mode === "exit" ? 23 : mode === "SIGINT" ? 130 : mode === "SIGTERM" ? 143 : mode === "SIGHUP" ? 129 : 0, result.errors)
  assert.equal(result.signal, null)
  // The same folder, however the system spells a temporary path (macOS 27 reports /private/var for /var).
  assert.equal(await realpath(record.cwd), await realpath(owned.workspace))
  assert.equal(await realpath(record.workspace), await realpath(owned.workspace))
  assert.equal(record.config.provider.lan.models.glm.id, owned.token)
  if (mode === "direct") assert.equal(record.ppid, owned.child.pid, "the installed entry must not insert a second Node launcher")
  if (mode === "passthrough") assert.deepEqual(record.args.slice(-5), ["--help", "--registry", "runtime-owned.json", "--entry-control", owned.token])
})

test("entry failure cleanup reaps a runtime after its launcher already closed", {
  skip: process.platform === "win32" ? "POSIX owned process groups are required for this control" : false, timeout: 30000,
}, async (t) => {
  const owned = await launchOwned(t, "leader-exit")
  await owned.result
  const record = JSON.parse(await readFile(owned.ready, "utf8"))
  assert.equal(record.token, owned.token)
  // This independent outer fence makes the deliberately failing old-cleanup
  // control safe: it uses the exposed runtime PID, not cleanup() under test.
  t.after(async () => {
    if (!alive(record.pid)) return
    const proof = spawnSync("ps", ["-p", String(record.pid), "-o", "command="], { encoding: "utf8" })
    if (proof.status !== 0) return assert.equal(alive(record.pid), false)
    assert.ok(proof.stdout.includes(owned.token))
    process.kill(record.pid, "SIGKILL")
    const until = Date.now() + 3000
    while (alive(record.pid) && Date.now() < until) await setTimeout(10)
    assert.equal(alive(record.pid), false, "the independent outer fence must reap its exposed runtime")
  })
  assert.equal(owned.state.closed, true)
  assert.equal(alive(record.pid), true, "the real runtime must survive its intentionally stopped launcher")
  await owned.cleanup()
  assert.equal(alive(record.pid), false, "cleanup must reap the runtime even after launcher close")
})
