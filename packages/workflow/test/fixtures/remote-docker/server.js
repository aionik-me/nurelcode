import { execFileSync, spawn } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../../../src/config.js"
import { seedRuntimePlugins } from "../../../src/runtime-sandbox.js"
import { prepareTui } from "../../../src/tui-config.js"
import { privateEnvironment } from "../../../src/privacy.js"
import { runtimeEnv } from "../../../src/engine/index.js"

// Runs in the container of test/remote-docker.js: a project folder that is a git repository, the
// runtime config NurelCode generates (built as test/fixtures/tui-stress/setup.js builds it, its
// fake provider recording any model request in trace.jsonl), then `opencode serve` on every
// interface of the container, in the foreground.
const directory = "/srv/remote"
const project = path.join(directory, "project")
for (const folder of ["home", "config", "data/opencode", "cache", "state", "project"])
  await mkdir(path.join(directory, folder), { recursive: true })
await seedRuntimePlugins(directory)
await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }), { mode: 0o600 })
const registry = JSON.parse(await readFile(new URL("../../../registry.example.json", import.meta.url), "utf8"))
registry.providers.lan.baseURL = "http://fixture.invalid/v1"
registry.compaction.prune = false
Object.assign(registry.providers.lan.models.glm, { id: "fixture-tui", context: 524288, contextMode: "manual" })
for (const item of Object.values(registry.specialists)) item.enabled = false
const filename = path.join(directory, "registry.json")
await writeFile(filename, JSON.stringify(registry))
const config = buildConfig(registry, filename, project)
config.plugin.unshift([new URL("../tui-stress/provider.js", import.meta.url).href, { trace: path.join(directory, "trace.jsonl"), file: path.join(project, "notes.txt") }])

await writeFile(path.join(project, "notes.txt"), "first line\nsecond line\n")
await writeFile(path.join(project, "readme.txt"), "Remote project readme.\n")
const git = (...args) => execFileSync("git", ["-c", "user.name=Remote Fixture", "-c", "user.email=fixture@remote.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: project, stdio: "inherit" })
git("init", "-q", "-b", "main")
// The runtime's seeded plugin folder is not part of the project.
await writeFile(path.join(project, ".git/info/exclude"), ".opencode/\n")
git("add", "notes.txt", "readme.txt")
git("commit", "-q", "-m", "Remote fixture project")

const tui = await prepareTui(registry, {}, true, filename)
await tui.cleanup()
const env = runtimeEnv({
  ...privateEnvironment(Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OPENCODE_|NUREL_|NURELCODE_)/.test(key)))), ...tui.env,
  HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
  XDG_DATA_HOME: path.join(directory, "data"), XDG_CACHE_HOME: path.join(directory, "cache"),
  XDG_STATE_HOME: path.join(directory, "state"), NUREL_WORKSPACE: project, TERM: "xterm-256color",
}, { cwd: project, config, projectConfig: false })
const server = spawn("/nurelcode/.nurel/runtime/node_modules/.bin/opencode", ["serve", "--hostname", "0.0.0.0", "--port", process.env.REMOTE_PORT], { cwd: project, env, stdio: "inherit" })
process.on("SIGTERM", () => server.kill("SIGTERM"))
server.once("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)))
