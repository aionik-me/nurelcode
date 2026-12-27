import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

const jar = process.argv[2]
if (!jar) throw new Error("Usage: node check.mjs /path/to/tla2tools.jar")
const scratch = await mkdtemp(path.join(tmpdir(), "nurel-team-tlc-"))
try {
  const variants = {
    Approvals: ["unchecked", "grant"],
    GoalContinuity: ["criteria", "replace", "narrow", "unbound"],
    MergeQueue: ["wait", "enqueue", "authorize"],
    CheckoutOperation: ["start", "advance"],
    CatchUp: ["deadline", "restore"],
  }
  for (const model of ["Scheduling", "Approvals", "Recovery", "Integration", "GoalContinuity", "Swarm", "MergeQueue", "CheckoutOperation", "CatchUp"]) {
    await copyFile(new URL(model + ".tla", import.meta.url), path.join(scratch, model + ".tla"))
    const modes = [...(variants[model] ?? ["before"]), "fixed"]
    for (const mode of modes) {
      const fixed = mode === "fixed"
      const name = model + "-" + mode
      const constant = variants[model] ? `Policy = "${mode}"` : `Fixed = ${fixed ? "TRUE" : "FALSE"}`
      await writeFile(path.join(scratch, name + ".cfg"),
        `CONSTANT ${constant}\nSPECIFICATION Spec\nINVARIANT Safety\nPROPERTY Progress\n`)
      const run = spawnSync(process.env.JAVA ?? "java", ["-Xmx384m", "-XX:+UseParallelGC", "-cp", path.resolve(jar),
        "tlc2.TLC", "-noGenerateSpecTE", "-workers", "1", "-metadir", name, "-config", name + ".cfg", model + ".tla"],
      { cwd: scratch, encoding: "utf8", timeout: 60000 })
      if (run.error) throw run.error
      const log = run.stdout + run.stderr
      assert.equal(run.status, fixed ? 0 : 12, log)
      if (fixed) {
        assert.match(log, /Model checking completed. No error has been found/, log)
        console.log(name, log.match(/^\d+ states generated,.*$/m)?.[0])
        continue
      }
      assert.match(log, /Invariant Safety is violated\./, log)
      const trace = Array.from(log.matchAll(/^State \d+: <(\w+)/gm), (match) => match[1])
      assert.ok(trace.length > 1, log)
      console.log(name, trace.join(" -> "))
    }
  }
} finally {
  await rm(scratch, { recursive: true, force: true })
}
