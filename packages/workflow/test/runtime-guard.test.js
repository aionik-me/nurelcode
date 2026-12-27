import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { launchOwned } from "./fixtures/entry-launch.js"
import { RUNTIME } from "../src/engine/index.js"
import { sandboxEnvironment, withRuntimeFixture } from "../src/runtime-sandbox.js"
import { requireRuntimeLaunch, runtimeNotice } from "../src/runtime.js"
import { removeLast } from "./fixtures/remove-last.js"

test("runtime diagnostics describe the same incompatibility that refuses a normal launch", () => {
  for (const version of ["1.4.3", "1.18.34", "2.1.3", "opencode v2.1.3", "unreadable-version", undefined]) {
    const notice = runtimeNotice(version, "/controlled/runtime")
    assert.match(notice, /runtime verify --candidate/)
    assert.throws(() => requireRuntimeLaunch(version), (error) => error.message === notice)
  }
})

for (const version of ["1.4.3", "1.18.34", "2.1.3", "opencode v2.1.3", "3.0.0-next.1", "unreadable-version"]) test(`normal launch refuses ${version} before a runtime can access the session database`, { timeout: 20000 }, async (t) => {
  const owned = await launchOwned(t, "database", { version })
  const result = await owned.result
  assert.equal(await readFile(owned.database, "utf8"), "owned session database", "normal startup must not hand this candidate the existing database")
  assert.equal(result.code, 1, result.errors)
  assert.match(result.errors, /runtime verify --candidate/)
  await assert.rejects(readFile(owned.ready), { code: "ENOENT" }, "the candidate must not reach normal startup")
})

for (const version of ["1.19.3", RUNTIME.version, "1.20.0-next.1"]) test(`normal launch still accepts compatible runtime ${version}`, { timeout: 20000 }, async (t) => {
  const owned = await launchOwned(t, "database", { version })
  const result = await owned.result
  assert.equal(result.code, 0, result.errors)
  assert.equal(JSON.parse(await readFile(owned.ready, "utf8")).database, owned.database)
  assert.equal(await readFile(owned.database, "utf8"), "controlled runtime reached database", "the control must actually exercise runtime startup")
})

test("an incompatible runtime can still be exercised through the isolated verification boundary", { timeout: 20000 }, async (t) => {
  const parent = await mkdtemp(path.join(tmpdir(), "nurel-runtime-guard-"))
  removeLast(t, parent)
  const runtime = path.join(parent, "controlled-runtime.cjs")
  await writeFile(runtime, `#!${process.execPath}
if (process.argv.includes("--version")) { console.log("opencode v2.1.3"); process.exit(0) }
console.log(JSON.stringify({ home: process.env.HOME, database: process.env.OPENCODE_DB }))
`, { mode: 0o700 })
  await withRuntimeFixture({ name: "incompatible-backend-guard", runtime, version: null, timeout: 15000 }, async ({ directory, run }) => {
    const env = sandboxEnvironment(path.join(directory, "private-home"))
    const result = await run(runtime, ["--fixture-probe"], { cwd: directory, env })
    const received = JSON.parse(result.stdout)
    assert.equal(received.home, env.HOME)
    assert.equal(received.database, path.join(env.XDG_DATA_HOME, "nurelcode", "runtime", "opencode.db"))
  })
})
