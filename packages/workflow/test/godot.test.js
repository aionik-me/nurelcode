import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import http from "node:http"
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import zlib from "node:zlib"
import { testBrowser } from "./fixtures/browser.js"
import { GODOT, extractEntry, findGodot, godotDetail, godotHome, godotTarget, installGodot, missingTemplates, readGodot, zipEntries } from "../src/plugins/godot/install.js"
import { LIMITS, godotArgsRefusal, godotTool, lintGodot3, pageErrors, parseAuditReport, parseErrors, parseTestResults, planGodot, reviewGodot, runGodot, sceneSummary, webPreset } from "../src/plugins/godot/run.js"
import { pluginDefinition, pluginGuidance, pluginState } from "../src/plugins/catalog.js"
import { DEPENDENCY_FOLDERS, matchesArtifact, taskArtifacts, verifyArtifactPaths } from "../src/team-artifacts.js"
import { listShots, recordShot, saveFrames } from "../src/screenshots.js"
import { runBoundedCommand } from "../src/team-command.js"
import { runGit } from "../src/team-worktree.js"
import { fakeGodot } from "./fixtures/fake-godot.js"
import { removeLast } from "./fixtures/remove-last.js"

const exec = promisify(execFile)
const real = await findGodot().catch(() => undefined)
const browser = await testBrowser()
const fixtures = fileURLToPath(new URL("fixtures/godot/", import.meta.url))

async function folder(t, prefix = "nurel-godot-") {
  const made = await realpath(await mkdtemp(path.join(tmpdir(), prefix)))
  removeLast(t, made)
  return made
}

// A Git workspace with a Godot project in game/ (a main scene and a player script) and the fake.
async function workspace(t, { ignore = true } = {}) {
  const root = await folder(t, "nurel-godot-ws-")
  await mkdir(path.join(root, "game", "tools"), { recursive: true })
  await writeFile(path.join(root, "game", "project.godot"), "config_version=5\n\n[application]\nconfig/name=\"Game\"\nrun/main_scene=\"res://main.tscn\"\n")
  await writeFile(path.join(root, "game", "main.tscn"), "[gd_scene format=3]\n\n[ext_resource type=\"Script\" path=\"res://player.gd\" id=\"1\"]\n\n[node name=\"Main\" type=\"Node2D\"]\n\n[node name=\"Player\" type=\"CharacterBody2D\" parent=\".\"]\nscript = ExtResource(\"1\")\n\n[node name=\"Shape\" type=\"CollisionShape2D\" parent=\"Player\"]\n")
  await writeFile(path.join(root, "game", "player.gd"), "extends CharacterBody2D\n\nfunc _physics_process(delta: float) -> void:\n\tmove_and_slide()\n")
  await writeFile(path.join(root, "game", "tools", "build.gd"), "extends SceneTree\n\nfunc _initialize() -> void:\n\tquit()\n")
  if (ignore) await writeFile(path.join(root, ".gitignore"), ".godot/\n")
  for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@invalid.example", "commit", "-qm", "base"]]) await runGit(root, args)
  return root
}

async function godot(t, root, args, options = {}) {
  const fake = options.fake ?? await fakeGodot(t)
  return runGodot({ workspace: root, directory: root, args, find: async () => fake, ...options })
}


test("the pin is Godot 4.7.2's macOS universal and Linux x86_64 editors with Godot's SHA-512, and two web templates with pinned SHA-256, into NurelCode's data folder", () => {
  assert.equal(GODOT.version, "4.7.2")
  assert.equal(GODOT.build, "4.7.2.stable")
  assert.deepEqual(Object.keys(GODOT.archives).sort(), ["darwin-arm64", "darwin-x64", "linux-x64"])
  assert.equal(GODOT.archives["darwin-arm64"], GODOT.archives["darwin-x64"], "one universal build serves both Mac architectures")
  for (const archive of Object.values(GODOT.archives)) assert.match(archive.sha512, /^[0-9a-f]{128}$/)
  assert.match(GODOT.templates.sha512, /^[0-9a-f]{128}$/)
  assert.deepEqual(GODOT.templates.entries.map((entry) => entry.name), ["templates/web_nothreads_debug.zip", "templates/web_nothreads_release.zip"])
  for (const entry of GODOT.templates.entries) assert.match(entry.sha256, /^[0-9a-f]{64}$/)
  assert.ok(GODOT.sources.every((source) => source.startsWith("https://github.com/godotengine/") && source.endsWith("/4.7.2-stable")))
  assert.equal(godotHome({ XDG_DATA_HOME: "/data", HOME: "/home/u" }), "/data/nurelcode/godot")
  const linux = godotTarget({ env: { HOME: "/home/u" }, platform: "linux", arch: "x64" })
  assert.equal(linux.urls[0], "https://github.com/godotengine/godot-builds/releases/download/4.7.2-stable/Godot_v4.7.2-stable_linux.x86_64.zip")
  assert.equal(linux.executable, "/home/u/.local/share/nurelcode/godot/4.7.2/Godot_v4.7.2-stable_linux.x86_64")
  assert.equal(linux.templates, "/home/u/.local/share/nurelcode/godot/4.7.2/editor_data/export_templates/4.7.2.stable", "where a self-contained Godot reads its templates")
  assert.equal(godotTarget({ env: { HOME: "/Users/u" }, platform: "darwin", arch: "arm64" }).executable, "/Users/u/.local/share/nurelcode/godot/4.7.2/Godot.app/Contents/MacOS/Godot")
  for (const [platform, arch] of [["linux", "arm64"], ["win32", "x64"]]) assert.throws(() => godotTarget({ platform, arch }), /no Godot build for .*NURELCODE_GODOT/)
})

test("Godot is NURELCODE_GODOT, then NurelCode's own, then on macOS /Applications/Godot.app; the plugin is ready with any and gives its tools and guidance only then", async (t) => {
  const home = await folder(t)
  const fake = await fakeGodot(t)
  const env = { HOME: home }
  await assert.rejects(findGodot({ env: { ...env, NURELCODE_GODOT: path.join(home, "missing") } }), /NURELCODE_GODOT names .*not an executable/)
  assert.deepEqual(await findGodot({ env: { ...env, NURELCODE_GODOT: fake.executable } }), { label: `Godot at ${fake.executable} (NURELCODE_GODOT)`, executable: fake.executable, env: {}, own: false })
  assert.equal(await findGodot({ env, platform: "linux", arch: "x64" }), undefined)
  assert.equal((await findGodot({ env, platform: "darwin", arch: "arm64", application: fake.executable })).own, false)
  const other = await pluginState("godot", { env, platform: "darwin", arch: "arm64", application: fake.executable })
  assert.equal(other.state, "ready")
  assert.match(other.detail, /^Uses Godot at .*; web export needs its own templates\.\nNurelCode's Godot 4\.7\.2 is not installed: nurelcode plugin add godot installs it with its web export templates into .*\(about 180 MB, no root\)\.$/)
  assert.equal((await pluginState("godot", { env, platform: "linux", arch: "x64" })).state, "not-installed")
  assert.match((await pluginState("godot", { env, platform: "linux", arch: "arm64" })).detail, /no Godot build for linux-arm64/)
  assert.equal((await pluginState("godot", { env: { ...env, NURELCODE_GODOT: path.join(home, "missing") } })).state, "broken")
  const plugin = pluginDefinition("godot")
  assert.deepEqual(plugin.tools, { main: ["workflow_godot"], coder: ["workflow_godot"] })
  assert.deepEqual(pluginGuidance([]), [])
  assert.deepEqual(pluginGuidance(["godot"], true), [`${plugin.guidance.main} ${plugin.guidance.team}`])
  assert.deepEqual(pluginGuidance(["blender", "godot"])[1], `${plugin.guidance.main} ${plugin.guidance.with.blender}`)
})

// A zip archive as Godot ships its archives: each entry ({ name, data, mode }) deflated, a folder stored.
function zip(entries) {
  const parts = entries.reduce((state, entry) => {
    const name = Buffer.from(entry.name)
    const data = Buffer.from(entry.data ?? "")
    const packed = entry.name.endsWith("/") ? data : zlib.deflateRawSync(data)
    const method = entry.name.endsWith("/") ? 0 : 8
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(method, 8); local.writeUInt32LE(zlib.crc32(data), 14)
    local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(0x031e, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(method, 10); central.writeUInt32LE(zlib.crc32(data), 16)
    central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(((entry.mode ?? (entry.name.endsWith("/") ? 0o40755 : 0o100644)) * 65536) >>> 0, 38); central.writeUInt32LE(state.offset, 42)
    return { locals: [...state.locals, local, name, packed], centrals: [...state.centrals, central, name], offset: state.offset + 30 + name.length + packed.length }
  }, { locals: [], centrals: [], offset: 0 })
  const directory = Buffer.concat(parts.centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(parts.offset, 16)
  return Buffer.concat([...parts.locals, directory, end])
}

const digest = (kind, bytes) => createHash(kind).update(bytes).digest("hex")

// A release server: the editor zip and the template archive, answering range requests unless ranges is false.
async function release(t, files, { ranges = true } = {}) {
  const requests = []
  const server = http.createServer((request, response) => {
    requests.push(`${request.url}${request.headers.range ? ` ${request.headers.range}` : ""}`)
    const body = files[path.basename(request.url)]
    if (!body || request.url.startsWith("/refused/")) return response.writeHead(404).end()
    const range = ranges && /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? "")
    if (!range) return response.writeHead(200, { "content-length": body.length }).end(body)
    const end = Math.min(Number(range[2]), body.length - 1)
    response.writeHead(206, { "content-range": `bytes ${range[1]}-${end}/${body.length}`, "content-length": end - Number(range[1]) + 1 }).end(body.subarray(Number(range[1]), end + 1))
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return { base: `http://127.0.0.1:${server.address().port}`, requests }
}

test("a template range request that stalls stops at the stall bound instead of hanging the install", { timeout: 60000 }, async (t) => {
  const home = await folder(t)
  const editor = zip([{ name: "Godot_v9.9.9-stable_linux.x86_64", data: "#!/bin/sh\necho 'NURELCODE_GODOT 9.9.9.stable'\n", mode: 0o100755 }])
  const tpz = zip([{ name: "templates/web_nothreads_debug.zip", data: "debug" }, { name: "templates/web_nothreads_release.zip", data: "release" }])
  // Answers the size probe, then sends the headers of every later range and nothing more.
  const server = http.createServer((request, response) => {
    if (request.url.endsWith(".zip")) return response.writeHead(200, { "content-length": editor.length }).end(editor)
    if (request.headers.range === "bytes=0-0") return response.writeHead(206, { "content-range": `bytes 0-0/${tpz.length}`, "content-length": 1 }).end(tpz.subarray(0, 1))
    response.writeHead(206, { "content-range": `bytes 0-${tpz.length - 1}/${tpz.length}`, "content-length": tpz.length }).write(tpz.subarray(0, 1))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => { server.closeAllConnections(); server.close() })
  const base = `http://127.0.0.1:${server.address().port}`
  const pin = { version: "9.9.9", build: "9.9.9.stable", label: "Godot 9.9.9", sources: [base],
    archives: { "linux-x64": { file: "Godot_v9.9.9-stable_linux.x86_64.zip", executable: "Godot_v9.9.9-stable_linux.x86_64", bytes: editor.length, sha512: digest("sha512", editor) } },
    templates: { file: "templates.tpz", bytes: tpz.length, sha512: digest("sha512", tpz), entries: [{ name: "templates/web_nothreads_debug.zip", bytes: 5, sha256: digest("sha256", Buffer.from("debug")) },
      { name: "templates/web_nothreads_release.zip", bytes: 7, sha256: digest("sha256", Buffer.from("release")) }] } }
  const started = Date.now()
  await assert.rejects(installGodot({ env: { HOME: home }, platform: "linux", arch: "x64", pin, stallMs: 300 }), /127\.0\.0\.1:\d+ sent nothing for 0\.3 s/)
  assert.ok(Date.now() - started < 20000)
})

test("install unpacks the editor that matches its SHA-512 in self-contained mode, reads only the web templates out of the template archive by range, proves Godot runs and records it", async (t) => {
  const home = await folder(t)
  // The editor answers the install check's script with its version, as Godot does.
  const editor = zip([{ name: "Godot_v9.9.9-stable_linux.x86_64", data: "#!/bin/sh\necho 'NURELCODE_GODOT 9.9.9.stable'\n", mode: 0o100755 }])
  const templates = { debug: Buffer.from("debug template ".repeat(5000)), release: Buffer.from("release template ".repeat(5000)) }
  const tpz = zip([{ name: "templates/" }, { name: "templates/linux_release.x86_64", data: "x".repeat(200000) }, { name: "templates/version.txt", data: "9.9.9.stable" },
    { name: "templates/web_nothreads_debug.zip", data: templates.debug }, { name: "templates/web_nothreads_release.zip", data: templates.release }])
  const served = await release(t, { "Godot_v9.9.9-stable_linux.x86_64.zip": editor, "templates.tpz": tpz })
  const pin = (sha512 = digest("sha512", editor), sources = [`${served.base}/refused`, `${served.base}/release`]) => ({ version: "9.9.9", build: "9.9.9.stable", label: "Godot 9.9.9", sources,
    archives: { "linux-x64": { file: "Godot_v9.9.9-stable_linux.x86_64.zip", executable: "Godot_v9.9.9-stable_linux.x86_64", bytes: editor.length, sha512 } },
    templates: { file: "templates.tpz", bytes: tpz.length, sha512: digest("sha512", tpz), entries: [
      { name: "templates/web_nothreads_debug.zip", bytes: templates.debug.length, sha256: digest("sha256", templates.debug) },
      { name: "templates/web_nothreads_release.zip", bytes: templates.release.length, sha256: digest("sha256", templates.release) }] } })
  const options = { env: { HOME: home }, platform: "linux", arch: "x64" }
  await assert.rejects(installGodot({ ...options, pin: pin("0".repeat(128)) }), /nothing was installed.*does not match its pinned checksum \(SHA-512/)
  // A download past its pinned size stops there, before its checksum is ever taken.
  const short = pin()
  short.archives["linux-x64"].bytes = editor.length - 1
  await assert.rejects(installGodot({ ...options, pin: short }), new RegExp(`sent more than the ${editor.length - 1} bytes pinned for Godot_v9\\.9\\.9-stable_linux\\.x86_64\\.zip; nothing was installed`))
  assert.equal(await readGodot({ ...options, pin: pin("0".repeat(128)) }), undefined)
  const progress = []
  const installed = await installGodot({ ...options, pin: pin(), progress: (line) => progress.push(line) })
  const target = godotTarget({ ...options, pin: pin() })
  assert.equal(installed.already, false)
  assert.deepEqual([installed.record.checked.version, installed.record.templates.by, installed.record.source], ["9.9.9.stable", "range", `${served.base}/release/Godot_v9.9.9-stable_linux.x86_64.zip`])
  assert.equal(await readFile(path.join(target.folder, "_sc_"), "utf8"), "", "Godot keeps its data beside it")
  assert.deepEqual(await readFile(path.join(target.templates, "web_nothreads_debug.zip")), templates.debug)
  assert.deepEqual(await readFile(path.join(target.templates, "web_nothreads_release.zip")), templates.release)
  assert.deepEqual((await readdir(target.templates)).sort(), ["web_nothreads_debug.zip", "web_nothreads_release.zip"], "nothing else of the archive")
  // Ranges only: the archive's end, its central directory and the two entries, never the other template.
  const ranged = served.requests.filter((request) => request.startsWith("/release/templates.tpz"))
  assert.ok(ranged.length >= 4 && ranged.every((request) => / bytes=\d+-\d+$/.test(request)), JSON.stringify(ranged))
  assert.ok(progress.some((line) => /^Downloading Godot 9\.9\.9 \(\d+\.\d MB\) from 127\.0\.0\.1/.test(line)) && progress.some((line) => /^Fetching the web export templates \(2 files, .* by range/.test(line)), progress.join("\n"))
  assert.match(godotDetail({ ...installed.record }), /Web export templates: web_nothreads_debug\.zip, web_nothreads_release\.zip \(read from the official archive by range\)/)
  assert.equal((await installGodot({ ...options, pin: pin() })).already, true)
  assert.equal((await findGodot({ ...options, pin: pin() })).own, true)
  assert.deepEqual(await missingTemplates(installed.record), [])
  await rm(path.join(target.templates, "web_nothreads_debug.zip"))
  assert.deepEqual(await missingTemplates(installed.record), ["web_nothreads_debug.zip"])
})

test("a template server that refuses ranges gets the whole archive, checked against its SHA-512; a template that does not match its pin installs nothing", async (t) => {
  const editor = zip([{ name: "Godot_v9.9.9-stable_linux.x86_64", data: "#!/bin/sh\necho 'NURELCODE_GODOT 9.9.9.stable'\n", mode: 0o100755 }])
  const template = Buffer.from("web".repeat(1000))
  const tpz = zip([{ name: "templates/web_nothreads_debug.zip", data: template }])
  const served = await release(t, { "Godot_v9.9.9-stable_linux.x86_64.zip": editor, "templates.tpz": tpz }, { ranges: false })
  const pin = (sha256) => ({ version: "9.9.9", build: "9.9.9.stable", label: "Godot 9.9.9", sources: [`${served.base}/release`],
    archives: { "linux-x64": { file: "Godot_v9.9.9-stable_linux.x86_64.zip", executable: "Godot_v9.9.9-stable_linux.x86_64", bytes: editor.length, sha512: digest("sha512", editor) } },
    templates: { file: "templates.tpz", bytes: tpz.length, sha512: digest("sha512", tpz), entries: [{ name: "templates/web_nothreads_debug.zip", bytes: template.length, sha256 }] } })
  const options = { platform: "linux", arch: "x64" }
  await assert.rejects(installGodot({ ...options, env: { HOME: await folder(t) }, pin: pin("0".repeat(64)) }), /does not match its pinned checksum \(SHA-256/)
  const progress = []
  const installed = await installGodot({ ...options, env: { HOME: await folder(t) }, pin: pin(digest("sha256", template)), progress: (line) => progress.push(line) })
  assert.equal(installed.record.templates.by, "archive")
  assert.ok(progress.some((line) => /^Range requests failed \(127\.0\.0\.1.*HTTP 200\); downloading the whole export template archive instead/.test(line)), progress.join("\n"))
})

test("the zip reader refuses paths that leave its folder and archives it cannot read", async (t) => {
  const work = await folder(t)
  const reader = (bytes) => ({ size: bytes.length, read: async (start, end) => bytes.subarray(start, end) })
  const entries = await zipEntries(reader(zip([{ name: "a/" }, { name: "a/b.txt", data: "hi" }])))
  assert.deepEqual(entries.map((entry) => [entry.name, entry.directory, entry.size]), [["a/", true, 0], ["a/b.txt", false, 2]])
  await assert.rejects(zipEntries(reader(Buffer.from("not a zip"))), /not a zip archive/)
  await assert.rejects(extractEntry(reader(Buffer.alloc(0)), { name: "../escape.txt", mode: 0o100644 }, work), /outside its folder/)
  await assert.rejects(extractEntry(reader(Buffer.alloc(0)), { name: "link", mode: 0o120777 }, work), /holds a link/)
})

test("workflow_godot refuses what it does not take before Godot starts: unknown keys, keys its action does not read, a project it cannot find, a script that is not a main loop", async (t) => {
  const root = await workspace(t)
  assert.match(godotArgsRefusal({ action: "check", renders: {} }), /no argument renders: it takes action, path, script, args, scene, frames, track, play, question, lens, probe, actions, wait_ms, interval_ms, width, height, query, kind, timeout_seconds\. Nothing ran/)
  assert.match(godotArgsRefusal({ action: "check", task_id: "task-x" }), /no argument task_id/)
  assert.equal(godotArgsRefusal({ action: "export", task_id: "task-x" }, { taskID: true }), undefined)
  assert.match(godotArgsRefusal({ action: "check", question: "?" }), /question is not read by action check, which takes path, timeout_seconds/)
  assert.match(godotArgsRefusal({ action: "script", script: "a.gd", frames: 2, lens: "look" }), /frames, lens are not read by action script/)
  // export takes the shot arguments of workflow_app_view that fit a game canvas, and refuses the page-only ones.
  assert.equal(godotArgsRefusal({ action: "export", wait_ms: 3000, interval_ms: 250, width: 960, height: 540 }), undefined)
  assert.match(godotArgsRefusal({ action: "export", actions: [{ type: "click", selector: "#play" }] }), /canvas.*integer x and y/)
  assert.match(godotArgsRefusal({ action: "export", hide: [".hud"], overlays: "as-is", scale: 2 }), /no argument hide, overlays, scale/)
  assert.match(godotArgsRefusal({ action: "check", wait_ms: 3000 }), /wait_ms is not read by action check/)
  assert.match(godotArgsRefusal({ action: "export", track: "Player" }), /track is not read/)
  const replay = { action: "audit", track: "Player", frames: 45 }
  assert.deepEqual((await planGodot(root, { ...replay, args: ["--play", "ui_right:30,-:15"] })).args, ["--play", "ui_right:30,-:15", "--track=Player"])
  await assert.rejects(planGodot(root, { ...replay, args: ["--track=Other"] }), /track only once/)
  await assert.rejects(planGodot(root, { action: "audit", args: ["--watch", ".:score"] }), /require track/)
  await assert.rejects(planGodot(root, { ...replay, args: ["--realtime=1"] }), /without a value/)
  await assert.rejects(planGodot(root, { ...replay, args: ["--realtime", "--realtime"] }), /once/)
  await assert.rejects(planGodot(root, { ...replay, args: ["--ply", "ui_right:30"] }), /Unknown audit argument --ply/)
  await assert.rejects(planGodot(root, { ...replay, args: ["--play", "--markers", "A,B"] }), /--play needs a value/)
  await assert.rejects(planGodot(root, { ...replay, play: "" }), /play takes a nonempty string/)
  await assert.rejects(planGodot(root, { action: "export", actions: [{ type: "down", key: "ui_right" }] }), /Unknown key ui_right.*ArrowRight/)
  await assert.rejects(planGodot(root, { action: "export", wait_ms: 20000 }), /wait_ms is 0-10000 ms after the engine starts/)
  await assert.rejects(planGodot(root, { action: "build" }), /action is one of check, script, scene, export, audit, test/)
  await assert.rejects(planGodot(root, { action: "check", path: "nowhere" }), /There is no folder nowhere/)
  await assert.rejects(planGodot(root, { action: "check", path: ".." }), /outside your folder/)
  await assert.rejects(planGodot(root, { action: "check", path: "game/tools" }), /holds no project\.godot\. A Godot 4 project starts with a project\.godot such as: config_version=5/)
  assert.equal((await planGodot(root, { action: "check" })).project, path.join(root, "game"), "the one project below the folder")
  assert.equal((await planGodot(root, { action: "check", path: "game/project.godot" })).shown, "game")
  await mkdir(path.join(root, "other"))
  await writeFile(path.join(root, "other", "project.godot"), "config_version=5\n")
  await assert.rejects(planGodot(root, { action: "check" }), /Several Godot projects are here \(game, other\): name one in path/)
  await assert.rejects(planGodot(root, { action: "script", path: "game", script: "game/player.gd" }), /The script extends CharacterBody2D\. A workflow_godot script runs as Godot's main loop, so it extends SceneTree/)
  await assert.rejects(planGodot(root, { action: "script", path: "game", script: "player.gd" }), /There is no script player\.gd: give its path from your folder, or res:\/\/ in the project/)
  assert.equal((await planGodot(root, { action: "script", path: "game", script: "class_name Builder extends SceneTree\nfunc _initialize():\n\tquit()\n" })).script.shown, "inline script")
  await assert.rejects(planGodot(root, { action: "script", path: "game", script: "extends Node\nfunc _ready():\n\tpass\n" }), /extends Node\. .*never Node/)
  await assert.rejects(planGodot(root, { action: "script", path: "game", script: "build.py" }), /names a \.gd file/)
  await assert.rejects(planGodot(root, { action: "script", path: "game", script: "missing.gd" }), /There is no script missing\.gd/)
  assert.equal((await planGodot(root, { action: "script", path: "game", script: "res://tools/build.gd" })).script.shown, "res://tools/build.gd")
  assert.equal((await planGodot(root, { action: "script", path: "game", script: "game/tools/build.gd" })).script.shown, "res://tools/build.gd", "a path from the caller's folder names the same file")
  await assert.rejects(planGodot(root, { action: "scene", path: "game", scene: "res://nope.tscn" }), /There is no res:\/\/nope\.tscn/)
  await assert.rejects(planGodot(root, { action: "scene", path: "game", scene: "player.gd" }), /scene takes a \.tscn or \.tres file/)
  assert.equal((await planGodot(root, { action: "audit", path: "game" })).scene.res, "res://main.tscn", "the main scene by default")
  await assert.rejects(planGodot(root, { action: "export", path: "game", frames: 9 }), /frames is 1-8 screenshots for export/)
  for (const args of [["--out", "/tmp/x.json"], ["--out=/tmp/x.json"]]) await assert.rejects(planGodot(root, { action: "audit", path: "game", args }), /--out is NurelCode's/)
  await assert.rejects(planGodot(root, { action: "check", path: "game", timeout_seconds: 5 }), /timeout_seconds is 10-1800/)
  // The tool's shared definition offers every argument, task_id only to main.
  const chain = new Proxy(function () {}, { get: () => chain, apply: () => chain })
  assert.deepEqual(Object.keys(godotTool(chain).args), ["action", "path", "script", "args", "scene", "frames", "track", "play", "question", "lens", "probe", "actions", "wait_ms", "interval_ms", "width", "height", "query", "kind", "timeout_seconds"])
  assert.ok("task_id" in godotTool(chain, { taskID: true }).args)
  assert.match(godotTool(chain).description, /move_and_slide\(\) without arguments.*instantiate\(\).*signal\.connect\(callable\).*InputMap.*_physics_process/)
  assert.match(godotTool(chain).description, /Look up Godot APIs with action docs before writing code or browsing; it answers for the installed 4\.7\.2\./)
})

test("check imports once and reuses a fresh import, loads changed files first, and returns Godot's errors with file and line, the Godot 3 idioms with their Godot 4 forms and the files the import made", async (t) => {
  const root = await workspace(t, { ignore: false })
  const fake = await fakeGodot(t)
  await writeFile(path.join(root, "game", "tools", "build.gd"), "extends SceneTree\n\nfunc _initialize() -> void:\n\tprint(1)\n\tquit()\n")
  await writeFile(path.join(root, "game", "old.gd"), "extends KinematicBody2D\nBROKEN\nexport var speed = 3\nonready var sprite = $Sprite # yield( in a comment\n\nfunc _ready():\n\tyield(get_tree(), \"idle_frame\")\n\t$Area.connect(\"body_entered\", self, \"_on_body\")\n\tvar e = load(\"res://e.tscn\").instance()\n\tprint(\"KinematicBody is only text here\")\n")
  const first = await godot(t, root, { action: "check" }, { fake })
  assert.equal(first.import.startsWith("imported in"), true)
  assert.deepEqual(first.checked, { scripts: 3, scenes: 1 })
  assert.deepEqual(first.failed, ["res://old.gd"])
  assert.deepEqual(first.errors, ["res://old.gd:2: Parse Error: Unexpected identifier BROKEN.", "res://old.gd:9: res://e.tscn cannot load: there is no such file"])
  assert.deepEqual(first.godot3, ["res://old.gd:1: KinematicBody2D → CharacterBody2D", "res://old.gd:3: export var → @export var name: Type (@export_range(0, 10) for a range)", "res://old.gd:4: onready var → @onready var",
    "res://old.gd:7: yield(...) → await a signal: await get_tree().create_timer(0.5).timeout, await $Player.died",
    "res://old.gd:8: connect(\"signal\", object, \"method\") → signal_name.connect(object.method), or connect(\"signal\", object.method)", "res://old.gd:9: .instance() → .instantiate()"])
  assert.match(first.use, /Godot 3; Godot 4\.7 rejects or changes them/)
  assert.match(first.made, /^Godot made 3 files beside their sources \(.*old\.gd\.uid.*\); they belong in the repository/)
  assert.match(first.note, /Add \.godot\/ to the project's \.gitignore.*Fix each file's first error first/)
  // Changed and new files are loaded first.
  assert.equal((await fake.calls()).find((line) => line.startsWith("listed ")), "listed res://old.gd res://tools/build.gd res://player.gd res://main.tscn")
  const second = await godot(t, root, { action: "check" }, { fake })
  assert.equal(second.import, "fresh")
  assert.equal((await fake.calls()).filter((line) => line.includes("--import")).length, 1, "a fresh import is reused")
  // A damaged or unreadable marker means the import is not fresh: it runs again and writes a new one.
  const marker = path.join(root, "game", ".godot", "nurelcode-import.json")
  const fresh = await readFile(marker, "utf8")
  await writeFile(marker, fresh.slice(0, 20))
  assert.match((await godot(t, root, { action: "check" }, { fake })).import, /^imported in/)
  assert.equal(JSON.parse(await readFile(marker, "utf8")).files, JSON.parse(fresh).files)
  await chmod(marker, 0)
  assert.match((await godot(t, root, { action: "check" }, { fake })).import, /^imported in/)
  assert.equal((await godot(t, root, { action: "check" }, { fake })).import, "fresh", "the new marker reads")
  assert.equal((await fake.calls()).filter((line) => line.includes("--import")).length, 3)
  assert.ok((await fake.calls()).filter((line) => !line.startsWith("listed ")).every((line) => line.startsWith("--headless --log-file ")), "every run is headless with its own log")
  await writeFile(path.join(root, "game", "new.gd"), "extends Node\n")
  assert.match((await godot(t, root, { action: "check" }, { fake })).import, /^imported in/, "an added file makes the import stale")
  await rm(path.join(root, "game", "old.gd"))
  const clean = await godot(t, root, { action: "check" }, { fake })
  assert.deepEqual([clean.failed, clean.errors, clean.godot3], [[], [], undefined])
  assert.doesNotMatch(first.note, /action docs/)
  // A name Godot does not know points to docs, where the real one is.
  await writeFile(path.join(root, "game", "net.gd"), "extends Node\n# GUESSED\nvar server = WebSocketServer.new()\n")
  const guessed = await godot(t, root, { action: "check" }, { fake })
  assert.deepEqual(guessed.errors, ["res://net.gd:3: Parse Error: Identifier \"WebSocketServer\" not declared in the current scope."])
  assert.match(guessed.note, /Some names are not Godot's: look each up with action docs \(its class, or Class\.member\) instead of guessing\./)
})

test("check imports again for a new model, a missing .import or a changed texture, names the .import files to commit, and does not retry a file Godot cannot import until it changes", async (t) => {
  const root = await workspace(t)
  const fake = await fakeGodot(t)
  const imports = async () => (await fake.calls()).filter((line) => line.includes("--import")).length
  const check = () => godot(t, root, { action: "check" }, { fake })
  assert.match((await check()).import, /^imported in/)
  assert.equal((await check()).import, "fresh")
  // A model merged in: imported, and its .import named as one to commit.
  await mkdir(path.join(root, "game", "models"), { recursive: true })
  await writeFile(path.join(root, "game", "models", "plane.glb"), "glTF")
  const merged = await check()
  assert.match(merged.import, /^imported in/)
  assert.match(merged.made, /\(models\/plane\.glb\.import\); they belong in the repository: commit them with your work\. The 1 \.import file is how Godot loads the art \(models, textures, sounds, fonts\): without them in the commit, main's Godot cannot load those assets as you do\.$/)
  assert.equal((await check()).import, "fresh")
  // A .import that went missing (a checkout without it) makes the import stale.
  await rm(path.join(root, "game", "models", "plane.glb.import"))
  assert.match((await check()).import, /^imported in/)
  await stat(path.join(root, "game", "models", "plane.glb.import"))
  // So does a texture changed in place, even with the same size and an older time.
  await writeFile(path.join(root, "game", "skin.png"), "png1")
  assert.match((await check()).import, /^imported in/)
  await writeFile(path.join(root, "game", "skin.png"), "png2")
  await utimes(path.join(root, "game", "skin.png"), 1000, 1000)
  assert.match((await check()).import, /^imported in/)
  assert.equal((await check()).import, "fresh")
  // And a lost import cache.
  await rm(path.join(root, "game", ".godot", "imported"), { recursive: true })
  assert.match((await check()).import, /^imported in/)
  // A file the import cannot import is named, then left alone until it changes.
  await writeFile(path.join(root, "game", "models", "broken.glb"), "UNIMPORTABLE")
  const broken = await check()
  assert.deepEqual(broken.notImported, ["res://models/broken.glb"])
  assert.match(broken.note, /Godot's import made no \.import for 1 file \(notImported\), so nothing can load it: fix or replace it and check again\. No errors; 1 warning \(notImported\)\.$/)
  // Unchanged, it is not imported again, and still named with its warning.
  const before = await imports()
  const cached = await check()
  assert.equal(cached.import, "fresh")
  assert.deepEqual(cached.notImported, ["res://models/broken.glb"])
  assert.match(cached.note, /Godot's import made no \.import for 1 file \(notImported\), so nothing can load it: fix or replace it and check again\. No errors; 1 warning \(notImported\)\.$/)
  assert.equal(await imports(), before)
  await writeFile(path.join(root, "game", "models", "broken.glb"), "glTF fixed")
  assert.match((await check()).import, /^imported in/)
  // A folder Godot ignores (.gdignore) is not the import's business.
  await mkdir(path.join(root, "game", "art-source"), { recursive: true })
  await writeFile(path.join(root, "game", "art-source", ".gdignore"), "")
  await writeFile(path.join(root, "game", "art-source", "concept.png"), "png")
  assert.equal((await check()).import, "fresh")
  await stat(path.join(root, "game", "art-source", "concept.png.import")).then(() => assert.fail("an ignored folder was imported"), () => {})
})

test("a file dated in the future never hides another file's later change from the import's freshness", async (t) => {
  const root = await workspace(t)
  const fake = await fakeGodot(t)
  const check = () => godot(t, root, { action: "check" }, { fake })
  // A clock that runs ahead (a file copied from another machine) leaves one script a minute in the future.
  await writeFile(path.join(root, "game", "clock_anchor.gd"), "extends Node\n")
  await writeFile(path.join(root, "game", "main.gd"), "extends Node\n")
  const ahead = (Date.now() + 60_000) / 1000
  await utimes(path.join(root, "game", "clock_anchor.gd"), ahead, ahead)
  assert.match((await check()).import, /^imported in/)
  assert.equal((await check()).import, "fresh")
  await writeFile(path.join(root, "game", "main.gd"), "extends Node\nfunc _ready():\n\tpass\n")
  assert.match((await check()).import, /^imported in/, "an edit to a script after the future-dated file still makes the import stale")
  assert.equal((await check()).import, "fresh")
})

test("check fails a script or scene whose res:// paths cannot load: a file that is missing, or there but not imported, each with file and line", async (t) => {
  const root = await workspace(t)
  await mkdir(path.join(root, "game", "models", "planes"), { recursive: true })
  await writeFile(path.join(root, "game", "models", "planes", "paper_plane.glb"), "UNIMPORTABLE")
  await writeFile(path.join(root, "game", "models", "tree.glb"), "glTF")
  await writeFile(path.join(root, "game", "plane.gd"), [
    "extends Node3D", "",
    "const TREE := preload(\"res://models/tree.glb\")",
    "# var old = load(\"res://models/old.glb\")",
    "func _ready() -> void:",
    "\tvar plane: PackedScene = load(\"res://models/planes/paper_plane.glb\")",
    "\tvar sound = ResourceLoader.load('res://sounds/engine.ogg', \"AudioStream\")",
    "\tvar level = load(\"res://levels/%s.tscn\" % name)",
    "\tvar player = load(\"res://player.gd\")", ""].join("\n"))
  await writeFile(path.join(root, "game", "hangar.tscn"), "[gd_scene format=3]\n\n[ext_resource type=\"PackedScene\" path=\"res://models/hangar.glb\" id=\"1\"]\n\n[node name=\"Hangar\" type=\"Node3D\"]\n")
  const checked = await godot(t, root, { action: "check" })
  assert.deepEqual(checked.notImported, ["res://models/planes/paper_plane.glb"])
  assert.deepEqual(checked.failed.toSorted(), ["res://hangar.tscn", "res://plane.gd"])
  assert.deepEqual(checked.errors.toSorted(), [
    "res://hangar.tscn:3: res://models/hangar.glb cannot load: there is no such file",
    "res://plane.gd:6: res://models/planes/paper_plane.glb cannot load: the file is there but Godot has not imported it",
    "res://plane.gd:7: res://sounds/engine.ogg cannot load: there is no such file"])
  assert.deepEqual(checked.references, { paths: 5, unloadable: 3 }, "comments and formatted paths are not references")
  assert.match(checked.note, /A path that cannot load fails in the game too \("No loader found"\): add the file or fix the path;/)
  assert.doesNotMatch(checked.note, /No errors/)
})

test("check's references are calls in a script's code: a load in a comment or a string is not one, a # or an escaped quote inside a string does not start a comment", async (t) => {
  const root = await workspace(t)
  await writeFile(path.join(root, "game", "plane.gd"), [
    "extends Node",
    "const HELP = \"\"\"Call load(\"res://doc.png\") here",
    "# still the string's text: load(\"res://doc2.png\")\"\"\"",
    "func _ready() -> void:",
    "\tpass # removed load(\"res://models/retired.glb\")",
    "\tvar hash = load(\"res://a#b.png\")",
    "\tvar said = \"say \\\"hi\\\" # not a comment\"; var skin = load(\"res://skin.png\")",
    "\tprint('load(\"res://quoted.png\")')",
    "\tvar tail = preload('res://tail.ogg') # load(\"res://after.png\")", ""].join("\n"))
  const checked = await godot(t, root, { action: "check" })
  assert.deepEqual(checked.failed, ["res://plane.gd"], JSON.stringify(checked))
  assert.deepEqual(checked.errors, [
    "res://plane.gd:6: res://a#b.png cannot load: there is no such file",
    "res://plane.gd:7: res://skin.png cannot load: there is no such file",
    "res://plane.gd:9: res://tail.ogg cannot load: there is no such file"])
  assert.deepEqual(checked.references, { paths: 4, unloadable: 3 }, "main.tscn's player.gd and the three calls; nothing from comments or strings")
})

test("a project of resources alone has its ext_resource paths checked: a missing one fails the resource with file and line", async (t) => {
  const root = await workspace(t)
  const fake = await fakeGodot(t)
  await Promise.all(["main.tscn", "player.gd", "tools/build.gd"].map((name) => rm(path.join(root, "game", name))))
  await writeFile(path.join(root, "game", "skin.png"), "png")
  await writeFile(path.join(root, "game", "material.tres"), "[gd_resource type=\"StandardMaterial3D\" load_steps=3 format=3]\n\n[ext_resource type=\"Texture2D\" path=\"res://missing.png\" id=\"1\"]\n[ext_resource type=\"Texture2D\" path=\"res://skin.png\" id=\"2\"]\n\n[resource]\nalbedo_texture = ExtResource(\"1\")\nnormal_texture = ExtResource(\"2\")\n")
  const checked = await godot(t, root, { action: "check" }, { fake })
  assert.ok((await fake.calls()).some((line) => line.includes("--script") && line.includes("check.gd")), "check.gd ran")
  assert.deepEqual(checked.checked, { scripts: 0, scenes: 0 })
  assert.deepEqual(checked.failed, ["res://material.tres"], JSON.stringify(checked))
  assert.deepEqual(checked.errors, ["res://material.tres:3: res://missing.png cannot load: there is no such file"])
  assert.deepEqual(checked.references, { paths: 2, unloadable: 1 })
  assert.doesNotMatch(checked.note, /No errors/)
})

test("a project whose .gitignore ignores .import files is told main needs them", async (t) => {
  const root = await workspace(t)
  await writeFile(path.join(root, ".gitignore"), ".godot/\n*.import\n")
  await writeFile(path.join(root, "game", "plane.glb"), "glTF")
  const checked = await godot(t, root, { action: "check" })
  assert.match(checked.note, /The project's \.gitignore ignores plane\.glb\.import: un-ignore the \.import files \(main's Godot needs them to load the art\) and commit them\./)
})

test("script runs a SceneTree script with its arguments after --, reports what it wrote; an inline script runs from a scratch copy; a hang is stopped with its process group and an idle script error early", async (t) => {
  const root = await workspace(t)
  const fake = await fakeGodot(t)
  const ran = await godot(t, root, { action: "script", path: "game", script: "game/tools/build.gd", args: ["level.tscn", "notes.txt"] }, { fake })
  assert.deepEqual([ran.exitCode, ran.timedOut, ran.stdout, ran.errors, ran.note], [0, false, "ran build.gd level.tscn notes.txt", [], "Done."])
  assert.deepEqual(ran.written.sort(), ["res://level.tscn", "res://notes.txt"])
  assert.match((await fake.calls()).at(-1), /--script res:\/\/tools\/build\.gd -- level\.tscn notes\.txt$/)
  const inline = await godot(t, root, { action: "script", path: "game", script: "extends SceneTree\n\nfunc _initialize() -> void:\n\tquit()\n" }, { fake })
  assert.equal(inline.script, "inline script")
  assert.ok(!(await readdir(path.join(root, "game"))).some((name) => name.startsWith("inline")), "nothing is left in the project")
  const pid = path.join(root, "child.pid")
  const started = Date.now()
  const hung = await godot(t, root, { action: "script", path: "game", script: "res://tools/build.gd", args: ["hang", pid] }, { fake, deadline: Date.now() + 1500 })
  assert.equal(hung.timedOut, true)
  assert.match(hung.note, /stopped at the 120 s limit with its process group: a SceneTree script must end with quit\(\)/)
  assert.ok(Date.now() - started < 10000)
  const child = Number(await readFile(pid, "utf8"))
  assert.throws(() => process.kill(child, 0), /ESRCH/, "the script's child was stopped with it")
  const stalled = await godot(t, root, { action: "script", path: "game", script: "res://tools/build.gd", args: ["stall"] }, { fake })
  assert.deepEqual([stalled.stalled, stalled.timedOut], [true, false])
  assert.equal(stalled.ok, false)
  assert.deepEqual(stalled.errors, ["res://tools/build.gd:5: Invalid call. Nonexistent function 'foo' in base 'Nil'."])
  assert.match(stalled.note, /A script error stopped the script and Godot then sat idle/)
  // Stopped at the idle bound after the error (5 s), not at the script's time limit.
  assert.ok(stalled.seconds < LIMITS.timeoutSeconds.script / 2, `stopped after ${stalled.seconds} s, against a ${LIMITS.timeoutSeconds.script} s limit`)
})

test("a script's log is read from where it was last read, so an idle error after megabytes of output still ends the run early, and a log past its cap stops the run", async (t) => {
  const root = await workspace(t)
  const fake = await fakeGodot(t)
  const late = await godot(t, root, { action: "script", path: "game", script: "res://tools/build.gd", args: ["late"] }, { fake })
  assert.deepEqual([late.stalled, late.timedOut], [true, false])
  assert.ok(late.seconds < 20, `stopped after ${late.seconds} s, at the idle bound after the error`)
  const flood = await godot(t, root, { action: "script", path: "game", script: "res://tools/build.gd", args: ["flood"] }, { fake })
  assert.equal(flood.stalled, undefined)
  assert.match(flood.note, /^Godot's script printed more than 64 MB to its log, so NurelCode stopped it: print less/)
  assert.ok(flood.seconds < 20, `stopped after ${flood.seconds} s, not at the script's time limit`)
})

test("Godot's errors read as file:line lines from its output, a log or a page's console, without the load failures that only repeat them", () => {
  const output = ["\x1b[31mGodot Engine v4.7.2.stable.official - https://godotengine.org\x1b[0m", "[  50% ] first_scan_filesystem",
    "SCRIPT ERROR: Parse Error: Cannot assign a value of type \"String\" as \"int\".", "          at: GDScript::reload (res://typed.gd:4)",
    "ERROR: Failed to load script \"res://typed.gd\" with error \"Parse error\".", "   at: load (modules/gdscript/gdscript_resource_format.cpp:46)",
    "ERROR: res://broken.tscn:7 - Parse Error: [ext_resource] referenced non-existent resource at: res://nope.gd.", "   at: _printerr (scene/resources/resource_format_text.cpp:41)",
    "ERROR: deliberate error for console test", "   at: push_error (core/variant/variant_utility.cpp:1023)", "   GDScript backtrace (most recent call first):", "       [0] _ready (res://player.gd:7)",
    "WARNING: 5 ObjectDB instances were leaked at exit (run with `--verbose` for details).", "ERROR: 2 RID allocations of type 'P11GodotBody3D' were leaked at exit.",
    "WARNING: res://player.gd:3 - The variable is unused."]
  assert.deepEqual(parseErrors(output.join("\n")), {
    errors: ["res://typed.gd:4: Parse Error: Cannot assign a value of type \"String\" as \"int\".", "res://broken.tscn:7: Parse Error: [ext_resource] referenced non-existent resource at: res://nope.gd.",
      "res://player.gd:7: deliberate error for console test"],
    warnings: ["res://player.gd:3: The variable is unused."] })
  assert.deepEqual(parseErrors("SCRIPT ERROR: boom\n   at: _initialize (/tmp/x/inline-script.gd:3)", { inline: "/tmp/x/inline-script.gd" }).errors, ["inline script:3: boom"])
  assert.deepEqual(parseErrors("ERROR: Something engine-wide.\n   at: f (core/x.cpp:1)", { fallback: "res://a.gd" }).errors, ["res://a.gd: Something engine-wide."])
  // A load failure alone is the error.
  assert.deepEqual(parseErrors("ERROR: Failed loading resource: res://icon.png.\n   at: _load (core/io/resource_loader.cpp:317)", { fallback: "res://main.tscn" }).errors, ["res://main.tscn: Failed loading resource: res://icon.png."])
  // A web build's other console errors and uncaught exceptions count too, by their first line.
  assert.deepEqual(pageErrors(["ERROR: boom", "   at: push_error (core/x.cpp:1)", "       [0] _ready (res://player.gd:7)", "Uncaught RuntimeError: memory access out of bounds"], ["RuntimeError: unreachable\n    at index.wasm"]).errors,
    ["res://player.gd:7: boom", "Uncaught RuntimeError: memory access out of bounds", "RuntimeError: unreachable"])
})

test("the Godot 3 lint finds each idiom with its Godot 4 form, in scripts and scenes, and skips comments and strings", () => {
  const found = (source, file = "res://a.gd") => lintGodot3(source, file).map((hit) => hit.found)
  assert.deepEqual(found("tool\nextends Spatial\nvar a := PoolStringArray()\nfunc f(c: Camera, s: Sprite) -> Area:\n\tvar t = Tween.new()\n\tif x.empty(): update()\n\tvelocity = move_and_slide_with_snap(v, s)\n"),
    ["tool", "Spatial", "PoolStringArray", "Camera", "Sprite", "Area", "a Tween node", ".empty()", "move_and_slide_with_snap(...)"])
  assert.deepEqual(found("x = stepify(a, 0.5) + rad2deg(b) + OS.get_ticks_msec()\nremote func hit():\n\tpass\nvar d = JSON.parse(text)\nvar f = File.new()\n"),
    ["rad2deg()", "stepify()", "OS.get_ticks_msec()", "remote func", "JSON.parse() or parse_json()", "File"])
  assert.deepEqual(found("var camera := Camera3D.new()\nvar area = $Area3D # Spatial yield( KinematicBody\nprint(\"setget yield( Spatial\")\nmove_and_slide()\nvelocity = velocity.move_toward(Vector2.ZERO, 10)\n"), [], "Godot 4 code, comments and strings")
  assert.deepEqual(lintGodot3("[gd_scene load_steps=3 format=2]\n\n[node name=\"P\" type=\"KinematicBody2D\"]\n[node name=\"S\" type=\"Sprite\" parent=\".\"]\n[node name=\"C\" type=\"CharacterBody2D\" parent=\".\"]\n", "res://p.tscn"),
    [{ at: "res://p.tscn:1", found: "format=2", use: "Godot 4's format=3: build the scene again with Godot 4 node types (a builder script, or edit it)" },
      { at: "res://p.tscn:3", found: "KinematicBody2D", use: "CharacterBody2D" }, { at: "res://p.tscn:4", found: "Sprite", use: "Sprite2D" }])
})

test("scene reads a .tscn without Godot: its tree, scripts, instances, shapes and connections, and the problems it shows", async (t) => {
  const text = `[gd_scene load_steps=6 format=3 uid="uid://abc"]

[ext_resource type="Script" uid="uid://s1" path="res://player.gd" id="1_p"]
[ext_resource type="PackedScene" path="res://enemy.tscn" id="2_e"]
[ext_resource type="Texture2D" path="res://missing.png" id="3_m"]
[ext_resource type="Script" path="res://hud.gd" id="4_h"]

[sub_resource type="RectangleShape2D" id="RectangleShape2D_a"]

[node name="Level" type="Node3D"]
script = ExtResource("4_h")

[node name="Player" type="CharacterBody2D" parent="." groups=["players", "actors"]]
script = ExtResource("1_p")

[node name="Shape" type="CollisionShape2D" parent="Player"]
shape = SubResource("RectangleShape2D_a")

[node name="Wall" type="StaticBody2D" parent="."]

[node name="Bare" type="CollisionShape2D" parent="Wall"]

[node name="Enemy" parent="." instance=ExtResource("2_e")]

[node name="Lost" type="Node2D" parent="Nowhere"]

[connection signal="body_entered" from="Player" to="." method="_on_body_entered"]
[connection signal="died" from="Enemy" to="Player" method="_on_enemy_died"]
[connection signal="hit" from="Player" to="Enemy" method="_on_hit"]
`
  const summary = sceneSummary(text, { file: "res://level.tscn", missing: new Set(["res://missing.png"]),
    scripts: new Map([["res://player.gd", "extends CharacterBody2D\n\nfunc _on_enemy_died() -> void:\n\tpass\n"], ["res://hud.gd", "extends Node2D\n"]]) })
  assert.deepEqual({ ...summary, tree: undefined }, { scene: "res://level.tscn", format: 3, nodes: 7, tree: undefined,
    connections: ["Player.body_entered → .:_on_body_entered", "Enemy.died → Player:_on_enemy_died", "Player.hit → Enemy:_on_hit"], missing: ["res://missing.png (Texture2D)"],
    warnings: ["Nowhere/Lost: its parent Nowhere is not in the scene", "Wall/Bare (CollisionShape2D) has no shape set",
      "Level is a Node3D, but its script res://hud.gd extends Node2D", "the body_entered connection from Player calls _on_body_entered, which res://hud.gd does not define"] })
  assert.equal(summary.tree, ["Level (Node3D) script res://hud.gd", "  Player (CharacterBody2D) script res://player.gd groups [\"players\", \"actors\"]", "    Shape (CollisionShape2D) shape RectangleShape2D",
    "  Wall (StaticBody2D)", "    Bare (CollisionShape2D)", "  Enemy (instance of res://enemy.tscn)", "    Lost (Node2D)"].join("\n"), "a node under a missing parent sits at that parent's depth")
  assert.deepEqual(sceneSummary("[gd_resource type=\"Theme\" format=3]\n\n[ext_resource type=\"FontFile\" path=\"res://gone.ttf\" id=\"1\"]\n", { file: "res://theme.tres", missing: new Set(["res://gone.ttf"]) }),
    { resource: "res://theme.tres", type: "Theme", format: 3, resources: 1, subresources: 0, missing: ["res://gone.ttf (FontFile)"], warnings: [] })
  assert.throws(() => sceneSummary("not a scene", { file: "res://x.tscn" }), /not a text scene or resource/)
  // A method name an agent wrote is matched as text: "on_hit(" once threw and broke the whole check.
  const odd = sceneSummary("[gd_scene format=3]\n\n[ext_resource type=\"Script\" path=\"res://player.gd\" id=\"1_p\"]\n\n[node name=\"Player\" type=\"Node2D\"]\nscript = ExtResource(\"1_p\")\n\n"
    + "[connection signal=\"hit\" from=\".\" to=\".\" method=\"on_hit(\"]\n[connection signal=\"died\" from=\".\" to=\".\" method=\"a.*\"]\n",
  { file: "res://odd.tscn", scripts: new Map([["res://player.gd", "extends Node2D\n\nfunc abc() -> void:\n\tpass\n"]]) })
  assert.deepEqual(odd.warnings, ["the hit connection from . calls on_hit(, which res://player.gd does not define", "the died connection from . calls a.*, which res://player.gd does not define"])
  // The action reads it from the project, its scripts and missing files included, with no Godot.
  const root = await workspace(t)
  const read = await runGodot({ workspace: root, directory: root, args: { action: "scene", scene: "res://main.tscn" }, find: async () => { throw new Error("no Godot is needed") } })
  assert.deepEqual([read.action, read.project, read.nodes, read.warnings], ["scene", "game", 3, ["Player/Shape (CollisionShape2D) has no shape set"]])
})

test("export adds a no-threads Web preset when the project has none, builds into the workspace's .nurel/godot/web (newest kept), serves it on loopback and hands it to the shot", async (t) => {
  const root = await workspace(t)
  const fake = await fakeGodot(t)
  const shots = []
  // The shot as the app view takes it, fetching the served build to prove it is there.
  const shoot = async (options) => {
    const page = await fetch(options.url)
    const wasm = await fetch(options.url.replace("index.html", "index.wasm"))
    const escape = await fetch(options.url.replace("index.html", "..%2f..%2f..%2fcalls.log"))
    shots.push({ ...options, page: await page.text(), wasm: wasm.headers.get("content-type"), escape: escape.status })
    const saved = await saveFrames(root, [Buffer.from("png")])
    return { id: path.basename(saved.files[0], ".png"), files: saved.files,
      fields: { url: options.url, question: options.args.question ?? null, description: "A red box on a green floor.", consoleErrors: ["ERROR: boom", "   at: push_error (core/x.cpp:1)", "       [0] _ready (res://player.gd:7)"], pageErrors: [] },
      result: { screenshot: path.relative(root, saved.files[0]), description: "A red box on a green floor.", subject: undefined, consoleErrors: ["ERROR: boom", "   at: push_error (core/x.cpp:1)", "       [0] _ready (res://player.gd:7)"],
        consoleWarnings: [], pageErrors: [], failedRequests: [] } }
  }
  const exported = await godot(t, root, { action: "export", question: "Is the box on the floor?", lens: "physical", frames: 2, probe: "window.__game?.report()" }, { fake, shoot, native: true })
  assert.equal(exported.preset, "Web")
  assert.match(exported.presetNote, /had no Web preset, so NurelCode added one \(no threads\); commit it/)
  const preset = await readFile(path.join(root, "game", "export_presets.cfg"), "utf8")
  assert.match(preset, /^\[preset\.0\]\n\nname="Web"\nplatform="Web"\n[\s\S]*variant\/thread_support=false\n$/)
  assert.match(exported.build, /^\.nurel\/godot\/web\/web-\d+-[0-9a-f]{8}\/index\.html$/)
  assert.equal(await readlink(path.join(root, ".nurel", "godot", "web", "current-game")), path.basename(path.dirname(exported.build)), "the project's link names its newest build, relative to its folder")
  assert.equal(exported.serve, "To let the user open the build in a browser, serve .nurel/godot/web/current-game (it follows the newest build): python3 -m http.server PORT --bind 127.0.0.1 --directory .nurel/godot/web/current-game, never cd into it. On another machine it opens at localhost only, never at this machine's network address (browsers start Godot web builds only in a secure context, https or localhost): o in /services opens it on the user's Mac through NurelCode's companion; else tell the user to run ssh -L PORT:localhost:PORT to this machine and open http://localhost:PORT.")
  assert.match((await fake.calls()).at(-1), /--export-debug Web \S+\/\.nurel\/godot\/web\/\.building-\d+-[0-9a-f]{8}\/index\.html$/, "a build is written under a hidden name")
  assert.deepEqual(exported.errors, ["res://player.gd:7: boom"])
  assert.match(exported.note, /logged errors in the browser/)
  assert.equal(shots[0].page, "<html>game</html>")
  assert.deepEqual([shots[0].wasm, shots[0].escape], ["application/wasm", 404])
  assert.match(shots[0].url, /^http:\/\/127\.0\.0\.1:\d+\/index\.html$/)
  assert.deepEqual({ ...shots[0].args, ready: undefined }, { question: "Is the box on the floor?", lens: "physical", probe: "window.__game?.report()", actions: undefined, frames: 2, wait_ms: 500, ready: undefined })
  assert.equal(shots[0].args.ready.timeoutMs, 60000, "the shot waits for the engine to start, at most a minute")
  // The shot arguments given pass on as given, wait_ms counted from the engine's start.
  await godot(t, root, { action: "export", wait_ms: 3000, interval_ms: 250, width: 960, height: 540, frames: 3 }, { fake, shoot, native: true })
  assert.deepEqual({ ...shots.at(-1).args, ready: undefined }, { question: undefined, lens: undefined, probe: undefined, actions: undefined, frames: 3, wait_ms: 3000, interval_ms: 250, width: 960, height: 540, ready: undefined })
  const recorded = (await listShots(root)).find((shot) => shot.id === exported.cite.slice("screens: ".length))
  assert.deepEqual([recorded.source, recorded.project, recorded.build], ["godot", "game", exported.build])
  // A second export keeps the preset; older builds go once there are more than the newest few.
  for (let index = 0; index < LIMITS.builds + 1; index++) await godot(t, root, { action: "export" }, { fake, shoot, native: true })
  assert.equal(await readFile(path.join(root, "game", "export_presets.cfg"), "utf8"), preset)
  const kept = await readdir(path.join(root, ".nurel", "godot", "web"))
  assert.deepEqual([kept.length, kept.includes("current-game")], [LIMITS.builds + 1, true])
  const newest = await readlink(path.join(root, ".nurel", "godot", "web", "current-game"))
  await writeFile(path.join(root, "game", "export-fails"), "")
  const failed = await godot(t, root, { action: "export" }, { fake, shoot, native: true })
  assert.equal(await readlink(path.join(root, ".nurel", "godot", "web", "current-game")), newest, "a failed export leaves the link on the last build")
  assert.deepEqual([failed.exitCode, failed.errors], [1, ["No export template found at the expected path: /x/web_nothreads_debug.zip"]])
  assert.match(failed.note, /Godot found no web export template/)
})

// The shot as the app view takes it, without looking: what export records.
const blindShot = (root) => async (options) => {
  const saved = await saveFrames(root, [Buffer.from("png")])
  return { id: path.basename(saved.files[0], ".png"), files: saved.files, fields: { url: options.url }, result: { screenshot: path.relative(root, saved.files[0]), consoleErrors: [], consoleWarnings: [], pageErrors: [], failedRequests: [] } }
}

test("pruning keeps the builds a live server works in or names in its command, and those a link names however it names them; the rest go", async (t) => {
  const root = await workspace(t)
  const fake = await fakeGodot(t)
  const web = path.join(root, ".nurel", "godot", "web")
  const build = async () => path.basename(path.dirname((await godot(t, root, { action: "export" }, { fake, shoot: blindShot(root), native: true })).build))
  // A real server listening on loopback, as /services lists it, in cwd with args on its command line.
  const serve = async (cwd, args = []) => {
    const child = spawn(process.execPath, ["-e", "require('node:http').createServer().listen(0, '127.0.0.1', () => console.log('up'))", ...args], { cwd, stdio: ["ignore", "pipe", "ignore"] })
    t.after(() => child.kill())
    await once(child.stdout, "data")
    return child
  }
  const listed = async () => (await readdir(web)).sort()
  const worked = await build()
  const inside = await serve(path.join(web, worked))
  const named = await build()
  await serve(root, [path.join(".nurel", "godot", "web", named)])
  const later = []
  for (let index = 0; index < LIMITS.builds + 1; index++) later.push(await build())
  // The oldest unused build went; the two in use stayed beyond the newest LIMITS.builds.
  assert.deepEqual(await listed(), [worked, named, ...later.slice(1), "current-game"].sort())
  // Another project's link, written absolute, keeps the build it names.
  await symlink(path.join(web, later[1]), path.join(web, "current"))
  const newer = await build()
  assert.deepEqual(await listed(), [worked, named, ...later.slice(1), newer, "current", "current-game"].sort())
  assert.equal(await readlink(path.join(web, "current-game")), newer)
  // Once its server has stopped, a build is unused and goes like any other.
  inside.kill()
  await once(inside, "exit")
  const last = await build()
  assert.deepEqual(await listed(), [named, later[1], later.at(-1), newer, last, "current", "current-game"].sort())
})

test("each project in the workspace has its own link, a coder's checkout none; a build still being written is never pruned, one a crash left is", async (t) => {
  const root = await workspace(t)
  const fake = await fakeGodot(t)
  const web = path.join(root, ".nurel", "godot", "web")
  await cp(path.join(root, "game"), path.join(root, "demo"), { recursive: true })
  await writeFile(path.join(root, "project.godot"), "config_version=5\n")
  const checkout = path.join(root, ".nurel", "worktrees", "task-0123456789abcdef0123456789abcdef")
  await cp(path.join(root, "game"), path.join(checkout, "game"), { recursive: true })
  const writing = `.building-${Date.now()}-0123abcd`
  const crashed = `.building-${Date.now() - 2 * 3600 * 1000}-4567abcd`
  for (const name of [writing, crashed]) await mkdir(path.join(web, name), { recursive: true })
  const exported = {}
  for (const project of ["game", "demo", "."]) exported[project] = await godot(t, root, { action: "export", path: project }, { fake, shoot: blindShot(root), native: true })
  const coder = await godot(t, root, { action: "export", path: "game" }, { fake, shoot: blindShot(root), native: true, directory: checkout })
  const builds = (project) => path.basename(path.dirname(exported[project].build))
  assert.deepEqual(await Promise.all(["current-game", "current-demo", "current"].map((name) => readlink(path.join(web, name)))), [builds("game"), builds("demo"), builds(".")])
  assert.deepEqual(["game", "demo", "."].map((project) => exported[project].serve.split(" ")[11]), [".nurel/godot/web/current-game", ".nurel/godot/web/current-demo", ".nurel/godot/web/current"])
  assert.equal(coder.serve, undefined, "a coder's build moves no link")
  assert.match(coder.build, /^\.nurel\/godot\/web\/web-\d+-[0-9a-f]{8}\/index\.html$/)
  const names = await readdir(web)
  assert.deepEqual([names.includes(writing), names.includes(crashed), names.filter((name) => name.startsWith(".link-")).length], [true, false, 0])
  await t.test("nested and hyphenated project folders keep separate current links", async () => {
    await Promise.all(["one/two", "one-two"].map((project) => cp(path.join(root, "game"), path.join(root, project), { recursive: true })))
    const first = await godot(t, root, { action: "export", path: "one/two" }, { fake, shoot: blindShot(root), native: true })
    const second = await godot(t, root, { action: "export", path: "one-two" }, { fake, shoot: blindShot(root), native: true })
    const targets = await Promise.all((await readdir(web)).filter((name) => name.startsWith("current")).map((name) => readlink(path.join(web, name))))
    assert.deepEqual([first, second].map((result) => targets.includes(path.basename(path.dirname(result.build)))), [true, true],
      "both projects must keep a link to their own completed build")
  })
})

test("a link that cannot follow the build is reported with its fix, never failing the export", async (t) => {
  const root = await workspace(t)
  const fake = await fakeGodot(t)
  const web = path.join(root, ".nurel", "godot", "web")
  await mkdir(path.join(web, "current-game"), { recursive: true })
  await writeFile(path.join(web, "current-game", "index.html"), "copied by hand")
  const exported = await godot(t, root, { action: "export" }, { fake, shoot: blindShot(root), native: true })
  assert.match(exported.build, /^\.nurel\/godot\/web\/web-\d+-[0-9a-f]{8}\/index\.html$/)
  assert.match(exported.cite, /^screens: /)
  assert.equal(exported.serve, ".nurel/godot/web/current-game could not follow this build (it is a folder, not NurelCode's link): remove .nurel/godot/web/current-game and export again.")
  assert.deepEqual((await readdir(web)).filter((name) => name.startsWith(".")), [], "its temporary link went")
  await rm(path.join(web, "current-game"), { recursive: true })
  const again = await godot(t, root, { action: "export" }, { fake, shoot: blindShot(root), native: true })
  assert.equal(await readlink(path.join(web, "current-game")), path.basename(path.dirname(again.build)))
})

test("a web build whose engine never starts, or says why it cannot, is reported with the console's last lines instead of shot as if it ran", { skip: !browser && "No browser here", timeout: 60000 }, async (t) => {
  const root = await workspace(t)
  const fake = await fakeGodot(t)
  // Godot's shell as it stands before startGame resolves: its status overlay up, the canvas unsized.
  await writeFile(path.join(root, "game", "page-fixture.html"), "<html><body><canvas></canvas><div id=\"status\">Loading</div><script>var Engine = {}; console.error(\"index.wasm: download stalled\")</script></body></html>")
  const started = Date.now()
  // No describer is asked about a loader: one here would fail on this registry, which does not exist.
  const stuck = await godot(t, root, { action: "export" }, { fake, registry: path.join(root, "no-registry.json"), startMs: 2000 })
  assert.equal(stuck.engine, "The engine did not start within 2 s; the console's last lines: index.wasm: download stalled")
  assert.match(stuck.description, /^Diagnostic only: The engine did not start within 2 s/)
  assert.equal((await listShots(root))[0].diagnostic, true)
  assert.match(stuck.note, /^The shot shows the page before the game ran/)
  assert.ok(Date.now() - started < 20000, "the wait is bounded")
  await writeFile(path.join(root, "game", "page-fixture.html"), "<html><body><canvas></canvas><div id=\"status\"><div id=\"status-notice\" style=\"display: block\">The following features required to run Godot projects on the Web are missing: WebGL2</div></div><script>var Engine = {}</script></body></html>")
  const failed = await godot(t, root, { action: "export" }, { fake, native: true, startMs: 30000 })
  assert.match(failed.engine, /^The engine failed to start: The following features required to run Godot projects on the Web are missing: WebGL2; the console logged no errors$/)
})

test("export imports what is new before it builds, and a resource the build or the page cannot load is an error, never a pass", async (t) => {
  const root = await workspace(t)
  const fake = await fakeGodot(t)
  await mkdir(path.join(root, "game", "models"))
  await writeFile(path.join(root, "game", "models", "plane.glb"), "glTF")
  await writeFile(path.join(root, "game", "export-log.txt"), "\x1b[91mERROR: No loader found for resource: res://models/tree.glb (expected type: PackedScene)\x1b[0m\n   at: _load (core/io/resource_loader.cpp:291)\n")
  const consoleErrors = ["USER ERROR: Failed loading resource: res://models/plane.glb.", "   at: load (core/io/resource_loader.cpp:300)"]
  const shoot = async (options) => {
    const saved = await saveFrames(root, [Buffer.from("png")])
    return { id: path.basename(saved.files[0], ".png"), files: saved.files, fields: { url: options.url, description: "A gray box where the plane should be.", consoleErrors, pageErrors: [] },
      result: { screenshot: path.relative(root, saved.files[0]), description: "A gray box where the plane should be.", consoleErrors, consoleWarnings: ["WARNING: Cannot open file 'res://music.ogg'."], pageErrors: [], failedRequests: [] } }
  }
  const exported = await godot(t, root, { action: "export" }, { fake, shoot, native: true })
  const calls = (await fake.calls()).filter((line) => line.startsWith("--headless"))
  assert.deepEqual(calls.map((line) => line.includes("--import") ? "import" : line.includes("--export-debug") ? "export" : "other"), ["import", "export"])
  assert.match(exported.made, /models\/plane\.glb\.import.*main's Godot cannot load those assets as you do\./)
  assert.deepEqual(exported.errors, ["Failed loading resource: res://models/plane.glb.", "No loader found for resource: res://models/tree.glb (expected type: PackedScene)", "Cannot open file 'res://music.ogg'."])
  assert.match(exported.note, /^The game could not load some resources: a model, texture or sound loads only once imported, and on main only with its \.import committed\. Run check/)
  // A second export of the same files does not import again.
  await godot(t, root, { action: "export" }, { fake, shoot, native: true })
  assert.equal((await fake.calls()).filter((line) => line.includes("--import")).length, 1)
})

test("export's frames are interval_ms apart in the browser, counted after the engine starts", { skip: !browser && "No browser here", timeout: 120000 }, async (t) => {
  const root = await workspace(t)
  // A page whose engine has started: Engine loaded, no status overlay, the canvas sized.
  const fake = await fakeGodot(t, { page: "<!doctype html><title>Game</title><body style=\"margin:0\"><canvas width=\"320\" height=\"240\"></canvas><script>var Engine = function () {}</script>" })
  const exported = await godot(t, root, { action: "export", frames: 3, interval_ms: 600, wait_ms: 0, width: 320, height: 240 }, { fake, native: true })
  const [shot] = await listShots(root)
  assert.equal(shot.intervalMs, 600, JSON.stringify(exported))
  assert.ok(shot.times[1] >= 600 && shot.times[2] - shot.times[1] >= 600, `frames at ${shot.times}`)
  assert.match(exported.motion, /taken at 0, \d+, \d+ ms/)
  assert.deepEqual(shot.viewport, { width: 320, height: 240 })
})

test("an existing Web preset is used by name and others are kept; a project without one gets the next index", () => {
  const existing = "[preset.0]\n\nname=\"Desktop\"\nplatform=\"macOS\"\n\n[preset.0.options]\n\n[preset.1]\n\nname=\"Browser\"\nplatform=\"Web\"\n\n[preset.1.options]\n\nvariant/thread_support=false\n"
  assert.deepEqual(webPreset(existing), { text: existing, name: "Browser", added: false })
  const added = webPreset("[preset.0]\n\nname=\"Web\"\nplatform=\"Windows Desktop\"\n\n[preset.0.options]\n")
  assert.equal(added.name, "Web (NurelCode)")
  assert.match(added.text, /\[preset\.0\.options\]\n\n\[preset\.1\]\n\nname="Web \(NurelCode\)"\nplatform="Web"/)
  assert.equal(webPreset("").text.startsWith("[preset.0]\n"), true)
})

test("audit and test read their scripts' reports against the contract and return the problems; without a test folder no Godot starts", async (t) => {
  const root = await workspace(t)
  const fake = await fakeGodot(t)
  await writeFile(path.join(root, "game", "audit-fixture.json"), JSON.stringify({ scene: "res://main.tscn", frames: 120, dimension: "3d", units: "m", floor: { level: 0, from: "Floor" },
    bodies: [{ path: "Crate", type: "RigidBody3D", start: [0, 3, 0], end: [0, 0.5, 0], moved: 2.5, sleeping: true },
      { path: "Ghost", type: "RigidBody3D", start: [1, 1, 0], end: [1, -30, 0], moved: 31, sleeping: false, fellThrough: true, belowFloor: 30, noCollisionShape: true, stillMoving: true },
      { path: "Plank", type: "RigidBody3D", start: { x: 2, y: 1, z: 0 }, end: { x: 2, y: 0.1, z: 0 }, moved: 0.9, sleeping: true, nonUniformScale: [3, 0.2, 1] }],
    overlaps: [{ a: "Floor", b: "Sunk", depth: 0.4 }, { a: "Cart", b: "Cart/Bumper", depth: 0.6, related: true }],
    navigation: [{ from: "Start", to: "Goal", reachable: true, length: 11 }, { from: "Goal", to: "Blocked", reachable: false, gap: 6.02 }, { from: "Blocked", to: "Nope", reachable: false, error: "No Node3D node named Nope in the scene." }],
    warnings: ["res://boom.gd:7: Cannot call method 'queue_free' on a null value."], checked: { bodies: 3 } }))
  const audited = await godot(t, root, { action: "audit", path: "game", frames: 120, args: ["--markers", "Start,Goal,Blocked,Nope"] }, { fake })
  assert.deepEqual({ ...audited, godot: undefined, project: undefined }, { godot: undefined, project: undefined, action: "audit", scene: "res://main.tscn", frames: 120, dimension: "3d", units: "m", bodies: 3, floor: "y = 0.00 from Floor",
    problems: ["Ghost (RigidBody3D) fell through the floor; has no collision shape, so nothing collides with it; is still moving after 120 frames: (1.00, 1.00, 0.00) → (1.00, -30.00, 0.00) m",
      "Plank (RigidBody3D) has a non-uniform scale (3.00, 0.20, 1.00), which physics shapes do not support: (2.00, 1.00, 0.00) → (2.00, 0.10, 0.00) m"],
    overlaps: ["Floor × Sunk by 0.400 m"], navigation: ["Goal → Blocked: unreachable, the route ends 6.02 m short of Blocked", "Blocked → Nope: No Node3D node named Nope in the scene."],
    warnings: ["res://boom.gd:7: Cannot call method 'queue_free' on a null value."], note: "Fix what the audit found and audit again; export with lens physical shows it too.",
    made: "Godot made 2 files beside their sources (player.gd.uid, tools/build.gd.uid); they belong in the repository: commit them with your work." }, "the first run imports, and says what the import made")
  assert.match((await fake.calls()).at(-1), /--script \S+\/src\/plugins\/godot\/audit\.gd -- --scene res:\/\/main\.tscn --frames 120 --out \S+report\.json --markers Start,Goal,Blocked,Nope$/)
  await writeFile(path.join(root, "game", "audit-fixture.json"), JSON.stringify({ scene: "res://main.tscn", error: "res://main.tscn did not load as a scene." }))
  assert.equal((await godot(t, root, { action: "audit", path: "game" }, { fake })).error, "res://main.tscn did not load as a scene.")
  // Optional fields: an off-mesh start, and a scene too big to check whole, whose clean result is
  // scoped to what was checked.
  await writeFile(path.join(root, "game", "audit-fixture.json"), JSON.stringify({ scene: "res://main.tscn", frames: 60, dimension: "2d", units: "px", bodies: [], overlaps: [], warnings: [],
    navigation: [{ from: "A", to: "B", reachable: true, length: 300 }], checked: { bodies: 300, pairs: 2000, skippedBodies: 12, skippedPairs: 0, incomplete: true } }))
  const scoped = await godot(t, root, { action: "audit", path: "game" }, { fake })
  assert.deepEqual([scoped.navigation, scoped.incomplete, scoped.note], ["all 1 routes connect", "The audit covered only part of the scene (12 bodies not fully checked): its lists may miss problems.",
    "No physics problems in what was checked; not fully checked: 12 bodies."])
  await writeFile(path.join(root, "game", "audit-fixture.json"), JSON.stringify({ scene: "res://main.tscn", frames: 60, dimension: "2d", units: "px", bodies: [], warnings: [],
    overlaps: [{ a: "Floor", b: "Crate", depthAtLeast: 3, unverified: true }, { a: "Wall", b: "Crate", depthAtLeast: 1.5 }], navigation: [{ from: "A", to: "B", reachable: false, gap: 40, gapFrom: 9530 }], checked: { bodies: 2, pairs: 1, skippedBodies: 0, skippedPairs: 0, incomplete: true } }))
  const partial = await godot(t, root, { action: "audit", path: "game" }, { fake })
  assert.deepEqual([partial.navigation, partial.overlaps, partial.incomplete], [["A → B: unreachable, the route ends 40.00 px short of B; off-mesh start, 9530.00 px from the mesh"], ["Floor × Crate touching, depth not verified (enumeration cut short)", "Wall × Crate by at least 1.500 px"],
    "The audit covered only part of the scene (the overlaps of Floor × Crate not fully checked): its lists may miss problems."])
  await rm(path.join(root, "game", "audit-fixture.json"))
  assert.equal((await godot(t, root, { action: "audit", path: "game" }, { fake })).error, "audit.gd wrote no report")
  const before = (await fake.calls()).length
  const none = await godot(t, root, { action: "test", path: "game" }, { fake })
  assert.deepEqual([none.total, (await fake.calls()).length], [0, before])
  assert.match(none.note, /^No tests: put them in res:\/\/test\/\*\*\/test_\*\.gd, each a script whose func test_x\(t\) checks with t\.ok/)
  await mkdir(path.join(root, "game", "test"))
  await writeFile(path.join(root, "game", "runner-fixture.json"), JSON.stringify({ total: 3, passed: 1, failed: 2, errors: 0, tests: [
    { script: "res://test/test_math.gd", name: "test_adds", status: "pass", ms: 0.1 }, { script: "res://test/test_math.gd", name: "test_rounds", status: "fail", message: "expected 3, got 2", line: 12, ms: 0.41 },
    { script: "res://test/test_async.gd", name: "test_waits", status: "timeout", message: "The test did not finish within 10000 ms.", ms: 10004.7 }] }))
  const tested = await godot(t, root, { action: "test", path: "game", args: ["--filter", "math"] }, { fake })
  assert.deepEqual([tested.total, tested.passed, tested.failed, tested.errored, tested.failures], [3, 1, 2, 0,
    ["res://test/test_math.gd:12 test_rounds: fail: expected 3, got 2 (0 ms)", "res://test/test_async.gd test_waits: timeout: The test did not finish within 10000 ms. (10005 ms)"]])
  assert.match((await fake.calls()).at(-1), /runner\.gd -- --dir res:\/\/test --out \S+results\.json --filter math$/)
  assert.deepEqual(parseTestResults(JSON.stringify({ error: "There is no folder res://nope." })), { error: "There is no folder res://nope." })
  const inconsistent = { total: 1, passed: 1, failed: 0, errors: 0, tests: [{ script: "broken.gd", name: "test_one", status: "fail" }] }
  assert.match(parseTestResults(JSON.stringify(inconsistent)).error, /incomplete/)
  assert.match(parseTestResults(JSON.stringify({ ...inconsistent, tests: [] })).error, /incomplete/)
  assert.equal(parseTestResults(JSON.stringify({ error: "script load failed", tests: [], total: 0, passed: 0, failed: 0, errors: 0 })).error, "script load failed")
  assert.deepEqual(parseTestResults(JSON.stringify({ total: 1 })), { error: "runner.gd's results are incomplete" })
  assert.deepEqual(parseAuditReport(JSON.stringify({ scene: "x", frames: 1 })), { error: "audit.gd's report is incomplete" })
})

test("a task's export shots reach its reviewer with what was seen and the console errors", async (t) => {
  const root = await folder(t)
  assert.equal(await reviewGodot(root, { taskID: "task-1" }), undefined)
  const saved = await saveFrames(root, [Buffer.from("png")])
  const id = path.basename(saved.files[0], ".png")
  await recordShot(root, id, { source: "godot", task: { id: "task-1" }, project: "game", question: "Is the box on the floor?", description: "A red box resting on a green floor.",
    consoleErrors: ["SCRIPT ERROR: Cannot call method 'get_name' on a null value.", "   at: _ready (res://player.gd:9)"], pageErrors: [] })
  const brief = await reviewGodot(root, { taskID: "task-1" })
  assert.match(brief, /^Web build shots of this task's Godot project \(workflow_godot export\)/)
  assert.match(brief, new RegExp(`- screens: ${id}, the web build of game exported .*asked "Is the box on the floor\\?"\\. Seen: A red box resting on a green floor\\. Console errors: res://player\\.gd:9: Cannot call method 'get_name' on a null value\\.`))
  assert.equal(await reviewGodot(root, { taskID: "task-2" }), undefined)
})

// Only SIGABRT says Godot aborted. A real one opens macOS's crash dialog, so the fake Godot's run is
// reported as ending on it: the one stand-in here for an outcome no test may cause.
test("results written before Godot aborts make a failed run, whose note hints at a double free only as a likely cause", async (t) => {
  const root = await workspace(t)
  await mkdir(path.join(root, "game", "test"))
  await writeFile(path.join(root, "game", "test", "test_one.gd"), "extends RefCounted\n\nfunc test_one(t) -> void:\n\tt.ok(true)\n")
  await writeFile(path.join(root, "game", "runner-fixture.json"), JSON.stringify({ total: 1, passed: 1, failed: 0, errors: 0,
    tests: [{ script: "res://test/test_one.gd", name: "test_one", status: "pass", ms: 1 }] }))
  const aborting = { settings: async () => undefined, run: async (options) => {
    const ran = await runBoundedCommand(options)
    return /(?:runner|audit)\.gd/.test(options.command) ? { ...ran, code: null, killedBy: "SIGABRT", passed: false } : ran
  } }
  const tested = await godot(t, root, { action: "test", path: "game" }, { machine: aborting })
  assert.deepEqual([tested.total, tested.passed, tested.failed, tested.errored], [1, 1, 0, 0], JSON.stringify(tested))
  assert.match(tested.error, /^Godot ended on SIGABRT during its test\. Godot aborted; in GDScript that is often an object freed twice or used after free\(\) .* it likely aborts again, and on macOS every abort shows the user a "Godot quit unexpectedly" dialog\.$/)
  assert.doesNotMatch(tested.note, /All tests pass/)
  await writeFile(path.join(root, "game", "audit-fixture.json"), JSON.stringify({ scene: "res://main.tscn", frames: 120, dimension: "3d", units: "m",
    bodies: [{ path: "Player", type: "CharacterBody3D" }], overlaps: [], warnings: [] }))
  const audited = await godot(t, root, { action: "audit", path: "game" }, { machine: aborting })
  assert.match(audited.error, /SIGABRT during its audit/)
  assert.match(audited.note, /incomplete/)
})

test("a failed import stops an audit or test before either can verify stale assets", async (t) => {
  const root = await workspace(t)
  await mkdir(path.join(root, "game", "test"))
  const machine = { settings: async () => undefined, run: async (options) => {
    assert.match(options.command, /--import/)
    return { passed: false, code: 1, stderr: "ERROR: Import failed" }
  } }
  for (const action of ["audit", "test"]) {
    const result = await godot(t, root, { action }, { machine })
    assert.match(result.error, /import failed/)
    assert.match(result.note, /No verification ran/)
  }
})

test("an inline --dir argument runs a custom test folder just like its split form", async (t) => {
  const root = await workspace(t)
  const fake = await fakeGodot(t)
  await mkdir(path.join(root, "game", "custom-tests"))
  await writeFile(path.join(root, "game", "custom-tests", "test_one.gd"), "extends Node\n\nfunc test_one(t) -> void:\n\tt.ok(true)\n")
  await writeFile(path.join(root, "game", "runner-fixture.json"), JSON.stringify({ total: 1, passed: 1, failed: 0, errors: 0,
    tests: [{ script: "res://custom-tests/test_one.gd", name: "test_one", status: "pass", ms: 1 }] }))
  const split = await godot(t, root, { action: "test", path: "game", args: ["--dir", "res://custom-tests"] }, { fake })
  assert.match((await fake.calls()).at(-1), /runner\.gd -- --out \S+results\.json --dir res:\/\/custom-tests$/)
  const inline = await godot(t, root, { action: "test", path: "game", args: ["--dir=res://custom-tests"] }, { fake })
  assert.match((await fake.calls()).at(-1), /runner\.gd -- --out \S+results\.json --dir=res:\/\/custom-tests$/, "no default --dir beside the inline one")
  assert.equal(split.total, 1, "the split form reaches the runner")
  assert.equal(inline.total, 1, "the inline form must not silently report No tests before running")
  // A timeout ends the run: the rest is listed as not run, and the result says verification is incomplete.
  const stopped = "test_stuck in res://custom-tests/test_one.gd timed out after 10000 ms and may still be running, so the runner stopped rather than run anything beside it."
  await writeFile(path.join(root, "game", "runner-fixture.json"), JSON.stringify({ total: 2, passed: 1, failed: 1, errors: 0, incomplete: true, notRun: [{ script: "res://custom-tests/test_two.gd", name: "test_late", reason: stopped }],
    tests: [{ script: "res://custom-tests/test_one.gd", name: "test_one", status: "pass", ms: 1 }, { script: "res://custom-tests/test_one.gd", name: "test_stuck", status: "timeout", ms: 10000 }] }))
  const timedOut = await godot(t, root, { action: "test", path: "game", args: ["--dir=res://custom-tests"] }, { fake })
  assert.deepEqual([timedOut.incomplete, timedOut.failures.length, timedOut.note], [`1 test not run (res://custom-tests/test_two.gd test_late) because ${stopped}`, 1,
    "Fix the failing tests (or the code they check) and test again; verification is incomplete too."])
  // Every test that ran passed, but the runner's limit cut the rest: never a passing suite.
  const capped = "The runner runs at most 2000 tests; they had all run before this one."
  await writeFile(path.join(root, "game", "runner-fixture.json"), JSON.stringify({ total: 1, passed: 1, failed: 0, errors: 0, incomplete: true,
    notRun: [{ script: "res://custom-tests/test_two.gd", name: "test_a", reason: capped }, { script: "res://custom-tests/test_two.gd", name: "test_b", reason: capped }],
    truncated: { maxTests: 2000, testsNotRun: 3, notRunUnlisted: 1 }, tests: [{ script: "res://custom-tests/test_one.gd", name: "test_one", status: "pass", ms: 1 }] }))
  const cut = await godot(t, root, { action: "test", path: "game", args: ["--dir=res://custom-tests"] }, { fake })
  assert.equal(cut.note, `The 1 test that ran passed; verification is incomplete: 3 tests not run (res://custom-tests/test_two.gd test_a, res://custom-tests/test_two.gd test_b) because ${capped}. Fix what stopped the run (or split the tests) and test again.`)
  assert.doesNotMatch(cut.note, /All tests pass/)
  // A run that left test scripts uninspected may list nothing as not run, and still says so.
  await writeFile(path.join(root, "game", "runner-fixture.json"), JSON.stringify({ total: 1, passed: 1, failed: 0, errors: 0, incomplete: true,
    truncated: { maxFound: 10000 }, tests: [{ script: "res://custom-tests/test_one.gd", name: "test_one", status: "pass", ms: 1 }] }))
  const unscanned = await godot(t, root, { action: "test", path: "game", args: ["--dir=res://custom-tests"] }, { fake })
  assert.equal(unscanned.note, "The 1 test that ran passed; verification is incomplete: the runner inspected only the first 10000 test scripts and folders, so others were never looked at. Fix what stopped the run (or split the tests) and test again.")
})

test("Godot's import cache is a dependency folder of task checkouts, so cleanup clears it instead of retaining the worktree", async (t) => {
  assert.ok(DEPENDENCY_FOLDERS.includes(".godot"))
  const patterns = taskArtifacts({}, ["**/.godot"])
  assert.deepEqual(patterns, ["**/.godot"])
  for (const name of [".godot/", "game/.godot/", "game/.godot/imported/icon.png-1.ctex"]) assert.equal(matchesArtifact(name, patterns), true, name)
  assert.equal(matchesArtifact("game/player.gd.uid", patterns), false, "a .uid file belongs in the commit")
  const root = await workspace(t, { ignore: false })
  await mkdir(path.join(root, "game", ".godot", "imported"), { recursive: true })
  await writeFile(path.join(root, "game", ".godot", "imported", "icon.ctex"), "cache")
  await verifyArtifactPaths(root, ["game/.godot/"], patterns)
  await assert.rejects(verifyArtifactPaths(root, ["game/.godot/"], []), /escapes its declared allowance/)
})

test("a web engine startup failure remains visible in the saved shot and reviewer handoff", async (t) => {
  const root = await workspace(t)
  const fake = await fakeGodot(t)
  const shoot = async (options) => {
    const saved = await saveFrames(root, [Buffer.from("png")])
    // app-shot currently exposes ready in result, while fields contain the persistent evidence.
    return { id: path.basename(saved.files[0], ".png"), files: saved.files,
      fields: { task: { id: "task-readiness" }, url: options.url, description: "Loading screen.", consoleErrors: [], pageErrors: [] },
      result: { screenshot: path.relative(root, saved.files[0]), description: "Loading screen.", ready: { timedOut: true, ms: 60000 },
        consoleErrors: [], consoleWarnings: [], pageErrors: [], failedRequests: [] } }
  }
  const exported = await godot(t, root, { action: "export" }, { fake, shoot, native: true })
  assert.match(exported.engine, /did not start/, "the exporting caller learns the startup failed")
  const review = await reviewGodot(root, { taskID: "task-readiness" })
  t.diagnostic(JSON.stringify({ engine: exported.engine, review }))
  assert.match(review, /did not start|failed to start|not run|timed out/i, "the later reviewer must learn that the game never started")
  assert.match(review, /diagnostic only, the game never ran \(The engine did not start within 60 s; the console logged no errors\)\. .*the game is unassessed: do not judge the game from them/)
  assert.doesNotMatch(review, /Seen: Loading screen/)
  const record = (await listShots(root)).find((shot) => shot.id === exported.cite.slice("screens: ".length))
  assert.deepEqual([record.diagnostic, record.warning, record.engine], [true, exported.engine, exported.engine], "/screens and the gallery show the warning")
  assert.match(record.description, /^Diagnostic only: The engine did not start within 60 s.*the game is unassessed\.$/)
  assert.equal(exported.description, record.description)
})

// Real Godot, when NurelCode's own or another is here (skipped otherwise, like real Blender).
const realGodot = { skip: !real && "No Godot here (nurelcode plugin add godot installs NurelCode's)", timeout: 180000 }

async function realWorkspace(t) {
  const root = await workspace(t)
  await writeFile(path.join(root, "game", "tools", "build.gd"), `extends SceneTree

func _initialize() -> void:
	var root := Node3D.new()
	root.name = "Level"
	var box := RigidBody3D.new()
	box.name = "Box"
	root.add_child(box)
	box.owner = root
	var packed := PackedScene.new()
	packed.pack(root)
	print("saved ", ResourceSaver.save(packed, "res://level.tscn"))
	root.free()
	quit()
`)
  return root
}

test("real Godot: a zero exit cannot hide script errors and a SceneTree can read a named autoload", realGodot, async (t) => {
  const root = await realWorkspace(t)
  const project = path.join(root, "game", "project.godot")
  await writeFile(project, await readFile(project, "utf8") + '\n[autoload]\nGameState="*res://state.gd"\n')
  await writeFile(path.join(root, "game", "state.gd"), "extends Node\nvar health := 100\n")
  const script = (body) => runGodot({ workspace: root, directory: root, args: { action: "script", script: `extends SceneTree\nfunc _initialize() -> void:\n\t${body}\n\tquit()\n` } })
  const failed = await script('push_error("probe failed")')
  assert.deepEqual([failed.exitCode, failed.ok], [0, false], JSON.stringify(failed))
  assert.match(failed.errors.join(" "), /probe failed/)
  const read = await script('print(root.get_node("GameState").health)')
  assert.deepEqual([read.ok, read.stdout], [true, "100"], JSON.stringify(read))
  assert.match(godotArgsRefusal({ action: "script", path: "tests/probe.gd" }), /Use script/)
})

test("real Godot: check compiles a tiny project, flags a Godot 3 file with its parse error, and a builder script writes a scene that scene then reads", realGodot, async (t) => {
  const root = await realWorkspace(t)
  const checked = await runGodot({ workspace: root, directory: root, args: { action: "check" } })
  assert.deepEqual([checked.failed, checked.errors, checked.note], [[], [], "No errors."], JSON.stringify(checked))
  await writeFile(path.join(root, "game", "old.gd"), "extends Node\n\nexport var speed = 3\n")
  const old = await runGodot({ workspace: root, directory: root, args: { action: "check" } })
  assert.deepEqual(old.failed, ["res://old.gd"])
  assert.match(old.errors[0], /^res:\/\/old\.gd:3: Parse Error: The "export" keyword was removed in Godot 4/)
  assert.deepEqual(old.godot3, ["res://old.gd:3: export var → @export var name: Type (@export_range(0, 10) for a range)"])
  await rm(path.join(root, "game", "old.gd"))
  const built = await runGodot({ workspace: root, directory: root, args: { action: "script", script: "res://tools/build.gd" } })
  assert.deepEqual([built.exitCode, built.errors, built.stdout], [0, [], "saved 0"], JSON.stringify(built))
  assert.ok(built.written.includes("res://level.tscn"))
  assert.match(built.scenes[0], /^res:\/\/level\.tscn: 2 nodes; Box \(RigidBody3D\) has no collision shape child/)
  const scene = await runGodot({ workspace: root, directory: root, args: { action: "scene", scene: "level.tscn" } })
  assert.equal(scene.tree, "Level (Node3D)\n  Box (RigidBody3D)")
})

// A builder that writes a tiny box model with Godot's own glTF writer, as an artist's export lands.
const MODEL = `extends SceneTree

func _initialize() -> void:
	var root := Node3D.new()
	root.name = "Box"
	var mesh := MeshInstance3D.new()
	mesh.name = "Mesh"
	mesh.mesh = BoxMesh.new()
	root.add_child(mesh)
	mesh.owner = root
	var state := GLTFState.new()
	var document := GLTFDocument.new()
	document.append_from_scene(root, state)
	print("wrote ", document.write_to_filesystem(state, "res://models/box.glb"))
	root.free()
	quit()
`
const EXISTS = "extends SceneTree\n\nfunc _initialize() -> void:\n\tprint(\"exists \", ResourceLoader.exists(\"res://models/box.glb\"), \" \", load(\"res://models/box.glb\") is PackedScene)\n\tquit()\n"

test("real Godot: a .glb written into the project is imported by check, after which ResourceLoader finds it and it loads as a scene; a path to a missing model fails check", realGodot, async (t) => {
  const root = await realWorkspace(t)
  await mkdir(path.join(root, "game", "models"))
  const built = await runGodot({ workspace: root, directory: root, args: { action: "script", path: "game", script: MODEL } })
  assert.match(built.stdout, /wrote 0/, JSON.stringify(built))
  await writeFile(path.join(root, "game", "plane.gd"), "extends Node3D\n\nfunc _ready() -> void:\n\tadd_child(load(\"res://models/box.glb\").instantiate())\n\tvar lost = load(\"res://models/paper_plane.glb\")\n")
  const checked = await runGodot({ workspace: root, directory: root, args: { action: "check" } })
  assert.match(checked.import, /^imported in/, JSON.stringify(checked))
  assert.deepEqual(checked.failed, ["res://plane.gd"], JSON.stringify(checked))
  assert.deepEqual(checked.errors, ["res://plane.gd:5: res://models/paper_plane.glb cannot load: there is no such file"])
  assert.equal(checked.references.unloadable, 1)
  assert.match(checked.made, /models\/box\.glb\.import/)
  await stat(path.join(root, "game", "models", "box.glb.import"))
  assert.ok((await readdir(path.join(root, "game", ".godot", "imported"))).some((name) => name.startsWith("box.glb-")), "the imported form is in .godot/imported")
  const found = await runGodot({ workspace: root, directory: root, args: { action: "script", path: "game", script: EXISTS } })
  assert.match(found.stdout, /exists true true/, JSON.stringify(found))
  await writeFile(path.join(root, "game", "plane.gd"), "extends Node3D\n\nfunc _ready() -> void:\n\tadd_child(load(\"res://models/box.glb\").instantiate())\n")
  const clean = await runGodot({ workspace: root, directory: root, args: { action: "check" } })
  assert.deepEqual([clean.failed, clean.errors, clean.note], [[], [], "No errors."], JSON.stringify(clean))
  assert.equal((await runGodot({ workspace: root, directory: root, args: { action: "check" } })).import, "fresh", "an imported project stays fresh")
})

test("real Godot: audit and test run NurelCode's scripts on the fixture projects", realGodot, async (t) => {
  const root = await folder(t)
  await cp(fixtures, root, { recursive: true })
  const audited = await runGodot({ workspace: root, directory: root, args: { action: "audit", path: "physics2d", scene: "main.tscn", frames: 60 } })
  assert.equal(audited.dimension, "2d")
  assert.ok(audited.problems.some((line) => /^Ghost \(RigidBody2D\) fell through the floor; has no collision shape/.test(line)), JSON.stringify(audited))
  const tested = await runGodot({ workspace: root, directory: root, args: { action: "test", path: "tests", args: ["--filter", "math"] } })
  assert.ok(tested.total > 0 && tested.failures.some((line) => /test_math\.gd:\d+ test_compares_mixed_types: fail/.test(line)), JSON.stringify(tested))
})

// Godot ending on a signal, by kill: a real abort (SIGABRT, as a typed variable freed twice causes in
// Godot 4.7) would open macOS's crash dialog. OS.kill sends SIGKILL, which supports no abort hint.
test("real Godot: a test run that ends on a signal is a failed run naming the signal and what ran last, whether or not results were written first", realGodot, async (t) => {
  const root = await realWorkspace(t)
  await mkdir(path.join(root, "game", "test"))
  const crash = path.join(root, "game", "test", "test_crash.gd")
  await writeFile(crash, "extends RefCounted\n\nfunc test_passes(t) -> void:\n\tt.ok(true)\n\nfunc test_ends_godot(t) -> void:\n\tOS.kill(OS.get_process_id())\n")
  const missing = await runGodot({ workspace: root, directory: root, args: { action: "test", path: "game" } })
  assert.equal(missing.error, "runner.gd wrote no results", JSON.stringify(missing))
  assert.equal(missing.note, "Godot ended on SIGKILL during its test; last running: res://test/test_crash.gd test_ends_godot.")
  // Every test passes and runner.gd writes its results; Godot then dies while it shuts down.
  await writeFile(crash, "extends RefCounted\n\nclass Killer extends Node:\n\tfunc _exit_tree() -> void:\n\t\tOS.kill(OS.get_process_id())\n\nfunc test_passes(t) -> void:\n\tt.tree.root.add_child(Killer.new())\n\tt.ok(true)\n")
  const written = await runGodot({ workspace: root, directory: root, args: { action: "test", path: "game" } })
  assert.deepEqual([written.total, written.passed, written.failed, written.errored], [1, 1, 0, 0], JSON.stringify(written))
  assert.equal(written.error, "Godot ended on SIGKILL during its test; last running: res://test/test_crash.gd test_passes.")
  assert.match(written.note, /^runner\.gd wrote these counts before Godot ended abnormally \(error\), so this run is no pass/)
  for (const done of [missing, written]) assert.doesNotMatch(`${done.error} ${done.note}`, /free\(\)|abort/i, "SIGKILL supports no abort hint")
})

test("real Godot: export builds the web version and the browser shoots it, with the game's console errors as file:line", { ...realGodot, skip: realGodot.skip || !browser && "No browser here" }, async (t) => {
  const root = await realWorkspace(t)
  await writeFile(path.join(root, "game", "main.tscn"), "[gd_scene format=3]\n\n[ext_resource type=\"Script\" path=\"res://player.gd\" id=\"1\"]\n\n[node name=\"Main\" type=\"Node2D\"]\n\n[node name=\"Floor\" type=\"ColorRect\" parent=\".\"]\noffset_top = 500.0\noffset_right = 1200.0\noffset_bottom = 560.0\ncolor = Color(0.2, 0.7, 0.3, 1)\n\n[node name=\"Player\" type=\"Node2D\" parent=\".\"]\nscript = ExtResource(\"1\")\n")
  await writeFile(path.join(root, "game", "player.gd"), "extends Node2D\n\nfunc _ready() -> void:\n\tpush_error(\"the player is lost\")\n")
  const exported = await runGodot({ workspace: root, directory: root, args: { action: "export", question: "Is a green floor visible?" }, native: true })
  assert.match(exported.build, /^\.nurel\/godot\/web\/web-\d+-[0-9a-f]{8}\/index\.html$/, JSON.stringify(exported))
  assert.match(exported.engine, /^started in \d+\.\d s$/)
  t.diagnostic(`export ${exported.seconds} s, engine ${exported.engine}`)
  assert.ok((await stat(path.join(root, exported.screenshot))).size > 1000)
  assert.deepEqual(exported.errors, ["res://player.gd:4: the player is lost"])
  assert.equal((await listShots(root))[0].source, "godot")
  // The project holds no build: it went to the workspace's .nurel.
  assert.ok(!(await readdir(path.join(root, "game"))).some((name) => name.endsWith(".wasm")))
  assert.match((await exec("git", ["status", "--porcelain"], { cwd: root })).stdout, /export_presets\.cfg/)
})

// The merge gate's command for a Godot project (src/test-tiers.js detects it): no godot is on PATH, so
// the gate runs NurelCode's own through nurelcode godot test, which passes only on a project that
// compiles and whose tests pass.
test("nurelcode godot test exits 0 only when the project compiles and its tests pass", realGodot, async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-godot-command-")))
  removeLast(t, root)
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url))
  const gate = () => new Promise((resolve) => execFile(process.execPath, [cli, "godot", "test"], { cwd: root, timeout: 170000 }, (error, stdout) => resolve({ code: error?.code ?? 0, stdout })))
  await mkdir(path.join(root, "game", "test"), { recursive: true })
  await writeFile(path.join(root, "game", "project.godot"), "config_version=5\n")
  await writeFile(path.join(root, "game", "test", "test_math.gd"), "extends RefCounted\n\nfunc test_adds(t):\n\tt.eq(1 + 1, 2)\n")
  const passing = await gate()
  assert.equal(passing.code, 0, passing.stdout)
  assert.match(passing.stdout, /"passed": 1/)
  await writeFile(path.join(root, "game", "test", "test_round.gd"), "extends RefCounted\n\nfunc test_rounds(t):\n\tt.eq(2, 3, \"rounding\")\n")
  const failing = await gate()
  assert.equal(failing.code, 1)
  assert.match(failing.stdout, /test_rounds: fail: rounding: expected 3, got 2/)
  await rm(path.join(root, "game", "test", "test_round.gd"))
  await writeFile(path.join(root, "game", "broken.gd"), "extends Node\n\nfunc _ready(:\n")
  const broken = await gate()
  assert.equal(broken.code, 1)
  assert.match(broken.stdout, /res:\/\/broken\.gd:3: Parse Error/)
  assert.doesNotMatch(broken.stdout, /^test:/m, "a project that does not compile is not tested")
})

test("audit replays input through the game, measures stopping and projects the player's mesh into its camera", realGodot, async (t) => {
  const root = await workspace(t)
  await writeFile(path.join(root, "game/main.tscn"), `[gd_scene format=3]
[ext_resource type="Script" path="res://player.gd" id="1"]
[sub_resource type="BoxMesh" id="box"]
size = Vector3(2, 1, 1)
[node name="Main" type="Node3D"]
[node name="Floor" type="MeshInstance3D" parent="."]
position = Vector3(0, -0.5, 0)
mesh = SubResource("box")
[node name="Camera" type="Camera3D" parent="."]
position = Vector3(0, 0, 5)
[node name="Player" type="Node3D" parent="."]
script = ExtResource("1")
[node name="Body" type="MeshInstance3D" parent="Player"]
position = Vector3(0, 0.5, 0)
mesh = SubResource("box")
`)
  await writeFile(path.join(root, "game/player.gd"), `extends Node3D
func _physics_process(delta: float) -> void:
	if Input.is_action_pressed("ui_right"):
		position.x += 2.0 * delta
	if Input.is_action_just_pressed("ui_accept"):
		position.y += 20.0
`)
  const audit = (...args) => runGodot({ workspace: root, directory: root, args: { action: "audit", frames: 45, args } })
  const report = await runGodot({ workspace: root, directory: root, args: { action: "audit", track: "Player", play: "ui_right:29,ui_right+ui_accept:1,-:15", frames: 45 } })
  assert.ok(report.trace, JSON.stringify(report))
  assert.deepEqual(report.trace.samples.map((sample) => [sample.frame, sample.position]), [
    [0, [0, 0, 0]], [29, [0.9667, 0, 0]], [30, [1, 20, 0]], [45, [1, 20, 0]],
  ])
  const start = report.trace.samples[0].bounds
  assert.deepEqual(report.meshSources, { inTree: 2, primitives: 2, models: [], incomplete: false })
  assert.deepEqual(report.materials, { surfaces: 2, unassigned: 2, albedoMaps: 0, normalMaps: 0, shaders: 0, incomplete: false })
  assert.match(report.warnings.join(" "), /default materials/)
  assert.equal(start.framing, "inside frame")
  assert.deepEqual(start.size, [2, 1, 1])
  assert.equal(start.minY, 0)
  assert.ok(start.screenRect[2] > 0 && start.screenRect[2] < 1)
  assert.equal(report.trace.samples.at(-1).bounds.framing, "outside frame")
  assert.match(report.camera, /frame 30: outside frame/)
  assert.match(report.note, /No physics bodies/)
  assert.match(report.warnings.join(" "), /Only a visual floor/)
  assert.match((await audit("--track", "Player", "--play", "oops:20")).error, /Unknown InputMap action/)
  assert.match((await audit("--track", "Player", "--play", "ui_right:50")).error, /needs 50 frames/)
  assert.match((await audit("--play", "ui_right:10")).error, /--track needs/)
  assert.match((await audit("--track", "Player", "--watch", "Player:bad")).error, /No watched property/)
  assert.match((await audit("--track", "Player", "--watch", "../Main:visible")).error, /relative/)
  assert.match((await audit("--track", "Player", "--watch", "Player/Body:mesh")).error, /short string/)
  await writeFile(path.join(root, "game/player.gd"), `extends Node3D
var score := 0
var ticks := 0
func _physics_process(_delta: float) -> void:
	ticks += 1
	position.y = 20 if ticks == 4 else 0
	if Input.is_action_just_pressed("ui_accept"):
		score += 1
`)
  const flags = ["--track", "Player", "--play", "ui_accept:45", "--watch", "Player:score,Player:position"]
  const fast = await audit(...flags)
  assert.equal(fast.trace?.clock, "fixed 120 fps", JSON.stringify(fast))
  assert.match(fast.camera, /frame 4: outside frame/)
  assert.equal(fast.trace.samples.at(-1).bounds.framing, "inside frame")
  assert.deepEqual(fast.trace.samples.at(-1).max, [0, 20, 0])
  assert.deepEqual(fast.trace.events, [
    { frame: 0, changes: { "Player:score": 0, "Player:position": [0, 0, 0] } },
    { frame: 1, changes: { "Player:score": 1 } },
    { frame: 4, changes: { "Player:position": [0, 20, 0] } },
    { frame: 5, changes: { "Player:position": [0, 0, 0] } },
  ])
  const timed = await audit(...flags, "--realtime")
  assert.deepEqual(timed.trace, { ...fast.trace, clock: "realtime" })
  for (const ticks of ["0,0", "-1", "46", "2.5", "1,2,3,4,5,6,7,8,9"]) {
    assert.match((await audit("--track=Player", "--at", ticks)).error, /distinct physics ticks/)
  }
  const sampled = await audit(...flags, "--at=0,4,45")
  assert.deepEqual(sampled.trace.samples, fast.trace.samples)
  assert.deepEqual(sampled.trace.events, fast.trace.events)
  assert.equal(sampled.trace.checkpoints[1].bounds.framing, "outside frame")
  assert.deepEqual(sampled.trace.checkpoints.map((point) => point.state["Player:score"]), [0, 1, 1])
  const varying = await audit("--track=Player", "--watch=Player:ticks", "--at=40,45")
  assert.deepEqual(varying.trace.checkpoints.map((point) => point.state["Player:ticks"]), [40, 45])
  assert.equal(varying.trace.events.length, 32)
  assert.equal(varying.trace.eventsTruncated, true)
  assert.deepEqual(varying.trace.state, { "Player:ticks": 45 })
})

test("an exported Blender sweep keeps its shape and scale when loaded in the game", realGodot, async (t) => {
  const { findBlender } = await import("../src/plugins/blender/install.js")
  if (!await findBlender()) return t.skip("No Blender installed")
  const { runBlender } = await import("../src/plugins/blender/run.js")
  const root = await workspace(t)
  await writeFile(path.join(root, "handle.py"), `import bpy, bmesh
import nurel_bpy as nb
bpy.ops.wm.read_factory_settings(use_empty=True)
handle = nb.sweep([(0,0,0), (0,0,1), (1,0,1), (1,0,0)], [0.1,0.06,0.06,0.1], segments=12)
nb.assign(handle, nb.pbr_material('Enamel', '#087a85', roughness=0.22))
assert not handle.data.validate()
mesh = bmesh.new()
mesh.from_mesh(handle.data)
assert all(e.is_manifold and e.is_contiguous for e in mesh.edges)
assert mesh.calc_volume(signed=True) > 0
mesh.free()
for points, radius in [([(0,0,0)] * 2, 1), ([(0,0,0),(1,0,0)], [1]), ([(0,0,0),(1,0,0)], -1)]:
    try:
        nb.sweep(points, radius)
    except ValueError:
        continue
    raise AssertionError("invalid sweep accepted")
nb.export_glb("game/handle.glb")`)
  const built = await runBlender({ workspace: root, directory: root, args: { script: "handle.py", outputs: ["game/handle.glb"], renders: { enabled: false } } })
  assert.equal(built.exitCode, 0, built.stderr)
  await writeFile(path.join(root, "game/main.tscn"), `[gd_scene format=3]
[ext_resource type="PackedScene" path="res://handle.glb" id="1"]
[node name="Main" type="Node3D"]
[node name="Handle" parent="." instance=ExtResource("1")]
`)
  const report = await runGodot({ workspace: root, directory: root, args: { action: "audit", frames: 2, args: ["--track", "Handle"] } })
  assert.ok(report.trace, JSON.stringify(report))
  assert.match(report.camera, /no active Camera3D/)
  const bounds = report.trace.samples.at(-1).bounds
  assert.equal(bounds.meshes, 1)
  // The 12-sided end rings can be slightly narrower than the full diameter.
  assert.ok(bounds.size[0] > 1.1 && bounds.size[1] > 1 && Math.abs(bounds.size[2] - 0.2) < 0.01, JSON.stringify(bounds))
  assert.equal(bounds.minY, 0)
  await mkdir(path.join(root, "game/test"))
  await writeFile(path.join(root, "game/test/import_test.gd"), 'extends RefCounted\nfunc test_import(t):\n\tt.ok(load("res://handle.glb") is PackedScene, "missing GLB")\n')
  const results = await runGodot({ workspace: root, directory: root, args: { action: "test" } })
  assert.equal(results.passed, 1, JSON.stringify(results))
})

test("Godot plays translation and morph tracks together from a Blender clip", realGodot, async (t) => {
  const { findBlender } = await import("../src/plugins/blender/install.js")
  if (!await findBlender()) return t.skip("No Blender installed")
  const { runBlender } = await import("../src/plugins/blender/run.js")
  const root = await workspace(t)
  const built = await runBlender({ workspace: root, directory: root, findGate: false, args: { outputs: ["game/panel.glb"], renders: { enabled: false },
    script: `import bpy, nurel_bpy as nb
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.fps = 30
scene.frame_start, scene.frame_end = 1, 31
panel = nb.box((1, .1, .5), name="Panel")
lamp = nb.box((.2, .1, .2), center=(0, -.1, 0), name="Lamp")
lamp.parent = panel
lamp.shape_key_add(name="Basis")
key = lamp.shape_key_add(name="Pulse")
for vertex in key.data:
    vertex.co.x *= 2
for frame, value in [(1, 0.), (16, 1.), (31, 0.)]:
    key.value = value
    key.keyframe_insert(data_path="value", frame=frame)
    panel.location.z = 2 * value
    panel.keyframe_insert(data_path="location", frame=frame)
nb.export_glb("game/panel.glb", clip="Signal")` } })
  assert.equal(built.exitCode, 0, built.stderr)
  const playback = await runGodot({ workspace: root, directory: root, args: { action: "script", script: `extends SceneTree
func _initialize() -> void:
	await process_frame
	var scene = load("res://panel.glb").instantiate()
	root.add_child(scene)
	var player = scene.find_child("AnimationPlayer", true, false)
	var panel = scene.find_child("Panel", true, false)
	var lamp = scene.find_child("Lamp", true, false)
	player.play("Signal")
	var samples := []
	for time in [0.0, 0.5, 1.0]:
		player.seek(time, true)
		samples.append([panel.position.y, lamp.get_blend_shape_value(0)])
	print(JSON.stringify(samples))
	quit()` } })
  assert.deepEqual(playback.errors, [], JSON.stringify(playback))
  const samples = JSON.parse(playback.stdout)
  // Import can simplify transform keys. Keep the measured peak within 2% of the authored travel.
  assert.ok(Math.abs(samples[1][0] - 2) < 0.04, playback.stdout)
  assert.deepEqual(samples.map((sample) => sample[1]), [0, 1, 0])
  assert.deepEqual([samples[0][0], samples[2][0]], [0, 0])
})

test("saved replays verify every walking tick, score once and stop, catching a transient fault despite identical endpoints", realGodot, async (t) => {
  const root = await workspace(t)
  const folder = path.join(root, "game")
  await mkdir(path.join(folder, "test"))
  const file = path.join(folder, "test/replays.json")
  await writeFile(path.join(folder, "main.tscn"), `[gd_scene format=3]
[ext_resource type="Script" path="res://player.gd" id="1"]
[sub_resource type="BoxShape3D" id="ground"]
size = Vector3(10, 1, 10)
[sub_resource type="BoxShape3D" id="player"]
[node name="Scene" type="Node3D"]
[node name="Floor" type="StaticBody3D" parent="."]
[node name="Shape" type="CollisionShape3D" parent="Floor"]
position = Vector3(0, -0.5, 0)
shape = SubResource("ground")
[node name="Player" type="CharacterBody3D" parent="."]
position = Vector3(0, 0.5, 0)
script = ExtResource("1")
[node name="Shape" type="CollisionShape3D" parent="Player"]
shape = SubResource("player")
`)
  const code = `extends CharacterBody3D
var score := 0
var ticks := 0
func _physics_process(delta: float) -> void:
	ticks += 1
	if Input.is_action_just_pressed("ui_right"):
		score += 1
	velocity.x = 2.0 * Input.get_action_strength("ui_right")
	velocity.y -= 9.8 * delta
	move_and_slide()
`
  await writeFile(path.join(folder, "player.gd"), code)
  const play = [{ name: "walk and stop", track: "Player", phases: [
    { hold: "ui_right", ticks: 30, expect: { grounded: true, x: [0.99, 1.01], peakStep: [0, 0.04], state: { "Player:score": 1 }, changes: { "Player:score": 1 } } },
    { hold: "-", ticks: 15, expect: { grounded: true, travel: [0, 0.001], changes: { "Player:score": 0 }, state: { "Player:ticks": 45 } } },
  ] }]
  const check = () => runGodot({ workspace: root, directory: root, args: { action: "test" } })
  const cli = () => new Promise((resolve) => execFile(process.execPath, [fileURLToPath(new URL("../src/cli.js", import.meta.url)), "godot", "replay", "game"],
    { cwd: root, timeout: 60000 }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, output: stdout + stderr })))
  const empty = await cli()
  assert.equal(empty.code, 1)
  assert.match(empty.output, /No replay ran/)
  await writeFile(file, JSON.stringify(play))
  const green = await cli()
  assert.equal(green.code, 0, green.output)
  assert.match(green.output, /"floorTicks": 30/)
  assert.match(green.output, /"name": "walk and stop"/)
  await writeFile(path.join(folder, "player.gd"), code + `	if ticks == 5:
		position.x += 2
		score += 1
	if ticks == 6:
		position.x -= 2
		score -= 1
`)
  const red = await check()
  assert.equal(red.failed, 1, JSON.stringify(red))
  assert.match(red.failures[0], /peakStep.*tick 5/)
  assert.match(red.replays[0].failures.join(" "), /changes Player:score expected 1, got 3/)
  assert.doesNotMatch(red.replays[0].failures.join(" "), /state Player:score| x expected/)
  await writeFile(path.join(folder, "player.gd"), code)
  await writeFile(path.join(folder, "main.tscn"), (await readFile(path.join(folder, "main.tscn"), "utf8")).replace("0, 0.5, 0", "0, 0.53, 0"))
  assert.match((await check()).failures[0], /floorTicks expected 30, got \d+ \(first airborne tick 1\)/)
  await writeFile(file, JSON.stringify([{ ...play[0], phases: [{ hold: "-", ticks: 1, expect: { grouned: true } }] }]))
  await assert.rejects(check(), /unknown or invalid expectation for grouned/)
})

test("replay expectations require actual measurements and matching input phases", async () => {
  const { assessReplay } = await import("../src/plugins/godot/replays.js")
  const plan = { args: { frames: 3 }, phases: [{ ticks: 3, hold: "-", expect: { inFrame: true, changes: { ".:score": 0 }, state: { ".:open": false } } }] }
  const end = { frame: 3, held: [], position: [0, 0, 0], cameraMiss: { frame: 2, framing: "outside frame" }, bounds: { framing: "inside frame" } }
  const report = { frames: 3, trace: { samples: [{ frame: 0, bounds: end.bounds }, end] } }
  const failed = assessReplay(plan, report).failures
  assert.equal(failed.length, 3)
  assert.match(failed[0], /outside frame.*tick 2/)
  assert.match(failed[1], /unavailable/)
  assert.match(failed[2], /unavailable/)
  assert.deepEqual(assessReplay(plan, { ...report, scriptErrors: ["script failed"] }).failures, ["script failed"])
  assert.deepEqual(assessReplay(plan, { ...report, incomplete: "partial" }).failures, ["partial"])
  delete report.trace.samples[0].bounds
  assert.match(assessReplay(plan, report).failures[0], /unavailable.*tick 0/)
  end.held = ["ui_right"]
  assert.match(assessReplay(plan, report).failures[0], /mismatched input/)
})

test("a replay-only suite skips the empty script process and reuses imports while measuring every run", async (t) => {
  const root = await workspace(t)
  const project = path.join(root, "game")
  const fake = await fakeGodot(t)
  await mkdir(path.join(project, "test"))
  await writeFile(path.join(project, "test/replays.json"), JSON.stringify([{ name: "idle", track: "Player", phases: [{ ticks: 1, hold: "-", expect: { x: 0 } }] }]))
  await writeFile(path.join(project, "audit-fixture.json"), JSON.stringify({ scene: "res://main.tscn", frames: 1, dimension: "2d", units: "px", bodies: [], overlaps: [], warnings: [],
    trace: { path: "Player", samples: [{ frame: 0, held: [], position: [0, 0] }, { frame: 1, held: [], position: [0, 0] }] } }))
  const run = () => godot(t, root, { action: "test" }, { fake })
  assert.equal((await run()).passed, 1)
  assert.equal((await run()).passed, 1)
  const calls = await fake.calls()
  assert.equal(calls.filter((call) => call.includes("--import")).length, 1)
  assert.equal(calls.filter((call) => call.includes("audit.gd")).length, 2)
  assert.equal(calls.filter((call) => call.includes("runner.gd")).length, 0)
  await mkdir(path.join(project, "test/nested"))
  await writeFile(path.join(project, "test/nested/test_score.gd"), "extends Node\n")
  await writeFile(path.join(project, "runner-fixture.json"), JSON.stringify({ total: 1, passed: 0, failed: 1, errors: 0,
    tests: [{ script: "test/nested/test_score.gd", name: "test_score", status: "fail" }] }))
  const mixed = await run()
  assert.equal(mixed.total, 2)
  assert.equal(mixed.failed, 1)
  assert.equal((await fake.calls()).filter((call) => call.includes("runner.gd")).length, 1)
})

test("main scene UID lookup ignores references in the body and handles later batches and long headers", async (t) => {
  const root = await workspace(t)
  const project = path.join(root, "game")
  await writeFile(path.join(project, "project.godot"), 'config_version=5\n[application]\nrun/main_scene="uid://target"\n')
  await Promise.all(Array.from({ length: 19 }, (_, index) => writeFile(path.join(project, `a${index}.tscn`),
    '[gd_scene format=3]\n[ext_resource type="PackedScene" uid="uid://target" path="res://target.tscn" id="1"]\n')))
  const target = path.join(project, "target.tscn")
  await writeFile(target, `[gd_scene format=3 ${" ".repeat(4080)}uid="uid://target"]\n`)
  const locate = () => planGodot(root, { action: "audit", path: "game" })
  assert.equal((await locate()).scene.res, "res://target.tscn")
  await writeFile(target, '[gd_scene format=3 uid="uid://other"]\n')
  await assert.rejects(locate(), /no main scene/)
})

test("3D audit separates an instanced GLB from a hidden one and an unused import", realGodot, async (t) => {
  const { glb } = await import("./fixtures/glb.js")
  const root = await workspace(t)
  const triangle = glb({ asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }], buffers: [{ byteLength: 36 }],
    bufferViews: [{ buffer: 0, byteLength: 36 }], accessors: [{ bufferView: 0, componentType: 5126, count: 3,
      type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] }] }, Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer))
  for (const name of ["visible", "hidden", "unused"]) await writeFile(path.join(root, "game", name + ".glb"), triangle)
  await writeFile(path.join(root, "game/main.tscn"), `[gd_scene format=3]
[ext_resource type="PackedScene" path="res://visible.glb" id="1"]
[ext_resource type="PackedScene" path="res://hidden.glb" id="2"]
[node name="Main" type="Node3D"]
[node name="Camera" type="Camera3D" parent="."]
position = Vector3(0.5, 0.5, 5)
[node name="Visible" parent="." instance=ExtResource("1")]
[node name="Hidden" parent="." instance=ExtResource("2")]
visible = false
`)
  const report = await runGodot({ workspace: root, directory: root, args: { action: "audit", frames: 5 } })
  assert.deepEqual(report.meshSources, { inTree: 1, primitives: 0, models: ["res://visible.glb"], incomplete: false }, JSON.stringify(report))
  await mkdir(path.join(root, "game/test"))
  const replay = (track, model) => ({ name: track, track, phases: [{ ticks: 3, hold: "-", expect: { model, clearView: true } }] })
  await writeFile(path.join(root, "game/test/replays.json"), JSON.stringify([replay("Visible", "res://visible.glb"), replay("Hidden", "res://visible.glb")]))
  const result = await runGodot({ workspace: root, directory: root, args: { action: "test" } })
  assert.equal(result.passed, 1, JSON.stringify(result))
  assert.match(result.failures[0], /Hidden.*model.*no linked model/)
  const focused = (args) => runGodot({ workspace: root, directory: root, args: { action: "test", args } })
  const one = await focused(["--replay", "Visible", "--repeat", "2"])
  assert.equal(one.replays[0].passedRuns, 2)
  await assert.rejects(focused(["--replay", "Visible", "--repeat", "0"]), /alone/)
  assert.deepEqual([one.total, one.passed, one.diagnosticOnly], [1, 1, true])
  await assert.rejects(focused(["--replay", "Missing"]), /Available cases: Visible, Hidden/)
  await assert.rejects(focused(["--replay", "Visible", "--dir", "test"]), /alone/)
})

test("real Godot: action replays cannot conceal a keyboard location mismatch", realGodot, async (t) => {
  const root = await workspace(t)
  await writeFile(path.join(root, "game/player.gd"), `extends CharacterBody2D
func _ready():
	for action in ["pause_game", "move_game", "dash_game", "jump_game"]:
		InputMap.add_action(action)
	bind_key("pause_game", KEY_ESCAPE, KEY_LOCATION_LEFT)
	bind_key("move_game", KEY_RIGHT, KEY_LOCATION_RIGHT)
	bind_key("move_game", KEY_D, KEY_LOCATION_UNSPECIFIED)
	bind_key("dash_game", KEY_SHIFT, KEY_LOCATION_LEFT)
	bind_key("jump_game", KEY_SPACE, KEY_LOCATION_UNSPECIFIED)

func bind_key(action, code, side):
	var event := InputEventKey.new()
	event.physical_keycode = code
	event.location = side
	InputMap.action_add_event(action, event)
`)
  const play = (actions) => runGodot({ workspace: root, directory: root, args: { action: "audit", track: "Player", play: actions, frames: 6 } })
  assert.match((await play("pause_game:3,-:3")).error, /pause_game.*Escape.*location = 0/)
  const mixed = await play("move_game:2,dash_game:2,jump_game:2")
  assert.ok(mixed.trace, JSON.stringify(mixed))
  assert.match(mixed.warnings.join("\n"), /move_game.*Right/)
  assert.doesNotMatch(mixed.warnings.join("\n"), /dash_game|jump_game/)
})

test("Godot reports a visible wall hiding an in-frame actor and only enforces explicit visual expectations", realGodot, async (t) => {
  const root = await workspace(t)
  const file = path.join(root, "game/main.tscn")
  const scene = `[gd_scene format=3]
[sub_resource type="BoxMesh" id="box"]
[sub_resource type="BoxShape3D" id="shape"]
[node name="Main" type="Node3D"]
[node name="Camera" type="Camera3D" parent="."]
position = Vector3(0, 0, 6)
[node name="Player" type="MeshInstance3D" parent="."]
mesh = SubResource("box")
[node name="Wall" type="StaticBody3D" parent="."]
position = Vector3(0, 0, 3)
[node name="Collision" type="CollisionShape3D" parent="Wall"]
shape = SubResource("shape")
[node name="Panel" type="MeshInstance3D" parent="Wall"]
mesh = SubResource("box")
`
  await writeFile(file, scene)
  const run = (args) => runGodot({ workspace: root, directory: root, args })
  const report = await run({ action: "audit", track: "Player", frames: 3 })
  assert.match(report.camera, /obstruction by Wall/)
  await mkdir(path.join(root, "game/test"))
  await writeFile(path.join(root, "game/test/replays.json"), JSON.stringify([false, true].map((strict) => ({
    name: strict ? "visibility" : "bounds", track: "Player", phases: [{ ticks: 3, hold: "-", expect: strict ? { clearView: true } : { inFrame: true } }],
  }))))
  const blocked = await run({ action: "test" })
  assert.equal(blocked.passed, 1, JSON.stringify(blocked))
  assert.match(blocked.failures[0], /visibility.*blocked sight rays.*Wall/)
  assert.match(blocked.visualWarnings[0], /Player.*Wall/)
  await writeFile(file, scene + "visible = false\n")
  const clear = await run({ action: "test" })
  assert.equal(clear.passed, 2, JSON.stringify(clear))
  assert.equal(clear.visualWarnings, undefined)
})

test("Godot check rejects a parent on an inherited scene root without running its constructors", realGodot, async (t) => {
  const root = await workspace(t)
  const file = path.join(root, "game/arena.tscn")
  const scene = `[gd_scene format=3]
[ext_resource type="PackedScene" path="res://main.tscn" id="1"]
[node name="Main" parent="." instance=ExtResource("1")]
`
  const check = () => runGodot({ workspace: root, directory: root, args: { action: "check" } })
  await writeFile(file, scene)
  assert.match((await check()).errors.join(" "), /arena.tscn.*Invalid scene root/)
  await writeFile(file, scene.replace(' parent="."', ""))
  assert.deepEqual((await check()).failed, [])
})

test("the first failed replay survives a passing retry and repeated results stay compact", async () => {
  const { replayResult } = await import("../src/plugins/godot/replays.js")
  const pass = { frames: 90, failures: [], observed: [{ tick: 90, x: 2 }] }
  const fail = { frames: 90, failures: ["expected win, got loss"] }
  const result = replayResult("reset", [pass, fail, pass])
  assert.deepEqual([result.passed, result.unstable, result.passedRuns], [false, true, 2])
  assert.match(result.failures[0], /2\/3 passed.*run 2.*expected win, got loss/)
  assert.equal(replayResult("reset", [fail, fail]).unstable, false)
  assert.deepEqual(replayResult("reset", [pass, pass]).observed, pass.observed)
})

test("a ninth gameplay replay runs and its failure cannot disappear behind eight passes", realGodot, async (t) => {
  const root = await workspace(t)
  await writeFile(path.join(root, "game/main.tscn"), '[gd_scene format=3]\n[node name="Main" type="Node2D"]\n')
  await mkdir(path.join(root, "game/test"))
  const cases = Array.from({ length: 9 }, (_, index) => ({
    name: `case-${index + 1}`, track: ".", phases: [{ hold: "-", ticks: 2, expect: { x: index === 8 ? 1 : 0 } }],
  }))
  const file = path.join(root, "game/test/replays.json")
  await writeFile(file, JSON.stringify(cases))
  const run = (args) => runGodot({ workspace: root, directory: root, args: { action: "test", args } })
  const result = await run([])
  assert.deepEqual([result.total, result.passed, result.failed], [9, 8, 1], JSON.stringify(result))
  assert.match(result.failures[0], /case-9.*expected 1, got 0/)
  cases[8].runs = 2
  cases[8].phases[0].expect.x = 0
  await writeFile(file, JSON.stringify(cases))
  const focused = await run(["--replay", "case-9"])
  assert.equal(focused.replays[0].passedRuns, 2)
  cases[8].track = "Video"
  await writeFile(file, JSON.stringify(cases))
  assert.match((await run(["--replay", "case-9"])).failures[0], /main.tscn.*menu.*web export/)
  await writeFile(file, JSON.stringify(cases) + " ".repeat(65536))
  await assert.rejects(run([]), /64 KiB/)
})

test("replays separate reversed controls from a backward mesh under a rotated follow camera", realGodot, async (t) => {
  const root = await workspace(t)
  const project = path.join(root, "game")
  await mkdir(path.join(project, "test"))
  await writeFile(path.join(project, "main.tscn"), `[gd_scene format=3]
[ext_resource type="Script" path="res://player.gd" id="1"]
[node name="Main" type="Node3D"]
[node name="Vehicle" type="Node3D" parent="."]
script = ExtResource("1")
[node name="Camera" type="Camera3D" parent="Vehicle"]
position = Vector3(5, 1, 0)
rotation = Vector3(0, 1.5707963, 0)
[node name="Mount" type="Node3D" parent="Vehicle"]
rotation = Vector3(0, 1.5707963, 0)
[node name="Hull" type="Node3D" parent="Vehicle/Mount"]
scale = Vector3(1, 1, 2)
[node name="Nose" type="Marker3D" parent="Vehicle/Mount/Hull"]
position = Vector3(0, 0, 1)
`)
  await writeFile(path.join(project, "player.gd"), `extends Node3D
func _ready():
	InputMap.add_action("move_forward")
	var key := InputEventKey.new()
	key.physical_keycode = KEY_W
	InputMap.action_add_event("move_forward", key)

func _physics_process(_delta):
	if Input.is_action_pressed("move_forward"):
		position.x -= 0.25
	if Input.is_action_pressed("ui_left"):
		position.z -= 0.25
	if Input.is_action_pressed("ui_down"):
		position.x += 0.25
	if Input.is_action_pressed("ui_accept"):
		position.x = -10
`)
  const run = (args) => runGodot({ workspace: root, directory: root, args })
  const phase = (hold, expect) => ({ hold, ticks: 5, expect })
  const front = "Mount/Hull:+Z"
  const track = "Vehicle"
  const cases = [
    { name: "art", track, front, phases: [phase("key/W", { direction: "up", facing: "along" })] },
    { name: "input", track, front, phases: [phase("key/Left", { direction: "left", facing: "sideways" })] },
    { name: "intentional", track, front: "Mount/Hull/Nose", phases: [
      phase("move_forward", { direction: "up", facing: "opposite" }),
      phase("key/Down", { direction: "down", facing: "along" }),
      phase("ui_left", { direction: "right", facing: "sideways" }),
    ] },
    { name: "legacy", track, phases: [phase("move_forward", { x: -1.25 }), phase("ui_left", { z: -1.25 })] },
  ]
  await writeFile(path.join(project, "test/replays.json"), JSON.stringify(cases))
  const result = await run({ action: "test" })
  assert.equal(result.passed, 2, JSON.stringify(result))
  assert.match(result.failures[0], /art.*facing expected "along", got "opposite"/)
  assert.match(result.failures[1], /input.*direction expected "left", got "right"/)
  assert.match(result.visualWarnings.join(" "), /Nose points against travel/)
  assert.match(result.visualWarnings.join(" "), /travels right on ui_left/)
  assert.equal((await run({ action: "test", args: ["--replay", "intentional"] })).visualWarnings, undefined)
  const reset = await run({ action: "audit", track, play: "ui_accept:4", frames: 4 })
  assert.equal(reset.trace.samples[1].direction, "up")
  assert.equal(reset.trace.samples[1].facingWarning, undefined)
  const audit = (value) => run({ action: "audit", track, play: "key/W:4", frames: 4, args: ["--front", value] })
  assert.match((await audit("../Vehicle")).error, /relative/)
  assert.match((await audit("missing:+Z")).error, /visual child/)
  assert.match((await audit(".:+Z")).error, /visual child/)
})

test("2D replays follow sprite flips, release real keys and reject missing facing evidence", realGodot, async (t) => {
  const root = await workspace(t)
  const project = path.join(root, "game")
  await mkdir(path.join(project, "test"))
  await writeFile(path.join(project, "main.tscn"), `[gd_scene format=3]
[ext_resource type="Script" path="res://player.gd" id="1"]
[node name="Main" type="Node2D"]
[node name="Player" type="Node2D" parent="."]
script = ExtResource("1")
[node name="Art" type="Sprite2D" parent="Player"]
`)
  await writeFile(path.join(project, "player.gd"), `extends Node2D
func _physics_process(_delta):
	var dx := Input.get_axis("ui_left", "ui_right")
	$Art.flip_h = dx < 0
	$Art.visible = not Input.is_action_pressed("ui_accept")
	position.x += dx
`)
  const phase = (hold, expect) => ({ hold, ticks: 4, expect })
  const walk = { name: "turn", track: "Player", front: "Art:+X", phases: [
    phase("key/Left", { direction: "left", facing: "along" }), phase("key/Right", { direction: "right", facing: "along" }),
    phase("-", { travel: 0 }),
  ] }
  const file = path.join(project, "test/replays.json")
  const run = (args) => runGodot({ workspace: root, directory: root, args })
  await writeFile(file, JSON.stringify([walk,
    { ...walk, name: "idle", phases: [phase("-", { facing: "along", direction: "right" })] },
    { ...walk, name: "hidden", phases: [phase("key/Right+ui_accept", { facing: "along" })] },
  ]))
  const report = await run({ action: "test" })
  assert.equal(report.passed, 1, JSON.stringify(report))
  assert.match(report.failures[0], /idle.*facing.*unavailable/)
  assert.match(report.failures[1], /hidden.*facing.*unavailable/)
  assert.match((await run({ action: "audit", track: "Player", play: "key/NoSuchKey:4", frames: 4 })).error, /Godot key name/)
  assert.match((await run({ action: "audit", track: "Player", args: ["--front", "Art:-Z"] })).error, /signed local axis/)
  await writeFile(file, JSON.stringify([{ ...walk, front: undefined }]))
  await assert.rejects(run({ action: "test" }), /needs front/)
  await writeFile(file, JSON.stringify([{ ...walk, front: "../Art:+X" }]))
  await assert.rejects(run({ action: "test" }), /relative marker/)
})

test("saved control checks require evidence of both direction and visual facing", async (t) => {
  const { assessReplay, replayPlans } = await import("../src/plugins/godot/replays.js")
  const project = await folder(t)
  await mkdir(path.join(project, "test"))
  const load = async (expect) => {
    await writeFile(path.join(project, "test/replays.json"), JSON.stringify([{
      name: "flight", track: "Bird", front: "Rig/Body:-X", phases: [{ hold: "key/W", ticks: 20, expect }],
    }]))
    return replayPlans(project)
  }
  await assert.rejects(load({ direction: "forward" }), /invalid expectation for direction/)
  await assert.rejects(load({ facing: true }), /invalid expectation for facing/)
  const [plan] = await load({ direction: "up", facing: "along", state: { "Bird:gliding": true } })
  assert.deepEqual(plan.args.args, ["--watch", "Bird:gliding", "--front", "Rig/Body:-X"])
  const end = { frame: 20, held: ["key/W"], position: [0, 0, -1], state: { "Bird:gliding": true } }
  const trace = { path: "Bird", samples: [{ frame: 0, held: [], position: [0, 0, 0] }, end] }
  const report = { scene: "flight", frames: 20, dimension: "3d", units: "m", bodies: [], overlaps: [], warnings: [], trace }
  const missing = assessReplay(plan, report)
  assert.equal(missing.failures.length, 2)
  assert.match(missing.failures[0], /direction.*unavailable/)
  assert.match(missing.failures[1], /facing.*unavailable/)
  Object.assign(end, { direction: "up", facing: "along", alignment: 1.5 })
  assert.match(parseAuditReport(JSON.stringify(report)).error, /incomplete/)
  end.alignment = 1
  assert.deepEqual(assessReplay(plan, parseAuditReport(JSON.stringify(report))).failures, [])
})

test("state can opt into a bounded numeric tolerance without weakening exact values or change counts", async (t) => {
  const { replayPlans, assessReplay } = await import("../src/plugins/godot/replays.js")
  const project = await folder(t)
  await mkdir(path.join(project, "test"))
  const axis = "Cart/Arrow:rotation_degrees"
  const load = async (value, key = "state") => {
    await writeFile(path.join(project, "test/replays.json"), JSON.stringify([{
      name: "west", track: "Cart", phases: [{ hold: "west", ticks: 12, expect: { [key]: { [axis]: value } } }],
    }]))
    return (await replayPlans(project))[0]
  }
  const check = (plan, angle) => assessReplay(plan, { frames: 12, trace: { samples: [
    { frame: 0 }, { frame: 12, position: [456, 300], held: ["west"], state: { [axis]: angle } },
  ] } }).failures
  const plan = await load([179.999, 180.001])
  assert.deepEqual(check(plan, 179.999984741211), [])
  for (const value of [undefined, 0, true, "180", 179.9]) assert.equal(check(plan, value).length, 1)
  assert.equal(check(await load(180), 179.999984741211).length, 1)
  await assert.rejects(load([181, 179]), /valid state/)
  await assert.rejects(load([0, 1], "changes"), /valid changes/)
})

test("real Godot: a dead Play button fails the full suite despite a clean launch, and repairing it passes the same journey", {
  ...realGodot, skip: realGodot.skip || !browser && "No browser here",
}, async (t) => {
  const root = await folder(t)
  await mkdir(path.join(root, "test"))
  await writeFile(path.join(root, "project.godot"), `config_version=5
[application]
config/name="Journey"
run/main_scene="res://main.tscn"
[display]
window/size/viewport_width=640
window/size/viewport_height=360
[rendering]
renderer/rendering_method="gl_compatibility"
`)
  await writeFile(path.join(root, "main.tscn"), `[gd_scene format=3]
[ext_resource type="Script" path="res://main.gd" id="1"]
[node name="Play" type="Button"]
offset_left = 180.0
offset_top = 130.0
offset_right = 460.0
offset_bottom = 230.0
text = "Play"
script = ExtResource("1")
`)
  await writeFile(path.join(root, "test/journey.json"), JSON.stringify({ version: 1, width: 640, height: 360, steps: [
    { name: "menu", expect: { visible: ["canvas"], state: { mode: "menu" } } },
    { name: "start", actions: [{ type: "click", x: 320, y: 180 }], expect: { state: { mode: "game" } }, withinMs: 1500 },
  ] }))
  for (const connected of [false, true]) {
    await writeFile(path.join(root, "main.gd"), `extends Button
func _ready():
    if OS.has_feature("web"):
        var info = JavaScriptBridge.create_object("Object")
        info.mode = "menu"
        JavaScriptBridge.get_interface("window").__nurelPlay = info
        ${connected ? "pressed.connect(start)" : "pass"}
func start():
    text = "Playing"
    JavaScriptBridge.get_interface("window").__nurelPlay.mode = "game"
`)
    const result = await runGodot({ workspace: root, directory: root, args: { action: "test" } })
    assert.equal(result.journey?.passed, connected, JSON.stringify(result))
    const shot = (await listShots(root)).find((item) => result.journey.cite === `screens: ${item.id}`)
    assert.equal(shot.source, "godot")
    assert.deepEqual(shot.labels, ["menu", "start"])
    assert.equal(shot.warning, connected ? undefined : result.journey.summary)
    assert.equal(result.total, 1)
    assert.equal(result.failed, Number(!connected))
    if (!connected) assert.match(result.failures[0], /start failed.*observed "menu".*screens:/)
  }
})

test("physics replay measures gravity, speed and transient rotation on the real 3D actor, then verifies a repair", realGodot, async (t) => {
  const root = await workspace(t)
  const game = path.join(root, "game")
  await mkdir(path.join(game, "test"))
  await writeFile(path.join(game, "main.tscn"), `[gd_scene format=3]
[ext_resource type="Script" path="res://player.gd" id="1"]
[node name="Player" type="Node3D"]
script = ExtResource("1")
[node name="Mesh" type="MeshInstance3D" parent="."]
`)
  const motion = `extends Node3D
var ticks := 0
var speed := 0.0
func _physics_process(delta: float) -> void:
	ticks += 1
	speed -= 9.8 * delta
	position.y += speed * delta
`
  const manifest = JSON.stringify([{ name: "fall", track: "Mesh", phases: [
    { hold: "-", ticks: 12, expect: { peakTurnRate: [0, 1], peakSpeed: [1.95, 1.97], peakAcceleration: [9.77, 9.83],
      minAccelY: [-9.83, -9.77], maxAccelY: [-9.83, -9.77], maxDrift: [0.21, 0.22] } },
  ] }])
  await writeFile(path.join(game, "test/replays.json"), manifest)
  const run = (args = []) => runGodot({ workspace: root, directory: root, args: { action: "test", args } })
  await writeFile(path.join(game, "player.gd"), motion + `	$Mesh.rotation_degrees.y = 90 if ticks == 5 else 0
`)
  const broken = await run()
  assert.match(broken.failures?.[0] ?? "", /peakTurnRate.*deg\/s at tick 5 on Mesh/, JSON.stringify(broken))
  await writeFile(path.join(game, "player.gd"), motion)
  const diagnostic = await run(["--replay", "fall"])
  assert.equal(diagnostic.diagnosticOnly, true)
  assert.equal(diagnostic.failed, 0, JSON.stringify(diagnostic))
  const fixed = await run()
  assert.equal(fixed.passed, 1, JSON.stringify(fixed))
  assert.equal(fixed.replays[0].observed[0].peakTurnRate, 0)
  assert.equal(await readFile(path.join(game, "test/replays.json"), "utf8"), manifest)
})

test("motion uses the configured 2D tick rate and measures acceleration across the release edge", realGodot, async (t) => {
  const root = await workspace(t)
  const game = path.join(root, "game")
  await mkdir(path.join(game, "test"))
  const config = path.join(game, "project.godot")
  await writeFile(config, (await readFile(config, "utf8")) + "\n[physics]\ncommon/physics_ticks_per_second=30\n")
  await writeFile(path.join(game, "player.gd"), `extends CharacterBody2D
func _physics_process(delta: float) -> void:
	if Input.is_action_pressed("ui_right"):
		position.x += 60.0 * delta
		rotation_degrees += 3
`)
  const phases = [
    { hold: "ui_right", ticks: 1, expect: { peakSpeed: [59.99, 60.01], peakTurnRate: [89.9, 90.1] } },
    { hold: "-", ticks: 3, expect: { peakAcceleration: [1799, 1801], maxDrift: 0 } },
  ]
  const run = async () => {
    await writeFile(path.join(game, "test/replays.json"), JSON.stringify([{ name: "stop", track: "Player", phases }]))
    return runGodot({ workspace: root, directory: root, args: { action: "test" } })
  }
  const result = await run()
  assert.equal(result.passed, 1, JSON.stringify(result))
  phases[0].expect.peakAcceleration = 0
  assert.match((await run()).failures[0], /peakAcceleration.*unavailable.*two ticks/)
})

test("wheel replay separates rolling, backward spin, locked wheels, lateral slip and a stretching axle", realGodot, async (t) => {
  const root = await workspace(t)
  const game = path.join(root, "game")
  await mkdir(path.join(game, "test"))
  await writeFile(path.join(game, "main.tscn"), `[gd_scene format=3]
[ext_resource type="Script" path="res://player.gd" id="1"]
[sub_resource type="CylinderMesh" id="tire"]
top_radius = 0.5
bottom_radius = 0.5
height = 0.2
[node name="Car" type="Node3D"]
script = ExtResource("1")
[node name="Wheel" type="Node3D" parent="."]
position = Vector3(0, 0.5, 0)
[node name="Tire" type="MeshInstance3D" parent="Wheel"]
rotation = Vector3(1.5707963, 0, 0)
mesh = SubResource("tire")
[node name="Other" type="Marker3D" parent="."]
position = Vector3(0, 0.5, 2)
`)
  await writeFile(path.join(game, "test/replays.json"), JSON.stringify([{ name: "roll", track: "Wheel", wheelRadius: 0.5, spanTo: "Other",
    phases: [{ hold: "-", ticks: 60, expect: { peakSlip: [0, 0.001], minSpan: [1.999, 2.001], maxSpan: [1.999, 2.001], minY: 0.5, maxY: 0.5 } }] }]))
  const run = async (spin, extra = "pass") => {
    await writeFile(path.join(game, "player.gd"), `extends Node3D
var ticks := 0
func _physics_process(delta: float) -> void:
	ticks += 1
	position.x += 4.0 * delta
	$Wheel.rotate_z(${spin} * delta)
	${extra}
`)
    return runGodot({ workspace: root, directory: root, args: { action: "test" } })
  }
  assert.match((await run(8)).failures[0], /peakSlip.*got 8(\.0+)? m\/s/)
  assert.match((await run(0)).failures[0], /peakSlip.*got 4(\.0+)? m\/s/)
  assert.match((await run(-8, "position.z += delta")).failures[0], /peakSlip.*got 1(\.0+)? m\/s/)
  assert.match((await run(-8, "$Other.position.z = 3 if ticks == 7 else 2")).failures[0], /maxSpan.*got 3 m at tick 7/)
  const good = await run(-8)
  assert.equal(good.passed, 1, JSON.stringify(good))
})

test("a real projected 3D mesh disagrees with a displaced web render until the visual offset is fixed", {
  ...realGodot, skip: realGodot.skip || !browser && "No browser here",
}, async (t) => {
  const root = await folder(t)
  await mkdir(path.join(root, "test"))
  await writeFile(path.join(root, "project.godot"), `config_version=5
[application]
config/name="Projection"
run/main_scene="res://main.tscn"
[display]
window/size/viewport_width=640
window/size/viewport_height=360
[rendering]
renderer/rendering_method="gl_compatibility"
`)
  await writeFile(path.join(root, "main.tscn"), `[gd_scene format=3]
[ext_resource type="Script" path="res://main.gd" id="1"]
[sub_resource type="StandardMaterial3D" id="red"]
shading_mode = 0
albedo_color = Color(1, 0, 0, 1)
[sub_resource type="BoxMesh" id="cube"]
material = SubResource("red")
[node name="Root" type="Node3D"]
script = ExtResource("1")
[node name="Camera" type="Camera3D" parent="."]
position = Vector3(0, 0, 5)
projection = 1
size = 3.6
current = true
[node name="Box" type="MeshInstance3D" parent="."]
mesh = SubResource("cube")
`)
  await writeFile(path.join(root, "test/journey.json"), JSON.stringify({ version: 1, width: 640, height: 360, steps: [
    { name: "ready", expect: { state: { mode: "ready" } } },
    { name: "right", actions: [{ type: "press", key: "ArrowRight" }], expect: { state: { mode: "moved" } } },
  ] }))
  await writeFile(path.join(root, "test/replays.json"), JSON.stringify([{ name: "box", track: "Box", phases: [
    { hold: "key/Right", ticks: 3, expect: { x: 1, render: { step: "right", color: "#ff0000", tolerance: 0.03 } } },
  ] }]))
  const run = async (offset) => {
    await writeFile(path.join(root, "main.gd"), `extends Node3D
func _ready():
	publish("ready")
func publish(mode):
	if OS.has_feature("web"):
		var info = JavaScriptBridge.create_object("Object")
		info.mode = mode
		JavaScriptBridge.get_interface("window").__nurelPlay = info
func _input(event):
	if event is InputEventKey and event.pressed and event.keycode == KEY_RIGHT:
		$Box.position.x = 1.0
		if OS.has_feature("web"):
			$Box.position.x += ${offset}
		publish("moved")
`)
    return runGodot({ workspace: root, directory: root, args: { action: "test", question: "Is the red cube intact?" } })
  }
  const bad = await run(1)
  assert.match(bad.failures?.[0] ?? "", /right failed.*box tick 3.*center differs/, JSON.stringify(bad))
  assert.equal(bad.replays[0].passed, true)
  assert.equal(bad.journey.critique, undefined)
  const good = await run(0)
  assert.equal(good.passed, 2, JSON.stringify(good))
  assert.ok(good.journey.steps[1].measurements[0].screen.error < 0.01)
  assert.equal(good.journey.critique.status, "unverified")
})

test("the actual slide collider and signed post-impact velocity must both match", realGodot, async (t) => {
  const root = await workspace(t)
  const game = path.join(root, "game")
  await mkdir(path.join(game, "test"))
  await writeFile(path.join(game, "main.tscn"), `[gd_scene format=3]
[ext_resource type="Script" path="res://player.gd" id="1"]
[sub_resource type="RectangleShape2D" id="box"]
size = Vector2(10, 10)
[node name="Scene" type="Node2D"]
[node name="Player" type="CharacterBody2D" parent="."]
script = ExtResource("1")
[node name="Shape" type="CollisionShape2D" parent="Player"]
shape = SubResource("box")
[node name="Wall" type="StaticBody2D" parent="."]
position = Vector2(20, 0)
[node name="Shape" type="CollisionShape2D" parent="Wall"]
shape = SubResource("box")
`)
  await writeFile(path.join(game, "player.gd"), `extends CharacterBody2D
func _physics_process(_delta):
	velocity.x = 60.0
	move_and_slide()
`)
  const run = async (contact, endVelocityX) => {
    await writeFile(path.join(game, "test/replays.json"), JSON.stringify([{ name: "impact", track: "Player", phases: [
      { hold: "-", ticks: 5, expect: { endVelocityX: [59, 61] } },
      { hold: "-", ticks: 15, expect: { contact, endVelocityX } },
    ] }]))
    return runGodot({ workspace: root, directory: root, args: { action: "test" } })
  }
  const stop = await run("Wall", [-0.1, 0.1])
  assert.equal(stop.passed, 1, JSON.stringify(stop))
  const wrong = await run("Floor", [-61, -59])
  assert.match(wrong.replays[0].failures.join(" "), /found Wall.*endVelocityX expected/)
})
