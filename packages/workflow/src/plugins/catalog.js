import path from "node:path"
import { alive, readLockDiagnostics } from "../lock.js"
import { blender } from "./blender/index.js"
import { browser } from "./browser/index.js"
import { ffmpeg } from "./ffmpeg/index.js"
import { godot } from "./godot/index.js"
import { image } from "./image/index.js"
import { mesh } from "./mesh/index.js"
import { video } from "./video/index.js"
import { videoEdit } from "./video-edit/index.js"
import { vision } from "./vision/index.js"

// NurelCode plugins: optional capabilities that need something outside NurelCode's core, either a
// pinned install (the browser, Blender, Godot, FFmpeg) or a model behind an endpoint (image, vision, video and
// mesh). They are not the runtime's plugin modules (src/*-plugin.js, which the runtime loads and
// calls every exported function of): nothing under src/plugins is ever in a configuration's plugin
// list. nurelcode plugin (src/cli.js) and /plugins (src/ui/plugins.jsx) manage them. A configuration
// gives agents a plugin's tools and main's guidance for it only while it is ready (buildConfig's
// plugins, from readyPlugins), so a plugin nobody uses costs no prompt.
//
// A definition (src/plugins/<id>/index.js):
//   id, title, description   what it is, in a few words and a line
//   needs                    what it takes: { install: "…" } for a pinned install; for a model-backed plugin
//                            { model: { kind } } (a registry helper of that kind: "image", "vision"), { role: "@mesh" }
//                            (a Nurel Connect role), or both. A plugin never keeps its own copy of model settings:
//                            it reads, and its add changes, the registry's helper; a role is the gateway's.
//   lock(context)            (install-backed) the lock file its install holds, so a running install shows as installing
//   installs(context)        (install-backed) the folders it may run from, which agents read without asking (installAccess)
//   state(context)           { state, detail, installed?, backing?, tools? }: state is one of STATES; detail says why, in a
//                            line or a few; installed says add's install is there (a plugin can be ready without it, on a
//                            browser or Blender found on this machine); backing names what a model-backed plugin runs on
//                            ({ specialist, model, provider }, { main: true, model, provider },
//                            { gateway: true, model, provider } or { role, provider, serves });
//                            tools, when given, are the ones it gives now (the vision helper's tool takes its name)
//   add(context)             installs it (install-backed; context.method picks the browser's way of running); a
//                            model-backed plugin's add sets its registry helper on context.model (src/agent-admin.js
//                            addHelper, the agent manager's function too); a role-backed one has none
//   remove(context)          removes what add installed, or turns the helper off; resolves what it did, or undefined
//   health(context)          { ok, detail }: proves it works now, which takes longer than state
//   provides                 (optional) what it gives, in a few words, for agents without its tools (pluginCapabilities)
//   tools                    the agent tools it gives each role while it is ready: { main, coder, reviewer }
//   guidance                 { main, team, with }: what main's prompt says about it while it is ready: main always,
//                            team (what its coders do with it) when the session has coders, and with[id] while
//                            plugin id is ready too, so main's prompt never names a tool or an agent it lacks.
//                            Coders and reviewers learn a plugin from its tools' descriptions and their review
//                            input, so their prompts stay byte-identical across tasks.
//   artifacts                [{ kind, label }]: what it records for /screens and review (a screenshot record's kind,
//                            src/screenshots.js; a record without one is a screenshot)
// context: { env, registry (the registry file, for model-backed plugins), platform, arch, progress, signal, method, model,
//   cached (a role-backed state judged from the connect documents held, never asking a gateway: src/plugins/connect.js) }

export const PLUGINS = [browser, blender, godot, ffmpeg, image, vision, video, videoEdit, mesh]

// What each state means to the user; a plugin that needs attention (installing, broken) gets a line
// in the sidebar. Needing a model is how most plugins start, as not installed is, and only /plugins
// says so: nobody is asked to set up image, video or 3D models they never wanted.
export const STATES = { ready: "ready", "not-installed": "not installed", installing: "installing", "needs-model": "needs a model", broken: "needs attention" }
export const ATTENTION = ["installing", "broken"]

export function pluginDefinition(id) {
  const found = PLUGINS.find((plugin) => plugin.id === id)
  if (!found) throw new Error(`There is no plugin ${id}; the plugins are ${PLUGINS.map((plugin) => plugin.id).join(", ")} (nurelcode plugin list)`)
  return found
}

/** One plugin as it stands now: what it is, needs and gives, and its state with the reason. */
export async function pluginState(id, context = {}) {
  const plugin = pluginDefinition(id)
  const install = plugin.lock ? await runningInstall(await plugin.lock(context)) : undefined
  const current = install ? { state: "installing", detail: `An install runs now (pid ${install.pid}${install.host ? ` on ${install.host}` : ""}).` }
    : await plugin.state(context).catch((error) => ({ state: "broken", detail: error.message }))
  return { id, title: plugin.title, description: plugin.description, needs: plugin.needs, tools: plugin.tools, artifacts: plugin.artifacts, ...current, label: STATES[current.state] ?? current.state }
}

export function pluginStates(context = {}) {
  return Promise.all(PLUGINS.map((plugin) => pluginState(plugin.id, context)))
}

/** The ids of the plugins ready now, for buildConfig: each gives agents its tools and main its guidance, in every project. */
export async function readyPlugins(context = {}) {
  return (await pluginStates(context)).filter((plugin) => plugin.state === "ready").map((plugin) => plugin.id)
}

/**
 * The installs of the ready plugins (ids, as readyPlugins gives them), which main and coders read
 * without asking and never write that way: { read, write }. read holds external_directory patterns:
 * the runtime asks for a file's folder, and its * spans folders. write holds patterns for edit's
 * worktree-relative paths and for bash commands: each folder after the ../ steps out of the
 * workspace, anywhere in the text, so absolute and relative forms both match.
 */
export function installAccess(ready, { workspace, env = process.env, platform = process.platform }) {
  const folders = [...new Set(PLUGINS.filter((plugin) => ready.includes(plugin.id) && plugin.installs).flatMap((plugin) => plugin.installs({ env, platform })))]
  return { read: folders.map((folder) => `${folder}/*`),
    write: folders.map((folder) => `*${path.relative(workspace, folder).replaceAll("\\", "/").replace(/^(?:\.\.\/)+/, "")}*`) }
}

/** What main's prompt says about the ready plugins (ids, as readyPlugins gives them), in catalog order; team, whether the session has coders. */
export function pluginGuidance(ready, team = false) {
  const guidance = PLUGINS.filter((plugin) => ready.includes(plugin.id) && plugin.guidance?.main).map((plugin) => [plugin.guidance.main,
    ...Object.entries(plugin.guidance.with ?? {}).filter(([id]) => ready.includes(id)).map(([, text]) => text),
    ...team && plugin.guidance.team ? [plugin.guidance.team] : []].join(" "))
  if (ready.some((id) => ["video", "mesh", "blender"].includes(id)))
    guidance.push("Work within the requested project. Use tool descriptions, returned diagnostics and project files. Do not read installed source code to discover tool behavior. Match user requirements to evidence from the final files. After a failure or edit rerun the affected check. If blocked, report the unmet requirement and remaining work. A completed tool call alone proves nothing.")
  if (team && ready.some((id) => ["video", "video-edit", "image", "mesh"].includes(id)))
    guidance.push("Long media calls hold your turn. Start independent coding tasks first. When you need to keep coordinating, assign the render to a free media-capable coder with a separate output path. If rendering yourself, issue independent tool calls together where supported. Agree on paths and interfaces up front. Wait for the actual asset before dependent checks, then verify it in the integrated project. Never submit a duplicate render while one is pending.")
  return guidance
}

/**
 * What the ready plugins (ids, as readyPlugins gives them) provide, in one line for agents that may
 * use only the tools in usable (council members), so they never go looking for the programs; empty
 * when no ready plugin has a tool they lack.
 */
export function pluginCapabilities(ready, usable) {
  const provided = PLUGINS.filter((plugin) => ready.includes(plugin.id) && plugin.provides && plugin.tools.main?.length && !plugin.tools.main.some((name) => usable.has(name)))
    .map((plugin) => `${plugin.provides} (${plugin.tools.main.join(", ")})`)
  if (!provided.length) return ""
  const listed = provided.length === 1 ? provided[0] : `${provided.slice(0, -1).join(", ")} and ${provided.at(-1)}`
  return `NurelCode provides ${listed}. Only main and coders run ${provided.length === 1 ? "this tool" : "these tools"}; you cannot, so do not look for or install the programs: ask main for what you need from them.`
}

export async function addPlugin(id, context = {}) {
  const plugin = pluginDefinition(id)
  if (plugin.add) return plugin.add(context)
  // A role-backed plugin is the gateway's to serve: added already when it is ready.
  const current = await pluginState(id, context)
  if (current.state === "ready") return { already: true }
  throw new Error(`${plugin.title} is not set up by NurelCode: ${current.detail}`)
}

export async function removePlugin(id, context = {}) {
  return pluginDefinition(id).remove?.(context)
}

export async function pluginHealth(id, context = {}) {
  const plugin = pluginDefinition(id)
  return plugin.health ? plugin.health(context) : { ok: true, detail: "It has no check of its own." }
}

/** What a plugin takes, in a few words: an install, a model of a kind, a Nurel Connect role, or a model or role. */
export function needsLine(needs) {
  const model = needs.model && `a${/^[aeiou]/.test(needs.model.kind) ? "n" : ""} ${needs.model.kind} model`
  const role = needs.role && `Nurel Connect's ${needs.role} role`
  return needs.install ?? [model, role].filter(Boolean).join(", or ")
}

/** What backs a model-backed plugin now, in a few words, from its state's backing. */
export function backingLine(backing) {
  if (!backing) return undefined
  if (backing.specialist) return `the ${backing.specialist} helper on ${backing.model}`
  if (backing.gateway) return `Nurel Connect model ${backing.model}`
  if (backing.main) return `main's own model ${backing.model}`
  return `${backing.role} on ${backing.provider}${backing.serves ? `, answered by ${backing.serves}` : ""}`
}

/** A plugin's state for nurelcode plugin status: what it is, its state and why, and what it gives. */
export function describePlugin(plugin, health) {
  const tools = Object.entries(plugin.tools ?? {}).filter(([, names]) => names?.length).map(([role, names]) => `${role}: ${names.join(", ")}`)
  return [`${plugin.title} (${plugin.id}): ${plugin.label}`, `  ${plugin.description}`, ...indent(plugin.detail),
    plugin.needs.install ? `  add installs ${plugin.needs.install}` : `  Needs: ${needsLine(plugin.needs)}`,
    ...(plugin.backing ? [`  Backed by: ${backingLine(plugin.backing)}`] : []),
    ...(tools.length ? [`  Tools while ready: ${tools.join("; ")}`] : []),
    ...(plugin.artifacts?.length ? [`  Records: ${plugin.artifacts.map((artifact) => artifact.label).join("; ")}`] : []),
    ...(health ? [`  Check: ${health.ok ? "passed" : "failed"}: ${health.detail}`] : [])].join("\n")
}

// The install that holds the lock file now, by a process that is alive, or undefined.
async function runningInstall(file) {
  const holder = (await readLockDiagnostics(file).catch(() => undefined))?.current
  return holder && !holder.released && alive(holder.pid, holder.host) ? holder : undefined
}

function indent(text) {
  return String(text ?? "").split("\n").filter(Boolean).map((line) => `  ${line}`)
}
