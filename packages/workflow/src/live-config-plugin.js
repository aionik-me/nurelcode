import { existsSync } from "node:fs"
import { realpath, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { LIVE_VARIABLE, chatModel, existingStore, instanceWorking, liveFiles, mayRunOn, requestReload, writeRunning } from "./live-config.js"
import { loadRegistry, projectReader } from "./registry.js"
import { hooks, loadedConfig, reloadInstance } from "./engine/index.js"
import { keysVersion } from "./keys.js"
import { startupTimed } from "./startup.js"

// Agent changes take effect while NurelCode runs, without starting it again.
// - Each turn of main (nurel) or of a chat agent is given its model here, once, as it is admitted;
//   nothing here changes the registry. The agent's model is its model as saved now when this
//   configuration has it (options.switchable: in a coding team, a coordinator lane), else the model
//   this configuration runs it on (options.defaults) (chatModel).
//   - In a launch of NurelCode's terminal UI (options.launch.terminal) every turn runs on it: every
//     model choice there goes through NurelCode (/models and the runtime's model cycle keys open
//     main's model picker, src/tui-app.jsx), so a model the runtime's prompt remembers is no choice.
//   - Elsewhere (a headless run's --model, serve and its API clients, a tool that prompts) the model
//     a turn asks for is its sender's: it runs for that turn while the agent may run on it now
//     (mayRunOn: main's, an offered model, an enabled agent's or council member's, within this
//     configuration's lanes), else the turn runs on the agent's model (an old provider's, a removed
//     or unknown model, one unfit for it, a former main nothing names).
//   Main's model changes only by an explicit choice (the agent manager, /models, nurelcode model
//   select). The session records the model its turn ran on.
// - Everything else (agents added, enabled, disabled, removed or given another role, models this
//   configuration lacks) waits for a reload: once the terminal UI sees nothing run it asks for one
//   (src/live-config.js), and this root Instance builds the configuration from the registry as saved,
//   as the launcher would, makes it the runtime's configuration and disposes itself. The runtime
//   starts the Instance again on its next request, with every plugin on the new configuration; the
//   terminal UI stays, on the same session.
export default startupTimed("live-config-plugin", liveConfigPlugin)

async function liveConfigPlugin(input, options) {
  const directory = await realpath(input.directory).catch(() => input.directory)
  // Task and review Instances run frozen agents of their own.
  if (directory !== await realpath(options.workspace).catch(() => options.workspace)) return {}
  // This project's view: another project's choices never move a turn here.
  const read = projectReader(options.registry, options.workspace)
  const folder = process.env[LIVE_VARIABLE]
  const reloading = folder ? watchReloads(input, options, folder) : undefined
  return hooks({
    directory,
    onDispose: () => reloading?.stop(),
    admit: async (turn, message) => {
      if (message.role !== "user" || !turn.model || !Object.hasOwn(options.defaults ?? {}, turn.agent)) return
      const registry = await read().catch(() => undefined)
      const model = chatModel(registry, turn.agent, options)
      if (turn.model.ref === model) return
      // A council member forked from main runs as main's agent on its own frozen model.
      if (await councilSession(options.workspace, turn.sessionID).catch(() => true)) return
      if (!options.launch?.terminal && mayRunOn(registry, turn.model.ref, options)) return
      // A headless comparison can otherwise attribute a fallback reply to the requested model.
      // Keep stdout reserved for the runtime's transcript, including JSON event streams.
      if (options.launch?.headless)
        process.stderr.write(`NurelCode could not select ${JSON.stringify(turn.model.ref)} for this turn. Running on ${JSON.stringify(model)}. Check the models available to this agent before comparing runs.\n`)
      message.setModel(model)
    },
  })
}

// Says what this Instance runs, then answers reload requests: one waits while a turn of this
// Instance or a merge runs, and the request stays until it can be served. A key saved or removed in
// any process (src/keys.js keysVersion) is one too. A wait that a damaged task record makes is said,
// once each time its reason changes, so the views show why and how it ends; once a turn holds the
// reload instead, it is unsaid, and the views say when that turn ends.
function watchReloads(input, options, folder) {
  const state = { checking: false, stopped: false, waiting: undefined, keys: keysVersion(), rekeyed: false }
  const say = (problem) => writeRunning(folder, { roster: options.roster, switchable: options.switchable ?? [], ...(problem ? { problem } : {}) })
  void say().catch(() => {})
  const serve = async () => {
    // A stat, not a read: twice a second, a missing request no longer costs a rejected read and its error.
    const keys = keysVersion()
    if (!existsSync(liveFiles(folder).reload) && keys === state.keys) return
    const working = await instanceWorking(input, options.workspace)
    // Disposal can overtake an awaited phase of this check.
    if (state.stopped) return
    if (typeof working === "string") return working === state.waiting ? undefined : say(working).then(() => { state.waiting = working })
    if (working && state.waiting) return say().then(() => { state.waiting = undefined })
    if (working) return
    Object.assign(state, { waiting: undefined, keys })
    await rm(liveFiles(folder).reload, { force: true })
    if (state.stopped) return
    const next = await rebuild(options).catch((error) => ({ problem: error.message }))
    if (state.stopped) return
    if (next.problem) return say(next.problem)
    // The configuration names each key's variable, which the runtime reads as its Instance starts: a
    // key saved since (the TUI's set key, nurelcode key set) needs the Instance started again too.
    const previous = JSON.parse(loadedConfig() ?? "null")
    if (steady(next.config) === steady(previous) && !next.rekeyed.length && !state.rekeyed) return say()
    // The rebuild can take seconds: a turn submitted meanwhile would be ended by the disposal, so the
    // check is made again last, in the disposal queue.
    if (await reloadInstance(input.client, input.directory, next.config, { idle: async () => !state.stopped && !await instanceWorking(input, options.workspace) })) {
      state.stopped = true
      // One bounded diagnostic per host. Never write configuration values or key names.
      const sections = ["model", "agent", "provider", "permission", "plugin"].filter((name) => steady(previous?.[name]) !== steady(next.config[name]))
      if (next.rekeyed.length || state.rekeyed) sections.push("credentials")
      await writeFile(path.join(folder, "last-reload.json"), JSON.stringify({ at: Date.now(), sections }), { mode: 0o600 }).catch(() => {})
      return
    }
    // This Instance runs on, on the configuration it had: the reload waits to be served again, and a
    // key loaded into this process for it (which the next rebuild no longer finds new) still needs it.
    state.rekeyed ||= next.rekeyed.length > 0
    await requestReload(folder)
  }
  const check = () => {
    if (state.checking || state.stopped) return
    state.checking = true
    void serve().catch(() => {}).finally(() => { state.checking = false })
  }
  const timer = setInterval(check, 500)
  timer.unref?.()
  return { stop: () => { state.stopped = true; clearInterval(timer) } }
}

// A configuration as a reload weighs it: without the gateway states (ready, busy, loading...) that
// the registry's models carry and plugins' snapshots copy, nor a role's images word that follows them. A gateway's model goes busy and ready
// again many times a minute, model sync saves each, and an Instance started again for that alone
// drops the terminal UI to its loading screen for a redraw; what reads a state reads the registry
// (a gateway record is the object with streams beside its state).
function steady(config) {
  return JSON.stringify(config, function (key, value) {
    return ["state", "images"].includes(key) && Number.isSafeInteger(this?.streams) ? undefined : value
  })
}

// The configuration the launcher would build from the registry as saved now, with this launch's own
// choices (options.launch), the context limits read from the servers last time and the plugins ready now.
async function rebuild(options) {
  const { loadKeys, registryKeyNames } = await import("./keys.js")
  const { selectAgent, selectModel } = await import("./agents.js")
  const { cachedContexts } = await import("./context.js")
  const { buildConfig } = await import("./config.js")
  const { applyReaFeature } = await import("./rea-config.js")
  const { readyPlugins } = await import("./plugins/catalog.js")
  const { useConnectCache } = await import("./nurel-connect.js")
  const { loadTuning } = await import("./tuning.js")
  const saved = await loadRegistry(options.registry, options.workspace)
  // A key saved with nurelcode key set or the TUI's set key since launch is in the key store, not in
  // this environment; one the environment had from the store follows the key saved now.
  const rekeyed = await loadKeys(registryKeyNames(saved))
  const chosen = options.launch?.agent ? selectAgent(saved, options.launch.agent) : saved
  const registry = options.launch?.fallback && chosen.main === options.launch.fallback.saved ? selectModel(chosen, options.launch.fallback.used) : chosen
  const discovered = await cachedContexts(path.join(path.dirname(options.registry), "context-cache.json"), registry)
  // A plugin added or removed since (nurelcode plugin, /plugins) gives or takes its tools and guidance;
  // one backed by a gateway's role follows its connect document as the launcher read it last, never
  // waiting for the gateway.
  await useConnectCache(path.join(path.dirname(options.registry), "connect-cache.json"))
  // An overlay nurelcode tune adopted since applies now, while nothing runs, like a plugin added since.
  const tuning = await loadTuning(options.registry, registry).catch(() => ({ overlays: {} }))
  const built = buildConfig(registry, options.registry, options.workspace, process.env, discovered, options.launch, await readyPlugins({ registry: options.registry, workspace: options.workspace, cached: true }),
    tuning.overlays)
  const config = await applyReaFeature(built, registry, options.workspace).catch(() => built)
  // Plugins the running configuration loads besides NurelCode's own stay, first as they were: NurelCode's
  // are the entries under this file's folder, its URL without query or fragment up to the last slash
  // (a URL reference to the folder would read, to test/run.js --affected, as a dependency on all of src).
  const self = Object.assign(new URL(import.meta.url), { search: "", hash: "" }).href
  const own = self.slice(0, self.lastIndexOf("/") + 1)
  const others = (JSON.parse(loadedConfig() ?? "{}").plugin ?? []).filter((entry) => !String(Array.isArray(entry) ? entry[0] : entry).startsWith(own))
  return { config: { ...config, plugin: [...others, ...config.plugin] }, rekeyed }
}

async function councilSession(workspace, sessionID) {
  const store = await existingStore(workspace)
  return store ? store.isCouncil(sessionID) : false
}
