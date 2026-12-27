// Run TLC outside the checkout. A broken model or a failed Java launch must
// never count as an expected counterexample.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const jar = process.argv[2]
if (!jar) throw new Error("Usage: node check.mjs /absolute/path/to/tla2tools.jar")
const scratch = await mkdtemp(path.join(tmpdir(), "nurel-tlc-"))
try {
  for (const [mode, property] of Object.entries({ verified: null, inherit: "Scope", lastSession: "Scope", promptOnly: "NoStaleAction", checkOnce: "Ownership" })) {
    const run = spawnSync(process.env.JAVA ?? "java", ["-Xmx384m", "-XX:+UseParallelGC", "-cp", path.resolve(jar), "tlc2.TLC",
      "-noGenerateSpecTE", "-workers", "1", "-metadir", path.join(scratch, mode), "-config", mode + ".cfg", "Workspace.tla"],
    { encoding: "utf8", cwd: fileURLToPath(new URL(".", import.meta.url)), timeout: 60000 })
    if (run.error) throw run.error
    const log = run.stdout + run.stderr
    if (!property) {
      assert.equal(run.status, 0, log)
      assert.match(log, /Model checking completed. No error has been found/, log)
      console.log(mode, log.match(/^\d+ states generated,.*$/m)?.[0])
      continue
    }
    assert.equal(run.status, property === "NoStaleAction" ? 13 : 12, log)
    assert.ok(log.includes(` ${property} is violated.`), log)
    const trace = Array.from(log.matchAll(/^State \d+: <(\w+)/gm), (match) => match[1])
    assert.ok(trace.length > 1, log)
    console.log(mode, property, trace.join(" -> "))
  }
} finally {
  await rm(scratch, { recursive: true, force: true })
}
