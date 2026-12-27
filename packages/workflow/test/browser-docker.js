import { execFile, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { createWriteStream } from "node:fs"
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { RUNTIME } from "../src/engine/index.js"
import { cleanupDocker } from "./fixtures/docker-resources.js"

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`Real-browser tests on Linux in Docker, so no browser ever starts on this machine.
Usage: node test/browser-docker.js
Builds a Linux image (network needed for its packages) with Node 22, Debian's Chromium, git, runtime
${RUNTIME.version} from npm and a copy of this checkout's workflow package; nothing on this machine is
mounted. The container has no network. It runs, one file at a time, every test file that looks for a
browser with testBrowser(), with NURELCODE_BROWSER naming the container's Chromium and
NURELCODE_TEST_OPENCODE its runtime. The check fails if any test fails, if a file reports nothing,
or if any test is skipped for want of a browser (its skip reason names a browser, Chrome or
Chromium); tests skipped for another reason, such as Godot or macOS, are listed. The TAP log,
stderr, resources.json, cleanup.json and summary.json stay in the evidence folder. Exact resource
identities are printed; removal is verified, and any unknown/failed cleanup fails the check. Docker
keeps its build cache (Chromium and the runtime install) for the next run; docker builder prune
removes it. npm test never runs it.`)
  process.exit(0)
}
if (process.argv.length > 2) throw new Error("Use no arguments, or --help")

const execute = promisify(execFile)
const packageDir = fileURLToPath(new URL("../", import.meta.url))
// The container's copy of the package, where the TAP log and results name each file.
const inside = "/nurelcode/packages/workflow"
const files = []
// Discovery is one short read per file; opening the growing catalog at once exceeds low FD limits.
for (const name of (await readdir(path.join(packageDir, "test"))).filter((name) => name.endsWith(".test.js")).sort())
  if ((await readFile(path.join(packageDir, "test", name), "utf8")).includes("testBrowser()")) files.push(`test/${name}`)
if (!files.length) throw new Error("No test file calls testBrowser()")
const root = await mkdtemp(path.join(tmpdir(), "nurel-browser-docker-"))
const evidence = path.join(root, "evidence")
const id = randomBytes(4).toString("hex")
const image = `nurelcode-browser-check:${id}`
const container = `nurelcode-browser-check-${id}`
const resources = { id, image, container, probe: `${container}-probe`, ownerLabel: "nurelcode.browser-check" }
const state = { child: undefined }
// Ctrl+C reaches the children too; either way the cleanup below still runs.
for (const name of ["SIGINT", "SIGTERM"]) process.on(name, () => state.child?.kill(name))
console.log(`Evidence: ${evidence}`)
console.log(`Test files (${files.length}): ${files.join(" ")}`)
await mkdir(evidence)
console.log(`Resources: ${JSON.stringify(resources)}`)
await save("resources.json", resources)
const started = Date.now()
try {
  // Only a copy of the package goes to Docker; nothing on this machine is mounted.
  await cp(packageDir, path.join(root, "context/nurelcode/packages/workflow"), { recursive: true, filter: (source) => !source.split(path.sep).includes("node_modules") })
  await run("docker", ["build", "--quiet", "--tag", image, "--label", `${resources.ownerLabel}=${id}`, "--iidfile", path.join(root, "image.id"), "--build-arg", `RUNTIME_VERSION=${RUNTIME.version}`, "--file", fileURLToPath(new URL("./fixtures/browser-docker/Dockerfile", import.meta.url)), path.join(root, "context")], { limit: 900000 })
  const imageID = (await readFile(path.join(root, "image.id"), "utf8")).trim()
  if (!/^sha256:[a-f0-9]{64}$/.test(imageID)) throw new Error("Docker build returned an invalid image identity")
  resources.imageID = imageID
  console.log(`Image ID: ${imageID}`)
  await save("resources.json", resources)
  const built = Date.now()
  const machine = await probe()
  console.log(`Container: ${machine.arch}, Node ${machine.node}, ${machine.chromium}, runtime ${machine.runtime}`)
  const created = await execute("docker", ["create", "--name", container, "--label", `${resources.ownerLabel}=${id}`, "--network", "none", "--init", "--shm-size", "1g", image, "node", "test/run.js", "--test-concurrency=1",
    "--test-reporter=tap", "--test-reporter-destination=stdout",
    `--test-reporter=file://${inside}/test/fixtures/browser-docker/results-reporter.js`, "--test-reporter-destination=/results/results.json", ...files])
  const containerID = created.stdout.trim()
  if (!/^[a-f0-9]{64}$/.test(containerID)) throw new Error("Docker create returned an invalid container identity")
  resources.containerID = containerID
  console.log(`Container ID: ${containerID}`)
  await save("resources.json", resources)
  const tests = Date.now()
  const code = await run("docker", ["start", "--attach", containerID], { limit: 3600000, stdout: path.join(evidence, "tap.log"), stderr: path.join(evidence, "stderr.log") })
  const finished = Date.now()
  await execute("docker", ["cp", `${container}:/results/results.json`, path.join(evidence, "results.json")]).catch(() => undefined)
  const results = JSON.parse(await readFile(path.join(evidence, "results.json"), "utf8").catch(() => "{}"))
  state.summary = summarize(results, { code, machine, buildMs: built - started, testMs: finished - tests, wallMs: finished - started })
} finally {
  // Reporting cleanup must not replace a pending build/probe error with a later exception.
  await finish().catch((error) => {
    console.error(`Browser check finalization failed: ${error.message}`)
    process.exitCode = 1
  })
}

async function finish() {
  const cleanup = await cleanupDocker(resources, evidence).catch((error) => ({ ok: false, error: `Cleanup evidence: ${error.message}`, resources: [] }))
  if (cleanup.error) console.error(cleanup.error)
  cleanup.resources.filter((row) => row.error).forEach((row) => console.error(`Cleanup: ${row.error}`))
  const context = await rm(path.join(root, "context"), { recursive: true, force: true }).then(() => ({ ok: true }), (error) => ({ ok: false, error: error.message }))
  if (!context.ok) console.error(`Cleanup context: ${context.error}`)
  if (!cleanup.ok || !context.ok) process.exitCode = 1
  if (!state.summary) return
  const summary = { ...state.summary, cleanup, contextCleanup: context, ok: state.summary.ok && cleanup.ok && context.ok }
  await save("summary.json", summary).catch((error) => {
    summary.ok = false
    console.error(`Browser check evidence: ${error.message}`)
  })
  report(summary)
  process.exitCode = summary.ok ? 0 : 1
}

async function save(name, data) {
  await writeFile(path.join(evidence, name + ".next"), JSON.stringify(data, null, 2) + "\n")
  await rename(path.join(evidence, name + ".next"), path.join(evidence, name))
}

// What the container runs on, and proof that findBrowser() there finds its Chromium before any test.
async function probe() {
  const script = `import(${JSON.stringify(`${inside}/src/app-view.js`)}).then(async (view) => console.log(JSON.stringify({ found: await view.findBrowser() ?? null })))`
  // The short version probe is owned too: its identity remains available if the client is interrupted.
  const created = await execute("docker", ["create", "--name", resources.probe, "--label", `${resources.ownerLabel}=${id}`, "--network", "none", "--init", image, "sh", "-c",
    `uname -m; node --version; chromium --version; "$NURELCODE_TEST_OPENCODE" --version; node --input-type=module -e '${script}'`], { timeout: 60000 })
  const probeID = created.stdout.trim()
  if (!/^[a-f0-9]{64}$/.test(probeID)) throw new Error("Docker create returned an invalid probe identity")
  resources.probeID = probeID
  console.log(`Probe ID: ${probeID}`)
  await save("resources.json", resources)
  const output = (await execute("docker", ["start", "--attach", probeID], { timeout: 60000 })).stdout.trim().split("\n")
  const machine = { arch: output[0], node: output[1], chromium: output[2], runtime: output[3], browser: JSON.parse(output.at(-1)).found }
  if (machine.browser !== "/usr/bin/chromium") throw new Error(`findBrowser() in the container found ${machine.browser}, not /usr/bin/chromium`)
  if (machine.runtime !== RUNTIME.version) throw new Error(`The container's runtime is ${machine.runtime}, not ${RUNTIME.version}`)
  return machine
}

// Each file's tests and counts. A test skipped for want of a browser names one in its reason ("no
// Chrome or Chromium on this machine", "No browser here"); with Chromium found, none may skip so.
function summarize(results, run) {
  const byFile = Object.fromEntries(Object.entries(results).map(([file, tests]) => [path.posix.relative(inside, file), tests]))
  const perFile = Object.fromEntries(files.map((file) => {
    const tests = byFile[file] ?? []
    const top = tests.filter((test) => test.nesting === 0)
    const count = (outcome) => top.filter((test) => test.outcome === outcome).length
    return [file, { passed: count("pass"), failed: count("fail"), skipped: count("skip"), todo: count("todo"), ms: top.reduce((sum, test) => sum + test.ms, 0), tests }]
  }))
  const all = Object.entries(perFile).flatMap(([file, entry]) => entry.tests.map((test) => ({ file, ...test })))
  const browserSkips = all.filter((test) => test.outcome === "skip" && /\b(browser|chrome|chromium)\b/i.test(test.reason))
  const missing = files.filter((file) => !perFile[file].tests.length)
  const failures = all.filter((test) => test.outcome === "fail")
  return { ok: run.code === 0 && !browserSkips.length && !missing.length && !failures.length, exitCode: run.code, machine: run.machine,
    buildMs: run.buildMs, testMs: run.testMs, wallMs: run.wallMs, files: perFile,
    failures: failures.map((test) => ({ file: test.file, name: test.name, error: test.error })),
    browserSkips: browserSkips.map((test) => ({ file: test.file, name: test.name, reason: test.reason })),
    otherSkips: all.filter((test) => test.outcome === "skip" && !browserSkips.includes(test)).map((test) => ({ file: test.file, name: test.name, reason: test.reason })),
    missing }
}

function report(summary) {
  const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`
  console.log("\nFile  passed / failed / skipped  time")
  for (const [file, entry] of Object.entries(summary.files))
    console.log(`${entry.failed || !entry.tests.length ? "FAIL" : "ok  "}  ${file}  ${entry.passed} / ${entry.failed} / ${entry.skipped}${entry.todo ? ` (+${entry.todo} todo)` : ""}  ${seconds(entry.ms)}`)
  for (const test of summary.failures) console.log(`\nFailed: ${test.file} "${test.name}"\n  ${(test.error ?? "").split("\n").slice(0, 6).join("\n  ")}`)
  for (const test of summary.browserSkips) console.log(`Skipped for want of a browser: ${test.file} "${test.name}" (${test.reason})`)
  for (const test of summary.otherSkips) console.log(`Skipped: ${test.file} "${test.name}" (${test.reason})`)
  for (const file of summary.missing) console.log(`No result: ${file}`)
  console.log(`\nBuild ${seconds(summary.buildMs)}, tests ${seconds(summary.testMs)}, wall ${seconds(summary.wallMs)}; node test/run.js exited ${summary.exitCode}.`)
  console.log(summary.ok ? "Browser check passed." : "Browser check failed.")
}

// A child with the terminal's output, or with stdout and stderr written to files (stdout's top-level
// results also shown). Without files it fails on a non-zero exit; with them it resolves the exit
// code. Either way it fails after `limit` ms.
function run(command, args, options) {
  return new Promise((resolve, reject) => {
    const captured = Boolean(options.stdout)
    const child = spawn(command, args, { stdio: ["ignore", captured ? "pipe" : "inherit", captured ? "pipe" : "inherit"], timeout: options.limit })
    state.child = child
    const written = captured ? [[child.stdout, options.stdout], [child.stderr, options.stderr]].map(([stream, file]) => new Promise((done) => stream.pipe(createWriteStream(file)).once("close", done))) : []
    if (captured) {
      createInterface({ input: child.stdout }).on("line", (line) => { if (/^(not )?ok \d+ /.test(line)) console.log(line) })
      child.stderr.pipe(process.stderr)
    }
    child.once("error", reject)
    child.once("close", async (code, signal) => {
      state.child = undefined
      await Promise.all(written)
      if (captured && signal === null) return resolve(code)
      if (code === 0) return resolve(code)
      reject(new Error(`${command} ${args[0]} exited ${code ?? signal}`))
    })
  })
}
