import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"

test("a runtime fixture deadline lets its caller exit before a descendant closes inherited pipes", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-pipe-deadline-"))
  const cleanup = { after: performance.now() }
  const reports = []
  // Every stand-in descendant ends naturally after four seconds, even when the
  // assertion fails. Keep its workspace until that finite lifetime has elapsed.
  // A caller its pipes kept alive exits only then: half of it bounds a caller's exit.
  const life = 4000
  t.after(async () => {
    await setTimeout(Math.max(0, cleanup.after - performance.now()))
    await rm(directory, { recursive: true, force: true })
  })
  for (const arm of ["direct", "inherited-pipe"]) {
    const home = path.join(directory, arm)
    await mkdir(home)
    const script = path.join(home, "caller.mjs")
    await writeFile(script, `
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { withRuntimeFixture } from ${JSON.stringify(new URL("../src/runtime-sandbox.js", import.meta.url).href)}
const started = performance.now()
const report = { arm: ${JSON.stringify(arm)} }
process.once("exit", () => {
  report.exitElapsedMs = performance.now() - started
  writeFileSync(${JSON.stringify(path.join(home, "result.json"))}, JSON.stringify(report))
})
try {
  await withRuntimeFixture({ name: "pipe-deadline", timeout: 10000 }, async ({ run }) => {
    await run(process.execPath, ["-e", ${JSON.stringify(`${arm === "inherited-pipe" ? `require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, ${life})"], { stdio: ["ignore", "inherit", "inherit"] });` : ""} setInterval(() => {}, 1000)`)}], { env: process.env }, { name: "owned-node", timeout: 250 })
  })
  assert.fail("the stand-in must exceed its deadline")
} catch (error) {
  assert.match(error.message, /owned-node exceeded its 250 ms deadline/)
  report.apiRejectedElapsedMs = performance.now() - started
  process.exitCode = 1
}
`)
    cleanup.after = performance.now() + life + 1500
    const child = spawnSync(process.execPath, [script], {
      env: { ...process.env, HOME: home, TMPDIR: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_CACHE_HOME: home, XDG_STATE_HOME: home },
      encoding: "utf8", timeout: 10000,
    })
    assert.equal(child.error, undefined)
    assert.equal(child.status, 1, child.stderr)
    reports.push(JSON.parse(await readFile(path.join(home, "result.json"), "utf8")))
  }
  t.diagnostic(JSON.stringify(reports))
  assert.ok(reports[0].exitElapsedMs - reports[0].apiRejectedElapsedMs < life / 2, "the direct-child control exits after its deadline is reported")
  assert.ok(reports[1].exitElapsedMs - reports[1].apiRejectedElapsedMs < life / 2, `inherited output pipes must not keep the caller alive after its bounded cleanup, until the descendant's ${life} ms end`)
})
