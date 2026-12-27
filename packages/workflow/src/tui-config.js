import { mkdir, mkdtemp, readFile, rename, writeFile, rm } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { attachedState } from "./runtime-folders.js"
import { ctrlLeader } from "./ui/key-bindings.js"
import { workflowRoster } from "./status.js"
import { runtimeOwnershipEnv } from "./team-exit.js"
import { RUNTIME_FILES, SETTING_VARIABLES, runtimeFolders, runtimeSettings } from "./engine/index.js"

// NurelCode's terminal UI plugin, as a TUI config names it, and the file a TUI config is written to.
const PLUGIN = new URL("./tui.jsx", import.meta.url).href
const TUI_FILE = "tui.json"

// The runtime's own TUI plugins whose content NurelCode's plugin draws instead, in the slots it
// takes over (home footer and tips, the sidebar's context, tool connections and footer).
export const REPLACED_TUI_PLUGINS = {
  "internal:home-footer": false, "internal:home-tips": false,
  "internal:sidebar-context": false, "internal:sidebar-mcp": false, "internal:sidebar-footer": false,
}

// The runtime's own leader keys NurelCode also takes with Ctrl held for their second key
// (ctrlLeader): Ctrl+X, then Ctrl+B shows or hides the sidebar as Ctrl+X, then B does.
const LEADER_KEYBINDS = { sidebar_toggle: "<leader>b" }

// warnings: the launch's notes (src/launch-choice.js launchNotes), which the plugin says in a toast
// and lists in Launch notes. connection: the record of the launch's background checks
// (src/connect-status.js), when they run.
// relaunch: the file whose creation asks the launch to start again once the runtime exits, on the
// session it names (src/cli.js): after the UI adds a launch's main model (src/ui/endpoint-dialog.jsx),
// or to run the agents saved since launch (src/tui.jsx). look: the theme the UI starts in
// (src/launch-screen.js currentLook, which the loading screen shows; startLook). allowAll: main runs
// without permission prompts this launch (src/allow-all.js), which the plugin marks while it is on.
// The plugin gets this Node.js too, which runs the UI's own nurelcode commands (/update). folder:
// where its configuration is written.
// runtimeOwnership: who owns the runtime the UI runs against (src/team-exit.js runtimeOwnershipEnv).
export async function prepareTui(registry, env = process.env, enabled = true, filename, warnings = [], { connection, relaunch, look, allowAll = false, folder = tmpdir(), runtimeOwnership, move } = {}) {
  if (!enabled) return { env: {}, cleanup: async () => {} }
  const roster = workflowRoster(registry)
  // Ownership describes this launch, never metadata inherited from a runtime's terminal dock. The UI
  // trusts an attached fast exit only while its direct parent is this launcher (src/team-exit.js).
  const variables = { ...runtimeOwnershipEnv(runtimeOwnership),
    NUREL_WORKFLOW_ROSTER: JSON.stringify(roster), ...(filename ? { NUREL_WORKFLOW_REGISTRY: path.resolve(filename) } : {}), ...(warnings.length ? { NUREL_WORKFLOW_WARNINGS: JSON.stringify(warnings) } : {}),
    ...(connection ? { NUREL_WORKFLOW_CONNECTION: connection } : {}), ...(relaunch ? { NUREL_WORKFLOW_RELAUNCH: relaunch } : {}),
    ...(allowAll ? { NUREL_WORKFLOW_ALLOW_ALL: "1" } : {}) }
  const settings = runtimeSettings(env)
  // Respect an explicit TUI override instead of silently dropping its settings.
  if (settings.tuiConfig) return {
    env: variables, cleanup: async () => {},
    warning: `Custom ${SETTING_VARIABLES.tuiConfig} preserved. Add ${PLUGIN} to its plugin list for workflow status.`,
  }
  const directory = await mkdtemp(path.join(folder, `nurel-tui-${process.pid}-`))
  const tuiFilename = path.join(directory, TUI_FILE)
  const started = await startLook(look, env)
  await writeFile(tuiFilename, JSON.stringify({
    theme: started.theme,
    keybinds: await leaderKeybinds(env),
    plugin_enabled: REPLACED_TUI_PLUGINS,
    plugin: [[PLUGIN, { roster, registry: filename && path.resolve(filename), effort: registry.effort ?? {}, looks: registry.appearance ?? {}, appearance: true, warnings, node: process.execPath, ...(move ? { move } : {}),
      terminalTitle: settings.terminalTitle !== false, ...(connection ? { connection } : {}), ...(relaunch ? { relaunch } : {}), ...(allowAll ? { allowAll: true } : {}),
      ...(started.look ? { look: started.look } : {}) }]],
  }), { mode: 0o600 })
  // The runtime reads tuiConfig through runtimeEnv, which also hands the title to the managed plugin.
  return { env: variables, tuiConfig: tuiFilename, cleanup: () => rm(directory, { recursive: true, force: true }) }
}

// LEADER_KEYBINDS with their Ctrl alternatives, as the runtime reads several keys: comma-separated.
// The runtime reads this config after the user's own TUI config, so a key the user set there is left
// out and stays theirs; one that file cannot be read for is treated as set.
async function leaderKeybinds(env) {
  const folder = runtimeFolders(env)?.config.own
  const theirs = folder ? (await Promise.all(RUNTIME_FILES.tuiConfig.map((name) => readFile(path.join(folder, name), "utf8").catch(() => "")))).join("\n") : ""
  return Object.fromEntries(Object.entries(LEADER_KEYBINDS).filter(([name]) => !theirs.includes(`"${name}"`)).map(([name, key]) => [name, ctrlLeader(key).join(",")]))
}

/**
 * A host's terminal UI (src/host.js attachHost) in the look of its own attach: the host's TUI config
 * (`file`, prepareTui's) copied beside it with this UI's startLook, and `plugin`'s options for the
 * plugin (open: the session it opens, host: how busy the host is). carried: the look settings the
 * attach brings (src/runtime-folders.js lookSettings), which this UI starts in on a state folder
 * of its own (attachedState) while this machine's stay as they were. folder: where this UI's own
 * folder goes (beside the host's TUI config by default). { tuiConfig, opens, stateHome, cleanup }:
 * opens says whether the plugin is handed `plugin`, stateHome is the UI's XDG_STATE_HOME when it
 * has a state folder of its own, and cleanup settles that folder before it is removed, resolving to
 * the look settings the UI left (the attach's next UI starts in them). Without a file of the host's
 * (a custom TUI config) the UI starts on its own config, as the host's would, in the carried settings all the same.
 */
export async function attachTui(file, look, env = process.env, { plugin = {}, carried = {}, workspace, release, folder = file ? path.dirname(path.dirname(file)) : tmpdir() } = {}) {
  const config = file ? JSON.parse(await readFile(file, "utf8")) : undefined
  const managed = release ? pathToFileURL(path.join(release.root, "packages/workflow/src/tui.jsx")).href : PLUGIN
  const opens = config?.plugin.some((entry) => entry[0] === managed) ?? false
  if (release && (!opens || config.plugin.length !== 1)) throw new Error("No matching managed terminal UI configuration")
  const started = config && await startLook(look, env)
  const directory = await mkdtemp(path.join(folder, `nurel-tui-${process.pid}-`))
  const state = await attachedState(env, carried, directory, workspace).catch(async (error) => {
    if (!workspace) return
    await rm(directory, { recursive: true, force: true })
    throw error
  })
  const cleanup = async () => {
    const left = await state?.settle().catch(() => undefined)
    await rm(directory, { recursive: true, force: true })
    return left ?? carried
  }
  if (!config) return { tuiConfig: undefined, opens: false, stateHome: state?.home, cleanup }
  const tuiFilename = path.join(directory, TUI_FILE)
  try {
    const url = release ? await import("./update.js").then((module) => module.hostReleasePlugin(release.build, directory)) : PLUGIN
    await writeFile(tuiFilename, JSON.stringify({ ...config, theme: started.theme,
      plugin: config.plugin.map((entry) => entry[0] === managed ? [url, { ...entry[1], ...plugin, look: started.look }] : entry) }), { mode: 0o600 })
  } catch (error) {
    await cleanup()
    throw error
  }
  return { tuiConfig: tuiFilename, opens, stateHome: state?.home, cleanup }
}

/**
 * The one place a terminal UI's first look is decided: { theme, look }, the theme the runtime
 * starts in and the plugin's look option. The look's theme is installed where the runtime reads its
 * themes before the runtime starts (runtimeTheme), so the runtime draws its first frame in it and
 * the plugin's later choice of the same theme changes nothing on screen. The look names the theme by
 * its NurelCode name and the runtime's; its design goes as the font draws it, without its fitter: a
 * function would arrive as {}, which the plugin would take for a fitter and fail on before its full
 * UI starts. note: what the UI says once about the theme. A look the runtime cannot show is not
 * handed on: the runtime starts in matrix and the plugin picks the theme once its themes load.
 */
async function startLook(look, env) {
  const theme = look && await runtimeTheme(look.theme, env).catch(() => undefined)
  if (!theme) return { theme: "matrix" }
  return { theme, look: { name: look.theme.name, theme, design: { ...look.design, glyphs: { ...look.design.glyphs, fit: undefined } },
    ...(look.theme.cast ? { cast: look.theme.cast } : {}), ...(look.note ? { note: look.note } : {}) } }
}

// The runtime's name for `theme` (src/theme.js), installed first in the themes folder of the
// runtime's own config folder as the runtime's own install (the plugin's rt.themes.install) puts it
// there: NurelCode's theme file, or the theme document of a theme of yours. One of the runtime's own
// needs none. Refresh an older installed document before the runtime's first frame, just as the
// plugin does later. Atomic replacement keeps concurrent readers from seeing a partial document.
async function runtimeTheme(theme, env) {
  if (!theme.path && !theme.document) return theme.runtime
  const file = path.join(runtimeFolders({ HOME: homedir(), ...env }).config.own, RUNTIME_FILES.themes, `${theme.runtime}.json`)
  const document = theme.document ? `${JSON.stringify(theme.document, null, 2)}\n` : await readFile(theme.path, "utf8")
  if (await readFile(file, "utf8").catch((error) => { if (error.code !== "ENOENT") throw error }) === document) return theme.runtime
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = await mkdtemp(path.join(path.dirname(file), ".nurel-theme-"))
  try {
    await writeFile(path.join(temporary, "document"), document, { mode: 0o600 })
    await rename(path.join(temporary, "document"), file)
  } finally { await rm(temporary, { recursive: true, force: true }) }
  return theme.runtime
}
