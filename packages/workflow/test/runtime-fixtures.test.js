import { after, test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, readdir, rm, rmdir, writeFile, stat, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { runtimeBarrier } from "./fixtures/runtime-barrier.js"
import { withRuntimeFixture, seedRuntimePlugins } from "./fixtures/runtime-process.js"
import { RUNTIME } from "../src/engine/index.js"

// The folder the failures these tests provoke were kept in goes with the last of them, each removed by
// its test (a run that leaves it fails, test/run.js); evidence a test did not remove keeps it.
after(() => rmdir(path.join(tmpdir(), `nurel-runtime-failures-${process.getuid()}`)).catch(() => {}))

test("native fixtures seed both config plugin locations and exact lock entries without installing packages", async () => {
  await withRuntimeFixture({ name: "seeded-plugins" }, async ({ directory }) => {
    const modules = path.join(directory, "installed/node_modules")
    await mkdir(path.join(modules, "@opencode-ai/plugin"), { recursive: true })
    const manifest = path.join(modules, "@opencode-ai/plugin/package.json")
    await writeFile(manifest, JSON.stringify({ version: "0.0.0" }))
    await assert.rejects(seedRuntimePlugins(directory, [modules]), /Installed.*is required/)
    await writeFile(manifest, JSON.stringify({ version: RUNTIME.version }))
    await seedRuntimePlugins(directory, [modules])
    for (const folder of ["config/opencode", "project/.opencode"]) {
      const target = path.join(directory, folder)
      assert.equal(await realpath(path.join(target, "node_modules")), await realpath(modules))
      const dependencies = { "@opencode-ai/plugin": RUNTIME.version }
      assert.deepEqual(JSON.parse(await readFile(path.join(target, "package.json"), "utf8")).dependencies, dependencies)
      const lock = JSON.parse(await readFile(path.join(target, "package-lock.json"), "utf8"))
      assert.equal(lock.lockfileVersion, 3)
      assert.deepEqual(lock.packages[""].dependencies, dependencies)
    }
  })
})

// node stands in for a runtime NurelCode has no profile for: its --version prints v22.x.
test("native fixtures refuse a runtime NurelCode has no profile for before it can change the seeded plugin dependencies", async (t) => {
  const ran = { work: false }
  const error = await withRuntimeFixture({ name: "wrong-runtime", runtime: process.execPath }, async () => { ran.work = true }).catch((failure) => failure)
  t.after(() => Promise.all([error.workspace, error.diagnostics].filter(Boolean).map((folder) => rm(folder, { recursive: true, force: true }))))
  assert.match(error.message, /^Native fixtures require a runtime version NurelCode has a profile for; got v\d+/)
  assert.equal(ran.work, false, "nothing ran in the fixture")
})

test("runtime overlap barrier holds every waiter until all participants arrive and release is recorded", async () => {
  const gate = runtimeBarrier(["main", "review", "check"], 1000)
  let released = 0
  const waiting = [gate.wait().then(() => released++), gate.wait().then(() => released++)]
  assert.equal(gate.enter("review"), false)
  assert.equal(gate.enter("main"), false)
  assert.throws(() => gate.release(), /incomplete/)
  assert.equal(gate.enter("check"), true)
  await Promise.resolve()
  assert.equal(released, 0, "the trace can be written before response release")
  gate.release()
  await Promise.all(waiting)
  assert.equal(released, 2)
  assert.equal(gate.enter("check"), false)
})

test("runtime overlap barrier fails loudly naming a missing participant rather than releasing after its timeout", async () => {
  const gate = runtimeBarrier(["main", "review"], 20)
  gate.enter("main")
  await assert.rejects(gate.wait(), /missing: review/)
})

test("runtime child deadline kills only its owned child and retains output, trace and latest log tail", async () => {
  let failure
  try {
    await withRuntimeFixture({ name: "intentional-hang", timeout: 10000 }, async ({ directory, run }) => {
      const logs = path.join(directory, "data/opencode/log")
      await mkdir(logs, { recursive: true })
      await writeFile(path.join(logs, "latest.log"), "FIXTURE_LOG\n")
      await writeFile(path.join(directory, "requests.jsonl"), '{"stage":"hung-fetch"}\n')
      await run(process.execPath, ["-e", 'process.stdout.write("FIXTURE_STDOUT\\n"); process.stderr.write("FIXTURE_STDERR\\n"); setInterval(() => {}, 1000)'], {}, { name: "hung", timeout: 1500 })
    })
    assert.fail("the intentional child hang must fail")
  } catch (error) {
    failure = error
  }
  try {
    assert.match(failure.message, /hung exceeded.*deadline.*\nRuntime diagnostics:/)
    assert.match(await readFile(path.join(failure.diagnostics, "0-hung.stdout.log"), "utf8"), /FIXTURE_STDOUT/)
    assert.match(await readFile(path.join(failure.diagnostics, "0-hung.stderr.log"), "utf8"), /FIXTURE_STDERR/)
    assert.match(await readFile(path.join(failure.diagnostics, "requests.jsonl"), "utf8"), /hung-fetch/)
    assert.match(await readFile(path.join(failure.diagnostics, "opencode.log.tail"), "utf8"), /FIXTURE_LOG/)
    const record = JSON.parse(await readFile(path.join(failure.diagnostics, "0-hung.json"), "utf8"))
    assert.equal(record.timedOut, true)
    assert.equal(record.signal, "SIGKILL")
    assert.throws(() => process.kill(record.pid, 0), { code: "ESRCH" })
    assert.ok((await stat(failure.workspace)).isDirectory())
  } finally {
    await rm(failure?.diagnostics ?? "", { recursive: true, force: true })
    await rm(failure?.workspace ?? "", { recursive: true, force: true })
  }
})

test("a stopped server child ends on SIGTERM, is reaped, and its stop is not a failure", async () => {
  await withRuntimeFixture({ name: "stopped-server", timeout: 15000 }, async ({ run }) => {
    const stop = new AbortController()
    const server = run(process.execPath, ["-e", 'process.stdout.write("SERVING\\n"); setInterval(() => {}, 1000)'], {}, { name: "server", timeout: 10000, stop: stop.signal })
    await new Promise((resolve) => setTimeout(resolve, 300))
    stop.abort()
    const ended = await server
    assert.deepEqual([ended.code, ended.signal], [null, "SIGTERM"])
    assert.throws(() => process.kill(ended.pid, 0), { code: "ESRCH" })
  })
})

test("regular-file capture retains a large stdout write followed by an immediate child exit", async () => {
  await withRuntimeFixture({ name: "file-stdout" }, async ({ directory, run }) => {
    const result = await run(process.execPath, ["-e", 'process.stdout.write("x".repeat(256 * 1024)); process.stderr.write("finished"); process.exit(0)'], {}, { stdout: "file" })
    assert.equal(result.stdout, "x".repeat(256 * 1024))
    assert.equal(result.stderr, "finished")
    assert.equal((await stat(path.join(directory, "child-0.stdout"))).mode & 0o777, 0o600)
    assert.throws(() => process.kill(result.pid, 0), { code: "ESRCH" })
  })
})

test("runtime fixture preserves assertion failures after successful child exit and removes successful workspaces", async () => {
  let failure
  try {
    await withRuntimeFixture({ name: "intentional-assertion" }, async ({ run }) => {
      await run(process.execPath, ["-e", 'console.log("child finished")'], {})
      assert.fail("review assertion failed")
    })
  } catch (error) { failure = error }
  try {
    assert.match(failure.message, /review assertion failed/)
    assert.match(await readFile(path.join(failure.diagnostics, "0-runtime.stdout.log"), "utf8"), /child finished/)
    assert.ok((await readdir(failure.diagnostics)).includes("failure.json"))
  } finally {
    await rm(failure?.diagnostics ?? "", { recursive: true, force: true })
    await rm(failure?.workspace ?? "", { recursive: true, force: true })
  }
  let directory
  await withRuntimeFixture({ name: "successful" }, async (fixture) => { directory = fixture.directory; await fixture.run(process.execPath, ["-e", ""], {}) })
  await assert.rejects(stat(directory), { code: "ENOENT" })
})
