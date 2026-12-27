import { constants, existsSync } from "node:fs"
import { copyFile, link, lstat, mkdir, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { nurelFolders } from "./folders.js"
import { createHash } from "node:crypto"
import { registryModels } from "./registry.js"
import { CAPABILITIES, DISPLAY_SETTINGS, LOOK_SETTINGS, LOOK_MARKERS, RUNTIME, RUNTIME_FILES, runtimeDatabase, runtimeFolders, runtimePackages } from "./engine/index.js"

// NurelCode's runtime folders (runtimeFolders in src/engine/index.js): what a launch readies in
// them before it starts the runtime, and what doctor reports of the shared ones they replace. A
// library, not a plugin.

/**
 * Readies NurelCode's runtime folders for the home `env` names. The first launch on them brings along
 * what is safe from the shared ones: the terminal UI's display settings (DISPLAY_SETTINGS and
 * NurelCode's own nurel.* settings) and the installed themes; never a remembered model, and never the
 * shared configuration. The config folder gets the plugin API the runtime installs into every config
 * folder it reads, linked from `modules` (a node_modules folder holding it at this runtime's version,
 * as setup's runtime does), so no launch waits on npm for it; without `modules` the runtime installs
 * it as before. Resolves to what this call brought along, { settings, themes } (counts, 0 once the
 * folders are NurelCode's).
 * @param {Record<string, string | undefined>} env
 * @param {string | undefined} modules
 */
export async function prepareRuntimeFolders(env, modules) {
  const folders = runtimeFolders(env)
  if (!folders) return { settings: 0, themes: 0 }
  const [settings, themes] = await Promise.all([bringSettings(folders.state), bringThemes(folders.config), ...modules ? [linkPluginAPI(folders.config.own, modules)] : []])
  return { settings, themes }
}

/**
 * The line an update says when it readied NurelCode's runtime folders (prepareRuntimeFolders) and
 * brought something along; undefined when it brought nothing.
 * @param {{ settings: number, themes: number }} brought
 */
export function describeBrought(brought) {
  if (!brought.settings && !brought.themes) return undefined
  const parts = [...brought.settings ? [`${brought.settings} UI setting${brought.settings === 1 ? "" : "s"}`] : [], ...brought.themes ? [`${brought.themes} theme${brought.themes === 1 ? "" : "s"}`] : []]
  return `The runtime keeps its state and settings in NurelCode's own folders now: ${parts.join(" and ")} came along, never a model pick`
}

// The variable that carries the person's look settings (LOOK_SETTINGS: the sidebar, tool details…)
// to a terminal UI they attach on another machine: nurelcode remote sets it to the Mac's
// (carriedLook), and host attach starts the UI in them (attachedState). As NURELCODE_THEME does
// for the theme, it goes through HOST's shell: names and plain values only, nothing to quote away.
export const LOOK_VARIABLE = "NURELCODE_LOOK"

/**
 * This machine's look settings as LOOK_VARIABLE carries them, "sidebar=hide,timestamps=show"; ""
 * when it saved none.
 * @param {Record<string, string | undefined>} env
 */
export async function carriedLook(env = process.env) {
  const folders = runtimeFolders(env)
  const saved = folders ? await readSettings(folders.state.own) : {}
  return Object.entries(saved).filter(([key, value]) => LOOK_SETTINGS.includes(key) && lookValue(value) !== undefined)
    .map(([key, value]) => `${key}=${value}`).join(",")
}

/** LOOK_VARIABLE's settings, { name: value }: only LOOK_SETTINGS, each a word or true or false. */
export function lookSettings(text = "") {
  return Object.fromEntries(text.split(",").flatMap((item) => {
    const [key, value, extra] = item.split("=")
    const parsed = extra === undefined ? lookValue(value) : undefined
    return LOOK_SETTINGS.includes(key) && parsed !== undefined ? [[key, parsed]] : []
  }))
}

const lookValue = (value) => value === true || value === "true" ? true : value === false || value === "false" ? false
  : typeof value === "string" && /^[\w-]{1,32}$/.test(value) ? value : undefined

/**
 * The runtime's state folder for a terminal UI attached on this machine (src/host.js attachHost)
 * in the look settings it brings (`carried`, lookSettings): this machine's own, seen through a
 * folder of the attach's in `folder`, where the settings file is a copy with those settings and
 * project prompts stay private and the other entries link to this machine's. This machine's settings stay its own: settle(), once
 * the UI has ended, writes back only the settings changed in it, and moves back what the runtime
 * saved anew there (a file it replaced rather than wrote through its link). A UI that never
 * settles (killed) leaves them as they were. { home, settle }: home is the UI's XDG_STATE_HOME,
 * undefined only for a non-project launch with no differences (the UI
 * then uses this machine's folder itself).
 * settle resolves to the look the UI left for `carried`'s settings, its value of each where it has
 * one: what the attach starts its next UI in, so a change the user made in this UI outlives a
 * /restart or a host started again under it.
 * @param {Record<string, string | undefined>} env
 * @param {Record<string, string | boolean>} carried
 * @param {string} folder
 * @param {string} [workspace]
 */
export async function attachedState(env, carried, folder, workspace) {
  const own = runtimeFolders(env)?.state.own
  if (!own && workspace) throw new Error("Cannot isolate project history without a runtime state folder")
  if (!own) return { home: undefined, settle: async () => carried }
  const saved = await readSettings(own)
  const changed = Object.entries({ ...carried,
    ...Object.fromEntries(Object.entries(LOOK_MARKERS).filter(([key, marker]) => Object.hasOwn(carried, key) && saved[marker] === true)
      .map(([, marker]) => [marker, false])),
  }).filter(([key, value]) => saved[key] !== value)
  if (!workspace && !changed.length) return { home: undefined, settle: async () => leftLook(carried, await readSettings(own)) }
  const home = path.join(folder, "state")
  const seen = runtimeFolders({ ...env, XDG_STATE_HOME: home }).state.shared
  await mkdir(seen, { recursive: true, mode: 0o700 })
  const start = { ...saved, ...Object.fromEntries(changed) }
  await writeFile(path.join(seen, RUNTIME_FILES.settings), JSON.stringify(start), { mode: 0o600 })
  // Up/Down and the stash are loaded at startup. Legacy entries have no
  // trustworthy project key, so never import them or swap a shared file.
  if (workspace) {
    const key = createHash("sha256").update(await realpath(workspace)).digest("hex")
    const project = path.join(nurelFolders(env).state, "project-prompts", key)
    // Keep the isolated session directory even if persistent state is unavailable.
    const persistent = await mkdir(project, { recursive: true, mode: 0o700 }).then(() => true, (error) => {
      if (["ENOTDIR", "EACCES", "EROFS"].includes(error.code)) return false
      throw error
    })
    if (!persistent) return { home, settle: async () => leftLook(carried, await readSettings(seen)) }
    if (!(await lstat(project)).isDirectory()) throw new Error("Invalid project history folder")
    for (const name of RUNTIME_FILES.prompts) {
      const file = path.join(project, name)
      await writeFile(file, "", { flag: "wx", mode: 0o600 }).catch((error) => {
        if (error.code !== "EEXIST") throw error
      })
      const info = await lstat(file)
      if (!info.isFile() || info.nlink !== 1) throw new Error("Invalid project history file")
      await symlink(file, path.join(seen, name))
    }
  }
  const names = (await readdir(own).catch(() => [])).filter((name) => name !== RUNTIME_FILES.settings && !RUNTIME_FILES.prompts.includes(name))
  await Promise.all(names.map((name) => symlink(path.join(own, name), path.join(seen, name))))
  return { home, settle: async () => leftLook(carried, await settleState(own, seen, start)) }
}

// The look a UI left (its settings, `now`) for the settings an attach carried.
const leftLook = (carried, now) => Object.fromEntries(Object.entries(carried).map(([key, value]) => [key, lookValue(now[key]) ?? value]))

// attachedState's settle: what the attached UI changed or saved anew, back in this machine's folder.
// Resolves to the UI's settings as it left them.
async function settleState(own, seen, start) {
  const now = await readSettings(seen)
  const edited = Object.entries(now).filter(([key, value]) => !isDeepStrictEqual(start[key], value))
  const removed = Object.keys(start).filter((key) => !Object.hasOwn(now, key))
  const made = (await readdir(seen, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.name !== RUNTIME_FILES.settings && !RUNTIME_FILES.prompts.includes(entry.name) && !entry.name.endsWith(".tmp") && !entry.isSymbolicLink())
  await mkdir(own, { recursive: true, mode: 0o700 })
  await Promise.all(made.map((entry) => rename(path.join(seen, entry.name), path.join(own, entry.name)).catch(() => {})))
  if (!edited.length && !removed.length) return now
  const current = await readSettings(own)
  removed.forEach((key) => delete current[key])
  const target = path.join(own, RUNTIME_FILES.settings)
  const temporary = `${target}.${process.pid}.tmp`
  await writeFile(temporary, JSON.stringify({ ...current, ...Object.fromEntries(edited) }), { mode: 0o600 })
  await rename(temporary, target)
  return now
}

// The runtime's stored settings in a state folder: {} when it has none, or none it can read.
async function readSettings(folder) {
  const saved = await readFile(path.join(folder, RUNTIME_FILES.settings), "utf8").then(JSON.parse).catch(() => undefined)
  return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {}
}

// Written once: the runtime's own kv.json, an empty one too, is never replaced. An empty one also
// spares the runtime's terminal UI an error on its first start, when it finds none.
async function bringSettings(state) {
  const target = path.join(state.own, RUNTIME_FILES.settings)
  if (existsSync(target)) return 0
  await mkdir(state.own, { recursive: true, mode: 0o700 })
  const shared = await readFile(path.join(state.shared, RUNTIME_FILES.settings), "utf8").then(JSON.parse).catch(() => undefined)
  const kept = shared && typeof shared === "object" && !Array.isArray(shared)
    ? Object.fromEntries(Object.entries(shared).filter(([key]) => DISPLAY_SETTINGS.includes(key) || key.startsWith("nurel."))) : {}
  const temporary = `${target}.${process.pid}.tmp`
  await writeFile(temporary, JSON.stringify(kept), { mode: 0o600 })
  // Linked into place, so a runtime that saved its own settings meanwhile keeps them.
  const placed = await link(temporary, target).then(() => true, () => false).finally(() => rm(temporary, { force: true }))
  return placed ? Object.keys(kept).length : 0
}

// Copied once, when NurelCode's themes folder is new: NurelCode installs its themes there through the
// runtime from then on, and a theme the user added for the stock runtime comes along this once.
async function bringThemes(config) {
  const target = path.join(config.own, RUNTIME_FILES.themes)
  if (existsSync(target)) return 0
  const source = path.join(config.shared, RUNTIME_FILES.themes)
  const names = (await readdir(source).catch(() => [])).filter((name) => name.endsWith(".json"))
  await mkdir(target, { recursive: true })
  const copied = await Promise.all(names.map((name) => copyFile(path.join(source, name), path.join(target, name), constants.COPYFILE_EXCL).then(() => true, () => false)))
  return copied.filter(Boolean).length
}

// The runtime installs its plugin API into a config folder that lacks node_modules or whose manifests
// do not list it; linked and listed, it finds it there. A link left dangling (its checkout moved) is
// made again; a node_modules folder the runtime installed itself is left as it is.
async function linkPluginAPI(folder, modules) {
  const version = CAPABILITIES.version ?? RUNTIME.version
  const name = runtimePackages(version).pluginPackage
  await mkdir(folder, { recursive: true })
  const installed = path.join(folder, "node_modules")
  if (!existsSync(path.join(installed, name, "package.json")))
    await rm(installed, { force: true }).then(() => symlink(modules, installed, "dir")).catch(() => {})
  const read = (file) => readFile(path.join(folder, file), "utf8").then(JSON.parse).catch(() => undefined)
  const [manifest, lock] = await Promise.all([read("package.json"), read("package-lock.json")])
  if (manifest?.dependencies?.[name] && lock?.packages?.[""]?.dependencies?.[name]) return
  const dependencies = { [name]: version }
  await writeFile(path.join(folder, "package.json"), JSON.stringify({ dependencies }))
  await writeFile(path.join(folder, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies } } }))
}

/**
 * What the shared runtime folders hold from other runtimes and older NurelCode versions, read only,
 * for doctor: a block naming each file and folder and what it holds, which NurelCode's runtime
 * ignores, ~/.opencode's configuration, which the runtime still reads (it reads that folder for
 * every project), and what the runtime's old shared data and cache folders still hold that NurelCode's
 * runtime no longer uses, with its size, which may be removed. Empty when there is none.
 * @param {Record<string, string | undefined>} env
 * @param {{ providers?: Record<string, { models?: Record<string, unknown> }> }} registry
 */
export async function staleRuntimeState(env, registry) {
  const folders = runtimeFolders(env)
  if (!folders) return ""
  const shown = (file) => env.HOME && file.startsWith(`${env.HOME}${path.sep}`) ? `~${file.slice(env.HOME.length)}` : file
  const known = registryModels(registry)
  const remembered = await rememberedModels(path.join(folders.state.shared, RUNTIME_FILES.models))
  const shared = folders.config.shared
  const database = runtimeDatabase(env)
  // Once NurelCode's runtime has its own data folder, the shared one's log and cache are another
  // runtime's; once it has its own database, so is the shared one, with its write-ahead log.
  const unused = [
    ...folders.data.active === folders.data.own ? [path.dirname(path.join(folders.data.shared, RUNTIME_FILES.log)), folders.cache.shared] : [],
    ...database && database.active === database.own ? ["", "-wal", "-shm"].map((suffix) => `${database.shared}${suffix}`) : [],
  ]
  const [configs, subfolders, others, home, sizes] = await Promise.all([
    Promise.all(RUNTIME_FILES.config.map((name) => configuration(path.join(shared, name)))),
    Promise.all(RUNTIME_FILES.folders.map(async (name) => ({ file: path.join(shared, name), count: (await readdir(path.join(shared, name), { recursive: true }).catch(() => [])).filter((item) => /\.(?:md|[cm]?[jt]s)$/.test(item)).length }))),
    Promise.all([...RUNTIME_FILES.tuiConfig, RUNTIME_FILES.instructions].map((name) => path.join(shared, name)).map((file) => existsSync(file) ? file : undefined)),
    env.HOME ? Promise.all(["opencode.json", "opencode.jsonc"].map((name) => configuration(path.join(env.HOME, ".opencode", name)))) : [],
    Promise.all(unused.map(size)),
  ])
  const removable = unused.flatMap((file, index) => sizes[index] === undefined ? [] : [`${shown(file)}: ${sizes[index] < 1048576 ? "under 1" : Math.round(sizes[index] / 1048576)} MB`])
  const ignored = [
    ...remembered ? [`${shown(remembered.file)}: remembered models ${remembered.models.map((model) => known.has(model) ? model : `${model} (not in the registry)`).join(", ") || "none"}`] : [],
    ...configs.filter(Boolean).map((item) => `${shown(item.file)}: ${item.summary}`),
    ...subfolders.filter((item) => item.count).map((item) => `${shown(item.file)}: ${item.count} file${item.count === 1 ? "" : "s"}`),
    ...others.filter(Boolean).map(shown),
  ]
  const read = home.filter(Boolean).map((item) => `${shown(item.file)}: ${item.summary}`)
  // A launch moves the runtime's data only while no NurelCode session runs (withRuntimeLaunch).
  const pending = folders.data.active === folders.data.shared && existsSync(folders.data.shared)
  if (!ignored.length && !read.length && !removable.length && !pending) return ""
  return [
    ...ignored.length ? [`Runtime settings from other versions, ignored (NurelCode's runtime keeps its own in ${shown(path.dirname(folders.config.own))} and ${shown(path.dirname(folders.state.own))}):`, ...ignored.map((line) => `  ${line}`)] : [],
    ...read.length ? ["Runtime settings the runtime still reads in every project (NurelCode cannot turn them off; move what they set into the registry):", ...read.map((line) => `  ${line}`)] : [],
    // Nothing to do here, so no path: the shared folder's is named by the runtime's product name.
    ...pending ? [`The runtime's snapshots, tool output and logins are still in its old shared folder; the first launch while no NurelCode session runs moves them to ${shown(path.dirname(folders.data.own))}.`] : [],
    ...removable.length ? [`In the runtime's old shared folders, NurelCode's runtime no longer uses these (it keeps its own in ${shown(path.dirname(folders.data.own))}); remove them to free the space unless a stock runtime still needs them:`, ...removable.map((line) => `  ${line}`)] : [],
    ""].join("\n")
}

// The bytes in `file`, or in every file below it when it is a folder; undefined when there is none.
async function size(file) {
  const info = await lstat(file).catch(() => undefined)
  if (!info?.isDirectory()) return info?.size
  const names = await readdir(file, { recursive: true }).catch(() => [])
  const sizes = await Promise.all(names.map((name) => lstat(path.join(file, name)).then((item) => item.isFile() ? item.size : 0, () => 0)))
  return sizes.reduce((total, item) => total + item, 0)
}

// The models a runtime's model.json remembers (recent and favourite), undefined when there is none.
async function rememberedModels(file) {
  const saved = await readFile(file, "utf8").then(JSON.parse).catch(() => undefined)
  if (!saved || typeof saved !== "object") return undefined
  const picks = [...Array.isArray(saved.recent) ? saved.recent : [], ...Array.isArray(saved.favorite) ? saved.favorite : []]
  return { file, models: [...new Set(picks.filter((item) => typeof item?.providerID === "string" && typeof item.modelID === "string").map((item) => `${item.providerID}/${item.modelID}`))] }
}

// What a runtime configuration file sets that would reach a session: its providers, agents,
// permissions, MCP servers, plugins and model. Undefined when there is no such file.
async function configuration(file) {
  const text = await readFile(file, "utf8").catch(() => undefined)
  if (text === undefined) return undefined
  const parsed = (() => {
    try { return JSON.parse(text) } catch { return undefined }
  })()
  if (!parsed || typeof parsed !== "object") return { file, summary: "settings NurelCode cannot read (comments or invalid JSON)" }
  const names = (value) => value && typeof value === "object" ? Object.keys(value) : []
  const parts = [
    ...names(parsed.provider).length ? [`providers ${names(parsed.provider).join(", ")}`] : [],
    ...[...names(parsed.agent), ...names(parsed.mode)].length ? [`agents ${[...names(parsed.agent), ...names(parsed.mode)].join(", ")}`] : [],
    ...parsed.permission !== undefined ? ["permissions"] : [],
    ...names(parsed.mcp).length ? [`MCP servers ${names(parsed.mcp).join(", ")}`] : [],
    ...Array.isArray(parsed.plugin) && parsed.plugin.length ? [`${parsed.plugin.length} plugin${parsed.plugin.length === 1 ? "" : "s"}`] : [],
    ...typeof parsed.model === "string" ? [`model ${parsed.model}`] : [],
  ]
  const rest = Object.keys(parsed).filter((key) => !["$schema", "provider", "agent", "mode", "permission", "mcp", "plugin", "model"].includes(key))
  return { file, summary: [...parts, ...rest.length ? [`other settings (${rest.join(", ")})`] : []].join("; ") || "no settings" }
}
