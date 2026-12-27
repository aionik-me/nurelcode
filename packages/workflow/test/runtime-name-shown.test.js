import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { RUNTIME, runtimeText } from "../src/engine/index.js"
import { closeRuntimeLog, openRuntimeLog, runtimeLogHeadline } from "../src/runtime-log.js"
import { KEY, fakeGateway, folder, run } from "./fixtures/nurel-gateway.js"

// Everything users see says NurelCode or "the runtime" (AGENTS.md): these run NurelCode's own flows
// as a user meets them, headless, and fail on the runtime's product name in what they print. The
// runtime's own words are kept where NurelCode names a file for them, never on screen.
const NAME = /opencode/i
// What the user types verbatim, which keeps the runtime's names (AGENTS.md: its npm package and
// binary): runtime verify's help installs a candidate with npm and passes the binary npm installs.
const VERBATIM = [`${RUNTIME.package}@VERSION`, `node_modules/.bin/${RUNTIME.binary}`]
const shown = (text) => VERBATIM.reduce((rest, verbatim) => rest.replaceAll(verbatim, ""), text)
const setup = fileURLToPath(new URL("../src/setup.js", import.meta.url))

// A runtime that answers --version with the pin and fails anything else, in the runtime's own words.
async function failingRuntime(directory) {
  const file = path.join(directory, "bin", "fake-runtime")
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo ${RUNTIME.version}; exit 0; fi\necho "Error: opencode could not read $HOME/.config/opencode/opencode.json" >&2\nexit 1\n`, { mode: 0o755 })
  return file
}

// A home of its own, so no setting, key or runtime folder of this machine's is read.
function home(directory) {
  return { HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"),
    XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache") }
}

test("help, version and setup's usage never name the runtime", async (t) => {
  const directory = await folder(t)
  const missing = path.join(directory, "missing.json")
  for (const args of [["--help"], ["--version"], ["help"], ["update", "--help"], ["doctor", "--help"], ["runtime", "--help"], ["runtime", "verify", "--help"], ["plugin", "--help"], ["connect", "--help"], ["run", "--help"]]) {
    const result = await run(["--registry", missing, ...args], { env: home(directory), cwd: directory })
    assert.equal(result.code, 0, `${args.join(" ")}: ${result.stderr}`)
    assert.doesNotMatch(shown(result.stdout + result.stderr), NAME, args.join(" "))
  }
  const usage = spawn(process.execPath, [setup, "--help"], { stdio: ["ignore", "pipe", "pipe"] })
  const printed = []
  usage.stdout.on("data", (chunk) => printed.push(chunk))
  assert.deepEqual(await once(usage, "close"), [0, null])
  assert.doesNotMatch(Buffer.concat(printed).toString(), NAME, "setup --help")
  // Every help topic is text the user reads.
  assert.doesNotMatch(await readFile(new URL("../src/help.js", import.meta.url), "utf8"), NAME, "src/help.js")
})

test("doctor, and setup through its runtime configuration check, never name the runtime; setup names the file that keeps the runtime's words", async (t) => {
  const directory = await folder(t)
  const gateway = await fakeGateway(t)
  const env = home(directory)
  const filename = path.join(directory, "registry", "workflow.json")
  const runtime = await failingRuntime(directory)
  const project = path.join(directory, "project")
  await mkdir(project, { recursive: true })
  const connected = await run(["--registry", filename, "connect", gateway.url], { env, input: `${KEY}\n` })
  assert.equal(connected.code, 0, connected.stderr)
  // The runtime's data still in its old shared folder, which doctor tells of.
  await mkdir(path.join(env.XDG_DATA_HOME, "opencode"), { recursive: true })
  const checked = await run(["--registry", filename, "doctor", "--probe", "--runtime", runtime], { env, cwd: project })
  assert.equal(checked.code, 0, checked.stderr)
  assert.match(checked.stderr, /still in its old shared folder; the first launch/)
  assert.doesNotMatch(checked.stdout + checked.stderr, NAME, "doctor")
  const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(NURELCODE_|NUREL_|OPENCODE_)/.test(key)))
  const child = spawn(process.execPath, [setup, "--registry", filename, "--runtime", runtime, "--no-install", "--no-shell", "--bin-dir", path.join(directory, "shortcut")],
    { cwd: project, env: { ...base, NURELCODE_KEY_STORE: "file", ...env }, stdio: ["ignore", "pipe", "pipe"] })
  const output = { stdout: [], stderr: [] }
  child.stdout.on("data", (chunk) => output.stdout.push(chunk))
  child.stderr.on("data", (chunk) => output.stderr.push(chunk))
  const [code] = await once(child, "close")
  const [stdout, stderr] = [Buffer.concat(output.stdout).toString(), Buffer.concat(output.stderr).toString()]
  // A last step that fails, after everything is installed, never fails setup.
  assert.equal(code, 0, stdout + stderr)
  assert.match(stdout, new RegExp(`Runtime ${RUNTIME.version.replaceAll(".", "\\.")}: ${runtime}\\n`))
  assert.match(stdout, /Setup finished; a last step found a problem \(above\)\.\n[\s\S]*NurelCode is ready: /)
  const log = path.join(path.dirname(filename), "setup-runtime-check.log")
  assert.ok(stderr.includes(`The runtime could not load NurelCode's configuration (exit 1); its output is in ${log}.`), stderr)
  assert.doesNotMatch(stdout + stderr, NAME, "setup")
  assert.match(await readFile(log, "utf8"), /The runtime reported/, "the file keeps what the launch said")
})

test("the runtime's error output is shown in NurelCode's words, paths as written, and its log keeps the runtime's own", async (t) => {
  const directory = await folder(t)
  const log = await openRuntimeLog({ XDG_STATE_HOME: directory })
  const said = "Error: opencode could not open /home/me/.local/share/opencode/opencode.db\n    at load (/$bunfs/root/opencode:12:3)\n"
  await log.handle.write(said)
  assert.equal(runtimeLogHeadline(said), "Error: the runtime could not open /home/me/.local/share/opencode/opencode.db")
  const printed = await closeRuntimeLog(log)
  assert.equal(printed, `The runtime reported:\nError: the runtime could not open /home/me/.local/share/opencode/opencode.db\n    at load (/$bunfs/root/opencode:12:3)\nFull log: ${log.file}\n`)
  assert.equal(await readFile(log.file, "utf8"), said, "the file is as the runtime wrote it")
})

test("runtimeText rewords the runtime's product name in prose only, and leaves every path, file, variable, package and command byte for byte", () => {
  assert.equal(runtimeText("opencode crashed"), "The runtime crashed")
  assert.equal(runtimeText("This will allow edit until OpenCode is restarted."), "This will allow edit until the runtime is restarted.")
  assert.equal(runtimeText("The OpenCode server stopped. OpenCode exited"), "The runtime server stopped. The runtime exited")
  assert.equal(runtimeText("Error: opencode failed"), "Error: the runtime failed")
  // A user's own folder named after the runtime (collab 4881): the path the user must fix stays real.
  const denied = "Error: EACCES: permission denied, open '/Users/me/opencode-project/notes.txt'"
  assert.equal(runtimeText(denied), denied)
  assert.equal(runtimeText(`opencode cannot write: ${denied.slice(7)}`), `The runtime cannot write: ${denied.slice(7)}`)
  for (const verbatim of ["/Users/me/.config/opencode/opencode.json", "C:\\Users\\me\\opencode\\notes.txt", "opencode.json is invalid", "OPENCODE_CONFIG is set",
    "npm error 404 GET https://registry.npmjs.org/opencode-ai", "opencode-ai@1.19.4", "@opencode-ai/plugin", "my_opencode_tool", "opencode:12:3",
    ".nurel/runtime/node_modules/opencode-ai/bin/opencode", "Run `opencode -s ses_1` to continue", "nothing to change"]) assert.equal(runtimeText(verbatim), verbatim)
})
