import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { teamRegistry } from "../team-registry.js"
import { buildConfig } from "../../../src/config.js"
import { seedRuntimePlugins } from "../runtime-process.js"
import { prepareTui } from "../../../src/tui-config.js"
import { LIVE_VARIABLE } from "../../../src/live-config.js"
import { privateEnvironment } from "../../../src/privacy.js"
import { runtimeEnv, useRuntime } from "../../../src/engine/index.js"
import { findPluginModules } from "../../../src/runtime-verify.js"
import { readyPlugins } from "../../../src/plugins/catalog.js"
import { prepareRuntimeFolders } from "../../../src/runtime-folders.js"

// The runtime under test and its version: its config folders hold the plugin API of that version,
// found beside its binary as an install of that version holds it, else where that runtime puts it.
const [directory, runtime, version] = process.argv.slice(2)
const project = path.join(directory, "project")
for (const folder of ["home", "config", "data/opencode", "cache", "state", "tmp", "live", "project/.opencode"])
  await mkdir(path.join(directory, folder), { recursive: true })
const plugins = version ? await findPluginModules(runtime, undefined, version) : undefined
await seedRuntimePlugins(directory, plugins && [plugins.directory], plugins?.version)
// As the launcher does once it has read the version: the runtime's plugins are told it, and its
// environment follows that version's profile.
if (version) useRuntime(version)
await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }), { mode: 0o600 })
const goals = process.argv[5] === "goals"
const registry = goals ? teamRegistry() : JSON.parse(await readFile(new URL("../../../registry.example.json", import.meta.url), "utf8"))
registry.providers.lan.baseURL = "http://fixture.invalid/v1"
registry.compaction.prune = false
Object.assign(registry.providers.lan.models.glm, { id: "fixture-tui", context: 524288, contextMode: "manual" })
if (!goals) for (const item of Object.values(registry.specialists)) item.enabled = false
const filename = path.join(directory, "registry.json")
await writeFile(filename, JSON.stringify(registry))
// The plugins ready as the launcher would find them in this fixture's private home: a browser found
// on this machine, never a Blender of the user's, and the model-backed ones as this registry has them.
const config = buildConfig(registry, filename, project, process.env, new Set(), { terminal: true }, await readyPlugins({ env: { HOME: path.join(directory, "home"), XDG_DATA_HOME: path.join(directory, "data") }, registry: filename }))
await writeFile(path.join(project, "live-window.txt"), "Fixture evidence.\n".repeat(50))
config.plugin.unshift([new URL("./provider.js", import.meta.url).href, { trace: path.join(directory, "trace.jsonl"), file: path.join(project, "live-window.txt"),
  context: registry.providers.lan.models.glm.context }])
const tui = await prepareTui(registry, {}, true, filename)
// Keep TUI config in this fixture's folder so evidence cleanup owns everything.
const ui = JSON.parse(await readFile(tui.tuiConfig, "utf8"))
ui.plugin.push([new URL("./input.js", import.meta.url).href, { trace: path.join(directory, "keys.jsonl") }])
await writeFile(path.join(directory, "tui.json"), JSON.stringify(ui))
await tui.cleanup()
// As a launch does: the runtime keeps its state and reads its settings in NurelCode's own folders,
// readied with this runtime's plugin API (src/runtime-folders.js).
const folders = { HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_STATE_HOME: path.join(directory, "state") }
await prepareRuntimeFolders(folders, plugins?.directory)
const env = runtimeEnv({
  // A maintainer may run this from inside nurelcode. Inherited overrides must
  // never select a live config, plugin roster or workspace in an isolated test.
  ...privateEnvironment(Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OPENCODE_|NUREL_|NURELCODE_)/.test(key)))), ...tui.env,
  HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
  XDG_DATA_HOME: path.join(directory, "data"), XDG_CACHE_HOME: path.join(directory, "cache"),
  XDG_STATE_HOME: path.join(directory, "state"), TMPDIR: path.join(directory, "tmp"), NUREL_WORKSPACE: project, TERM: "xterm-256color",
  // As the launcher makes it: agent changes take effect while this runtime runs (src/live-config.js).
  [LIVE_VARIABLE]: path.join(directory, "live"),
  // No check looks for a NurelCode release on the network (the UI's daily look, src/update.js).
  NURELCODE_UPDATE_CHECK: "off",
  // The checks read full glyphs whatever font the terminal running them has (src/font-tier.js).
  NURELCODE_GLYPHS: "full",
}, { cwd: project, config, tuiConfig: path.join(directory, "tui.json"), projectConfig: false, ownFolders: true })
// The Python parent consumes and immediately removes this private handoff.
await writeFile(path.join(directory, "environment.json"), JSON.stringify(env), { mode: 0o600 })
