import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../../../src/config.js"
import { runtimeEnv } from "../../../src/engine/index.js"
import { readyPlugins } from "../../../src/plugins/catalog.js"
import { prepareTui } from "../../../src/tui-config.js"

// Extend the private stress setup with a second offered chat model. Every provider reply is
// injected by its existing fixture; neither discovery nor a request reaches a real model server.
const directory = process.argv[2]
const filename = path.join(directory, "registry.json")
const project = path.join(directory, "project")
const registry = JSON.parse(await readFile(filename, "utf8"))
registry.providers.lan.models.alternate = { ...registry.providers.lan.models.glm, id: "fixture-alternate", name: "UI alternate model", offered: true }
// The code reviewer stays on main's first model, as a team's coders stay on a gateway's @main when main
// moves: that model stays in the runtime's configuration after main leaves it.
Object.assign(registry.specialists["code-review"], { enabled: true, model: "lan/glm" })
await writeFile(filename, JSON.stringify(registry))
const env = JSON.parse(await readFile(path.join(directory, "environment.json"), "utf8"))
const config = buildConfig(registry, filename, project, env, new Set(), { terminal: true }, await readyPlugins({ env: { HOME: path.join(directory, "home"), XDG_DATA_HOME: path.join(directory, "data") }, registry: filename }))
config.plugin.unshift([new URL("../tui-stress/provider.js", import.meta.url).href, {
  trace: path.join(directory, "trace.jsonl"), file: path.join(project, "live-window.txt"), context: registry.providers.lan.models.glm.context,
}])
const tui = await prepareTui(registry, {}, true, filename)
const ui = JSON.parse(await readFile(tui.tuiConfig, "utf8"))
ui.plugin.push([new URL("../tui-stress/input.js", import.meta.url).href, { trace: path.join(directory, "keys.jsonl") }])
await writeFile(path.join(directory, "tui.json"), JSON.stringify(ui))
await tui.cleanup()
await writeFile(path.join(directory, "environment.json"), JSON.stringify(runtimeEnv({ ...env, ...tui.env }, { cwd: project, config, tuiConfig: path.join(directory, "tui.json") })), { mode: 0o600 })
