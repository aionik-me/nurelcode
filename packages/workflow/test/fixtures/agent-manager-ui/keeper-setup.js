import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../../../src/config.js"
import { runtimeEnv, useRuntime } from "../../../src/engine/index.js"
import { decideProposal, proposeGoalChange } from "../../../src/goal.js"
import { LIVE_VARIABLE } from "../../../src/live-config.js"
import { privateEnvironment } from "../../../src/privacy.js"
import { prepareRuntimeFolders } from "../../../src/runtime-folders.js"
import { findPluginModules } from "../../../src/runtime-verify.js"
import { runGit } from "../../../src/team-worktree.js"
import { prepareTui } from "../../../src/tui-config.js"
import { seedRuntimePlugins } from "../runtime-process.js"

// A private goal and real coder. The loopback provider scripts inference alone;
// the task's admission, stop, root keeper, presence and rendering stay real.
const [root, runtime, version, port] = process.argv.slice(2)
const project = path.join(root, "project")
const filename = path.join(root, "registry.json")
for (const folder of ["home", "config", "data/opencode", "cache", "state", "tmp", "live", "project/.opencode"])
  await mkdir(path.join(root, folder), { recursive: true })
useRuntime(version)
const plugins = await findPluginModules(runtime, undefined, version)
await seedRuntimePlugins(root, [plugins.directory], plugins.version)
await writeFile(path.join(root, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }), { mode: 0o600 })
const registry = JSON.parse(await readFile(new URL("../../../registry.example.json", import.meta.url), "utf8"))
registry.compaction.prune = false
for (const item of Object.values(registry.specialists)) item.enabled = false
Object.assign(registry.providers.lan.models.glm, { context: 524288, contextMode: "manual" })
const env = {
  ...privateEnvironment(Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OPENCODE_|NUREL_|NURELCODE_)/.test(key)))),
  HOME: path.join(root, "home"), XDG_CONFIG_HOME: path.join(root, "config"), XDG_DATA_HOME: path.join(root, "data"),
  XDG_CACHE_HOME: path.join(root, "cache"), XDG_STATE_HOME: path.join(root, "state"), TMPDIR: path.join(root, "tmp"),
  NUREL_WORKSPACE: project, TERM: "xterm-256color", [LIVE_VARIABLE]: path.join(root, "live"),
  NURELCODE_UPDATE_CHECK: "off", NURELCODE_GLYPHS: "full", NURELCODE_BROWSER: "/nonexistent/nurel-no-browser",
}
await prepareRuntimeFolders(env, plugins.directory)
await writeFile(path.join(project, "live-window.txt"), "Owned keeper fixture evidence.\n")
registry.providers.lan.baseURL = `http://127.0.0.1:${port}/v1`
registry.providers.lan.parallelSlots = 3
Object.assign(registry.providers.lan.models.glm, { id: "keeper-main", slot: 0 })
registry.providers.lan.models.coder = { ...registry.providers.lan.models.glm, id: "keeper-coder", slot: 2 }
registry.specialists["fixture-coder"] = { enabled: true, kind: "agent", role: "coder", model: "lan/coder", profile: "Owned keeper fixture coder" }
registry.team = { ...registry.team, merge: "manual" }
await writeFile(filename, JSON.stringify(registry))
await writeFile(path.join(project, ".gitignore"), ".nurel/\n.opencode/\n")
await runGit(project, ["init", "-q", "-b", "main"])
await runGit(project, ["add", ".gitignore", "live-window.txt"])
await runGit(project, ["-c", "user.name=Keeper fixture", "-c", "user.email=fixture@invalid.example", "commit", "-qm", "fixture base"])
const proposal = await proposeGoalChange(project, { action: "goal", payload: { statement: "Finish the owned keeper requirement", criteria: ["C1 remains unmet until genuine work is verified"] }, reason: "Owned PTY fixture", by: "nurel" })
await decideProposal(project, proposal.id, { accept: true, by: "user" })
// No optional browser or model-backed plugin is needed by this scenario.
const config = buildConfig(registry, filename, project, env, new Set(), { terminal: true })
config.agent.title = { disable: true }
config.agent.summary = { disable: true }
const tui = await prepareTui(registry, {}, true, filename)
const ui = JSON.parse(await readFile(tui.tuiConfig, "utf8"))
ui.plugin.push([new URL("../tui-stress/input.js", import.meta.url).href, { trace: path.join(root, "keys.jsonl") }])
await writeFile(path.join(root, "tui.json"), JSON.stringify(ui))
await tui.cleanup()
await writeFile(path.join(root, "environment.json"), JSON.stringify(runtimeEnv({ ...env, ...tui.env }, { cwd: project, config, tuiConfig: path.join(root, "tui.json"), projectConfig: false, ownFolders: true })), { mode: 0o600 })
