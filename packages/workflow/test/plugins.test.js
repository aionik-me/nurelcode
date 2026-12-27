import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { withLock } from "../src/lock.js"
import { ATTENTION, PLUGINS, STATES, describePlugin, pluginCapabilities, pluginDefinition, pluginGuidance, pluginState, pluginStates, readyPlugins } from "../src/plugins/catalog.js"
import { COUNCIL_TOOLS } from "../src/council-hooks.js"
import { turnText } from "../src/council-brief.js"
import { blenderHome } from "../src/plugins/blender/install.js"
import { removeLast } from "./fixtures/remove-last.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))

async function home(t) {
  const made = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-plugins-")))
  removeLast(t, made)
  return made
}

// A Blender executable stand-in: the plugin is ready when NURELCODE_BLENDER names an executable.
async function executable(folder) {
  const file = path.join(folder, "blender")
  await writeFile(file, "#!/bin/sh\n", { mode: 0o755 })
  return file
}

test("every plugin says what it is, needs, gives each role while ready, tells main and records", () => {
  assert.deepEqual(PLUGINS.map((plugin) => plugin.id), ["browser", "blender", "godot", "ffmpeg", "image", "vision", "video", "video-edit", "mesh"])
  for (const plugin of PLUGINS) {
    assert.ok(plugin.title && plugin.description && (plugin.needs.install || plugin.needs.model || plugin.needs.role), plugin.id)
    // An install-backed plugin installs, removes and checks itself; a model-backed one sets the registry's
    // helper; a role-backed one is the gateway's to serve.
    const functions = plugin.needs.install ? ["lock", "state", "add", "remove", "health"] : plugin.needs.model ? ["state", "add", "remove"] : ["state"]
    for (const key of functions) assert.equal(typeof plugin[key], "function", `${plugin.id}.${key}`)
    assert.ok(Object.values(plugin.tools).flat().every((name) => /^workflow_[a-z_]+$/.test(name)), plugin.id)
    assert.ok((plugin.guidance?.main ?? "").length < 800, `${plugin.id}'s guidance for main stays short`)
    assert.ok(plugin.artifacts.every((artifact) => artifact.kind && artifact.label), plugin.id)
  }
  assert.deepEqual(pluginDefinition("blender").tools, { main: ["workflow_blender"], coder: ["workflow_blender"] })
  assert.equal(pluginDefinition("blender").artifacts[0].kind, "render")
  assert.deepEqual(pluginDefinition("ffmpeg").tools, { main: ["workflow_video_compose", "workflow_video_check"], coder: ["workflow_video_compose", "workflow_video_check"] })
  assert.deepEqual(["image", "video-edit", "mesh"].map((id) => pluginDefinition(id).tools), ["image", "video_edit", "mesh"].map((id) => ({ main: [`workflow_${id}`], coder: [`workflow_${id}`] })))
  assert.deepEqual(pluginDefinition("video").tools, { main: ["workflow_video", "workflow_storyboard"], coder: ["workflow_video"] }, "main storyboards a film; coders make the shots")
  assert.throws(() => pluginDefinition("music"), /There is no plugin music; the plugins are browser, blender, godot, ffmpeg, image, vision, video, video-edit, mesh/)
  assert.ok(ATTENTION.every((state) => STATES[state]))
  assert.ok(!ATTENTION.includes("needs-model"), "a plugin nobody set a model for asks no one in the sidebar")
})

test("council members read what the ready plugins provide, in one line, and only for tools they cannot run", () => {
  const line = "NurelCode provides Blender for 3D assets (workflow_blender) and Godot 4.7 with web export (workflow_godot). Only main and coders run these tools; you cannot, so do not look for or install the programs: ask main for what you need from them."
  assert.equal(pluginCapabilities(["browser", "blender", "godot", "vision"], COUNCIL_TOOLS), line, "the browser's view is a member's own tool, and vision gives no tool")
  assert.equal(pluginCapabilities(["godot"], COUNCIL_TOOLS), "NurelCode provides Godot 4.7 with web export (workflow_godot). Only main and coders run this tool; you cannot, so do not look for or install the programs: ask main for what you need from them.")
  assert.equal(pluginCapabilities(["browser", "vision"], COUNCIL_TOOLS), "")
  const registry = structuredClone(example)
  registry.providers.lan.models.glm.id = "glm"
  registry.council = { members: { second: { enabled: true, description: "Second opinion", model: registry.main } } }
  const ready = buildConfig(registry, "/tmp/registry.json", "/tmp/project", process.env, new Set(), {}, ["blender", "godot"])
  const plain = buildConfig(registry, "/tmp/registry.json", "/tmp/project")
  assert.ok(ready.agent.council.prompt.endsWith(`\n${line}`), "a cold member's prompt says it")
  assert.ok(!plain.agent.council.prompt.includes("NurelCode provides"), "nothing ready, nothing said")
  assert.equal(ready.plugin.find(([url]) => url.endsWith("/council-plugin.js"))[1].capabilities, line)
  assert.equal(plain.plugin.find(([url]) => url.endsWith("/council-plugin.js"))[1].capabilities, undefined)
  // A fork runs as main, whose prompt holds the plugins' guidance for main: its opening turn says what it cannot run.
  assert.match(turnText({ kind: "opening", letter: "A", question: "Q?", sandbox: { ready: false, reason: "r" }, capabilities: line }), /Commands: r\n\nNurelCode provides Blender[\s\S]*workflow_council_post once/)
})

test("a plugin's state says why: not installed, ready on what it found, broken on a wrong path, installing while an install holds its lock", async (t) => {
  const base = await home(t)
  const env = { HOME: base }
  const missing = await pluginState("blender", { env, platform: "linux", arch: "x64" })
  assert.deepEqual([missing.state, missing.label, missing.installed], ["not-installed", "not installed", undefined])
  assert.match(missing.detail, /nurelcode plugin add blender installs it into .*nurelcode\/blender\/5\.2\.2 \(about 400 MB, no root\)/)
  const found = await pluginState("blender", { env: { ...env, NURELCODE_BLENDER: await executable(base) } })
  assert.deepEqual([found.state, found.detail], ["ready", `Uses Blender at ${path.join(base, "blender")} (NURELCODE_BLENDER).`])
  assert.equal((await pluginState("browser", { env: { ...env, NURELCODE_BROWSER: path.join(base, "nope") } })).state, "broken")
  // An install that runs in a live process shows as installing, whatever is on disk.
  await mkdir(blenderHome(env), { recursive: true })
  const release = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const held = withLock(path.join(blenderHome(env), "install"), () => {
    entered.resolve()
    return release.promise
  }, { operation: "blender install" })
  // The install holds its lock once its action runs.
  await entered.promise
  const installing = await pluginState("blender", { env, platform: "linux", arch: "x64" })
  assert.deepEqual([installing.state, installing.detail], ["installing", `An install runs now (pid ${process.pid} on ${(await import("node:os")).hostname()}).`])
  release.resolve()
  await held
  assert.equal((await pluginState("blender", { env, platform: "linux", arch: "x64" })).state, "not-installed")
  assert.match(describePlugin(found), /^Blender \(blender\): ready\n  3D models.*\n  Uses Blender at .*\n  add installs the pinned Blender LTS.*\n  Tools while ready: main: workflow_blender; coder: workflow_blender\n  Records: labelled renders/)
})

// A user who asks for Blender and Godot in an empty folder gets their tools on the first turn: every
// ready plugin is offered, whatever the project holds so far. Holding them back until the project showed
// 3D or Godot files left main told the programs were set up, with no tool to run them, so it searched
// the disk (find /, mdfind) and tried to download Blender itself.
test("every ready plugin gives main and coders its tools in an empty project", () => {
  const registry = structuredClone(example)
  registry.providers.lan.models.glm.id = "glm"
  const names = (config) => config.plugin.map(([url]) => path.basename(new URL(url).pathname))
  const empty = buildConfig(registry, "/tmp/registry.json", "/tmp/empty-project", process.env, new Set(), {}, ["blender", "godot"], {})
  assert.ok(["blender-plugin.js", "godot-plugin.js"].every((name) => names(empty).includes(name)), "Blender's and Godot's tools are offered")
  for (const plugin of ["blender", "godot"]) assert.ok(empty.agent.nurel.prompt.includes(pluginDefinition(plugin).guidance.main), `main hears how to use ${plugin}`)
  assert.ok(!empty.agent.nurel.prompt.includes("set up on this machine"), "main is never told a ready plugin is held back")
  // Their installs are read without asking, so main never meets a permission prompt for them.
  const reads = Object.keys(empty.agent.nurel.permission.external_directory)
  assert.ok(reads.some((pattern) => pattern.includes("blender")) && reads.some((pattern) => pattern.includes("godot")), reads.join(", "))
})

test("only ready plugins give main their guidance, and their tools to main and coders", async (t) => {
  const base = await home(t)
  const env = { HOME: base, NURELCODE_BROWSER: path.join(base, "nope"), NURELCODE_BLENDER: await executable(base), NURELCODE_GODOT: path.join(base, "no-godot") }
  assert.deepEqual(await readyPlugins({ env }), ["blender"])
  // Without a registry here yet the model-backed plugins need a model.
  assert.deepEqual((await pluginStates({ env })).map((plugin) => plugin.state), ["broken", "ready", "broken", "not-installed", "needs-model", "needs-model", "needs-model", "needs-model", "needs-model"])
  const blender = pluginDefinition("blender").guidance
  const shared = pluginGuidance(["blender"])[1]
  assert.match(shared, /Do not read installed source code/)
  assert.deepEqual(pluginGuidance(["blender"]), [blender.main, shared])
  assert.deepEqual(pluginGuidance([]), [])
  // What its coders do with it only with coders, and what it says beside the browser only while that is ready too.
  assert.deepEqual(pluginGuidance(["blender"], true), [`${blender.main} ${blender.team}`, shared])
  assert.deepEqual(pluginGuidance(["browser", "blender"]), [pluginDefinition("browser").guidance.main, `${blender.main} ${blender.with.browser}`, shared])
  const registry = structuredClone(example)
  registry.providers.lan.models.glm.id = "glm"
  registry.providers.lan.models.coder = { id: "coder", tools: true }
  registry.specialists.builder = { kind: "agent", role: "coder", enabled: true, model: "lan/coder", description: "Builder", profile: "General implementation" }
  const plain = buildConfig(registry, "/tmp/registry.json", "/tmp/project")
  const ready = buildConfig(registry, "/tmp/registry.json", "/tmp/project", process.env, new Set(), {}, ["blender"])
  const names = (config) => config.plugin.map(([url]) => path.basename(new URL(url).pathname))
  assert.ok(!names(plain).includes("blender-plugin.js") && names(ready).includes("blender-plugin.js"))
  assert.ok(!plain.agent.nurel.prompt.includes("workflow_blender") && ready.agent.nurel.prompt.includes(`${blender.main} ${blender.team}`))
  assert.deepEqual(ready.plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1].plugins, ["blender"], "coders get workflow_blender from the team plugin")
})

test("only a team with media tools gets the independent render handoff", () => {
  const plan = /Long media calls hold your turn/
  assert.equal(pluginGuidance(["video", "mesh"], true).filter((line) => plan.test(line)).length, 1)
  assert.ok(!pluginGuidance(["video"]).some((line) => plan.test(line)))
  assert.ok(!pluginGuidance(["browser"], true).some((line) => plan.test(line)))
})

test("3D guidance selects available production tools and checks material and motion evidence", () => {
  assert.doesNotMatch(pluginGuidance(["mesh"]).join(" "), /Blender|verify_godot|workflow_image/)
  assert.doesNotMatch(pluginGuidance(["godot"]).join(" "), /Blender|verify_godot|workflow_image/)
  const combined = pluginGuidance(["mesh", "godot", "image", "blender"]).join(" ")
  for (const check of ["joint deformation", "verify_godot", "workflow_image for reusable", "Check materials, silhouette", "in gameplay"]) assert.ok(combined.includes(check))
})
