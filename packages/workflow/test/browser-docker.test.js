import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { removeLast } from "./fixtures/remove-last.js"

const execute = promisify(execFile)

test("browser driver records exact owned resources and verifies their removal", { timeout: 120000 }, async (t) => {
  const run = await driver(t)
  assert.equal(run.code, 0, run.stderr)
  assert.match(run.stdout, /Resources: /)
  const resources = JSON.parse(await readFile(path.join(run.evidence, "resources.json"), "utf8"))
  assert.equal(resources.imageID, run.state.imageID)
  assert.equal(resources.containerID, run.state.containerID)
  assert.equal(resources.probeID, run.state.probeID)
  assert.equal(resources.image, run.state.image)
  assert.equal(resources.container, run.state.container)
  const cleanup = JSON.parse(await readFile(path.join(run.evidence, "cleanup.json"), "utf8"))
  assert.equal(cleanup.ok, true)
  assert.equal(cleanup.resources.length, 3)
  assert.ok(cleanup.resources.every((row) => row.absent && row.id && row.owner === resources.id))
  assert.equal(run.state.containerExists, false)
  assert.equal(run.state.imageExists, false)
  assert.equal(run.state.probeExists, false)
})

test("browser driver catalog runs under a real 64-file limit", { timeout: 120000 }, async (t) => {
  const run = await driver(t, {}, true)
  assert.equal(run.code, 0, run.stderr)
  assert.equal(run.state.openFiles, 64, "the actual Docker stand-in child inherits the driver's lowered limit")
  const summary = JSON.parse(await readFile(path.join(run.evidence, "summary.json"), "utf8"))
  assert.equal(summary.ok, true)
})

test("browser driver removes the recorded container ID even after its name changes", { timeout: 120000 }, async (t) => {
  const run = await driver(t, { renamedContainer: true })
  assert.equal(run.code, 0, run.stderr)
  assert.equal(run.state.containerExists, false)
  const cleanup = JSON.parse(await readFile(path.join(run.evidence, "cleanup.json"), "utf8"))
  assert.equal(cleanup.resources[0].lookup, run.state.containerID)
  assert.equal(cleanup.resources[0].absent, true)
})

test("browser driver fails when Docker refuses to remove its container", { timeout: 120000 }, async (t) => {
  const run = await driver(t, { denyRemoval: true })
  assert.equal(run.code, 1, run.stdout)
  assert.match(run.stderr, /fixture removal denied/)
  const summary = JSON.parse(await readFile(path.join(run.evidence, "summary.json"), "utf8"))
  assert.equal(summary.exitCode, 0, "the original browser test result remains visible")
  assert.equal(summary.ok, false)
  assert.equal(summary.cleanup.ok, false)
  assert.equal(run.state.containerExists, true)
})

test("browser driver verifies absence even when removal reports success", { timeout: 120000 }, async (t) => {
  const run = await driver(t, { leaveContainer: true })
  assert.equal(run.code, 1, run.stdout)
  assert.match(run.stderr, /still exists/)
  const cleanup = JSON.parse(await readFile(path.join(run.evidence, "cleanup.json"), "utf8"))
  assert.equal(cleanup.ok, false)
  assert.equal(cleanup.resources.find((row) => row.kind === "container").absent, false)
})

test("browser driver treats unavailable Docker inspection as unknown, never absent", { timeout: 120000 }, async (t) => {
  const run = await driver(t, { inspectFailure: true })
  assert.equal(run.code, 1, run.stdout)
  assert.match(run.stderr, /fixture Docker unavailable/)
  assert.equal(run.state.events.some((args) => ["rm", "rmi"].includes(args[0])), false, "unknown ownership is retained")
})

test("browser driver retains a resource whose ownership label differs", { timeout: 120000 }, async (t) => {
  const run = await driver(t, { foreignOwner: true })
  assert.equal(run.code, 1, run.stdout)
  assert.match(run.stderr, /ownership/)
  assert.equal(run.state.events.some((args) => args[0] === "rm" && [run.state.container, run.state.containerID].includes(args.at(-1))), false)
  assert.equal(run.state.containerExists, true)
  assert.equal(run.state.probeExists, false, "the separately owned probe is still cleaned up")
})

test("browser driver preserves failed test evidence when cleanup also fails", { timeout: 120000 }, async (t) => {
  const run = await driver(t, { testFailure: true, denyRemoval: true })
  assert.equal(run.code, 1)
  assert.match(run.stdout, /fixture test failure/)
  assert.match(run.stderr, /fixture removal denied/)
  const summary = JSON.parse(await readFile(path.join(run.evidence, "summary.json"), "utf8"))
  assert.equal(summary.exitCode, 17)
  assert.equal(summary.failures.length, 1)
  assert.equal(summary.cleanup.ok, false)
})

test("browser test failures stay failed when resource removal succeeds", { timeout: 120000 }, async (t) => {
  const run = await driver(t, { testFailure: true })
  assert.equal(run.code, 1)
  assert.match(run.stdout, /fixture test failure/)
  const summary = JSON.parse(await readFile(path.join(run.evidence, "summary.json"), "utf8"))
  assert.equal(summary.exitCode, 17)
  assert.equal(summary.failures.length, 1)
  assert.equal(run.state.containerExists, false)
  assert.equal(run.state.imageExists, false)
})

test("browser driver preserves a thrown build error when cleanup inspection fails", { timeout: 120000 }, async (t) => {
  const run = await driver(t, { buildFailure: true, inspectFailure: true })
  assert.equal(run.code, 1)
  assert.match(run.stderr, /fixture build failure/)
  assert.match(run.stderr, /docker build exited 9/)
  assert.match(run.stderr, /fixture Docker unavailable/)
})

test("browser driver accepts resources already absent and records that observation", { timeout: 120000 }, async (t) => {
  const run = await driver(t, { disappear: true })
  assert.equal(run.code, 0, run.stderr)
  const cleanup = JSON.parse(await readFile(path.join(run.evidence, "cleanup.json"), "utf8"))
  assert.equal(cleanup.ok, true)
  assert.ok(cleanup.resources.every((row) => row.absent && row.alreadyAbsent))
  assert.equal(run.state.events.some((args) => ["rm", "rmi"].includes(args[0])), false)
})

test("browser driver reports its test failure even when cleanup evidence cannot be written", { timeout: 120000 }, async (t) => {
  assert.notEqual(process.getuid?.(), 0, "the actual permission failure requires an ordinary user")
  const run = await driver(t, { testFailure: true, readOnlyEvidence: true })
  assert.equal(run.code, 1)
  assert.match(run.stdout, /fixture test failure/)
  assert.match(run.stderr, /Cleanup evidence/)
  assert.match(run.stderr, /EACCES/)
  assert.equal(run.state.containerExists, false)
  assert.equal(run.state.imageExists, false)
})

// Only the Docker CLI boundary is a stand-in. The real driver, copied package, streams and permission
// failures run unchanged; these controls are not a real-browser or real-Docker integration receipt.
async function driver(t, settings = {}, lowFiles = false) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-browser-driver-")))
  removeLast(t, directory)
  const bin = path.join(directory, "bin")
  const temporary = path.join(directory, "tmp")
  const state = path.join(directory, "state.json")
  await mkdir(bin)
  await mkdir(temporary)
  await copyFile(new URL("./fixtures/browser-docker/stub.cjs", import.meta.url), path.join(bin, "docker"))
  await chmod(path.join(bin, "docker"), 0o755)
  await writeFile(path.join(bin, "package.json"), JSON.stringify({ type: "commonjs" }))
  await writeFile(state, JSON.stringify({ settings, events: [], imageID: "sha256:" + "b".repeat(64), containerID: "c".repeat(64), probeID: "d".repeat(64), probeExists: false }))
  const script = fileURLToPath(new URL("./browser-docker.js", import.meta.url))
  const child = await execute(lowFiles ? "/bin/sh" : process.execPath, lowFiles
    ? ["-c", 'ulimit -n 64 && exec "$@"', "nurel-browser-fd64", process.execPath, script]
    : [script], {
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, TMPDIR: temporary, NUREL_FAKE_DOCKER_STATE: state },
    timeout: 90000, maxBuffer: 2 * 1024 * 1024,
  }).then((result) => ({ code: 0, ...result }), (error) => ({ code: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" }))
  const evidence = /^Evidence: (.+)$/m.exec(child.stdout)?.[1]
  assert.ok(evidence && path.isAbsolute(evidence) && path.relative(temporary, evidence).split(path.sep)[0] !== "..", child.stderr)
  await chmod(evidence, 0o700)
  return { ...child, evidence, state: JSON.parse(await readFile(state, "utf8")) }
}
