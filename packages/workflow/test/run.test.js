import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { RUNTIME } from "../src/engine/index.js"
import { removeLast } from "./fixtures/remove-last.js"

const runner = fileURLToPath(new URL("./run.js", import.meta.url))

// node --test passes each of these runs, though none of them ran a test the run was asked for.
test("the test runner refuses a run that ran no test, naming the file and why", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-run-counts-"))
  removeLast(t, directory)
  const file = async (name, body) => {
    await writeFile(path.join(directory, name), `import { test } from "node:test"\n${body}\n`)
    return path.join(directory, name)
  }
  // Inside a test, node --test skips every file of a nested run (NODE_TEST_CONTEXT) and still exits 0.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "NODE_TEST_CONTEXT"))
  const run = (...args) => promisify(execFile)(process.execPath, [runner, "--test-concurrency=1", ...args], { env }).then(() => ({ code: 0, stderr: "" }), (error) => error)
  const skipped = await file("skipped.test.js", 'test("needs the runtime", { skip: "needs the pinned runtime" }, () => {})')
  const passing = await file("passing.test.js", 'test("adds", () => {})\ntest("later", { skip: true }, () => {})')
  const empty = await file("empty.test.js", "")
  for (const [args, message] of [[[skipped], /skipped\.test\.js ran no test: 1 skipped \(needs the pinned runtime\)/],
    [["--test-name-pattern=nothing-matches", passing], /passing\.test\.js ran no test: none matched/],
    [[empty], /empty\.test\.js ran no test: it has no test/],
    [["--test-name-pattern=adds", passing, skipped], /skipped\.test\.js ran no test: none matched/]]) {
    const result = await run(...args)
    assert.equal(result.code, 1, `${args.join(" ")} must fail`)
    assert.match(result.stderr, message)
    assert.match(result.stderr, /A run that ran no test is not a pass\./)
  }
  assert.equal((await run(passing)).code, 0, "a file that ran a test passes beside its skipped one")
})

// Tests wrote launch timelines into the user's state folder (evicting the user's own), and left
// hundreds of temporary folders and processes running for weeks.
test("a run keeps its tests out of the user's folders, and names and removes the folders and processes they leave behind", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-run-leaks-"))
  removeLast(t, directory)
  const seen = path.join(directory, "seen.json")
  const tidy = path.join(directory, "tidy.test.js")
  await writeFile(tidy, `import { test } from "node:test"\nimport assert from "node:assert/strict"\nimport { spawn } from "node:child_process"\nimport { writeFileSync } from "node:fs"\nimport { tmpdir, userInfo } from "node:os"\nimport path from "node:path"
test("looks", () => writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ tmp: tmpdir(), ...Object.fromEntries(["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"].map((name) => [name, process.env[name]])) })))
test("cannot start the runtime on the user's sessions", () => assert.throws(() => spawn("true", { env: { OPENCODE_DB: path.join(userInfo().homedir, ".local/share/nurelcode/runtime/opencode.db") } }), /Tests must not use the user's runtime database/))\n`)
  const pid = path.join(directory, "pid")
  const leaky = path.join(directory, "leaky.test.js")
  await writeFile(leaky, `import { test } from "node:test"\nimport { spawn } from "node:child_process"\nimport { mkdtempSync, writeFileSync } from "node:fs"\nimport { tmpdir } from "node:os"\nimport path from "node:path"
test("leaks", () => {
  mkdtempSync(path.join(tmpdir(), "nurel-leaked-"))
  const child = spawn("sleep", ["300"], { detached: true, stdio: "ignore" })
  child.unref()
  writeFileSync(${JSON.stringify(pid)}, String(child.pid))
})\n`)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "NODE_TEST_CONTEXT"))
  const run = (...args) => promisify(execFile)(process.execPath, [runner, "--test-concurrency=1", ...args], { env }).then((result) => ({ code: 0, stderr: result.stderr }), (error) => error)
  const clean = await run(tidy)
  assert.equal(clean.code, 0, clean.stderr)
  const folders = JSON.parse(await readFile(seen, "utf8"))
  const own = path.dirname(folders.tmp)
  assert.match(path.basename(own), /^nurel-run-/)
  assert.deepEqual(Object.values(folders).map((folder) => path.dirname(folder)), Array(5).fill(own), "every folder is the run's own")
  assert.equal(existsSync(own), false, "the run's folder goes with it")
  const leaked = await run(leaky)
  const sleeper = Number(await readFile(pid, "utf8"))
  assert.equal(leaked.code, 1)
  assert.match(leaked.stderr, /The run left 1 temporary folder behind \(now removed\):\n {2}nurel-leaked-\w+/)
  assert.match(leaked.stderr, new RegExp(`The run left 1 process running \\(now stopped\\):\\n {2}${sleeper} sleep 300`))
  assert.throws(() => process.kill(sleeper, 0), { code: "ESRCH" }, "the process is stopped")
})

// A run without the runtime goes green with every runtime-backed test skipped; release-check runs
// with NURELCODE_REQUIRE_RUNTIME=1, which refuses that.
test("with NURELCODE_REQUIRE_RUNTIME=1 the runner refuses a missing runtime, one off the pin, and a test skipped for want of it", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-run-runtime-"))
  removeLast(t, directory)
  const runtime = async (name, version) => {
    await writeFile(path.join(directory, name), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 })
    return path.join(directory, name)
  }
  const [pinned, other] = await Promise.all([runtime("pinned", RUNTIME.version), runtime("other", "0.0.1")])
  const passing = path.join(directory, "passing.test.js")
  await writeFile(passing, 'import { test } from "node:test"\ntest("adds", () => {})\ntest("starts it", { skip: !process.env.NURELCODE_TEST_OPENCODE }, () => {})\n')
  const lacking = path.join(directory, "lacking.test.js")
  await writeFile(lacking, 'import { test } from "node:test"\ntest("adds", () => {})\ntest("needs it", { skip: "needs the pinned runtime" }, () => {})\n')
  const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !["NODE_TEST_CONTEXT", "NURELCODE_REQUIRE_RUNTIME"].includes(key)))
  const run = (env, ...args) => promisify(execFile)(process.execPath, [runner, "--test-concurrency=1", ...args], { env: { ...base, ...env } })
    .then((result) => ({ code: 0, stderr: result.stderr }), (error) => error)
  const skipped = await run({ NURELCODE_TEST_OPENCODE: "" }, passing)
  assert.equal(skipped.code, 0, skipped.stderr)
  assert.match(skipped.stderr, /Runtime-backed tests are skipped: NURELCODE_TEST_OPENCODE is empty\. NURELCODE_REQUIRE_RUNTIME=1 makes that a failure\./)
  const missing = await run({ NURELCODE_TEST_OPENCODE: "", NURELCODE_REQUIRE_RUNTIME: "1" }, passing)
  assert.equal(missing.code, 1)
  assert.match(missing.stderr, /NURELCODE_REQUIRE_RUNTIME=1: runtime-backed tests cannot run without the runtime\./)
  const pin = RUNTIME.version.replaceAll(".", "\\.")
  const off = await run({ NURELCODE_TEST_OPENCODE: other, NURELCODE_REQUIRE_RUNTIME: "1" }, passing)
  assert.equal(off.code, 1)
  assert.match(off.stderr, new RegExp(`the runtime at \\S+other is 0\\.0\\.1, not the pinned ${pin}`))
  const proven = await run({ NURELCODE_TEST_OPENCODE: pinned, NURELCODE_REQUIRE_RUNTIME: "1" }, passing)
  assert.equal(proven.code, 0, proven.stderr)
  assert.match(proven.stderr, new RegExp(`Runtime-backed tests run with \\S+pinned \\(${pin}\\)\\.`))
  const unproven = await run({ NURELCODE_TEST_OPENCODE: pinned, NURELCODE_REQUIRE_RUNTIME: "1" }, passing, lacking)
  assert.equal(unproven.code, 1)
  assert.match(unproven.stderr, /lacking\.test\.js skipped 1 for want of the runtime \(needs the pinned runtime\)/)
})

// A file that hung on a Linux run held up the whole suite for hours at 0.1% CPU, saying nothing. The
// runner now says when no test has moved for a while and which files still run, and stops a file past
// its ceiling: named with the test it was in and what its processes were doing, its process tree gone,
// the run failed, and the files after it still run and report.
test("a test file past its ceiling is named with the test it is in and what its processes do, stopped with them, and fails the run; a quiet run names what still runs; the files after it run", { timeout: 300000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-run-ceiling-"))
  removeLast(t, directory)
  const pid = path.join(directory, "pid")
  // Its subtest starts a git that waits for input it never gets, then holds a lock for ever, a timer
  // keeping its process alive, as a hung test does. The timer holds the wait's promise: one nothing
  // could reach was collected under Node 22, its lock's turn and anchor with it.
  const hung = path.join(directory, "hung.test.js")
  await writeFile(hung, `import { test } from "node:test"\nimport { spawn } from "node:child_process"\nimport { writeFileSync } from "node:fs"\nimport { withLock } from ${JSON.stringify(new URL("../src/lock.js", import.meta.url).href)}
test("waits", async (t) => {
  await t.test("for ever", async () => {
    const git = spawn("git", ["hash-object", "--stdin"], { stdio: ["pipe", "ignore", "ignore"] })
    git.on("error", () => undefined)
    writeFileSync(${JSON.stringify(pid)}, String(git.pid))
    await withLock(${JSON.stringify(path.join(directory, "fixture.lock"))}, () => new Promise((resolve) => setInterval(() => resolve.name, 1000)))
  })
})\n`)
  // Its test times out and leaves its work running, a timer keeping the file alive after its last test,
  // as team-restart.test.js's cleanup did.
  const lingering = path.join(directory, "lingering.test.js")
  await writeFile(lingering, 'import { test } from "node:test"\ntest("times out", { timeout: 1000 }, () => new Promise(() => setInterval(() => undefined, 1000)))\n')
  const passing = path.join(directory, "passing.test.js")
  await writeFile(passing, 'import { test } from "node:test"\ntest("adds", () => {})\n')
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "NODE_TEST_CONTEXT")), NUREL_TEST_FILE_CEILING_MS: "30000", NUREL_TEST_QUIET_MS: "10000" }
  // One file at a time: each file runs only once the one before it is stopped.
  const result = await promisify(execFile)(process.execPath, [runner, "--test-concurrency=1", hung, lingering, passing], { env, timeout: 280000 })
    .then((done) => ({ code: 0, stdout: done.stdout, stderr: done.stderr }), (error) => error)
  const git = Number(await readFile(pid, "utf8"))
  const [file, left] = [hung, lingering].map((name) => name.replaceAll(/[.*+?^${}()|[\]\\/]/g, "\\$&"))
  assert.equal(result.code, 1, result.stderr)
  assert.match(result.stderr, new RegExp(`^No test has begun or ended for \\d+ s; still running: ${file} \\(for \\d+ s, `, "m"))
  assert.match(result.stderr, new RegExp(`^${file} ran past its 30 s ceiling, in "waits > for ever"; it and every process it started are stopped\\.`, "m"))
  assert.match(result.stderr, new RegExp(`^ {2}${git} \\d+ \\S+ \\S+ \\S*git hash-object --stdin$`, "m"), "its processes are listed")
  assert.match(result.stderr, /^ {2}git running: yes; the runtime running: no; lock anchors held open: \d+ \S+\/\.fixture\.lock\.held$/m)
  assert.match(result.stderr, new RegExp(`^${left} ran past its 30 s ceiling, after its last test "times out" \\(failed: testTimeoutFailure\\); it and every process it started are stopped\\.`, "m"))
  assert.match(result.stderr, new RegExp(`^Stopped at their time ceiling: ${file}, ${left}$`, "m"))
  assert.match(result.stdout, /^ok \d+ - adds$/m, "the file after it runs and reports")
  assert.throws(() => process.kill(git, 0), { code: "ESRCH" }, "the hung file's processes are gone")
  assert.doesNotMatch(result.stderr, /The run left/, "nothing is left for the run's own check to stop")
})

// Linux's ps prints the elapsed time of a process started after it read the clock as a huge unsigned
// number. The runner reads it as a process that has just started, not as one past its ceiling.
test("a process whose elapsed time ps prints as impossible is not stopped at the ceiling", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-run-elapsed-"))
  removeLast(t, directory)
  const slow = path.join(directory, "slow.test.js")
  await writeFile(slow, 'import { test } from "node:test"\nimport { setTimeout } from "node:timers/promises"\ntest("takes two looks of the runner", () => setTimeout(11000))\n')
  // A ps that gives that file's process the time Linux printed, and every other process its own.
  const real = (await promisify(execFile)("sh", ["-c", "command -v ps"])).stdout.trim()
  await writeFile(path.join(directory, "ps"), `#!/bin/sh\n${real} "$@" | sed -E 's|^( *[0-9]+ +[0-9]+ +[^ ]+ +)[^ ]+( .*slow\\.test\\.js)$|\\1441077234-00:18:40\\2|'\n`, { mode: 0o755 })
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "NODE_TEST_CONTEXT")), PATH: `${directory}${path.delimiter}${process.env.PATH}` }
  const result = await promisify(execFile)(process.execPath, [runner, "--test-concurrency=1", slow], { env, timeout: 120000 })
    .then((done) => ({ code: 0, stdout: done.stdout, stderr: done.stderr }), (error) => error)
  assert.equal(result.code, 0, result.stderr)
  assert.doesNotMatch(result.stderr, /ran past its/)
  assert.match(result.stdout, /^ok \d+ - takes two looks of the runner$/m)
})
