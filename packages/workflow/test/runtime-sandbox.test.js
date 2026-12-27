import { after, test } from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, rmdir, stat, utimes, writeFile } from "node:fs/promises"
import http from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { withRuntimeFixture } from "../src/runtime-sandbox.js"

// The folder the failures these tests provoke were kept in goes with the last of them, each removed by
// its test (a run that leaves it fails, test/run.js); evidence a test did not remove keeps it.
after(() => rmdir(path.join(tmpdir(), `nurel-runtime-failures-${process.getuid()}`)).catch(() => {}))

test("a fixture's failure names its diagnostics and workspace for any thrown value, and never hides the original or its stack", async (t) => {
  const thrown = {
    "an error": () => new Error("original failure"),
    "an abort, whose message has only a getter": () => new DOMException("The operation was aborted", "AbortError"),
    "a frozen error": () => Object.freeze(new Error("frozen failure")),
    "a string": () => "plain failure",
    "nothing at all": () => undefined,
  }
  for (const [label, make] of Object.entries(thrown)) {
    const original = make()
    const error = await withRuntimeFixture({ name: `sandbox failure ${label}` }, async () => { throw original }).then(() => assert.fail(`${label}: the failure went through`), (failure) => failure)
    t.after(() => Promise.all([error.workspace, error.diagnostics].filter(Boolean).map((folder) => rm(folder, { recursive: true, force: true }))))
    assert.ok(error instanceof Error, label)
    assert.ok(error.diagnostics && error.workspace && error.message.endsWith(`\nRuntime diagnostics: ${error.diagnostics}\nKept workspace: ${error.workspace}`), label)
    assert.doesNotMatch(error.message, /Diagnostic capture failed/, `${label}: the capture itself took any value`)
    assert.match(JSON.parse(await readFile(path.join(error.diagnostics, "failure.json"), "utf8")).error, /original failure|aborted|frozen failure|plain failure|undefined/, label)
    // Evidence holds prompts and logs: only this user can open it, in a folder of their own.
    assert.equal(path.basename(path.dirname(error.diagnostics)), `nurel-runtime-failures-${process.getuid()}`)
    assert.equal((await stat(path.dirname(error.diagnostics))).mode & 0o777, 0o700)
    assert.equal((await stat(path.join(error.diagnostics, "failure.json"))).mode & 0o777, 0o600)
    if (label === "an error") {
      assert.equal(error, original, "an error that takes the diagnostics is thrown itself")
      assert.match(error.message, /^original failure\n/)
      continue
    }
    // The original as it was thrown, its own message and stack untouched.
    assert.equal(error.cause, original, label)
    if (original instanceof Error || original instanceof DOMException) {
      assert.ok(error.message.startsWith(original.message), label)
      assert.match(original.stack, /runtime-sandbox\.test\.js/, `${label}: its own stack`)
      assert.doesNotMatch(original.message, /Runtime diagnostics/, label)
    }
  }
})

// Only private Node children: the leaf confirms that its TERM handler is installed before the
// caller aborts or the foreground exits. Keep a handle-derived group for assertion-failure cleanup.
async function childScenario(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-sandbox-group-"))
  const groups = []
  const kept = []
  t.after(async () => {
    for (const record of groups.filter((entry) => !entry.gone)) {
      try { process.kill(-record.group, "SIGKILL") }
      catch (error) { if (error.code !== "ESRCH") throw error }
      const until = Date.now() + 1500
      for (;;) {
        try { process.kill(-record.group, 0) }
        catch (error) { if (error.code === "ESRCH") break; throw error }
        if (Date.now() >= until) throw new Error(`Private child group ${record.group} remains`)
        await setTimeout(25)
      }
    }
    await Promise.all([directory, ...kept].map((folder) => rm(folder, { recursive: true, force: true })))
  })
  await writeFile(path.join(directory, "leaf.mjs"), `import { renameSync, writeFileSync } from "node:fs"
process.on("SIGTERM", () => {})
writeFileSync(process.argv[2] + ".next", JSON.stringify({ pid: process.pid }))
renameSync(process.argv[2] + ".next", process.argv[2])
setInterval(() => {}, 1000)
`)
  await writeFile(path.join(directory, "parent.mjs"), `import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
const child = spawn(process.execPath, ["--max-old-space-size=64", process.argv[2], process.argv[3]], { stdio: process.argv[4] === "hang" ? ["ignore", "inherit", "inherit"] : "ignore" })
if (process.argv[4] === "exit") {
  const ready = setInterval(() => { if (existsSync(process.argv[3])) { child.unref(); clearInterval(ready) } }, 5)
}
`)
  const ready = async () => {
    const until = Date.now() + 2000
    for (;;) {
      const value = await readFile(path.join(directory, "ready.json"), "utf8").catch((error) => { if (error.code !== "ENOENT") throw error })
      if (value) return JSON.parse(value)
      if (Date.now() >= until) throw new Error("Private descendant did not become ready")
      await setTimeout(10)
    }
  }
  return { directory, groups, ready,
    options: { name: "private child group", timeout: 12000, onSpawn: (child, record) => groups.push({ pid: child.pid, group: record.group }) },
    run: (run, mode = "hang", options = {}) => run(process.execPath, ["--max-old-space-size=64", path.join(directory, "parent.mjs"), path.join(directory, "leaf.mjs"), path.join(directory, "ready.json"), mode],
      { cwd: directory, env: process.env }, { name: "parent", timeout: 2500, ...options }),
    keep: (error) => { kept.push(...[error.workspace, error.diagnostics].filter(Boolean)); return error },
    absent(pid) {
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "the descendant is gone when the API returns")
      groups.filter((record) => !record.gone).forEach((record) => { assert.throws(() => process.kill(-record.group, 0), { code: "ESRCH" }); record.gone = true })
    } }
}

test("a runtime child deadline joins its original group, including a TERM-ignoring descendant holding its pipes", { skip: process.platform === "win32" }, async (t) => {
  const child = await childScenario(t)
  // The descendant must be up when the deadline comes. A loaded machine may not have started it
  // within 750 ms; the deadline was then all there was to it, and it goes again with twice the time.
  const timed = async (limit) => {
    const error = await withRuntimeFixture({ ...child.options, timeout: 60000 }, ({ run }) => child.run(run, "hang", { timeout: limit })).then(() => assert.fail("the parent should time out"), child.keep)
    assert.match(error.message, new RegExp(`parent exceeded its ${limit} ms deadline`))
    if (!existsSync(path.join(child.directory, "ready.json")) && limit < 20000) await timed(limit * 2)
  }
  await timed(750)
  child.absent((await child.ready()).pid)
})

test("a foreground exit joins a leftover child and records the fixture intervention instead of hiding it", { skip: process.platform === "win32" }, async (t) => {
  const child = await childScenario(t)
  const error = await withRuntimeFixture(child.options, async ({ run }) => {
    const result = await child.run(run, "exit")
    assert.equal(result.code, 0)
    child.absent((await child.ready()).pid)
    throw new Error("Inspect the cleanup record")
  }).then(() => assert.fail("diagnostic request should throw"), child.keep)
  assert.match(error.message, /Inspect the cleanup record/)
  const record = JSON.parse(await readFile(path.join(error.diagnostics, "0-parent.json"), "utf8"))
  assert.deepEqual([record.exitedFirst, record.forced, record.groupGone], [true, true, true])
})

test("aborting a runtime child keeps its cleanup grace and joins the TERM-ignoring descendant", { skip: process.platform === "win32" }, async (t) => {
  const child = await childScenario(t)
  const controller = new AbortController()
  const timing = {}
  const error = await withRuntimeFixture({ ...child.options, signal: controller.signal }, async ({ run }) => {
    // The foreground can close its pipes at once, but that must not cancel the descendant's grace.
    const running = child.run(run, "quiet", { cleanupMs: 150 }).then((value) => ({ value }), (error) => ({ error }))
    await child.ready()
    timing.abortedAt = performance.now()
    controller.abort()
    const result = await running
    if (result.error) throw result.error
    return result.value
  }).then(() => assert.fail("the parent should be aborted"), child.keep)
  assert.match(error.message, /parent exited/)
  assert.ok(performance.now() - timing.abortedAt >= 100, "the requested grace survives the foreground's exit")
  child.absent((await child.ready()).pid)
})

test("a spawn observer that throws still joins the newly created child group", { skip: process.platform === "win32" }, async (t) => {
  const child = await childScenario(t)
  for (const original of [new Error("observer failed"), Object.freeze(new Error("observer frozen")), undefined]) {
    const error = await withRuntimeFixture({ ...child.options, onSpawn: (handle, record) => { child.options.onSpawn(handle, record); throw original } },
      ({ run }) => child.run(run)).then(() => assert.fail("the observer should throw"), child.keep)
    assert.ok(error.message.startsWith(original?.message ?? "undefined"))
    if (Object.isFrozen(original)) assert.equal(error.cause, original)
    child.absent(child.groups.at(-1).pid)
  }
})

const curl = ["/usr/bin/curl", "/bin/curl"].find((file) => existsSync(file))
test("a fixture refuses its children's requests beyond loopback and fails naming where they went", { skip: !curl && "no curl here" }, async (t) => {
  const local = http.createServer((request, response) => response.end("local"))
  await new Promise((resolve) => local.listen(0, "127.0.0.1", resolve))
  t.after(() => local.close())
  const kept = []
  t.after(() => Promise.all(kept.map((folder) => rm(folder, { recursive: true, force: true }))))
  const fetched = (run, url) => run(curl, ["-fsS", "--max-time", "10", url], { cwd: tmpdir(), env: process.env }, { name: "curl", timeout: 15000, anyExit: true })
  const answered = await withRuntimeFixture({ name: "network guard loopback" }, ({ run }) => fetched(run, `http://127.0.0.1:${local.address().port}/`))
  assert.equal(answered.stdout, "local", "the fixture's own loopback server answers")
  const started = performance.now()
  const error = await withRuntimeFixture({ name: "network guard" }, async ({ run }) => {
    assert.notEqual((await fetched(run, "https://ripgrep.example.com/release.tar.gz")).code, 0, "the request beyond loopback fails")
    assert.notEqual((await fetched(run, "http://plain.example.com/file")).code, 0)
  }).then(() => assert.fail("the fixture should fail"), (failure) => failure)
  kept.push(...[error.workspace, error.diagnostics].filter(Boolean))
  assert.ok(performance.now() - started < 5000, "refused at once, not waited on")
  assert.equal(error.code, "NUREL_FIXTURE_OUTSIDE")
  assert.match(error.message, /^A child of the fixture reached beyond its loopback servers, which a live runtime test must not need: ripgrep\.example\.com:443, http:\/\/plain\.example\.com\/file\n/)

  // A placeholder under .invalid never resolves, so a fixture may name one (a model server that is
  // never there): it is refused like the rest, but reaches nothing, so the fixture does not fail.
  const placeholder = await withRuntimeFixture({ name: "network guard placeholder" }, ({ run }) => fetched(run, "http://fixture.invalid/v1/models"))
  assert.notEqual(placeholder.code, 0, "the placeholder is refused")
})

// A test process of its own, in a temporary folder of its own (TMPDIR), runs `work` in a fixture
// once `prepare` has readied that folder.
async function testProcess(t, work, prepare = async () => {}) {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-sandbox-owner-")))
  t.after(() => rm(temp, { recursive: true, force: true }))
  await prepare(temp)
  const script = `const { withRuntimeFixture } = await import(${JSON.stringify(new URL("../src/runtime-sandbox.js", import.meta.url).href)})
await withRuntimeFixture({ name: "owner", timeout: 120000, onSpawn: (child) => process.stdout.write("pid " + child.pid + "\\n") }, ${work})`
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, TMPDIR: temp }, stdio: ["ignore", "pipe", "inherit"] })
  t.after(() => child.kill("SIGKILL"))
  const output = { text: "" }
  child.stdout.on("data", (chunk) => { output.text += chunk })
  return { temp, child, output }
}

const running = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// The fixture's children are detached, so a test killed outright (a runner's timeout, Ctrl-C twice)
// once left their runtimes serving for weeks. A runtime loads the launcher plugin with NurelCode's
// configuration; the child here loads it as the runtime does.
test("a runtime a fixture started ends when the test process that owns it is killed outright", { skip: process.platform === "win32", timeout: 120000 }, async (t) => {
  const runtime = `const plugin = (await import(${JSON.stringify(new URL("../src/launcher-plugin.js", import.meta.url).href)})).default
await plugin({ directory: process.cwd() }, {})
process.stdout.write("loaded")
setInterval(() => {}, 1000)`
  const owner = await testProcess(t, `({ run }) => run(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(runtime)}], {},
  { name: "runtime", timeout: 110000, onStdout: (chunk) => { if (String(chunk).includes("loaded")) process.stdout.write("loaded\\n") } })`)
  for (const deadline = Date.now() + 60000; !owner.output.text.includes("loaded") && Date.now() < deadline;) await setTimeout(50)
  const pid = Number(/pid (\d+)/.exec(owner.output.text)?.[1])
  assert.ok(pid && owner.output.text.includes("loaded"), owner.output.text)
  t.after(() => { if (running(pid)) process.kill(pid, "SIGKILL") })
  owner.child.kill("SIGKILL")
  await once(owner.child, "exit")
  for (const deadline = Date.now() + 15000; running(pid) && Date.now() < deadline;) await setTimeout(100)
  assert.equal(running(pid), false, "the runtime ended with the test process")
})

test("a fixture's start removes kept workspaces and failure evidence older than three days, and nothing newer", { timeout: 120000 }, async (t) => {
  const old = new Date(Date.now() - 4 * 24 * 3600000)
  const failures = `nurel-runtime-failures-${process.getuid()}`
  const folders = ["nurel-native-old", "nurel-native-new", `${failures}/old-1`, `${failures}/new-1`, "nurel-other-old"]
  const owner = await testProcess(t, "async () => {}", (temp) => Promise.all(folders.map(async (name) => {
    await mkdir(path.join(temp, name, "project"), { recursive: true })
    if (name.includes("old")) await utimes(path.join(temp, name), old, old)
  })))
  const [code] = await once(owner.child, "exit")
  assert.equal(code, 0)
  assert.deepEqual((await readdir(owner.temp)).toSorted(), ["nurel-native-new", "nurel-other-old", failures])
  assert.deepEqual(await readdir(path.join(owner.temp, failures)), ["new-1"])
})
