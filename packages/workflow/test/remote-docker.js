import { execFile, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { prepareTui } from "../src/tui-config.js"
import { privateEnvironment } from "../src/privacy.js"
import { RUNTIME, runtimeEnv } from "../src/engine/index.js"
import { findPluginModules } from "../src/runtime-verify.js"
import { privateBinary } from "../src/runtime.js"

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`Remote Files check on a separate machine (Docker, Python 3 + POSIX PTY required).
Usage: node test/remote-docker.js
The TUI attaches with the private runtime setup installs; NURELCODE_TEST_OPENCODE names another.
Builds a Linux image with this checkout's workflow package and runtime ${RUNTIME.version} from npm
(network needed), serves a git project from a container published on 127.0.0.1 only, and attaches
the real TUI from this machine, which has no copy of the project. The Files panel must say it saves
on the server, save an edit, ask before saving over a change made in the container, revert to the
server's text, overwrite once confirmed and create a new file; after a restart the Changes view
shows the server's git, and a 496 KB file and multibyte text save byte for byte. Each change is
read inside the container with docker exec. Fake inference: no model request may be made, and
no file request is stored or reaches main's chat. The container and image are removed after the
run; the screens and summary.json stay as evidence. Docker keeps its build cache (the runtime
install, about 450 MB) for the next run; docker builder prune removes it. npm test never runs it.`)
  process.exit(0)
}
if (process.argv.length > 2) throw new Error("Use no arguments, or --help")

const execute = promisify(execFile)
const opencode = process.env.NURELCODE_TEST_OPENCODE ?? privateBinary()
const version = (await execute(opencode, ["--version"])).stdout.trim()
if (version !== RUNTIME.version) throw new Error(`The check needs runtime ${RUNTIME.version}; ${opencode} is ${version}`)
const root = await mkdtemp(path.join(tmpdir(), "nurel-remote-docker-"))
const evidence = path.join(root, "evidence")
const id = randomBytes(4).toString("hex")
const image = `nurelcode-remote-check:${id}`
const container = `nurelcode-remote-check-${id}`
const port = await freePort()
const url = `http://127.0.0.1:${port}`
const state = { child: undefined }
// Ctrl+C reaches the children too; either way the cleanup below still runs.
for (const name of ["SIGINT", "SIGTERM"]) process.on(name, () => state.child?.kill(name))
console.log(`Evidence: ${evidence}`)
await mkdir(evidence)
try {
  // Only a copy of the package goes to Docker; nothing on this machine is mounted.
  await cp(fileURLToPath(new URL("../", import.meta.url)), path.join(root, "context/nurelcode/packages/workflow"), { recursive: true, filter: (source) => !source.split(path.sep).includes("node_modules") })
  await run("docker", ["build", "--quiet", "--tag", image, "--build-arg", `RUNTIME_VERSION=${RUNTIME.version}`, "--file", fileURLToPath(new URL("./fixtures/remote-docker/Dockerfile", import.meta.url)), path.join(root, "context")], 600000)
  await run("docker", ["run", "--detach", "--init", "--name", container, "--env", `REMOTE_PORT=${port}`, "--publish", `127.0.0.1:${port}:${port}`, image], 60000)
  await serving()
  const session = await mainSession()
  await prepareMachine(path.join(root, "tui"))
  await run("python3", [fileURLToPath(new URL("./fixtures/remote-docker/drive.py", import.meta.url)), opencode, url, container, session, path.join(root, "tui"), evidence], 900000)
} finally {
  await execute("docker", ["logs", container], { maxBuffer: 16 * 1024 * 1024 }).then((logs) => writeFile(path.join(evidence, "server.log"), logs.stdout + logs.stderr), () => undefined)
  await execute("docker", ["rm", "--force", container]).catch(() => undefined)
  await execute("docker", ["rmi", "--force", image]).catch(() => undefined)
  await Promise.all(["context", "tui"].map((folder) => rm(path.join(root, folder), { recursive: true, force: true })))
}

// A port this machine does not use now, for the container's server on 127.0.0.1.
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const chosen = server.address().port
      server.close(() => resolve(chosen))
    })
  })
}

// A child with the terminal's output, failing on a non-zero exit or after `limit` ms.
function run(command, args, limit) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "inherit", "inherit"], timeout: limit })
    state.child = child
    child.once("error", reject)
    child.once("close", (code, signal) => {
      state.child = undefined
      if (code === 0) return resolve()
      reject(new Error(`${command} ${args[0]} exited ${code ?? signal}`))
    })
  })
}

async function serving() {
  const deadline = Date.now() + 90000
  while (Date.now() < deadline) {
    // Docker's port proxy takes the connection before the server listens and may leave it hanging:
    // each try gives up after 2 s, or one early try outlasts the whole wait.
    const reply = await fetch(`${url}/session`, { signal: AbortSignal.timeout(2000) }).catch(() => undefined)
    if (reply?.ok) return
    await setTimeout(500)
  }
  throw new Error(`The container's server did not answer at ${url}`)
}

// Main's chat on the server: one stored message and no turn, so nothing asks the fake provider.
async function mainSession() {
  const post = (route, body) => fetch(`${url}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((reply) => {
    if (!reply.ok) throw new Error(`POST ${route} answered ${reply.status}`)
    return reply.json()
  })
  const session = await post("/session", { title: "Main remote chat" })
  await post(`/session/${session.id}/message`, { noReply: true, agent: "nurel", parts: [{ type: "text", text: "REMOTE-MAIN-MARKER: main chat on the Linux server" }] })
  return session.id
}

// This machine's side: a private HOME and XDG folders, NurelCode's TUI config with the fixture's
// dialog probe, and no project folder or server config. The plugin package beside the runtime is
// seeded for the config folder and for the folder the TUI starts in.
async function prepareMachine(directory) {
  // The folder the TUI starts in is seeded like the config folder: the first TUI's themes make it a
  // runtime project folder, and the second would install the plugin package there from the network,
  // inside the UI process (minutes of one busy core on a slow machine, with no key read meanwhile).
  const seeded = ["config/opencode", RUNTIME.projectFolder]
  for (const folder of ["home", ...seeded, "data/opencode", "cache", "state"])
    await mkdir(path.join(directory, folder), { recursive: true })
  const modules = (await findPluginModules(opencode, undefined, RUNTIME.version)).directory
  const dependencies = { [RUNTIME.pluginPackage]: RUNTIME.version }
  for (const folder of seeded) {
    await symlink(modules, path.join(directory, folder, "node_modules"), "dir")
    await writeFile(path.join(directory, folder, "package.json"), JSON.stringify({ dependencies }))
    await writeFile(path.join(directory, folder, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies } } }))
  }
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  registry.providers.lan.baseURL = "http://fixture.invalid/v1"
  Object.assign(registry.providers.lan.models.glm, { id: "fixture-tui", context: 524288, contextMode: "manual" })
  for (const item of Object.values(registry.specialists)) item.enabled = false
  const filename = path.join(directory, "registry.json")
  await writeFile(filename, JSON.stringify(registry))
  const tui = await prepareTui(registry, {}, true, filename)
  const ui = JSON.parse(await readFile(tui.tuiConfig, "utf8"))
  ui.plugin.push([new URL("./fixtures/agent-manager-ui/probe.js", import.meta.url).href, { trace: path.join(directory, "dialogs.jsonl") }])
  await writeFile(path.join(directory, "tui.json"), JSON.stringify(ui))
  await tui.cleanup()
  const env = runtimeEnv({
    ...privateEnvironment(Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OPENCODE_|NUREL_|NURELCODE_)/.test(key)))), ...tui.env,
    HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
    XDG_DATA_HOME: path.join(directory, "data"), XDG_CACHE_HOME: path.join(directory, "cache"),
    XDG_STATE_HOME: path.join(directory, "state"), TERM: "xterm-256color",
  }, { cwd: directory, tuiConfig: path.join(directory, "tui.json") })
  // The driver consumes and removes this private handoff.
  await writeFile(path.join(directory, "environment.json"), JSON.stringify(env), { mode: 0o600 })
}
