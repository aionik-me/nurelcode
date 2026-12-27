import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../../../src/config.js"
import { readyPlugins } from "../../../src/plugins/catalog.js"
import { prepareTui } from "../../../src/tui-config.js"
import { runtimeEnv } from "../../../src/engine/index.js"

// Extends the private PTY setup for --permissions: a coding team (a fixture coder), so main has
// workflow_git_init, and the stand-in model of permission-provider.js. No endpoint or live registry is read.
const directory = process.argv[2]
const project = path.join(directory, "project")
const filename = path.join(directory, "registry.json")
const registry = JSON.parse(await readFile(filename, "utf8"))
const env = JSON.parse(await readFile(path.join(directory, "environment.json"), "utf8"))
const provider = registry.providers.lan
provider.parallelSlots = 3
provider.models.glm.slot = 0
provider.models.coder = { ...provider.models.glm, id: "fixture-coder", slot: 2 }
registry.specialists["fixture-coder"] = { enabled: true, kind: "agent", role: "coder", model: "lan/coder", profile: "Isolated fixture coder" }
await writeFile(filename, JSON.stringify(registry))
const config = buildConfig(registry, filename, project, env, new Set(), { terminal: true }, await readyPlugins({ env: { HOME: path.join(directory, "home"), XDG_DATA_HOME: path.join(directory, "data") }, registry: filename }))
config.plugin.unshift([new URL("./permission-provider.js", import.meta.url).href, { trace: path.join(directory, "trace.jsonl"), go: path.join(directory, "go") }])
const tui = await prepareTui(registry, {}, true, filename)
const ui = JSON.parse(await readFile(tui.tuiConfig, "utf8"))
ui.plugin.push([new URL("../tui-stress/input.js", import.meta.url).href, { trace: path.join(directory, "keys.jsonl") }])
await writeFile(path.join(directory, "tui.json"), JSON.stringify(ui))
await tui.cleanup()
await writeFile(path.join(directory, "environment.json"), JSON.stringify(runtimeEnv({ ...env, ...tui.env }, { cwd: project, config, tuiConfig: path.join(directory, "tui.json") })), { mode: 0o600 })
