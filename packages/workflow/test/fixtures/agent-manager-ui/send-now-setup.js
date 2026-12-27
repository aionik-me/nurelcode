import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../../../src/config.js"
import { readyPlugins } from "../../../src/plugins/catalog.js"
import { prepareTui } from "../../../src/tui-config.js"
import { runtimeEnv } from "../../../src/engine/index.js"

// Extends the private PTY setup for --send-now: main is the stand-in model of send-now-provider.js,
// whose first reply streams for half a minute unless stopped. No endpoint or live registry is read.
const directory = process.argv[2]
const project = path.join(directory, "project")
const filename = path.join(directory, "registry.json")
const registry = JSON.parse(await readFile(filename, "utf8"))
const env = JSON.parse(await readFile(path.join(directory, "environment.json"), "utf8"))
const config = buildConfig(registry, filename, project, env, new Set(), { terminal: true }, await readyPlugins({ env: { HOME: path.join(directory, "home"), XDG_DATA_HOME: path.join(directory, "data") }, registry: filename }))
config.plugin.unshift([new URL("../send-now-provider.js", import.meta.url).href, { trace: path.join(directory, "requests.jsonl"), ticks: 300, slow: "SLOW_" }])
const tui = await prepareTui(registry, {}, true, filename)
const ui = JSON.parse(await readFile(tui.tuiConfig, "utf8"))
// Rebind Send now so the terminal check verifies the effective key across status hint, help and action.
ui.plugin[0][1].keybinds = { ...(ui.plugin[0][1].keybinds ?? {}), "nurel.send_now": "<leader>s" }
await writeFile(path.join(directory, "tui.json"), JSON.stringify(ui))
await tui.cleanup()
await writeFile(path.join(directory, "trace.jsonl"), "", { flag: "a" })
await writeFile(path.join(directory, "environment.json"), JSON.stringify(runtimeEnv({ ...env, ...tui.env }, { cwd: project, config, tuiConfig: path.join(directory, "tui.json") })), { mode: 0o600 })
