import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import http from "node:http"
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { BLENDER, blenderDetail, blenderHome, blenderTarget, findBlender, installBlender, readBlender } from "../src/plugins/blender/install.js"
import { DISTANCE_VIEW, LIMITS, VIEWS, blenderArgsRefusal, blenderTool, checkModel, inlineScript, modelFindings, modelWarnings, parseAudit, parseInspection, planRun, renderQuestion, reviewRenders, runAdvice, runBlender, videoConvert, videoFrames } from "../src/plugins/blender/run.js"
import { assetTargets } from "../src/assets.js"
import { recordFindOutcome } from "../src/asset-find-gate.js"
import { pluginState } from "../src/plugins/catalog.js"
import { debianCandidates, runTool } from "../src/plugins/libraries.js"
import { decodePNG, encodePNG } from "../src/png.js"
import blenderPlugin from "../src/blender-plugin.js"
import { pluginTool } from "../src/plugin-api.js"
import { saveRegistry } from "../src/registry.js"
import { listShots, recordShot, saveFrames } from "../src/screenshots.js"
import { commandMachine } from "./fixtures/command-machine.js"
import { removeLast } from "./fixtures/remove-last.js"

const exec = promisify(execFile)
const real = await findBlender().catch(() => undefined)

async function folder(t, prefix = "nurel-blender-") {
  const made = await realpath(await mkdtemp(path.join(tmpdir(), prefix)))
  removeLast(t, made)
  return made
}

// A program standing in for Blender: it finds the last -P SCRIPT and the arguments after --. Run with
// NurelCode's inspection helper it writes that helper's report and six labelled "renders" (copies of
// the project's frame-fixture.png, if any, so a describer can read them); run with
// any other script (a run's own, followed by the material audit) it writes each argument as a file,
// or with "hang" starts a child and waits, and copies the project's audit-fixture.json, if any, as
// the audit's report (physics-fixture.json instead when the physics audit is asked for and it has one).
// It prints the project's print-fixture.txt to stdout and stderr-fixture.txt to stderr, and fails
// when that holds a Python traceback. A run's script given NURELCODE_ASSET copies it to asset-env.json,
// and the inspection given a distance renders a seventh view, "distance", at the viewport it is given,
// reporting the pixels per meter that viewport, field of view and distance make.
async function fakeBlender(t) {
  const bin = await folder(t, "nurel-fake-blender-")
  const executable = path.join(bin, "blender")
  await writeFile(executable, `#!/bin/sh
script=""
while [ $# -gt 0 ]; do
  case "$1" in -P) script="$2"; shift 2 ;; --) shift; break ;; *) shift ;; esac
done
case "$script" in
  */plugins/blender/inspect.py)
    renders=""
    if [ -n "$3" ]; then
      views=""
      names="front right back left material wireframe"
      if [ -n "$8" ]; then names="$names distance"; fi
      for name in $names; do
        if [ -f frame-fixture.png ]; then cp frame-fixture.png "$3/$name.png"; else printf 'png %s' "$name" > "$3/$name.png"; fi
        views="$views\${views:+,}{\\"view\\":\\"$name\\",\\"label\\":\\"$name view\\",\\"file\\":\\"$3/$name.png\\",\\"seconds\\":1.5}"
      done
      distance=""
      if [ -n "$8" ]; then
        ppm=$(awk -v d="$8" -v f="$9" -v h="\${11}" 'BEGIN { a = f * 3.141592653589793 / 360; printf "%.6f", h * cos(a) / (2 * d * sin(a)) }')
        distance=",\\"distance\\":{\\"distance_m\\":$8,\\"fov\\":$9,\\"width\\":\${10},\\"height\\":\${11},\\"crop\\":[\${10},\${11}],\\"ppm\\":$ppm}"
      fi
      renders=",\\"renders\\":{\\"engine\\":\\"$4\\",\\"samples\\":$5,\\"width\\":$6,\\"height\\":$7,\\"views\\":[$views]$distance}"
    fi
    printf '{"format":"glb","gltf":{"version":"2.0","generator":"fake","extensionsUsed":[],"extensionsRequired":[],"scaledNodes":[],"scaledNodeCount":0,"matrixNodes":0},"fileBytes":4,"externalBytes":0,"objects":1,"meshes":1,"meshData":1,"triangles":12,"vertices":24,"materials":1,"materialNames":["Red"],"textures":[],"textureCount":0,"animations":0,"bounds":{"min":[-0.5,0,-0.5],"max":[0.5,1,0.5],"size":[1,1,1],"center":[0,0.5,0]}%s}' "$renders" > "$2" ;;
  *)
    if [ -n "$NURELCODE_BLENDER_AUDIT" ] && [ -n "$NURELCODE_BLENDER_PHYSICS" ] && [ -f physics-fixture.json ]; then cp physics-fixture.json "$NURELCODE_BLENDER_AUDIT"
    elif [ -n "$NURELCODE_BLENDER_AUDIT" ] && [ -f audit-fixture.json ]; then cp audit-fixture.json "$NURELCODE_BLENDER_AUDIT"; fi
    if [ -n "$NURELCODE_ASSET" ]; then printf '%s' "$NURELCODE_ASSET" > asset-env.json; fi
    if [ "$1" = "hang" ]; then sleep 60 & echo $! > "$2"; sleep 60; fi
    for out; do printf 'glTF' > "$out"; done
    if [ -f print-fixture.txt ]; then cat print-fixture.txt; fi
    if [ -f stderr-fixture.txt ]; then cat stderr-fixture.txt >&2; if grep -q Traceback stderr-fixture.txt; then exit 1; fi; fi
    echo "built $#" ;;
esac
`, { mode: 0o755 })
  return { label: "fake Blender", executable, env: {} }
}

// A project folder with a script (its content is the fake's business, not NurelCode's).
async function project(t) {
  const root = await folder(t, "nurel-blender-project-")
  await writeFile(path.join(root, "build.py"), "import bpy\n")
  return root
}

// A stand-in for Blender's bpy, enough for convert.py to read a video at fps and draw its poster: the
// poster holds the frame rate the render was set to (fps / fps_base).
const BPY = (fps) => `from types import SimpleNamespace as NS
class Strips:
    def new_movie(self, *args): return NS(frame_final_duration=300)
    def new_sound(self, *args): raise RuntimeError("no sound")
def render_still(**kw):
    render = scene.render
    open(render.filepath, "w").write(repr(render.fps / render.fps_base))
scene = NS(sequence_editor_create=lambda: NS(strips=Strips()), render=NS(fps=24, fps_base=1.0, image_settings=NS()), view_settings=NS(), frame_set=lambda frame: None)
context = NS(scene=scene)
data = NS(movieclips=NS(load=lambda video: NS(size=(64, 36), frame_duration=300, fps=${fps})))
ops = NS(wm=NS(read_factory_settings=lambda **kw: None), render=NS(render=render_still))
`

test("a bake that fails leaves each material wired to its shader and the scene's engine and samples as they were", { skip: spawnSync("python3", ["--version"]).status !== 0 && "python3 is not here" }, async () => {
  // nurel_bpy run on a stand-in bpy whose bake fails (test/fixtures/bpy-stub), as Cycles' can.
  const stub = new URL("./fixtures/bpy-stub", import.meta.url).pathname
  const modules = new URL("../src/plugins/blender/modules", import.meta.url).pathname
  const { stdout } = await exec("python3", ["-I", "-B", "-c", `import json, sys
sys.path[:0] = sys.argv[1:3]
import bpy, nurel_bpy
error = None
try:
    nurel_bpy.bake_pbr([bpy.part], size=64, maps=["base_color", "roughness"])
except RuntimeError as failed:
    error = str(failed)
tree = bpy.material.node_tree
print(json.dumps({"error": error, "engine": bpy.context.scene.render.engine, "samples": bpy.context.scene.cycles.samples,
    "surface": tree.output.inputs["Surface"].links[0].from_node.type, "emission": [node.type for node in tree.nodes if node.type == "EMISSION"]}))`, stub, modules])
  assert.deepEqual(JSON.parse(stdout), { error: "Cycles could not bake: out of memory", engine: "BLENDER_EEVEE_NEXT", samples: 64, surface: "BSDF_PRINCIPLED", emission: [] })
})

test("conversion and frame review keep a fractional frame rate exactly, so a 29.97 fps video does not drift from its sound", { skip: spawnSync("python3", ["--version"]).status !== 0 && "python3 is not here" }, async (t) => {
  const scratch = await folder(t)
  const convert = new URL("../src/plugins/blender/convert.py", import.meta.url).pathname
  for (const fps of [29.97, 23.976, 25]) {
    await writeFile(path.join(scratch, "bpy.py"), BPY(fps))
    const poster = path.join(scratch, `poster-${fps}.txt`)
    await exec("python3", ["-I", "-c", "import runpy, sys; sys.path.insert(0, sys.argv[1]); sys.argv = sys.argv[2:]; runpy.run_path(sys.argv[0], run_name='__main__')",
      scratch, convert, "--", "clip.mp4", "poster", scratch, poster, path.join(scratch, "report.json")])
    const frames = new URL("../src/plugins/blender/frames.py", import.meta.url).pathname
    await exec("python3", ["-I", "-c", "import runpy, sys; sys.path.insert(0, sys.argv[1]); sys.argv = sys.argv[2:]; runpy.run_path(sys.argv[0], run_name='__main__')",
      scratch, frames, "--", "clip.mp4", scratch, path.join(scratch, "frames.json"), "1"])
    assert.ok(Math.abs(Number(await readFile(path.join(scratch, "frame-1.png"), "utf8")) - fps) < 1e-9)
    assert.ok(Math.abs(Number(await readFile(poster, "utf8")) - fps) < 1e-9, `${fps} fps kept: ${await readFile(poster, "utf8")}`)
  }
})

test("the pin is one Blender LTS build with Blender's SHA-256 for Linux x64 and macOS arm64, fetched from download.blender.org first, into NurelCode's data folder", () => {
  assert.match(BLENDER.version, /^\d+\.\d+\.\d+$/)
  assert.match(BLENDER.label, /LTS$/)
  assert.deepEqual(Object.keys(BLENDER.archives).sort(), ["darwin-arm64", "linux-x64"])
  for (const archive of Object.values(BLENDER.archives)) assert.match(archive.sha256, /^[0-9a-f]{64}$/)
  assert.equal(blenderHome({ XDG_DATA_HOME: "/data", HOME: "/home/u" }), "/data/nurelcode/blender")
  assert.equal(blenderHome({ XDG_DATA_HOME: "relative", HOME: "/home/u" }), "/home/u/.local/share/nurelcode/blender")
  const linux = blenderTarget({ env: { HOME: "/home/u" }, platform: "linux", arch: "x64" })
  assert.equal(linux.urls[0], `https://download.blender.org/release/${BLENDER.series}/blender-${BLENDER.version}-linux-x64.tar.xz`)
  assert.ok(linux.urls.length > 1 && linux.urls.every((url) => url.startsWith("https://") && url.endsWith(`/${BLENDER.series}/blender-${BLENDER.version}-linux-x64.tar.xz`)))
  assert.equal(linux.executable, `/home/u/.local/share/nurelcode/blender/${BLENDER.version}/blender-${BLENDER.version}-linux-x64/blender`)
  const mac = blenderTarget({ env: { HOME: "/Users/u" }, platform: "darwin", arch: "arm64" })
  assert.equal(mac.executable, `/Users/u/.local/share/nurelcode/blender/${BLENDER.version}/Blender.app/Contents/MacOS/Blender`)
  assert.match(mac.urls[0], /macos-arm64\.dmg$/)
  for (const [platform, arch] of [["darwin", "x64"], ["linux", "arm64"], ["win32", "x64"]])
    assert.throws(() => blenderTarget({ platform, arch }), /no Blender build for .*NURELCODE_BLENDER/)
  // The libraries Blender's tarball links that minimal systems lack come from these packages.
  assert.deepEqual(["libSM.so.6", "libGL.so.1", "libGLdispatch.so.0", "libXi.so.6"].map((library) => debianCandidates(library)[0]), ["libsm6", "libgl1", "libglvnd0", "libxi6"])
})

test("Blender is NURELCODE_BLENDER, then NurelCode's own, then on macOS the one in /Applications; the plugin is ready with any of them", async (t) => {
  const home = await folder(t)
  const fake = await fakeBlender(t)
  const env = { HOME: home }
  await assert.rejects(findBlender({ env: { ...env, NURELCODE_BLENDER: path.join(home, "missing") } }), /NURELCODE_BLENDER names .*not an executable/)
  assert.equal((await findBlender({ env: { ...env, NURELCODE_BLENDER: fake.executable } })).executable, fake.executable)
  assert.equal(await findBlender({ env, platform: "linux", arch: "x64" }), undefined)
  assert.equal((await findBlender({ env, platform: "darwin", arch: "arm64", application: fake.executable })).executable, fake.executable)
  const other = await pluginState("blender", { env, platform: "darwin", arch: "arm64", application: fake.executable })
  assert.equal(other.state, "ready")
  assert.match(other.detail, /^Uses Blender at .*\nNurelCode's Blender .* LTS is not installed: nurelcode plugin add blender installs it into /)
  assert.deepEqual([(await pluginState("blender", { env, platform: "linux", arch: "x64" })).state, (await pluginState("blender", { env, platform: "linux", arch: "arm64" })).detail],
    ["not-installed", "NurelCode has no Blender build for linux-arm64 (it installs the Linux x64 and macOS arm64 builds); set NURELCODE_BLENDER to a Blender executable."])
  assert.equal((await pluginState("blender", { env: { ...env, NURELCODE_BLENDER: path.join(home, "missing") } })).state, "broken")
})

test("install takes the first source that serves the pinned checksum, unpacks it without root, proves it renders and records it; a wrong checksum installs nothing", async (t) => {
  const home = await folder(t)
  const work = await folder(t)
  // The archive as Blender ships it: one folder with the blender executable in it.
  const root = path.join(work, "blender-9.9.9-linux-x64")
  await mkdir(root)
  // The install check renders a frame to the path its script names and reads the version printed.
  await writeFile(path.join(root, "blender"), `#!/bin/sh
frame=$(printf '%s\\n' "$6" | sed -n "s/^scene.render.filepath = \\"\\(.*\\)\\"$/\\1/p")
printf 'png' > "$frame"
echo "NURELCODE_BLENDER 9.9.9 LTS"
`, { mode: 0o755 })
  await exec("tar", ["-cJf", path.join(work, "blender.tar.xz"), "-C", work, "blender-9.9.9-linux-x64"])
  const archive = await readFile(path.join(work, "blender.tar.xz"))
  const requests = []
  const server = http.createServer((request, response) => {
    requests.push(request.url)
    if (request.url.startsWith("/refused/")) return response.writeHead(403).end("Just a moment...")
    response.end(archive)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const base = `http://127.0.0.1:${server.address().port}`
  const pin = (sha256) => ({ version: "9.9.9", label: "Blender 9.9.9 LTS", series: "Blender9.9", sources: [`${base}/refused`, `${base}/mirror`],
    archives: { "linux-x64": { file: "blender-9.9.9-linux-x64.tar.xz", root: "blender-9.9.9-linux-x64", executable: "blender", sha256 } } })
  const commands = []
  // ldd answers that nothing is missing: this system has every library Blender links.
  const run = (command, args, options) => { commands.push([path.basename(command), ...args]); return command === "ldd" ? Promise.resolve({ stdout: "", stderr: "" }) : runTool(command, args, options) }
  const options = { env: { HOME: home }, platform: "linux", arch: "x64", run }
  await assert.rejects(installBlender({ ...options, pin: pin("0".repeat(64)) }), /nothing was installed.*does not match its pinned checksum/)
  assert.equal(await readBlender({ ...options, pin: pin("0".repeat(64)) }), undefined)
  assert.deepEqual(await readdir(path.join(blenderHome({ HOME: home }), "9.9.9")), [], "no download or unpacked files are left")
  const good = pin(createHash("sha256").update(archive).digest("hex"))
  const installed = await installBlender({ ...options, pin: good })
  assert.equal(installed.already, false)
  assert.equal(installed.record.source, `${base}/mirror/Blender9.9/blender-9.9.9-linux-x64.tar.xz`)
  assert.equal(installed.record.checked.version, "9.9.9")
  assert.equal(installed.record.libraries, undefined)
  assert.deepEqual(requests.slice(-2), ["/refused/Blender9.9/blender-9.9.9-linux-x64.tar.xz", "/mirror/Blender9.9/blender-9.9.9-linux-x64.tar.xz"])
  assert.equal((await readBlender({ ...options, pin: good })).executable, path.join(blenderHome({ HOME: home }), "9.9.9", "blender-9.9.9-linux-x64", "blender"))
  assert.equal((await installBlender({ ...options, pin: good })).already, true)
  assert.ok(!commands.some(([name, ...args]) => name === "sudo" || name === "apt-get" && args[0] !== "download"), "nothing runs as root or installs system packages")
  assert.match(blenderDetail(installed.record), /^NurelCode's Blender 9\.9\.9 LTS \(linux-x64\), installed .*\nRuns: .*\nChecked: Blender 9\.9\.9 rendered a test frame/)
})

test("a run is refused before Blender starts when its script, outputs, arguments or time limit are not the project's", async (t) => {
  const root = await project(t)
  const outside = await folder(t)
  await writeFile(path.join(outside, "evil.py"), "")
  await symlink(path.join(outside, "evil.py"), path.join(root, "link.py"))
  await writeFile(path.join(root, "notes.txt"), "")
  const plan = await planRun(root, { script: "build.py", outputs: ["public/models/plane.glb", "public/models/plane.glb", "art/plane.blend"], args: ["--wings", "2"] })
  assert.equal(plan.script, "build.py")
  assert.deepEqual(plan.outputs, [path.join(root, "public/models/plane.glb"), path.join(root, "art/plane.blend")])
  assert.equal(plan.timeoutMs, LIMITS.timeoutSeconds * 1000)
  assert.equal(plan.models, 1)
  assert.deepEqual({ ...plan.renders, question: undefined }, { enabled: true, engine: "cycles", samples: 32, width: 1024, height: 768, question: undefined })
  for (const [args, refusal] of [
    [{ script: "notes.txt" }, /\.py/], [{ script: "missing.py" }, /no script missing\.py/], [{ script: "link.py" }, /outside the project/],
    [{ script: path.join(outside, "evil.py") }, /outside the project/], [{ script: "build.py", outputs: ["../plane.glb"] }, /outside the project/],
    [{ script: "build.py", outputs: [".nurel/screenshots/x.png"] }, /\.nurel folder/], [{ script: "build.py", outputs: ["plane.fbx"] }, /not a \.glb, \.gltf, \.blend, \.png file/],
    [{ script: "build.py", args: ["a\0b"] }, /32 strings/], [{ script: "build.py", args: Array(33).fill("x") }, /32 strings/],
    [{ script: "build.py", timeout_seconds: 5 }, /10-1800/], [{ script: "build.py", renders: { engine: "eevee" } }, /cycles or workbench/],
    [{ script: "build.py", renders: { samples: 0 } }, /samples 1-512/], [{ script: "build.py", renders: { width: 99999 } }, /width 160-2048/],
  ]) await assert.rejects(planRun(root, args), refusal, JSON.stringify(args))
  await assert.rejects(runBlender({ workspace: root, directory: root, args: { script: "build.py" }, find: async () => undefined }), /not installed.*Do not install Blender.*nurelcode plugin add blender/)
  await assert.rejects(runBlender({ workspace: root, directory: root, args: { script: "build.py" }, requester: "coder", find: async () => undefined }), /urgent workflow_message.*main asks the user/)
})

test("a script given inline runs without a separate write: from a scratch copy, or saved to the path it names in the project", async (t) => {
  const root = await project(t)
  const blender = await fakeBlender(t)
  const source = "import bpy\nbpy.ops.mesh.primitive_cube_add()"
  assert.equal(inlineScript(source), true)
  assert.equal(inlineScript("import bpy; bpy.ops.wm.quit_blender()"), true, "one line of code is code")
  for (const name of ["build.py", "notes.txt", "art/ship build.py"]) assert.equal(inlineScript(name), false, name)
  const scratch = await runBlender({ workspace: root, directory: root, findGate: false, args: { script: source, args: ["ship.glb"], outputs: ["ship.glb"], renders: { enabled: false } }, find: async () => blender })
  assert.equal(scratch.exitCode, 0)
  assert.equal(scratch.script, "inline script")
  assert.deepEqual((await readdir(root)).sort(), ["build.py", "ship.glb"], "a scratch script leaves nothing in the project but what it built")
  const saved = await runBlender({ workspace: root, directory: root, findGate: false, args: { script: source, path: "art/ship.py", args: ["boat.glb"], outputs: ["boat.glb"], renders: { enabled: false } }, find: async () => blender })
  assert.equal(saved.script, "art/ship.py")
  assert.equal(await readFile(path.join(root, "art/ship.py"), "utf8"), `${source}\n`, "the named path keeps the script with the work")
  await assert.rejects(runBlender({ workspace: root, directory: root, args: { script: source, path: "../ship.py" }, find: async () => blender }), /outside the project/)
  await assert.rejects(runBlender({ workspace: root, directory: root, args: { script: source, path: "art/ship.txt" }, find: async () => blender }), /\.py file/)
  // A call refused for any other reason leaves the file at its path as it was.
  await assert.rejects(runBlender({ workspace: root, directory: root, args: { script: "import bpy", path: "art/ship.py", timeout_seconds: 5 }, find: async () => blender }), /timeout_seconds is 10-1800/)
  await assert.rejects(runBlender({ workspace: root, directory: root, args: { script: "import bpy", path: "art/ship.py" }, find: async () => undefined }), /not installed/)
  assert.equal(await readFile(path.join(root, "art/ship.py"), "utf8"), `${source}\n`, "not overwritten")
  await assert.rejects(planRun(root, { script: " \n " }), /empty/)
  // A .py in the project that links outside it is never written through.
  const outside = await mkdtemp(path.join(tmpdir(), "nurel-blender-outside-"))
  removeLast(t, outside)
  await writeFile(path.join(outside, "victim.py"), "kept\n")
  await symlink(path.join(outside, "victim.py"), path.join(root, "art", "linked.py"))
  await assert.rejects(runBlender({ workspace: root, directory: root, args: { script: source, path: "art/linked.py" }, find: async () => blender }), /is a link/)
  assert.equal(await readFile(path.join(outside, "victim.py"), "utf8"), "kept\n")
  // An output named .GIT or .Nurel lands in .git or .nurel on a volume that ignores case.
  for (const output of [".GIT/x.png", ".Nurel/x.glb"]) await assert.rejects(planRun(root, { script: "build.py", outputs: [output] }), /\.git or \.nurel folder/, output)
})

test("a run past its time limit is stopped with its whole process group, and nothing is inspected", async (t) => {
  const root = await project(t)
  const blender = await fakeBlender(t)
  const pidFile = path.join(root, "child.pid")
  // Start the timeout with Blender. A deadline from before setup can expire
  // before the fixture has spawned the child whose cleanup this test verifies.
  const result = await runBlender({ workspace: root, directory: root, findGate: false, find: async () => blender,
    args: { script: "build.py", args: ["hang", pidFile], outputs: ["plane.glb"], timeout_seconds: 10 } })
  assert.equal(result.timedOut, true)
  assert.match(result.note, /stopped at the 10 s limit, with its whole process group; nothing was inspected/)
  assert.deepEqual(result.outputs, [{ path: "plane.glb", missing: true }])
  const child = Number(await readFile(pidFile, "utf8"))
  assert.throws(() => process.kill(child, 0), { code: "ESRCH" }, "the script's own child was stopped too")
})

test("Blender's report on a model is checked, and warnings name what would hurt a web scene", () => {
  const report = { format: "glb", gltf: { version: "2.0", generator: "Khronos glTF Blender I/O", extensionsUsed: [], extensionsRequired: [], scaledNodes: [], scaledNodeCount: 0, matrixNodes: 0 },
    fileBytes: 2048, externalBytes: 0, objects: 3, meshes: 3, meshData: 3, triangles: 4800, vertices: 2600, materials: 4, materialNames: [], textures: [{ name: "paint", width: 1024, height: 1024, bytes: 1 }],
    textureCount: 1, animations: 0, bounds: { min: [-4.5, 0, -3.8], max: [4.5, 2.9, 4.2], size: [9, 2.9, 8], center: [0, 1.45, 0.2] } }
  const parsed = parseInspection(JSON.stringify(report))
  assert.deepEqual(modelWarnings(parsed), [])
  for (const damaged of [{ ...report, triangles: -1 }, { ...report, bounds: { ...report.bounds, size: [1, 2] } }, { ...report, format: "fbx" },
    { ...report, renders: { views: [{ view: "front", file: "a.png" }] } }]) assert.throws(() => parseInspection(JSON.stringify(damaged)), /report/)
  assert.throws(() => parseInspection("not json"), SyntaxError)
  const heavy = { ...report, triangles: 350000, fileBytes: 30 * 1024 * 1024, textures: [{ name: "skin", width: 8192, height: 4096 }],
    bounds: { min: [10, 0, 10], max: [12, 1, 12], size: [2, 1, 2], center: [11, 0.5, 11] },
    gltf: { ...report.gltf, scaledNodes: [{ name: "Wing", scale: [100, 100, 100] }], scaledNodeCount: 1, extensionsRequired: ["KHR_draco_mesh_compression"] } }
  const warnings = modelWarnings(heavy)
  for (const expected of [/350,000 triangles: over 200,000/, /Texture skin is 8192×4096: over 4096 px/, /30\.0 MB: over 25\.0 MB/, /origin \(0, 0, 0\) lies outside the model/,
    /1 node keep a scale \(Wing \(100\.00, 100\.00, 100\.00\)\): apply transforms/, /DRACOLoader/]) assert.ok(warnings.some((warning) => expected.test(warning)), String(expected))
  assert.match(modelWarnings({ ...report, bounds: { min: [0, 0, 0], max: [0.002, 0.001, 0.002], size: [0.002, 0.001, 0.002], center: [0.001, 0.0005, 0.001] } }).join(" "), /0\.2 cm across: check the units/)
  assert.match(modelWarnings({ ...report, meshes: 0 }).join(" "), /no meshes/)
  assert.match(modelWarnings({ ...report, gltf: { ...report.gltf, rotatedNodes: [{ name: "Prop", rotation: [0, 0.7071, 0, 0.7071] }], rotatedNodeCount: 1 } }).join(" "),
    /1 node keeps a rotation \(Prop\): three\.js turns a node about its own axes, so a moving part's spin axis is not the model's/)
  // A model for a Godot game hears what Godot does with it.
  const godot = modelWarnings(heavy, { app: "Godot" })
  assert.ok(godot.includes("Its origin (0, 0, 0) lies outside the model (bounds (10.00, 0.00, 10.00) to (12.00, 1.00, 12.00) m): Godot places, turns and scales it around that point; move the origin to the model's center or base before export."), godot.join("\n"))
  assert.ok(godot.includes("It requires Draco decompression, which Godot's glTF import does not do: export it without Draco compression."))
  assert.ok(!godot.join(" ").includes("three.js"))
  assert.match(renderQuestion({ file: "game/models/tile.glb", labels: ["front view"], size: [1, 1, 1], app: "Godot" }), /^These are 1 renders of the 3D model game\/models\/tile\.glb as Godot gets it \(the exported file imported into an empty scene\)/)
  // The new fields and the labelled views are checked like the rest.
  for (const damaged of [{ ...report, materialMaps: [{ name: "Fabric", maps: { baseColor: 3 } }] }, { ...report, parts: [{ name: "Prop", size: [1, 2], origin: [0, 0, 0] }] },
    { ...report, renders: { views: VIEWS.map((view) => ({ view, file: `${view}.png` })) } }]) assert.throws(() => parseInspection(JSON.stringify(damaged)), /report/)
  assert.ok(parseInspection(JSON.stringify({ ...report, renders: { views: VIEWS.map((view) => ({ view, label: `${view} view`, file: `${view}.png` })) } })))
})

test("parts that touch nothing joined to the model's main body are named, largest first and at most five; a whole model hears nothing", () => {
  const report = { format: "glb", gltf: { version: "2.0", generator: "Khronos glTF Blender I/O", extensionsUsed: [], extensionsRequired: [], scaledNodes: [], scaledNodeCount: 0, matrixNodes: 0 },
    fileBytes: 2048, externalBytes: 0, objects: 9, meshes: 9, meshData: 9, triangles: 4800, vertices: 2600, materials: 1, materialNames: [], textures: [], textureCount: 0, animations: 0,
    bounds: { min: [-4.5, 0, -3.8], max: [4.5, 2.9, 4.2], size: [9, 2.9, 8], center: [0, 1.45, 0.2] } }
  assert.deepEqual(modelWarnings(parseInspection(JSON.stringify({ ...report, apart: { count: 0, names: [] } }))), [])
  assert.deepEqual(modelWarnings(parseInspection(JSON.stringify({ ...report, apart: { count: 1, names: ["Wheel_L"] } }))),
    ["1 part touches nothing joined to the model's main body (Wheel_L): an assembled model's parts meet; check their positions."])
  assert.deepEqual(modelWarnings(parseInspection(JSON.stringify({ ...report, apart: { count: 7, names: ["Wing_upper", "Wing_lower", "Wheel_L", "Wheel_R", "Tyre_L", "Tyre_R", "Hub_L"] } }))),
    ["7 parts touch nothing joined to the model's main body (Wing_upper, Wing_lower, Wheel_L, Wheel_R, Tyre_L, …): an assembled model's parts meet; check their positions."])
  for (const apart of [{ count: -1, names: [] }, { count: 1, names: [3] }, { count: 1 }, { count: 0, names: [], unchecked: [5] }]) assert.throws(() => parseInspection(JSON.stringify({ ...report, apart })), /report/)
  assert.deepEqual(parseInspection(JSON.stringify({ ...report, apart: { count: 0, names: [], unchecked: ["Terrain: 612,000 vertices"] } })).apart.unchecked, ["Terrain: 612,000 vertices"])
})

// A frozen Target as src/assets.js computes it (IMPL-CONTRACT): a small prop seen from 6 m.
const CRATE = { id: "crate", role: "prop", phase: "base", size_m: 0.6, distance_m: 6, instances: 1, ppm: 107, px: 64, feature_m: 0.028, tris: 600, prims: 1, atlas: 128, maps: 1, decodedMB: 0.1,
  ceiling: { tris: 1200, prims: 2, decodedMB: 0.2 }, movers: [], assumptions: [] }

test("with a target a model is held to its ceilings, naming the fix, and its aims are findings; LIMITS stays the outer ceiling", () => {
  const report = parseInspection(JSON.stringify({ format: "glb", gltf: { version: "2.0", generator: "Khronos glTF Blender I/O", extensionsUsed: [], extensionsRequired: [], scaledNodes: [], scaledNodeCount: 0,
    matrixNodes: 0, primitives: 1 }, fileBytes: 2048, externalBytes: 0, objects: 1, meshes: 1, meshData: 1, triangles: 500, vertices: 300, materials: 1, materialNames: [], textures: [],
    textureCount: 0, animations: 0, bounds: { min: [-0.3, 0, -0.3], max: [0.3, 0.6, 0.3], size: [0.6, 0.6, 0.6], center: [0, 0.3, 0] } }))
  assert.deepEqual([modelWarnings(report, { target: CRATE }), modelFindings(report, CRATE), modelFindings(report, undefined)], [[], [], []], "within its aims")
  const aimed = { ...report, triangles: 900, gltf: { ...report.gltf, primitives: 2 }, textures: [{ name: "crate base color", width: 160, height: 160 }], textureCount: 1 }
  assert.deepEqual(modelWarnings(aimed, { target: CRATE }), [], "over its aims is no warning")
  assert.deepEqual(modelFindings(aimed, CRATE), ["900 triangles: over this asset's aim of 600 (ceiling 1,200).", "2 primitives: over this asset's aim of 1 (ceiling 2).",
    "0.1 MB of decoded texture: over this asset's aim of 0.1 MB (ceiling 0.2 MB).", "Texture crate base color is 160×160: larger than this asset's 128 px atlas."])
  const heavy = { ...report, triangles: 5000, gltf: { ...report.gltf, primitives: 7 }, textures: [{ name: "crate base color", width: 512, height: 512 }], textureCount: 1 }
  assert.deepEqual(modelWarnings(heavy, { target: CRATE }), [
    "5,000 triangles: over this asset's ceiling of 1,200 (aim 600): leave segments to the nb helpers, drop parts under 2.8 cm and paint small detail with nb.text or nb.decal.",
    "7 primitives: over this asset's ceiling of 2 (aim 1): export with nb.export_glb, which joins static parts by material, and name only the target's movers as moving parts.",
    "1.3 MB of decoded texture: over this asset's ceiling of 0.2 MB (aim 0.1 MB): bake one 128 px atlas with nb.bake_pbr(), which bakes only the channels that vary."])
  assert.deepEqual(modelFindings(heavy, CRATE), ["Texture crate base color is 512×512: larger than this asset's 128 px atlas."], "a ceiling's warning is not repeated as a finding")
  // Without a target nothing changes: the web's triangle limit, and no word of aims.
  assert.deepEqual(modelWarnings(heavy), [])
  assert.match(modelWarnings({ ...heavy, triangles: 250000 }).join(" "), /^250,000 triangles: over 200,000 is heavy for a web scene/)
  // A target never raises the machine's limit.
  assert.match(modelWarnings({ ...heavy, triangles: 250000 }, { target: { ...CRATE, ceiling: { ...CRATE.ceiling, tris: 900000 } } }).join(" "), /^250,000 triangles: over this asset's ceiling of 200,000/)
  // The distance view is the seventh, after the six; no other order reads as Blender's report.
  const scale = { distance_m: 5, fov: 60, width: 320, height: 240, crop: [320, 240], ppm: 41.569 }
  const views = (names, distance) => ({ ...report, renders: { views: names.map((view) => ({ view, label: `${view} view`, file: `${view}.png` })), distance } })
  assert.ok(parseInspection(JSON.stringify(views([...VIEWS, DISTANCE_VIEW], scale))))
  for (const names of [[DISTANCE_VIEW, ...VIEWS], [...VIEWS, "close"]]) assert.throws(() => parseInspection(JSON.stringify(views(names, scale))), /distance view/)
  // The distance view names the viewport it was rendered in and the scale measured on its camera, and only it does.
  for (const [names, distance] of [[[...VIEWS, DISTANCE_VIEW], undefined], [[...VIEWS, DISTANCE_VIEW], { ...scale, ppm: null }], [[...VIEWS, DISTANCE_VIEW], { ...scale, crop: [320] }], [VIEWS, scale]])
    assert.throws(() => parseInspection(JSON.stringify(views(names, distance))), /distance view does not name its viewport and measured pixels per meter/)
  assert.throws(() => parseInspection(JSON.stringify({ ...report, gltf: { ...report.gltf, primitives: -1 } })), /report/)
})

test("a task's frozen assets in NURELCODE_ASSET reach the script, and only a model with a target gets the distance view; without them nothing changes", async (t) => {
  const root = await project(t)
  const blender = await fakeBlender(t)
  const plane = assetTargets([{ id: "plane", file: "plane.glb", role: "hero", size_m: 1, distance_m: 5 }], { viewport: { width: 320, height: 240, fov: 60 } }).targets.plane
  const barrel = { ...CRATE, id: "barrel" }
  await Promise.all([["crate.glb", CRATE], ["barrel.glb", barrel], ["plane.glb", plane]]
    .map(([file, target]) => recordFindOutcome({ workspace: root, target, file, ranked: [] })))
  const env = { ...process.env, NURELCODE_ASSET: JSON.stringify({ "crate.glb": CRATE, "barrel.glb": barrel, "plane.glb": plane }) }
  const result = await runBlender({ workspace: root, directory: root, findGate: false, args: { script: "build.py", args: ["crate.glb", "other.glb", "plane.glb"], outputs: ["crate.glb", "other.glb", "plane.glb"] },
    context: { agent: "nurel", sessionID: "ses_1" }, find: async () => blender, env })
  assert.equal(result.exitCode, 0)
  assert.deepEqual(JSON.parse(await readFile(path.join(root, "asset-env.json"), "utf8")), { "crate.glb": CRATE, "barrel.glb": { ...CRATE, id: "barrel" }, "plane.glb": plane })
  const [crate, other, planned] = result.outputs
  assert.deepEqual(crate.renders.views, [...VIEWS, DISTANCE_VIEW])
  assert.deepEqual(other.renders.views, VIEWS, "a file with no target renders the six views")
  assert.equal(other.renders.distance, undefined)
  const shots = await listShots(root)
  assert.deepEqual(shots.find((shot) => shot.id === crate.renders.shot).views, [...VIEWS, DISTANCE_VIEW], "recorded like the other views")
  assert.equal(shots.find((shot) => shot.id === crate.renders.shot).frames.length, 7)
  // The distance view takes the target's own viewport, not the 1024×768 of the other renders, so its
  // pixels per meter are the target's: 240 / (2 · 5 m · tan 30°) = 41.569, recorded beside it.
  assert.equal(plane.ppm, 41.569)
  assert.deepEqual(planned.renders.distance, { distance_m: 5, fov: 60, width: 320, height: 240, crop: [320, 240], ppm: 41.569, targetPpm: 41.569, matches: true })
  assert.deepEqual(shots.find((shot) => shot.id === planned.renders.shot).distance, planned.renders.distance)
  // A target frozen before targets carried their viewport keeps its scale up to a whole px of
  // height; off its rounded ppm, the record says it does not match.
  assert.deepEqual(crate.renders.distance, { distance_m: 6, fov: 50, width: 799, height: 599, crop: [799, 599], ppm: 107.047, targetPpm: 107, matches: false })
  // Without assets the script sees no NURELCODE_ASSET and the call is what it was.
  await rm(path.join(root, "asset-env.json"))
  const plain = await runBlender({ workspace: root, directory: root, findGate: false, args: { script: "build.py", args: ["crate.glb"], outputs: ["crate.glb"], renders: { enabled: false } },
    find: async () => blender, env: { ...process.env, NURELCODE_ASSET: "" } })
  await assert.rejects(readFile(path.join(root, "asset-env.json")), { code: "ENOENT" })
  assert.equal(plain.outputs[0].findings, undefined)
})

test("an export that ran with export_yup=False hears that three.js expects Y-up; any other hears nothing", () => {
  const report = parseInspection(JSON.stringify({ format: "glb", gltf: { version: "2.0", generator: "Khronos glTF Blender I/O", extensionsUsed: [], extensionsRequired: [], scaledNodes: [], scaledNodeCount: 0, matrixNodes: 0 },
    fileBytes: 2048, externalBytes: 0, objects: 1, meshes: 1, meshData: 1, triangles: 12, vertices: 8, materials: 0, materialNames: [], textures: [], textureCount: 0, animations: 0,
    bounds: { min: [-1, 0, -1], max: [1, 1, 1], size: [2, 1, 2], center: [0, 0.5, 0] } }))
  const frame = (app) => `export_yup=False keeps Blender's Z-up in the glTF, where ${app} expects Y-up: build in Blender's frame (Z up, front toward -Y, width along X) and export with export_yup=True.`
  assert.deepEqual(modelWarnings(report, { zUp: true }), [frame("three.js")])
  assert.deepEqual(modelWarnings(report, { zUp: true, app: "Godot" }), [frame("Godot")])
  assert.deepEqual(modelWarnings(report, {}), [])
})

test("the up-axis warning uses the last completed export for the output's real path", async (t) => {
  const root = await project(t)
  const blender = await fakeBlender(t)
  const machine = commandMachine(root, blender.executable)
  await symlink("model.glb", path.join(root, "alias.glb"))
  for (const [exports, expected] of [
    [[{ file: "model.glb", yup: false }, { file: "model.glb", yup: true }], false],
    [[{ file: "model.glb", yup: true }, { file: "model.glb", yup: false }], true],
    [[{ file: "alias.glb", yup: false }, { file: "model.glb", yup: true }], false],
    [[{ file: "other.glb", yup: false }, { file: "model.glb", yup: true }], false],
    [[{ yup: false }, { file: "model.glb", yup: true }], false],
  ]) {
    await writeFile(path.join(root, "print-fixture.txt"), exports.map((item) => `NURELCODE_GLTF_EXPORT ${JSON.stringify(item)}\n`).join(""))
    const result = await runBlender({ workspace: root, directory: root, args: { script: "build.py", args: ["model.glb"], outputs: ["model.glb"], renders: { enabled: false } }, find: async () => blender, machine })
    assert.equal(result.exitCode, 0)
    assert.equal(result.outputs[0].warnings.some((warning) => warning.startsWith("export_yup=False")), expected, JSON.stringify(exports))
  }
})

test("the scene a script leaves and the task it serves add warnings: procedural materials glTF drops, and no textures where texture is asked for", () => {
  // inspect.py's report on a flat-colored export, and audit.py's on the scene that made it.
  const report = parseInspection(JSON.stringify({ format: "glb", gltf: { version: "2.0", generator: "Khronos glTF Blender I/O", extensionsUsed: [], extensionsRequired: [], scaledNodes: [], scaledNodeCount: 0,
    rotatedNodes: [], rotatedNodeCount: 0, matrixNodes: 0 }, fileBytes: 90000, externalBytes: 0, materialMaps: [{ name: "Wing canvas", maps: {} }, { name: "Red paint", maps: {} }],
    objects: 2, meshes: 2, meshData: 2, triangles: 4800, vertices: 2600, materials: 2, materialNames: ["Red paint", "Wing canvas"], textures: [], textureCount: 0, animations: 0,
    bounds: { min: [-4.5, 0, -3.8], max: [4.5, 2.9, 4.2], size: [9, 2.9, 8], center: [0, 1.45, 0.2] }, parts: [{ name: "Wing", size: [9, 0.1, 1.5], origin: [0, 2, 0] }] }))
  const audit = parseAudit(JSON.stringify({ materials: [{ name: "Wing canvas", procedural: ["Noise Texture", "Bump"] }, { name: "Not exported", procedural: ["Voronoi Texture"] }] }))
  assert.deepEqual(modelWarnings(report, { audit, asked: "Biplane with textured fabric wings: weave, tapes and rib stitching" }), [
    "Material Wing canvas uses procedural nodes that glTF doesn't export (Noise Texture, Bump), so three.js shows it flat: bake them to image textures (base color, normal, roughness) before export.",
    "The task asks for texture, but the file has no textures (no images in the glTF), so three.js shows flat colors: bake or paint image textures and export them with the model."])
  assert.deepEqual(modelWarnings(report, { asked: "A gray block-out of the hangar" }), [], "no audit, and no texture asked for")
  assert.deepEqual(modelWarnings({ ...report, textures: [{ name: "fabric", width: 1024, height: 1024 }], textureCount: 1 }, { asked: "textured wings" }), [], "a textured file")
  // Names a file declares with Blender's copy suffix are named; one that merely ends in digits is not.
  const copied = { ...report, materialMaps: [{ name: "Mesa.001", maps: { baseColor: "Mesa base color.002" } }, { name: "Panel 12", maps: {} }], materialNames: ["Mesa.001", "Panel 12"] }
  assert.deepEqual(modelWarnings(copied), ["Material or texture names Mesa.001, Mesa base color.002 end in Blender's copy suffix (.001), so three.js code that looks a material or texture up by its own name finds nothing: export with nb.export_glb, which gives each copy its own name back and merges copies that look alike; where two by one name differ it keeps both and says so, so rename one of them."])
  assert.match(modelWarnings({ ...copied, materialMaps: undefined, textures: [{ name: "Rock.003", width: 8, height: 8 }], textureCount: 1 }, { app: "Godot" }).join(" "),
    /^Material or texture names Mesa\.001, Rock\.003 end in Blender's copy suffix \(\.001\), so Godot code/, "Blender's names after import without materialMaps")
  for (const damaged of ['{"materials":[{"name":3,"procedural":[]}]}', '{"materials":[{"name":"x","procedural":"Noise"}]}', "{}"]) assert.equal(parseAudit(damaged), undefined, damaged)
})

test("a top-level question is the renders' question, and a key workflow_blender does not take is refused by name before anything runs", async (t) => {
  const root = await project(t)
  assert.equal(blenderArgsRefusal({ script: "build.py", outputs: ["a.glb"], question: "Spokes?", renders: { samples: 8, question: "Tapes?" } }), undefined)
  assert.equal(blenderArgsRefusal({ script: "build.py", questions: "Spokes?" }), "workflow_blender has no argument questions: it takes script, path, args, outputs, question, renders, physics, verify_godot, timeout_seconds, and renders takes enabled, engine, samples, width, height, question, mode, times. Nothing ran; call it again with those.")
  assert.match(blenderArgsRefusal({ script: "build.py", task_id: `task-${"a".repeat(32)}` }), /no argument task_id/, "a coder's call names no task")
  assert.equal(blenderArgsRefusal({ script: "build.py", task_id: `task-${"a".repeat(32)}` }, { taskID: true }), undefined, "main's may")
  assert.match(blenderArgsRefusal({ script: "build.py", renders: { sample: 8 } }), /^renders has no sample: it takes enabled, engine, samples, width, height, question/)
  await assert.rejects(planRun(root, { script: "build.py", prompt: "a biplane" }), /workflow_blender has no argument prompt/)
  assert.equal((await planRun(root, { script: "build.py", question: "Do the wheels show spokes?" })).renders.question, "Do the wheels show spokes?")
  assert.equal((await planRun(root, { script: "build.py", question: "Spokes?", renders: { question: "Tapes?" } })).renders.question, "Spokes? Tapes?")
  assert.equal((await planRun(root, { script: "build.py", question: "Spokes?", renders: { question: "Spokes?" } })).renders.question, "Spokes?")
  // The tool's schema takes exactly the keys the refusal names.
  const definition = blenderTool((await pluginTool({ directory: root })).schema, { taskID: true })
  assert.deepEqual(Object.keys(definition.args), ["script", "path", "args", "outputs", "question", "renders", "physics", "verify_godot", "timeout_seconds", "task_id"])
  assert.deepEqual(Object.keys(definition.args.renders.unwrap().shape), ["enabled", "engine", "samples", "width", "height", "question", "mode", "times"])
  assert.match(definition.description, /question: 'How many spokes does each wheel show\?'/, "the description's example uses the top-level question")
  // The frame a part is built in, how it is built, one script file, and a neutral render question.
  assert.match(definition.description, /Blender Z up, the model's front toward -Y and its width along X: export_yup makes that three\.js's Y up with the front toward \+Z/)
  assert.match(definition.description, /never fix orientation by rotating finished parts/)
  assert.match(definition.description, /nb shapes \(sized to the task's asset target\) or bpy\.ops\.mesh\.primitive_\* with modifiers, not hand-written vertex lists/)
  // Text and decals are painted, never modelled (3D serials once took 23% of a model's triangles).
  assert.match(definition.description, /Paint text and decals, never model them: nb\.text\(obj, 'G-EBKY', at=\(x, y, z\), height=0\.3\), nb\.decal\(/)
  assert.match(definition.description, /report\(\) \(part sizes, what touches, target use\)/)
  assert.match(definition.description, /Keep models within the task's asset target, else light for the web/)
  // The helper module every run can import, named with its main functions.
  assert.match(definition.description, /Every script can import nurel_bpy as nb, tested helpers in this frame: tube, cone, box \(bevel\), sphere, lathe, loft, wing \(airfoil\), pbr_material, .*bake_pbr, export_glb, report\(\) .* and api\(name\)/)
  assert.match(definition.description, /one \.py file edited in parts between runs, never copied to a _v2/)
  assert.match(definition.description, /never whether it looks right/)
  // A model that knows only Blender 3's input names learns the pinned version's before its first run.
  assert.match(definition.description, new RegExp(`This is Blender ${BLENDER.version.replaceAll(".", "\\.")}: Principled BSDF inputs have their 4\\.0\\+ names \\(.*Sheen Weight`))
  // And the rest of that version's API the logged runs guessed wrong.
  for (const rule of [/output BSDF/, /new materials already have a node tree \(never set use_nodes\)/, /ShaderNodeMix, data_type 'RGBA'/, /links\.new\(output socket, input socket\)/,
    /nb\.smooth_by_angle \(no use_auto_smooth\)/, /engines 'CYCLES', 'BLENDER_EEVEE', 'BLENDER_WORKBENCH'/, /bpy\.context\.temp_override\(/,
    /bake procedural nodes \(noise, voronoi, bevel, ambient occlusion\) to images with nurel_bpy's bake_pbr/,
    /no export_selected, export_hidden or export_colors; export_image_format 'AUTO', 'JPEG', 'WEBP' or 'NONE'/, /mesh\.validate\(\)/, /Export main shapes, call nb\.report\(\)/])
    assert.match(definition.description, rule)
  assert.equal(definition.description.split("nb.api(node)").length, 2, "one lookup advice, not two")
  // Main's plugin asks it of the arguments as the model sent them, before the runtime drops any.
  const hooks = await blenderPlugin({ directory: root }, { workspace: root })
  await assert.rejects(hooks["tool.execute.before"]({ tool: "workflow_blender", sessionID: "ses_1", callID: "call_1" }, { args: { script: "build.py", prompt: "a biplane" } }),
    /workflow_blender has no argument prompt/)
  await hooks["tool.execute.before"]({ tool: "workflow_blender", sessionID: "ses_1", callID: "call_2" }, { args: { script: "build.py", question: "Spokes?", task_id: `task-${"a".repeat(32)}` } })
})

// audit.py's physics report on a scene with a floating crate and a wheel sunk into a wall, as the fake writes it.
const PHYSICS = { ground: { z: 0, from: "Floor" }, checked: { objects: 3, skippedObjects: 0, pairs: 2, skippedPairs: 0 },
  objects: [{ name: "Crate", size: [1, 1, 1], minZ: 0.5, aboveGround: 0.5, unsupported: true, gap: 0.5 }, { name: "Plane", size: [9.1, 7, 2.9], minZ: 0, aboveGround: 0, scale: [2, 2, 2] }],
  overlaps: [{ a: "Plane", b: "Wall", faces: 14, related: false }], tolerance: 0.01, note: "Meters, Z up." }

test("physics: true audits the built scene in the same Blender run, with no render, and returns its report; a report that is missing or incomplete says so", async (t) => {
  const root = await project(t)
  const blender = await fakeBlender(t)
  const run = (args) => runBlender({ workspace: root, directory: root, args: { script: "build.py", ...args }, context: { agent: "nurel" }, find: async () => blender })
  assert.deepEqual((await run({ physics: true })).physics, { error: "The physics audit wrote no report: the script's scene could not be read, or the script failed." })
  await writeFile(path.join(root, "physics-fixture.json"), JSON.stringify({ materials: [], physics: PHYSICS }))
  const audited = await run({ physics: true })
  assert.deepEqual(audited.physics, PHYSICS)
  assert.deepEqual(audited.outputs, [], "nothing was rendered for it")
  assert.equal("physics" in await run({}), false, "only when asked: the audit runs without the physics environment")
  await assert.rejects(run({ physics: "yes" }), /physics is true or false/)
  assert.equal((await planRun(root, { script: "build.py" })).physics, false)
  // Checked as the material audit is: a damaged physics report becomes an error, an error stays one.
  assert.deepEqual(parseAudit(JSON.stringify({ materials: [], physics: { ...PHYSICS, objects: [{ name: "Crate", size: [1, 1] }] } })).physics, { error: "The physics audit's report is incomplete" })
  assert.deepEqual(parseAudit(JSON.stringify({ materials: [], physics: { ...PHYSICS, overlaps: [{ a: "Plane", b: "Wall" }] } })).physics, { error: "The physics audit's report is incomplete" })
  assert.deepEqual(parseAudit(JSON.stringify({ materials: [], physics: { error: "The physics audit could not read the scene: x" } })).physics, { error: "The physics audit could not read the scene: x" })
  assert.equal(parseAudit(JSON.stringify({ materials: [] })).physics, undefined)
})

test("the physics audit runs inside Blender only when asked: sizes and scale, lowest points against the ground, unsupported and sunk meshes by ray, and bounded BVH overlaps", async () => {
  const script = await readFile(new URL("../src/plugins/blender/audit.py", import.meta.url), "utf8")
  for (const check of ['os.environ.get("NURELCODE_BLENDER_PHYSICS")', "evaluated_depsgraph_get()", "matrix_world @ vertex.co", "BVHTree.FromPolygons", ".overlap(", ".ray_cast(",
    "MAX_OBJECTS = 200", "MAX_PAIRS = 2000", "pairs[:MAX_PAIRS]", '"unsupported"', '"belowGround"', '"scale"', '"skippedPairs"', "GROUND_NAMES", "not item.hide_render"])
    assert.ok(script.includes(check), check)
  assert.doesNotMatch(script, /render\(|bpy\.ops\.render/, "it renders nothing")
})

test("with a logs folder a long output keeps its ends in the result and goes whole to a file the result names; a short one stays whole", async (t) => {
  const root = await project(t)
  const blender = await fakeBlender(t)
  const logs = path.join(root, ".nurel", "blender")
  const lines = Array.from({ length: 200 }, (_, index) => `STEP {"row": "tile_${index}", "res": 1024, "png_bytes": 262712, "seam_ok": true}`)
  await writeFile(path.join(root, "print-fixture.txt"), `${lines.join("\n")}\n`)
  const result = await runBlender({ workspace: root, directory: root, logs, args: { script: "build.py" }, context: { agent: "nurel", sessionID: "ses_1", callID: "call_long" }, find: async () => blender })
  assert.ok(result.stdout.length <= 1501 && result.stdout.startsWith("…") && result.stdout.endsWith("built 0"), "the last measurements stay in the result")
  assert.equal(result.log, "The whole output is in .nurel/blender/call_long.log; read it with read or grep for anything cut here.")
  const kept = await readFile(path.join(logs, "call_long.log"), "utf8")
  assert.ok(kept.includes(lines[0]) && kept.includes(lines.at(-1)), "the file holds the whole output")
  await rm(path.join(root, "print-fixture.txt"))
  const short = await runBlender({ workspace: root, directory: root, logs, args: { script: "build.py" }, context: { agent: "nurel", sessionID: "ses_1", callID: "call_short" }, find: async () => blender })
  assert.deepEqual([short.stdout, short.log], ["built 0", undefined])
  assert.deepEqual(await readdir(logs), ["call_long.log"])
  // Without a logs folder (a coder's run, whose worktree keeps no NurelCode state) the result keeps the longer tail as before.
  await writeFile(path.join(root, "print-fixture.txt"), `${lines.join("\n")}\n`)
  const coder = await runBlender({ workspace: root, directory: root, args: { script: "build.py" }, context: { agent: "coder-a", sessionID: "ses_2" }, find: async () => blender })
  assert.deepEqual([coder.stdout.length, coder.log], [3001, undefined])
})

// What Blender 5.2's glTF exporter prints for a model of 300 hand-built parts, 12 of them broken
// meshes (as in the real logs: every part an INFO pair, every broken mesh a WARNING), and the stderr
// of a script that fails after a long tail of its own warnings.
const EXPORTER = ["INFO Draco is available, use library at /blender/5.2/scripts/addons_core/io_scene_gltf2/libbf_intern_draco_bridge.dylib", "Parts: 300",
  "15:38:56 | INFO: Starting glTF 2.0 export", ...Array.from({ length: 12 }, (_, index) => `15:38:56 | WARNING: Mesh Exhaust_${index} is not valid, and may be exported wrongly`),
  ...Array.from({ length: 300 }, (_, index) => [`15:38:56 | INFO: Extracting primitive: Rib_U_+${index}`, "15:38:56 | INFO: Primitives created: 1"]).flat(),
  "15:38:56 | INFO: Finished glTF 2.0 export in 0.044 s", "", "Exported: plane.glb (98 KB)"].join("\n")
const TRACEBACK = `Traceback (most recent call last):
  File "/project/build.py", line 13, in <module>
    m.node_tree.nodes["Principled BSDF"].inputs["Sheen"].default_value = 1
    ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~^^^^^^^^^
KeyError: 'bpy_prop_collection[key]: key "Sheen" not found'`
const USE_NODES = (line) => `/project/build.py:${line}: DeprecationWarning: 'Material.use_nodes' is expected to be removed in Blender 6.0\n  m.use_nodes = True`

test("a failed run's result keeps its Python traceback first and whole, without the glTF exporter's progress lines, and names the likely fix and each deprecation once", async (t) => {
  const root = await project(t)
  const blender = await fakeBlender(t)
  const logs = path.join(root, ".nurel", "blender")
  await writeFile(path.join(root, "print-fixture.txt"), `${EXPORTER}\n`)
  await writeFile(path.join(root, "stderr-fixture.txt"), [USE_NODES(17), USE_NODES(31), TRACEBACK,
    ...Array.from({ length: 60 }, (_, index) => `Warning: unused custom property rib_${index} on object Rib_U_+${index}`), "Error: script failed, file: 'build.py', exiting.", ""].join("\n"))
  const failed = await runBlender({ workspace: root, directory: root, logs, args: { script: "build.py" }, context: { agent: "nurel", callID: "call_failed" }, find: async () => blender })
  assert.equal(failed.exitCode, 1)
  assert.ok(failed.stderr.startsWith(`${TRACEBACK}\n…`), failed.stderr.slice(0, 400))
  assert.ok(failed.stderr.endsWith("Error: script failed, file: 'build.py', exiting.") && failed.stderr.length <= 2001, "the rest keeps its end within the budget")
  assert.doesNotMatch(failed.stdout, /INFO/, "the exporter's progress is dropped")
  assert.match(failed.stdout, /^Parts: 300\n/, "so the script's own first lines survive")
  assert.match(failed.stdout, /glTF exporter: 12 meshes are not valid, and may be exported wrongly \(Exhaust_0, Exhaust_1, Exhaust_2, Exhaust_3, Exhaust_4, …\)$/)
  assert.equal(failed.stdout.split("\n").filter((line) => line.includes("not valid")).length, 1)
  assert.match(failed.note, /^The script failed \(exit code 1\): read stderr and stdout\. Nothing was inspected or rendered\. Likely fix: The Principled BSDF's "Sheen" is "Sheen Weight" since Blender 4\.0/)
  assert.equal(failed.note.split("Material.use_nodes").length, 2, `one deprecation note for both lines: ${failed.note}`)
  assert.match(failed.note, /Material\.use_nodes still works here and goes only in Blender 6\.0, so this is no error: new materials and worlds already have a node tree; drop use_nodes at your next edit, changing nothing else for it\.$/)
  assert.ok((await readFile(path.join(logs, "call_failed.log"), "utf8")).includes("INFO: Extracting primitive: Rib_U_+299"), "the log keeps the whole output")
  // A passing run that exports the model: the broken meshes become one model warning, and no fix is guessed.
  await rm(path.join(root, "stderr-fixture.txt"))
  const passed = await runBlender({ workspace: root, directory: root, findGate: false, args: { script: "build.py", args: ["plane.glb"], outputs: ["plane.glb"], renders: { enabled: false } }, find: async () => blender })
  assert.equal(passed.exitCode, 0)
  assert.ok(passed.outputs[0].warnings.includes("The glTF exporter found 12 meshes not valid (Exhaust_0, Exhaust_1, Exhaust_2, Exhaust_3, Exhaust_4, …): their faces name vertices that don't exist or repeat; build them from primitives and modifiers, or check the vertex and face lists (mesh.validate(verbose=True) prints what is wrong)."),
    passed.outputs[0].warnings.join("\n"))
  assert.doesNotMatch(passed.note, /Likely fix/)
})

test("a failed run's exception line names its fix from a small table, a generic lookup for an unknown bpy attribute, and nothing for an exception it does not know", () => {
  // Exception lines as Blender 5.2.2 raises them, each the end of a traceback.
  const advice = (line, passed = false) => runAdvice({ passed, stdout: "", stderr: `Traceback (most recent call last):\n  File "/project/build.py", line 3, in <module>\n    call()\n${line}\nError: script failed, file: 'build.py', exiting.\n` })
  for (const [line, fix] of [
    [`KeyError: 'bpy_prop_collection[key]: key "Specular" not found'`, /"Specular" is "Specular IOR Level" since Blender 4\.0; its inputs: Base Color, .*Coat Weight/],
    [`KeyError: 'bpy_prop_collection[key]: key "Clearcoat Roughness" not found'`, /"Clearcoat Roughness" is "Coat Roughness"/],
    [`KeyError: 'bpy_prop_collection[key]: key "Emission" not found'`, /"Emission" is "Emission Color"/],
    [`KeyError: 'bpy_prop_collection[key]: key "Hull" not found'`, /There is no "Hull" there: print the collection's names/],
    [`TypeError: Converting py args to operator properties:: keyword "export_selected" unrecognized`, /use_selection=True/],
    [`TypeError: Converting py args to operator properties:: keyword "export_hidden" unrecognized`, /use_visible/],
    [`TypeError: Converting py args to operator properties:: keyword "export_colors" unrecognized`, /export_vertex_color/],
    [`TypeError: Converting py args to operator properties:: keyword "export_tangent_space" unrecognized`, /get_rna_type\(\)\.properties/],
    [`TypeError: Converting py args to operator properties: enum "PNG" not found in ('AUTO', 'JPEG', 'WEBP', 'NONE')`, /'AUTO'/],
    [`TypeError: bpy_struct: item.attr = val: enum "NISHITA" not found in ('SINGLE_SCATTERING', 'MULTIPLE_SCATTERING', 'PREETHAM', 'HOSEK_WILKIE')`, /'MULTIPLE_SCATTERING'/],
    [`TypeError: bpy_struct: item.attr = val: enum "BLENDER_EEVEE_NEXT" not found in ('BLENDER_EEVEE', 'BLENDER_WORKBENCH', 'CYCLES')`, /'BLENDER_EEVEE'/],
    [`AttributeError: 'Mesh' object has no attribute 'use_auto_smooth'`, /mesh\.shade_smooth\(\), then mesh\.set_sharp_from_angle\(angle=/],
    [`AttributeError: 'Mesh' object has no attribute 'auto_smooth_angle'`, /set_sharp_from_angle/],
    [`AttributeError: 'Mesh' object has no attribute 'calc_normals_split'`, /corner_normals/],
    [`AttributeError: 'Mesh' object has no attribute 'calc_normals'. Did you mean: 'flip_normals'?`, /corner_normals/],
    [`AttributeError: Calling operator "bpy.ops.wm.gltf_export" error, could not be found`, /bpy\.ops\.export_scene\.gltf/],
    [`AttributeError: Calling operator "bpy.ops.mesh.primitive_wing_add" error, could not be found`, /print dir\(bpy\.ops\.mesh\)/],
    [`TypeError: NodeLinks.new(): error with argument 1, "input" -  Function.input expected a NodeSocket type, not ShaderNodeBsdfPrincipled`, /links\.new takes an output socket and an input socket/],
    [`TypeError: bpy_struct: item.attr = val: Scene.camera expected a Object type, not Camera`, /camera's object/],
    [`AttributeError: 'MeshPolygon' object has no attribute 'smooth'`, /use_smooth/],
    [`AttributeError: 'Object' object has no attribute 'materials'`, /obj\.data\.materials/],
    [`KeyError: 'bpy_prop_collection[key]: key "Color1" not found'`, /ShaderNodeMix with data_type='RGBA'/],
    [`ValueError: 1-2 args execution context is supported`, /bpy\.context\.temp_override\(/],
    [`RuntimeError: Error: Current render engine does not support baking`, /'CYCLES'/],
    [`RuntimeError: Error: No active image found in material "Hull" (0) for object "Hull"`, /Image Texture node .*active/],
    [`RuntimeError: Error: No valid selected objects`, /select_set\(True\).*objects\.active = obj/],
    [`AttributeError: 'ShaderNodeBsdfPrincipled' object has no attribute 'foo'`, /^Likely fix: ShaderNodeBsdfPrincipled has no foo: print dir\(\) of it \(for a node, \[s\.name for s in node\.inputs\]\) instead of guessing\.$/],
  ]) {
    const hints = advice(line)
    assert.equal(hints.length, 1, line)
    assert.match(hints[0], fix, line)
  }
  for (const line of ["ZeroDivisionError: division by zero", "AttributeError: 'NoneType' object has no attribute 'data'", "AttributeError: 'list' object has no attribute 'name'"])
    assert.deepEqual(advice(line), [], line)
  assert.deepEqual(advice(`AttributeError: 'Mesh' object has no attribute 'use_auto_smooth'`, true), [], "a run that passed guesses no fix")
  assert.deepEqual(runAdvice({ passed: false, stdout: "", stderr: "Segmentation fault\n" }), [], "no traceback, no hint")
})

test("path alone runs the script file it names; a missing one is refused, and blank source never overwrites it", async (t) => {
  const root = await project(t)
  const blender = await fakeBlender(t)
  const run = (args) => runBlender({ workspace: root, directory: root, findGate: false, args: { renders: { enabled: false }, ...args }, find: async () => blender })
  for (const args of [{ path: "build.py" }, { script: "", path: "build.py" }, { script: " \n", path: "build.py" }]) {
    const result = await run({ ...args, args: ["ship.glb"], outputs: ["ship.glb"] })
    assert.deepEqual([result.exitCode, result.script, result.outputs[0].bytes], [0, "build.py", 4], JSON.stringify(args))
  }
  assert.equal(await readFile(path.join(root, "build.py"), "utf8"), "import bpy\n", "the file is run, not rewritten")
  await assert.rejects(run({ path: "missing.py" }), /There is no script missing\.py in /)
  await assert.rejects(run({ script: "" }), /script names a Blender Python \(\.py\) file in the project, or holds the Python source itself/)
})

test("the describer is asked what is visible in each labelled view, held to the task's spec, and never for design advice of its own", () => {
  const labels = VIEWS.map((view) => `${view} view`)
  const held = renderQuestion({ file: "public/models/planets.glb", labels, size: [3, 0.8, 3], spec: "Orrery\nEvery planet sits at 0.40 m above the base.", question: "Are the rings flat?" })
  assert.match(held, /^These are 6 renders of the 3D model public\/models\/planets\.glb as three\.js gets it \(the exported file imported into an empty scene\), each labelled at its foot: front view; right view; back view; left view; material view; wireframe view\. Its bounding box is 3\.00 m wide, 0\.80 m tall, 3\.00 m long \(glTF x, y, z; the front view looks from \+z\)\./)
  assert.match(held, /Distinguish lighting, noise and filtering/)
  assert.match(held, /judging texture and small parts from the material close-up and topology from the wireframe/)
  assert.match(held, /\nThe task's spec below decides the design: say where the renders differ from it, and never suggest changes it does not ask for or design preferences of your own\.\nSpec: Orrery\nEvery planet sits at 0\.40 m above the base\.\nAlso answer: Are the rings flat\?$/)
  const open = renderQuestion({ file: "a.glb", labels, size: [1, 1, 1] })
  assert.match(open, /\nReport what you see; do not suggest design changes or preferences of your own\.$/)
  assert.doesNotMatch(open, /Spec:|Also answer/)
  assert.match(renderQuestion({ file: "a.glb", labels, size: [1, 1, 1], spec: "x".repeat(2000) }), /Spec: x{1500}…$/, "a long spec is clipped")
})

test("Blender's heavy-command slot is let go once Blender is done, before the describer looks at the renders", async (t) => {
  const root = await project(t)
  const blender = await fakeBlender(t)
  const events = []
  const asked = []
  const vision = http.createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    events.push("described")
    asked.push(JSON.parse(Buffer.concat(chunks).toString()).messages.at(-1).content)
    response.setHeader("content-type", "application/json")
    response.end(JSON.stringify({ choices: [{ message: { content: "A red box on a dark backdrop." } }] }))
  })
  vision.listen(0, "127.0.0.1")
  await new Promise((resolve) => vision.once("listening", resolve))
  t.after(() => vision.close())
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  registry.providers.lan.models.glm.id = "glm"
  registry.providers.ollama.baseURL = `http://127.0.0.1:${vision.address().port}/v1`
  registry.providers.ollama.models.eyes = { id: "eyes:latest", vision: true }
  registry.specialists["image-to-text"] = { ...registry.specialists["image-to-text"], enabled: true, model: "ollama/eyes" }
  const filename = path.join(root, "workflow.json")
  await saveRegistry(filename, registry)
  await writeFile(path.join(root, "frame-fixture.png"), encodePNG({ width: 2, height: 2, data: Buffer.alloc(16, 200) }))
  const machine = { settings: async () => ({ waitMs: 1000 }), acquire: async () => { events.push("acquired"); return { release: async () => { events.push("released") } } } }
  const result = await runBlender({ workspace: root, directory: root, registry: filename, machine, brief: "Orrery\nEvery planet sits at 0.40 m above the base.",
    args: { script: "build.py", args: ["planets.glb"], outputs: ["planets.glb"], question: "Are the rings flat?" }, context: { agent: "coder-a", sessionID: "ses_1" }, find: async () => blender })
  assert.deepEqual(events, ["acquired", "released", "described"])
  assert.equal(result.outputs[0].renders.description, "A red box on a dark backdrop.")
  assert.equal(asked[0].filter((part) => part.type === "image_url").length, VIEWS.length, "every labelled view goes to the describer")
  assert.match(asked[0][0].text, /each labelled at its foot: front view; right view; back view; left view; material view; wireframe view\./)
  assert.match(asked[0][0].text, /Spec: Orrery\nEvery planet sits at 0\.40 m above the base\.\nAlso answer: Are the rings flat\?$/)
  const [shot] = await listShots(root)
  assert.equal(shot.question, "Are the rings flat?", "the top-level question is recorded as the renders' question")
})

test("a model inside a Godot project is warned about as Godot loads it, one outside it as three.js does", async (t) => {
  const root = await project(t)
  const blender = await fakeBlender(t)
  await mkdir(path.join(root, "game", "models"), { recursive: true })
  await writeFile(path.join(root, "game", "project.godot"), "config_version=5\n")
  await writeFile(path.join(root, "audit-fixture.json"), JSON.stringify({ materials: [{ name: "Red", procedural: ["Noise Texture"] }] }))
  const result = await runBlender({ workspace: root, directory: root, args: { script: "build.py", args: ["game/models/tile.glb", "web.glb"], outputs: ["game/models/tile.glb", "web.glb"] },
    context: { agent: "nurel", sessionID: "ses_1" }, find: async () => blender })
  assert.deepEqual(result.outputs.map((output) => output.warnings), [
    ["Material Red uses procedural nodes that glTF doesn't export (Noise Texture), so Godot shows it flat: bake them to image textures (base color, normal, roughness) before export."],
    ["Material Red uses procedural nodes that glTF doesn't export (Noise Texture), so three.js shows it flat: bake them to image textures (base color, normal, roughness) before export."]])
})

test("each model a run writes is inspected and its six labelled renders are recorded as one render screenshot; its task's reviewer reads the newest of each file", async (t) => {
  const root = await project(t)
  const blender = await fakeBlender(t)
  // What the material audit reports on the scene the script left (written by the fake as audit.py would).
  await writeFile(path.join(root, "audit-fixture.json"), JSON.stringify({ materials: [{ name: "Red", procedural: ["Noise Texture"] }] }))
  const result = await runBlender({ workspace: root, directory: root, findGate: false, args: { script: "build.py", args: ["plane.glb", "notes.png"], outputs: ["plane.glb", "notes.png", "unwritten.glb"] },
    context: { agent: "nurel", sessionID: "ses_1", callID: "call_1" }, find: async () => blender })
  assert.equal(result.exitCode, 0)
  assert.match(result.stdout, /built 2/)
  const [model, picture, unwritten] = result.outputs
  assert.equal(model.stats.triangles, 12)
  assert.deepEqual(model.stats.bounds, { size: [1, 1, 1], min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5], units: "meters, y up",
    extent: "1.00 m wide, 1.00 m tall, 1.00 m long (glTF x, y, z; the front view looks from +z)" })
  assert.deepEqual(model.warnings, ["Material Red uses procedural nodes that glTF doesn't export (Noise Texture), so three.js shows it flat: bake them to image textures (base color, normal, roughness) before export."])
  assert.deepEqual(model.renders.views, VIEWS)
  assert.deepEqual(model.renders.labels, VIEWS.map((view) => `${view} view`))
  assert.match(model.renders.cite, /^screens: view-\d+-[0-9a-f]{8}$/)
  assert.match(model.renders.description, /No vision model is configured/)
  assert.deepEqual(picture, { path: "notes.png", bytes: 4, size: "1 KB" }, "a picture is reported, not inspected")
  assert.deepEqual(unwritten, { path: "unwritten.glb", missing: true })
  assert.match(result.note, /Not written by this run: unwritten\.glb\. Check the renders and warnings against your task's spec/)
  const [shot] = await listShots(root)
  assert.equal(shot.id, model.renders.shot)
  assert.equal(shot.kind, "render")
  assert.equal(shot.frames.length, 6)
  assert.equal(await readFile(shot.frames[4].file, "utf8"), "png material")
  assert.deepEqual(shot.labels, VIEWS.map((view) => `${view} view`))
  assert.deepEqual({ file: shot.model.file, triangles: shot.model.triangles, sha256: shot.model.sha256, agent: shot.agent },
    { file: "plane.glb", triangles: 12, sha256: createHash("sha256").update("glTF").digest("hex"), agent: "nurel" })

  // A reviewer's input: the newest render of each of the task's models, and whether the candidate holds it.
  const candidate = await folder(t)
  const taskID = `task-${"a".repeat(32)}`
  const render = async (file, bytes, triangles, views = VIEWS) => {
    const saved = await saveFrames(root, views.map((view) => Buffer.from(view)))
    await new Promise((resolve) => setTimeout(resolve, 3))
    return recordShot(root, path.basename(saved.files[0], ".png"), { kind: "render", source: "blender", agent: "modeler", views, task: { id: taskID, title: "Plane" },
      model: { file, bytes: 4, sha256: createHash("sha256").update(bytes).digest("hex"), triangles, meshes: 2, materials: 3, textures: 0, size: [9, 2.9, 8] },
      warnings: file === "tree.glb" ? ["It is 2000.0 m across: check the units."] : [], description: `A ${file}` })
  }
  const old = await render("plane.glb", "old", 100)
  const plane = await render("plane.glb", "new", 4800)
  const tree = await render("tree.glb", "tree", 900)
  await writeFile(path.join(candidate, "plane.glb"), "new")
  await writeFile(path.join(candidate, "tree.glb"), "changed")
  const note = await reviewRenders(root, { taskID, directory: candidate })
  assert.match(note, /^Blender renders of this task's models as three\.js gets them \(the exported file imported into an empty scene\), the newest of each file, each view labelled: four turntable views, a material close-up of the largest textured surface and a wireframe/)
  assert.match(note, new RegExp(`- plane\\.glb \\(screens: ${plane.id}, .*\\): 4,800 triangles, 2 meshes, 3 materials, 0 textures, 1 KB, 9\\.00 m wide, 2\\.90 m tall, 8\\.00 m long \\(glTF x, y, z; the front view looks from \\+z\\)\\. The candidate's file is the one rendered\\. The describer saw: A plane\\.glb`))
  assert.match(note, new RegExp(`- tree\\.glb \\(screens: ${tree.id}, .*may be stale\\. Warnings: It is 2000\\.0 m across`))
  assert.doesNotMatch(note, new RegExp(old.id), "an older render of the same file is left out")
  assert.doesNotMatch(note, /seventh|distance view/, "renders without a distance view name none")
  await render("plane.glb", "new", 4800, ["draft-front", "draft-back"])
  const same = await reviewRenders(root, { taskID, directory: candidate })
  assert.match(same, new RegExp(plane.id))
  assert.doesNotMatch(same, /preview/)
  await render("plane.glb", "changed", 4700, ["draft-front", "draft-back"])
  assert.match(await reviewRenders(root, { taskID, directory: candidate }), /plane.glb \[preview\].*stale/)
  assert.equal(await reviewRenders(root, { taskID: `task-${"b".repeat(32)}`, directory: candidate }), undefined)
})

test("a reviewer reads of a seventh view when a model was rendered from its asset target's distance", async (t) => {
  const root = await project(t)
  const candidate = await folder(t)
  const taskID = `task-${"e".repeat(32)}`
  const views = [...VIEWS, DISTANCE_VIEW]
  const saved = await saveFrames(root, views.map((view) => Buffer.from(view)))
  const distance = { distance_m: 5, fov: 60, width: 320, height: 240, crop: [320, 240], ppm: 41.569, targetPpm: 41.569, matches: true }
  const shot = await recordShot(root, path.basename(saved.files[0], ".png"), { kind: "render", source: "blender", task: { id: taskID, title: "Plane" }, views,
    model: { file: "plane.glb", bytes: 4, sha256: createHash("sha256").update("glTF").digest("hex"), triangles: 900, meshes: 1, materials: 1, textures: 1, size: [9, 2.9, 8] }, warnings: [], distance })
  await writeFile(path.join(candidate, "plane.glb"), "glTF")
  const note = await reviewRenders(root, { taskID, directory: candidate })
  assert.match(note, /a material close-up of the largest textured surface and a wireframe, and for a model with an asset target a seventh from its viewing distance as the app shows it; /)
  assert.match(note, /topology and density from the wireframe, economy at the intended view from the distance view, and the warnings/)
  assert.match(note, /The distance view shows it at 41\.569 px per meter in its 320×240 px viewport, its target's scale\./)
  // A distance view at another scale than its target's is named as no picture of the planned economy.
  const other = `task-${"f".repeat(32)}`
  const again = await saveFrames(root, views.map((view) => Buffer.from(`${view} again`)))
  await recordShot(root, path.basename(again.files[0], ".png"), { kind: "render", source: "blender", task: { id: other, title: "Plane" }, views, model: shot.model, warnings: [],
    distance: { ...distance, width: 1024, height: 768, crop: [1024, 768], ppm: 133.022, matches: false } })
  assert.match(await reviewRenders(root, { taskID: other, directory: candidate }),
    /The distance view shows it at 133\.022 px per meter in its 1024×768 px viewport, not its target's 41\.569: judge economy at the intended view from the target's numbers, not from that view\./)
})

test("a reviewer gets this task's close-up and front view beside the newest of each from before the task, to compare", async (t) => {
  const root = await project(t)
  const candidate = await folder(t)
  const [earlier, current] = [`task-${"c".repeat(32)}`, `task-${"d".repeat(32)}`]
  // Real pictures, each frame its own shade, so the image library keeps each as a version of its view.
  const render = async (taskID, shade) => {
    const saved = await saveFrames(root, VIEWS.map((_, index) => encodePNG({ width: 1, height: 1, data: Buffer.from([shade + index, 0, 0, 255]) })))
    await new Promise((resolve) => setTimeout(resolve, 3))
    return recordShot(root, path.basename(saved.files[0], ".png"), { kind: "render", source: "blender", task: { id: taskID, title: "Biplane" }, views: VIEWS,
      model: { file: "plane.glb", bytes: 4, sha256: createHash("sha256").update("glTF").digest("hex"), triangles: 900, meshes: 1, materials: 1, textures: 1, size: [9, 2.9, 8] }, warnings: [] })
  }
  const id = (shot, view) => shot.images[VIEWS.indexOf(view)].match(/IMG-[0-9a-f]+/)[0]
  await render(earlier, 10)
  const before = await render(earlier, 20)
  const now = await render(current, 40)
  await writeFile(path.join(candidate, "plane.glb"), "glTF")
  const note = await reviewRenders(root, { taskID: current, directory: candidate })
  assert.match(note, /look at both with workflow_image_view \(id, compare\) and judge whether the change moved the model toward the task's criteria/)
  assert.ok(note.endsWith(` In the image library: material ${id(now, "material")} against ${id(before, "material")} from before this task, front ${id(now, "front")} against ${id(before, "front")} from before this task.`), note)
  const first = await reviewRenders(root, { taskID: earlier, directory: candidate })
  assert.ok(first.endsWith(` In the image library: material ${id(before, "material")}, front ${id(before, "front")}.`), "a task's own earlier render is no version from before it")
})

// Runs only where a Blender is installed (nurelcode plugin add blender, NURELCODE_BLENDER, or
// /Applications/Blender.app): a real cube through the whole path.
test("a real Blender builds a cube, exports it as .glb, and NurelCode reads its stats and records its renders", { skip: !real && "no Blender installed here", timeout: 600000 }, async (t) => {
  const root = await folder(t, "nurel-blender-real-")
  await writeFile(path.join(root, "cube.py"), `import bpy, sys
out = sys.argv[sys.argv.index("--") + 1]
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.mesh.primitive_cube_add(size=1, location=(0, 0, 0.5))
material = bpy.data.materials.new("Red")
material.node_tree.nodes["Principled BSDF"].inputs["Base Color"].default_value = (0.8, 0.1, 0.1, 1)
bpy.context.object.data.materials.append(material)
bpy.ops.export_scene.gltf(filepath=out, export_format="GLB", export_yup=True, export_apply=True)
`)
  const started = performance.now()
  const result = await runBlender({ workspace: root, directory: root, args: { script: "cube.py", args: ["cube.glb"], outputs: ["cube.glb"], renders: { samples: 8, width: 320, height: 240 } } })
  t.diagnostic(`${real.label}: script ${result.seconds} s, renders ${result.outputs[0].renders?.seconds} s, whole call ${Math.round(performance.now() - started) / 1000} s`)
  assert.equal(result.exitCode, 0, result.stderr || result.stdout)
  const model = result.outputs[0]
  assert.equal(model.stats.triangles, 12)
  assert.equal(model.stats.materials, 1)
  assert.deepEqual(model.stats.bounds.size, [1, 1, 1])
  assert.deepEqual(model.warnings, [])
  assert.deepEqual(model.stats.materialMaps, ["Red: no textures, flat color"])
  assert.deepEqual(model.stats.parts, ["Cube 1.00 m wide, 1.00 m tall, 1.00 m long, origin (0.00, 0.50, 0.00)"])
  const [shot] = await listShots(root)
  assert.equal(shot.id, model.renders.shot)
  assert.equal(shot.frames.length, 6)
  assert.equal(shot.denoised, true)
  assert.equal(shot.adaptive, false)
  assert.deepEqual(shot.labels, ["front, from 20 degrees above", "right, from 20 degrees above", "back, from 20 degrees above", "left, from 20 degrees above",
    "material close-up: Red, frame 0.40 x 0.30 m, no image texture, flat color", "wireframe: 12 triangles"])
  for (const frame of shot.frames) {
    const picture = decodePNG(await readFile(frame.file))
    assert.deepEqual([picture.width, picture.height], [320, 240])
  }
})

test("a real Blender renders the distance view in its target's viewport at the target's pixels per meter, whatever size the other views are, a viewport over 2048 px cropped to its middle at that scale", { skip: !real && "no Blender installed here", timeout: 600000 }, async (t) => {
  const root = await folder(t, "nurel-blender-distance-")
  await writeFile(path.join(root, "cubes.py"), `import bpy, sys
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.mesh.primitive_cube_add(size=1, location=(0, 0, 0.5))
for out in sys.argv[sys.argv.index("--") + 1:]:
    bpy.ops.export_scene.gltf(filepath=out, export_format="GLB", export_yup=True, export_apply=True)
`)
  const target = (file, viewport) => assetTargets([{ id: "hero", file, role: "hero", size_m: 1, distance_m: 5 }], { viewport }).targets.hero
  const heroTarget = target("hero.glb", { width: 320, height: 240, fov: 60 })
  const wideTarget = { ...target("wide.glb", { width: 2560, height: 1600, fov: 60 }), id: "wide" }
  await Promise.all([["hero.glb", heroTarget], ["wide.glb", wideTarget]]
    .map(([file, item]) => recordFindOutcome({ workspace: root, target: item, file, ranked: [] })))
  const env = { ...process.env, NURELCODE_ASSET: JSON.stringify({ "hero.glb": heroTarget, "wide.glb": wideTarget }) }
  const result = await runBlender({ workspace: root, directory: root, env, args: { script: "cubes.py", args: ["hero.glb", "wide.glb"], outputs: ["hero.glb", "wide.glb"], renders: { samples: 1 } } })
  t.diagnostic(`renders ${result.outputs.map((output) => output.renders?.seconds).join(" s, ")} s`)
  assert.equal(result.exitCode, 0, result.stderr || result.stdout)
  const [hero, wide] = result.outputs
  assert.deepEqual(hero.renders.distance, { distance_m: 5, fov: 60, width: 320, height: 240, crop: [320, 240], ppm: 41.569, targetPpm: 41.569, matches: true })
  assert.equal(hero.renders.labels[6], "distance: from 5 m with a 60 degree 320x240 px view, 41.6 px per meter, as the app shows it")
  assert.deepEqual(wide.renders.distance, { distance_m: 5, fov: 60, width: 2560, height: 1600, crop: [2048, 1600], ppm: 277.128, targetPpm: 277.128, matches: true })
  assert.equal(wide.renders.labels[6], "distance: from 5 m with a 60 degree 2560x1600 px view cropped to its middle 2048x1600, 277.1 px per meter, as the app shows it")
  const shots = await listShots(root)
  const sizes = async (output) => Promise.all(shots.find((shot) => shot.id === output.renders.shot).frames.map(async (frame) => {
    const picture = decodePNG(await readFile(frame.file))
    return [picture.width, picture.height]
  }))
  assert.deepEqual(await sizes(hero), [...VIEWS.map(() => [1024, 768]), [320, 240]], "the six views at the renders' size, the distance view at the viewport's")
  assert.deepEqual(await sizes(wide), [...VIEWS.map(() => [1024, 768]), [2048, 1600]])
  // At 41.569 px per meter the 1 m cube, seen from 20° above, spans about 60 px of the 320×240 frame:
  // count its lit rows below the label burned in at the top.
  const picture = decodePNG(await readFile(shots.find((shot) => shot.id === hero.renders.shot).frames[6].file))
  const rows = Array.from({ length: picture.height }, (_, y) => Array.from({ length: picture.width }, (_, x) => picture.data[(y * picture.width + x) * 4]).some((red) => red > 120))
  const lit = rows.slice(Math.round(picture.height * 0.25)).filter(Boolean).length
  assert.ok(lit > 45 && lit < 75, `the cube spans ${lit} rows, about 60, not the 190 a 1024×768 render at 133 px per meter shows`)
})

test("a real Blender's physics audit finds a floating crate, a box through a wall and an object sunk below the floor, and passes what rests on the floor", { skip: !real && "no Blender installed here", timeout: 300000 }, async (t) => {
  const root = await folder(t, "nurel-blender-physics-")
  await writeFile(path.join(root, "hangar.py"), `import bpy
bpy.ops.wm.read_factory_settings(use_empty=True)
def box(name, size, location):
    bpy.ops.mesh.primitive_cube_add(size=1, location=location)
    item = bpy.context.object
    item.name = name
    item.scale = size
    return item
bpy.ops.mesh.primitive_plane_add(size=40, location=(0, 0, 0))
bpy.context.object.name = "Floor"
box("Wall", (0.2, 10, 4), (5, 0, 2))
box("Beam", (2, 0.4, 0.4), (5, 0, 1.5))
box("Crate", (1, 1, 1), (-4, 0, 1.25))
box("Rests", (1, 1, 1), (-8, 0, 0.5))
box("Sunk", (1, 1, 1), (-12, 0, 0.2))
`)
  const result = await runBlender({ workspace: root, directory: root, args: { script: "hangar.py", physics: true, renders: { enabled: false } } })
  assert.equal(result.exitCode, 0, result.stderr || result.stdout)
  const physics = result.physics
  t.diagnostic(JSON.stringify(physics))
  assert.deepEqual(physics.ground, { z: 0, from: "Floor" })
  const named = Object.fromEntries(physics.objects.map((item) => [item.name, item]))
  assert.deepEqual([named.Crate.unsupported, named.Crate.gap], [true, 0.75])
  assert.deepEqual(named.Crate.scale, undefined, "a unit scale is not noted")
  assert.deepEqual(named.Wall.scale, [0.2, 10, 4], "an unapplied scale is noted")
  assert.deepEqual(named.Wall.size, [0.2, 10, 4])
  assert.equal(named.Sunk.belowGround, 0.3)
  assert.deepEqual([named.Rests.unsupported, named.Rests.belowGround, named.Rests.aboveGround], [undefined, undefined, 0])
  assert.deepEqual(physics.overlaps.map((pair) => [pair.a, pair.b].sort()), [["Beam", "Wall"]])
})

test("a real Blender's physics audit reports in meters whatever the scene's unit scale: the same crate at scale 1 and at 100 units of 1 cm reads alike", { skip: !real && "no Blender installed here", timeout: 300000 }, async (t) => {
  const root = await folder(t, "nurel-blender-units-")
  const scene = (scale, unit) => `import bpy
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.context.scene.unit_settings.system = "METRIC"
bpy.context.scene.unit_settings.scale_length = ${scale}
bpy.ops.mesh.primitive_plane_add(size=${40 * unit}, location=(0, 0, 0))
bpy.context.object.name = "Floor"
bpy.ops.mesh.primitive_cube_add(size=${unit}, location=(0, 0, ${1.5 * unit}))
bpy.context.object.name = "Crate"
bpy.ops.mesh.primitive_cube_add(size=${unit}, location=(4 * ${unit}, 0, ${0.5 * unit + 0.005 * unit}))
bpy.context.object.name = "Rests"
`
  await writeFile(path.join(root, "meters.py"), scene(1, 1))
  await writeFile(path.join(root, "centimeters.py"), scene(0.01, 100))
  const audit = async (script) => {
    const result = await runBlender({ workspace: root, directory: root, args: { script, physics: true, renders: { enabled: false } } })
    assert.equal(result.exitCode, 0, result.stderr || result.stdout)
    t.diagnostic(JSON.stringify(result.physics))
    return result.physics
  }
  const meters = await audit("meters.py")
  const centimeters = await audit("centimeters.py")
  assert.deepEqual(centimeters.units, { system: "METRIC", scaleLength: 0.01, metersPerUnit: 0.01 })
  assert.deepEqual(meters.units, { system: "METRIC", scaleLength: 1, metersPerUnit: 1 })
  assert.deepEqual(centimeters.objects, meters.objects, "the same sizes, heights and gaps in meters")
  const named = Object.fromEntries(centimeters.objects.map((item) => [item.name, item]))
  assert.deepEqual([named.Crate.size, named.Crate.unsupported, named.Crate.gap], [[1, 1, 1], true, 1])
  assert.deepEqual([named.Rests.unsupported, named.Rests.aboveGround], [undefined, 0.005], "half a centimeter off the floor still rests on it")
})

// A wing with a baked image texture and a box whose paint is a noise texture, exported as glTF: the
// audit names the procedural material, the close-up frames the textured wing, the parts give axes.
const TEXTURED = `import sys

import bpy

out = sys.argv[sys.argv.index("--") + 1]
bpy.ops.wm.read_factory_settings(use_empty=True)
fabric = bpy.data.images.new("Fabric weave", 64, 64)
fabric.generated_type = "UV_GRID"
fabric.pack()
canvas = bpy.data.materials.new("Wing canvas")
tree = canvas.node_tree
image = tree.nodes.new("ShaderNodeTexImage")
image.image = fabric
tree.links.new(image.outputs["Color"], tree.nodes["Principled BSDF"].inputs["Base Color"])
paint = bpy.data.materials.new("Noise paint")
noise = paint.node_tree.nodes.new("ShaderNodeTexNoise")
paint.node_tree.links.new(noise.outputs["Color"], paint.node_tree.nodes["Principled BSDF"].inputs["Base Color"])
bpy.ops.mesh.primitive_plane_add(size=1, location=(0, 0, 0.6))
wing = bpy.context.object
wing.name = "Wing"
wing.scale = (4, 1, 1)
wing.data.materials.append(canvas)
bpy.ops.mesh.primitive_cube_add(size=0.1, location=(1.5, 0, 0.55))
bpy.context.object.name = "Strut"
bpy.ops.mesh.primitive_cylinder_add(radius=0.5, depth=0.05, location=(0, -0.8, 0.6), rotation=(1.5708, 0, 0))
prop = bpy.context.object
prop.name = "Prop"
prop.data.materials.append(paint)
bpy.ops.object.select_all(action="SELECT")
bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
bpy.ops.export_scene.gltf(filepath=out, export_format="GLB", export_yup=True, export_apply=True)
`

test("a real Blender names a procedural material glTF drops, frames the textured surface up close, and gives each part's axes", { skip: !real && "no Blender installed here", timeout: 600000 }, async (t) => {
  const root = await folder(t, "nurel-blender-real-textured-")
  await writeFile(path.join(root, "wing.py"), TEXTURED)
  const result = await runBlender({ workspace: root, directory: root, findGate: false, brief: "A wing with textured fabric", args: { script: "wing.py", args: ["wing.glb"], outputs: ["wing.glb"], renders: { samples: 8, width: 320, height: 240 } } })
  assert.equal(result.exitCode, 0, result.stderr || result.stdout)
  const model = result.outputs[0]
  t.diagnostic(JSON.stringify({ warnings: model.warnings, maps: model.stats.materialMaps, parts: model.stats.parts, labels: model.renders.labels, seconds: model.renders.seconds }))
  assert.deepEqual(model.warnings, ["1 part touches nothing joined to the model's main body (Prop): an assembled model's parts meet; check their positions.",
    "Material Noise paint uses procedural nodes that glTF doesn't export (Noise Texture), so three.js shows it flat: bake them to image textures (base color, normal, roughness) before export."], "the strut meets the wing; the propeller floats 0.28 m in front of it")
  assert.ok(model.stats.materialMaps.includes("Wing canvas: baseColor Fabric weave"), model.stats.materialMaps.join("; "))
  assert.ok(model.stats.materialMaps.includes("Noise paint: no textures, flat color"))
  assert.match(model.stats.parts.find((part) => part.startsWith("Prop ")), /^Prop 1\.00 m wide, 1\.00 m tall, 0\.05 m long/, "a disc facing the front is thinnest along glTF's z")
  assert.match(model.renders.labels[4], /^material close-up: Wing canvas, frame 1\.60 x 1\.20 m, image textures Fabric weave$/)
  assert.equal(model.renders.labels[5], `wireframe: ${model.stats.triangles.toLocaleString("en-US")} triangles`)
})

// A body with a wing through it and two discs over the wing, joined into one object, as qwen36-hfold's
// build_sopwith.py did before export: with "floating" the discs hang 0.28 m above the wing, as its RAF
// roundels did in its renders; otherwise they lie on it. exporter is the script's export line.
const joined = (exporter, floating = false) => `import sys

import bpy
import nurel_bpy as nb

out = sys.argv[sys.argv.index("--") + 1]
bpy.ops.wm.read_factory_settings(use_empty=True)
body = nb.box((0.4, 2, 0.4), center=(0, 0, 0.2), name="Body")
wing = nb.box((2, 0.5, 0.04), center=(0, 0, 0.2), name="Wing")
base = ${floating ? 0.5 : 0.22}
discs = [nb.tube((x, 0, base), (x, 0, base + 0.02), 0.15, name=f"Roundel {x}") for x in (-0.6, 0.6)]
plane = nb.join([body, wing] + discs, name="Aircraft")
${exporter}
`

test("a real Blender finds pieces of one joined mesh that touch nothing joined to the main body, and warns when the script exports with export_yup=False", { skip: !real && "no Blender installed here", timeout: 600000 }, async (t) => {
  const root = await folder(t, "nurel-blender-real-islands-")
  const run = async (name, source) => {
    await writeFile(path.join(root, `${name}.py`), source)
    const result = await runBlender({ workspace: root, directory: root, args: { script: `${name}.py`, args: [`${name}.glb`], outputs: [`${name}.glb`], renders: { enabled: false } } })
    assert.equal(result.exitCode, 0, result.stderr || result.stdout)
    t.diagnostic(`${name}: script and inspection ${result.seconds} s, ${JSON.stringify(result.outputs[0].warnings)}`)
    return result.outputs[0].warnings
  }
  const floating = await run("floating", joined(`bpy.ops.export_scene.gltf(filepath=out, export_format="GLB", export_yup=True, export_apply=True)`, true))
  assert.equal(floating.length, 1, floating.join("\n"))
  assert.match(floating[0], /^2 parts touch nothing joined to the model's main body \(Aircraft piece [34] \(0\.30 m wide, 0\.02 m tall, 0\.30 m long, at -?0\.60, 0\.51, 0\.00\), Aircraft piece [34] \(0\.30 m wide, 0\.02 m tall, 0\.30 m long, at -?0\.60, 0\.51, 0\.00\)\): an assembled model's parts meet; check their positions\.$/)
  assert.deepEqual(await run("touching", joined(`bpy.ops.export_scene.gltf(filepath=out, export_format="GLB")`)), [], "every piece meets the body, and the default export is Y up")
  assert.deepEqual(await run("helper", joined("nb.export_glb(out)")), [], "nurel_bpy's export is Y up")
  const flat = ["export_yup=False keeps Blender's Z-up in the glTF, where three.js expects Y-up: build in Blender's frame (Z up, front toward -Y, width along X) and export with export_yup=True."]
  assert.deepEqual(await run("zup", joined(`# export_yup=False would keep Z up\nbpy.ops.export_scene.gltf(filepath=out, export_format="GLB", export_yup=False, export_apply=True)`)), flat)
  assert.deepEqual(await run("noted", joined(`note = "export_yup=False"\nnb.export_glb(out)`)), [])
  assert.deepEqual(await run("model#final", joined(`bpy.ops.export_scene.gltf(filepath=out, export_format="GLB", export_yup=False)`)), flat)
  assert.deepEqual(await run("variable", joined(`yup = False\nbpy.ops.export_scene.gltf(filepath=out, export_format="GLB", export_yup=yup)`)), flat)
  assert.deepEqual(await run("metadata", joined(`assert bpy.ops.export_scene.gltf.poll()
assert bpy.ops.export_scene.gltf.get_rna_type().identifier
assert "export_yup" in nb.api(bpy.ops.export_scene.gltf)
assert "export_yup" in nb.api("export_scene.gltf")
nb.export_glb(out)`)), [], "the observer preserves the real operator's metadata and poll API")
  assert.deepEqual(await run("overwritten", joined(`bpy.ops.export_scene.gltf(filepath=out, export_format="GLB", export_yup=False)
bpy.ops.export_scene.gltf(filepath=out, export_format="GLB", export_yup=True)`)), [], "the final successful export determines the output's axis")
  assert.deepEqual(await run("failed-export", joined(`nb.export_glb(out)
try:
    bpy.ops.export_scene.gltf(filepath=out, export_yup=False, nurel_invalid_argument=True)
except TypeError:
    pass
else:
    raise AssertionError("The invalid export unexpectedly ran")`)), [], "a caught failed export cannot change a valid output's axis")
  assert.deepEqual(await run("relative-cwd", joined(`import os
name = os.path.basename(out)
os.mkdir("export-cwd")
os.chdir("export-cwd")
bpy.ops.export_scene.gltf(filepath=os.path.join("..", name), export_format="GLB", export_yup=False)`)), flat, "a relative path is resolved where the script actually exported it")
})

// A part built by hand from vertex and face lists, as Qwen3.6's scripts do: a face names a vertex
// that does not exist and another repeats one. Its material sets use_nodes, as Blender 3 scripts do.
// With "sheen" the script goes on to set an input by its Blender 3 name.
const BROKEN = `import sys

import bpy

out = sys.argv[sys.argv.index("--") + 1]
bpy.ops.wm.read_factory_settings(use_empty=True)
paint = bpy.data.materials.new("Paint")
paint.use_nodes = True
bpy.ops.mesh.primitive_cube_add(size=1, location=(0, 0, 0.5))
bpy.context.object.name = "Body"
mesh = bpy.data.meshes.new("Cowling")
mesh.from_pydata([(0, 0, 1), (1, 0, 1), (0, 1, 1)], [], [(0, 1, 2), (0, 1, 7), (0, 0, 1)])
cowling = bpy.data.objects.new("Cowling", mesh)
bpy.context.scene.collection.objects.link(cowling)
cowling.data.materials.append(paint)
bpy.ops.export_scene.gltf(filepath=out, export_format="GLB", export_yup=True, export_apply=True)
if "sheen" in sys.argv:
    paint.node_tree.nodes["Principled BSDF"].inputs["Sheen"].default_value = 1
`

test("a real Blender's export of a hand-built broken mesh warns that it is not valid and notes use_nodes once; a Blender 3 input name fails with its fix and the traceback first", { skip: !real && "no Blender installed here", timeout: 600000 }, async (t) => {
  const root = await folder(t, "nurel-blender-real-broken-")
  await writeFile(path.join(root, "broken.py"), BROKEN)
  const built = await runBlender({ workspace: root, directory: root, args: { script: "broken.py", args: ["broken.glb"], outputs: ["broken.glb"], renders: { enabled: false } } })
  assert.equal(built.exitCode, 0, built.stderr || built.stdout)
  t.diagnostic(JSON.stringify({ stdout: built.stdout, warnings: built.outputs[0].warnings, note: built.note }))
  assert.ok(built.outputs[0].warnings.some((warning) => warning.startsWith("The glTF exporter found 1 mesh not valid (Cowling): their faces name vertices that don't exist or repeat")), built.outputs[0].warnings.join("\n"))
  assert.doesNotMatch(built.stdout, /INFO: /)
  assert.match(built.note, /Material\.use_nodes still works here and goes only in Blender 6\.0, so this is no error: new materials and worlds already have a node tree; drop use_nodes at your next edit, changing nothing else for it\.$/)
  const failed = await runBlender({ workspace: root, directory: root, args: { script: "broken.py", args: ["broken.glb", "sheen"], renders: { enabled: false } } })
  assert.equal(failed.exitCode, 1)
  assert.match(failed.stderr, /^Traceback \(most recent call last\):\n[^]*\nKeyError: 'bpy_prop_collection\[key\]: key "Sheen" not found'/)
  assert.match(failed.note, /Likely fix: The Principled BSDF's "Sheen" is "Sheen Weight" since Blender 4\.0/)
})

// A small model assembled from nurel_bpy's helpers alone, as a coder's script would: a lathed body,
// an airfoil wing through it, two struts down to a bevelled base, two materials.
const HELPED = `import sys

import bpy
import nurel_bpy as nb

out = sys.argv[sys.argv.index("--") + 1]
bpy.ops.wm.read_factory_settings(use_empty=True)
body = nb.lathe([(0, -1), (0.3, -0.8), (0.3, 0.8), (0, 1)], segments=24, axis="Y", center=(0, 0, 1), name="Body")
wing = nb.wing(2.4, 0.6, 0.6, 0.1, center=(0, 0, 1), name="Wing")
struts = [nb.tube((x, 0, 1), (x, 0, 0.1), 0.03, name=f"Strut {side}") for x, side in ((-0.8, "L"), (0.8, "R"))]
base = nb.box((2, 0.8, 0.1), center=(0, 0, 0.05), bevel=0.02, name="Base")
nb.assign([body, wing], nb.pbr_material("Paint", "#c03020", roughness=0.4))
nb.assign(struts + [base], nb.pbr_material("Steel", (0.6, 0.6, 0.62), metallic=1, roughness=0.3))
nb.smooth_by_angle([body, wing], 30)
print("invalid:", [item.name for item in bpy.context.scene.objects if item.data.validate()])
nb.api("ShaderNodeBsdfPrincipled")
nb.report()
nb.export_glb(out)
`

test("a real Blender script built from nurel_bpy alone exports a valid, joined model whose sizes report() names as the inspection does, and api() names the Principled BSDF's sockets", { skip: !real && "no Blender installed here", timeout: 300000 }, async (t) => {
  const root = await folder(t, "nurel-blender-helped-")
  await writeFile(path.join(root, "helped.py"), HELPED)
  const started = performance.now()
  const result = await runBlender({ workspace: root, directory: root, args: { script: "helped.py", args: ["helped.glb"], outputs: ["helped.glb"], renders: { enabled: false } } })
  t.diagnostic(`script ${result.seconds} s, whole call ${Math.round(performance.now() - started) / 1000} s`)
  assert.equal(result.exitCode, 0, result.stderr || result.stdout)
  const model = result.outputs[0]
  assert.match(result.stdout, /^invalid: \[\]$/m, "every helper's mesh passes mesh.validate()")
  assert.deepEqual(model.warnings, [], "no invalid mesh, no node rotation or scale, no part apart from the body")
  assert.equal(model.stats.bounds.extent, "2.40 m wide, 1.30 m tall, 2.00 m long (glTF x, y, z; the front view looks from +z)")
  for (const part of ["Wing 2.40 m wide, 0.06 m tall, 0.60 m long, origin (0.00, 1.00, 0.00)", "Body 0.60 m wide, 0.60 m tall, 2.00 m long, origin (0.00, 1.00, 0.00)",
    "Base 2.00 m wide, 0.10 m tall, 0.80 m long, origin (0.00, 0.05, 0.00)", "Strut L 0.06 m wide, 0.90 m tall, 0.06 m long, origin (-0.80, 0.55, 0.00)"])
    assert.ok(model.stats.parts.includes(part), `${part} in ${model.stats.parts.join("; ")}`)
  // report() names the same sizes in the same words before export, and what each part touches.
  for (const line of ["Wing: 2.40 m wide, 0.06 m tall, 0.60 m long, touches Body, Strut L, Strut R", "Body: 0.60 m wide, 0.60 m tall, 2.00 m long, touches Wing",
    "Strut L: 0.06 m wide, 0.90 m tall, 0.06 m long, touches Wing, Base", "model: 2.40 m wide, 1.30 m tall, 2.00 m long, 5 parts, all joined"])
    assert.ok(result.stdout.split("\n").includes(line), `${line} in\n${result.stdout}`)
  for (const socket of ["inputs[0] Base Color (RGBA)", "inputs[2] Roughness (VALUE)", "inputs[28] Emission Color (RGBA)", "outputs[0] BSDF (SHADER)"])
    assert.ok(result.stdout.includes(socket), socket)
  assert.deepEqual(await readdir(new URL("../src/plugins/blender/modules/", import.meta.url)), ["nurel_assets.py", "nurel_bpy.py", "nurel_motion.py", "nurel_watch.py"], "importing it writes no __pycache__ into NurelCode's checkout")
})

// A crate whose wood is a noise texture with bump, and a lathed can (no UVs) of metal: bake_pbr bakes
// both at 64 px and rewires their materials, so glTF carries images and no procedural node is left.
const BAKED = `import sys

import bpy
import nurel_bpy as nb

out = sys.argv[sys.argv.index("--") + 1]
bpy.ops.wm.read_factory_settings(use_empty=True)
crate = nb.box(0.5, center=(0, 0, 0.25), bevel=0.02, name="Crate")
wood = nb.pbr_material("Wood", "#8a5a2b", roughness=0.7)
tree = wood.node_tree
noise = tree.nodes.new("ShaderNodeTexNoise")
bump = tree.nodes.new("ShaderNodeBump")
tree.links.new(noise.outputs["Color"], tree.nodes["Principled BSDF"].inputs["Base Color"])
tree.links.new(noise.outputs["Fac"], bump.inputs["Height"])
tree.links.new(bump.outputs["Normal"], tree.nodes["Principled BSDF"].inputs["Normal"])
nb.assign(crate, wood)
can = nb.lathe([(0, 0), (0.15, 0), (0.15, 0.4), (0, 0.4)], segments=16, center=(0.4, 0, 0), name="Can")
nb.assign(can, nb.pbr_material("Tin", (0.7, 0.7, 0.7), metallic=1, roughness=0.25))
nb.bake_pbr([crate, can], size=64)
nb.export_glb(out)
`

test("a real Blender's nurel_bpy.bake_pbr bakes procedural materials to 64 px images it wires in, so the glTF carries textures and no procedural warning", { skip: !real && "no Blender installed here", timeout: 300000 }, async (t) => {
  const root = await folder(t, "nurel-blender-baked-")
  await writeFile(path.join(root, "baked.py"), BAKED)
  const result = await runBlender({ workspace: root, directory: root, findGate: false, brief: "A wooden crate with texture", args: { script: "baked.py", args: ["baked.glb"], outputs: ["baked.glb"], renders: { enabled: false } } })
  t.diagnostic(`script ${result.seconds} s`)
  assert.equal(result.exitCode, 0, result.stderr || result.stdout)
  const model = result.outputs[0]
  t.diagnostic(JSON.stringify({ textures: model.stats.textures, maps: model.stats.materialMaps }))
  assert.deepEqual(model.warnings, [], "the noise is baked away, the file has textures, and the can's UVs were made")
  assert.ok(model.stats.textures.length > 0 && model.stats.textures.every((texture) => texture.endsWith(" 64×64")), model.stats.textures.join(", "))
  for (const material of ["Wood", "Tin"])
    assert.match(model.stats.materialMaps.find((line) => line.startsWith(`${material}: `)), /baseColor .*metallicRoughness .*normal /)
  assert.doesNotMatch(result.stdout, /Baking map saved/, "the baker's note per map is dropped")
})

// Blender's .001 copies in one scene, a row of touching boxes: two logs share a procedural bark that
// bake_pbr bakes twice; Rock.001 is the only exported Rock (an unused Rock holds the name); Paint and
// Paint.001 are alike; Wood and Wood.001 read alike images Grain and Grain.001; Glass and Glass.001
// differ. raw.glb is the exporter's own file before export_glb normalizes the names.
const COPIES = `import re
import sys

import bpy
import nurel_bpy as nb

out, raw = sys.argv[sys.argv.index("--") + 1:]
bpy.ops.wm.read_factory_settings(use_empty=True)
logs = [nb.box(1, center=(x, 0, 0), name=name) for x, name in ((0, "Log A"), (1, "Log B"))]
bark = nb.pbr_material("Bark", "#6b4a2b", roughness=0.8)
noise = bark.node_tree.nodes.new("ShaderNodeTexNoise")
bark.node_tree.links.new(noise.outputs["Color"], bark.node_tree.nodes["Principled BSDF"].inputs["Base Color"])
nb.assign(logs, bark)
for _ in range(2):
    baked = nb.bake_pbr(logs, size=32, maps=("base_color", "roughness"))
print("baked:", sorted(baked))
print("copies after baking twice:", [block.name for block in list(bpy.data.materials) + list(bpy.data.images) if re.match(r"^(.*)\\.\\d{3}$", block.name)])
bpy.data.materials.new("Rock")
boxes = {name: nb.box(1, center=(x, 0, 0), name=name) for x, name in ((2, "Rock box"), (3, "Paint box"), (4, "Paint box 2"), (5, "Wood box"), (6, "Wood box 2"), (7, "Glass box"), (8, "Glass box 2"))}
nb.assign(boxes["Rock box"], nb.pbr_material("Rock", "#808080"))
nb.assign(boxes["Paint box"], nb.pbr_material("Paint", "#c03020"))
nb.assign(boxes["Paint box 2"], nb.pbr_material("Paint", "#c03020"))
for box in ("Wood box", "Wood box 2"):
    nb.unwrap(boxes[box])
    grain = bpy.data.images.new("Grain", 8, 8)
    grain.pixels.foreach_set([0.5, 0.3, 0.1, 1.0] * 64)
    grain.pack()
    wood = nb.pbr_material("Wood", "#ffffff")
    node = wood.node_tree.nodes.new("ShaderNodeTexImage")
    node.image = grain
    wood.node_tree.links.new(node.outputs["Color"], wood.node_tree.nodes["Principled BSDF"].inputs["Base Color"])
    nb.assign(boxes[box], wood)
nb.assign(boxes["Glass box"], nb.pbr_material("Glass", "#a0c0ff", alpha=0.4))
nb.assign(boxes["Glass box 2"], nb.pbr_material("Glass", "#40ff40", alpha=0.4))
print("before:", sorted(slot.material.name for item in bpy.context.scene.objects for slot in item.material_slots))
bpy.ops.export_scene.gltf(filepath=raw, export_format="GLB", export_yup=True, export_apply=True, export_image_format="AUTO", use_selection=False)
nb.report()
nb.export_glb(out)
print("after:", sorted({slot.material.name for item in bpy.context.scene.objects for slot in item.material_slots}))
print("unexported:", sorted(material.name for material in bpy.data.materials if material.users == 0))
`

test("a real Blender's nurel_bpy exports materials and images under their own names, not Blender's .001 copies: a lone copy takes its name back, alike copies merge, different ones are kept and named; bake_pbr twice makes none; a raw export's copies are warned about", { skip: !real && "no Blender installed here", timeout: 300000 }, async (t) => {
  const root = await folder(t, "nurel-blender-copies-")
  await writeFile(path.join(root, "copies.py"), COPIES)
  const result = await runBlender({ workspace: root, directory: root, findGate: false, args: { script: "copies.py", args: ["named.glb", "raw.glb"], outputs: ["named.glb", "raw.glb"], renders: { enabled: false } } })
  t.diagnostic(`script ${result.seconds} s`)
  assert.equal(result.exitCode, 0, result.stderr || result.stdout)
  const lines = result.stdout.split("\n")
  const line = (name) => lines.find((text) => text.startsWith(`${name}: `))?.slice(name.length + 2)
  assert.equal(line("baked"), "['Bark', 'Bark Log A']", "the log that shared Bark gets its own copy named for it")
  assert.equal(line("copies after baking twice"), "[]", "the second bake replaces the first's images under the same names")
  assert.equal(line("before"), "['Bark', 'Bark Log A', 'Glass', 'Glass.001', 'Paint', 'Paint.001', 'Rock.001', 'Wood', 'Wood.001']")
  // report() says before export what export_glb will do; export_glb says what it did.
  for (const expected of ["image Grain.001 exports as Grain (alike, merged: Grain.001 into Grain)", "material Paint.001 exports as Paint (alike, merged: Paint.001 into Paint)",
    "material Rock.001 exports as Rock", "material Wood.001 exports as Wood (alike, merged: Wood.001 into Wood)",
    "materials Glass, Glass.001 differ, so each keeps its name and the app finds only one of them as Glass: rename them deliberately",
    "export_glb: image Grain.001 exported as Grain (alike, merged: Grain.001 into Grain)", "export_glb: material Paint.001 exported as Paint (alike, merged: Paint.001 into Paint)",
    "export_glb: material Rock.001 exported as Rock; the unexported material Rock is now Rock.001",
    "export_glb: materials Glass, Glass.001 differ, so each keeps its name and the app finds only one of them as Glass: rename them deliberately"])
    assert.ok(lines.includes(expected), `${expected} in\n${result.stdout}`)
  assert.equal(line("after"), "['Bark', 'Bark Log A', 'Glass', 'Glass.001', 'Paint', 'Rock', 'Wood']", "the scene keeps the names it exported")
  assert.equal(line("unexported"), "['Paint.001', 'Rock.001', 'Wood.001']", "merged copies are left unused, not removed under the script")
  const declared = async (file) => {
    const bytes = await readFile(path.join(root, file))
    const json = JSON.parse(bytes.subarray(20, 20 + bytes.readUInt32LE(12)))
    return { materials: json.materials.map((material) => material.name).sort(), images: json.images.map((image) => image.name).sort() }
  }
  assert.deepEqual(await declared("named.glb"), { materials: ["Bark", "Bark Log A", "Glass", "Glass.001", "Paint", "Rock", "Wood"],
    images: ["Bark Log A base color", "Bark Log A roughness", "Bark base color", "Bark roughness", "Grain"] })
  const [named, raw] = result.outputs
  assert.deepEqual(named.warnings, ["Material or texture name Glass.001 ends in Blender's copy suffix (.001), so three.js code that looks a material or texture up by its own name finds nothing: export with nb.export_glb, which gives each copy its own name back and merges copies that look alike; where two by one name differ it keeps both and says so, so rename one of them."],
    "only the pair that differs is left for the coder")
  // The exporter itself sends Grain's identical pixels once; the materials keep Blender's copies.
  assert.deepEqual(await declared("raw.glb"), { materials: ["Bark", "Bark Log A", "Glass", "Glass.001", "Paint", "Paint.001", "Rock.001", "Wood", "Wood.001"],
    images: ["Bark Log A base color", "Bark Log A roughness", "Bark base color", "Bark roughness", "Grain"] })
  assert.match(raw.warnings.join("\n"), /^Material or texture names Glass\.001, Paint\.001, Rock\.001, Wood\.001 end in Blender's copy suffix \(\.001\)/m)
})

// nurel_bpy without a target, as every script ran before targets: helper defaults, bake_pbr's 1024 px,
// export_glb's bytes and report() are what they were, and nothing is written beside the model. It
// also prints nb.segments for the shared fixture's cases (src/assets.js segmentsFor's twin), each
// against its case's target.
const UNTARGETED = `import json
import sys

import bpy
import nurel_bpy as nb

out, raw, cases = sys.argv[sys.argv.index("--") + 1:]
bpy.ops.wm.read_factory_settings(use_empty=True)
print("target:", nb.target())
profile = [(0, -1), (0.3, -0.8), (0.3, 0.8), (0, 1)]
pairs = [(nb.sphere(0.5, name="Ball"), nb.sphere(0.5, segments=32, rings=16, name="Ball 2")),
         (nb.tube((0, 0, 0), (0, 0, 1), 0.2, name="Pipe"), nb.tube((0, 0, 0), (0, 0, 1), 0.2, segments=16, name="Pipe 2")),
         (nb.cone((1, 0, 0), (1, 0, 1), 0.3, name="Spike"), nb.cone((1, 0, 0), (1, 0, 1), 0.3, segments=16, name="Spike 2")),
         (nb.lathe(profile, center=(2, 0, 1), name="Hull"), nb.lathe(profile, segments=32, center=(2, 0, 1), name="Hull 2")),
         (nb.wing(2, 0.5, 0.3, center=(0, 2, 1), name="Fin"), nb.wing(2, 0.5, 0.3, segments=12, center=(0, 2, 1), name="Fin 2"))]
print("defaults:", json.dumps([[len(a.data.vertices), len(a.data.polygons), len(b.data.vertices), len(b.data.polygons)] for a, b in pairs]))
with open(cases, encoding="utf-8") as handle:
    print("segments:", json.dumps([nb.segments(entry["radius_m"], case["targets"][entry["asset"]]) for case in json.load(handle)["cases"] for entry in case["segments"]]))
paint = nb.pbr_material("Paint", "#c03020")
nb.assign([item for item in bpy.context.scene.objects], paint)
nb.report()
# Before any image or bevel: the exporter's encoding of a texture it packs, and a Bevel modifier's
# UVs, differ between calls.
nb.export_glb(out)
bpy.ops.export_scene.gltf(filepath=raw, export_format="GLB", export_yup=True, export_apply=True, export_image_format="AUTO", use_selection=False)
step = nb.box(0.4, center=(0, -1.5, 0.2), bevel=0.001, name="Step")
print("bevel:", [modifier.type for modifier in step.modifiers])
nb.assign(step, paint)
noise = paint.node_tree.nodes.new("ShaderNodeTexNoise")
paint.node_tree.links.new(noise.outputs["Fac"], paint.node_tree.nodes["Principled BSDF"].inputs["Roughness"])
baked = nb.bake_pbr(step, maps=("roughness",))
print("baked:", {material: {name: tuple(image.size) for name, image in maps.items()} for material, maps in baked.items()})
`

test("a real Blender's nurel_bpy without NURELCODE_ASSET keeps its defaults, bake size, report and export bytes, and its segments agree with segmentsFor on the shared fixture", { skip: !real && "no Blender installed here", timeout: 300000 }, async (t) => {
  const root = await folder(t, "nurel-blender-untargeted-")
  await writeFile(path.join(root, "plain.py"), UNTARGETED)
  const fixture = new URL("./fixtures/asset-targets.json", import.meta.url).pathname
  const result = await runBlender({ workspace: root, directory: root, findGate: false, args: { script: "plain.py", args: ["plain.glb", "raw.glb", fixture], outputs: ["plain.glb"], renders: { enabled: false } } })
  t.diagnostic(`script ${result.seconds} s`)
  assert.equal(result.exitCode, 0, result.stderr || result.stdout)
  const line = (name) => result.stdout.split("\n").find((text) => text.startsWith(`${name}: `))?.slice(name.length + 2)
  assert.equal(line("target"), "None")
  for (const [a, b, c, d] of JSON.parse(line("defaults"))) assert.deepEqual([a, b], [c, d], "a helper's default is the segments it always used")
  assert.equal(line("bevel"), "['BEVEL']", "a bevel stays without a target")
  assert.deepEqual(JSON.parse(line("segments")), JSON.parse(await readFile(fixture, "utf8")).cases.flatMap((entry) => entry.segments.map((item) => item.segments)), "the Python twin rounds as segmentsFor does")
  assert.equal(line("baked"), "{'Paint Step': {'roughness': (1024, 1024)}}", "size='auto' is 1024 px without a target; the step's own copy of Paint is named for it")
  assert.doesNotMatch(result.stdout, /^target |^heaviest: /m, "report() says nothing of a target")
  assert.equal(createHash("sha256").update(await readFile(path.join(root, "plain.glb"))).digest("hex"), createHash("sha256").update(await readFile(path.join(root, "raw.glb"))).digest("hex"),
    "export_glb writes the bytes the exporter always wrote")
  assert.deepEqual((await readdir(root)).sort(), ["plain.glb", "plain.py", "raw.glb"], "no provenance record without a target")
})

// A small biplane built for a frozen target: a lathed body with text painted on its side, an airfoil
// wing with a roundel decal, two identical wheels and a propeller that move, a spinner with explicit
// segments, a rivet too small to see and a step with a bevel too narrow to show.
const TARGETED = `import json
import sys

import bpy
import numpy
import nurel_bpy as nb

out = sys.argv[sys.argv.index("--") + 1]
bpy.ops.wm.read_factory_settings(use_empty=True)
print("target:", nb.target()["id"], nb.target(output="elsewhere.glb"), nb.target(id="plane")["id"])
body = nb.lathe([(0, -2), (0.4, -1.6), (0.45, 1.5), (0.1, 2)], axis="Y", center=(0, 0, 1), name="Body")
wing = nb.wing(6, 1.2, 0.8, center=(0, 0, 1.2), name="Wing")
wheels = [nb.tube((x, -0.6, 0.3), (x + 0.1, -0.6, 0.3), 0.3, name=f"Wheel {side}") for x, side in ((0.45, "R"), (-0.55, "L"))]
struts = [nb.tube((x, -0.6, 0.3), (x * 0.4, -0.6, 0.9), 0.03, name=f"Strut {side}") for x, side in ((0.5, "R"), (-0.5, "L"))]
propeller = nb.box((1.6, 0.05, 0.12), center=(0, -2.05, 1), name="Propeller")
spinner = nb.cone((0, -2.0, 1), (0, -2.3, 1), 0.12, segments=64, name="Spinner")
rivet = nb.sphere(0.004, center=(0.45, 0, 1), name="Rivet")
step = nb.box((0.3, 0.3, 0.05), center=(0, 0, 0.5), bevel=0.001, name="Step")
print("segments:", json.dumps({item.name: len(item.data.vertices) for item in (body, wing, wheels[0], struts[0])}))
paint = nb.pbr_material("Paint", "#c03020", roughness=0.4)
noise = paint.node_tree.nodes.new("ShaderNodeTexNoise")
paint.node_tree.links.new(noise.outputs["Fac"], paint.node_tree.nodes["Principled BSDF"].inputs["Roughness"])
nb.assign([body, wing, spinner, rivet], paint)
nb.assign(wheels + struts + [propeller, step], nb.pbr_material("Steel", (0.6, 0.6, 0.62), metallic=1, roughness=0.3))
vertices = len(body.data.vertices)
nb.text(body, "G-EBKY", at=(-0.45, 0, 1.0), height=0.25)
nb.decal(wing, "#2040c0", at=(2.0, 0, 1.25), size=0.6, disc=True)
print("painted geometry:", vertices == len(body.data.vertices))
baked = nb.bake_pbr([body, wing, spinner, rivet] + wheels + struts + [propeller, step])
print("baked:", json.dumps({material: sorted(maps) for material, maps in baked.items()}))
image = bpy.data.images["plane base color"]
pixels = numpy.empty(len(image.pixels), dtype=numpy.float32)
image.pixels.foreach_get(pixels)
pixels = pixels.reshape(-1, 4)
print("atlas:", json.dumps({"size": list(image.size), "white": int((pixels[:, :3] > 0.5).all(axis=1).sum()), "blue": int(((pixels[:, 2] > 0.5) & (pixels[:, 0] < 0.3)).sum())}))
nb.report()
before = sorted(item.name for item in bpy.context.scene.objects)
nb.export_glb(out)
print("scene kept:", before == sorted(item.name for item in bpy.context.scene.objects))
`

// The target the task froze for plane.glb (IMPL-CONTRACT's Target): a 6 m hero seen from 12 m in a
// 320×240 viewport whose field of view makes that 30 px per meter.
const PLANE = { id: "plane", role: "hero", phase: "base", size_m: 6, distance_m: 12, instances: 1, fov: 360 / Math.PI * Math.atan(1 / 3), viewport: { width: 320, height: 240 }, ppm: 30, px: 180, feature_m: 0.1, tris: 3000, prims: 6, atlas: 512, maps: 2, decodedMB: 2.7,
  ceiling: { tris: 6000, prims: 12, decodedMB: 5.4 }, movers: [{ name: "Propeller", pivot: "center", axis: "z" }, { name: "Wheel L", pivot: "center", axis: "x" }, { name: "Wheel R", pivot: "center", axis: "x" }],
  assumptions: [] }

test("a real Blender builds an asset to its frozen target: self-sized helpers, painted text and decals, one atlas of the channels that vary, a joined export with WebP and its record, a report and a distance view", { skip: !real && "no Blender installed here", timeout: 600000 }, async (t) => {
  const root = await folder(t, "nurel-blender-targeted-")
  await writeFile(path.join(root, "plane.py"), TARGETED)
  await recordFindOutcome({ workspace: root, target: PLANE, file: "plane.glb", ranked: [] })
  const env = { ...process.env, NURELCODE_ASSET: JSON.stringify({ "plane.glb": PLANE }) }
  const result = await runBlender({ workspace: root, directory: root, env, args: { script: "plane.py", args: ["plane.glb"], outputs: ["plane.glb"], renders: { samples: 2, width: 320, height: 240 } } })
  t.diagnostic(`script ${result.seconds} s, renders ${result.outputs[0].renders?.seconds} s`)
  assert.equal(result.exitCode, 0, result.stderr || result.stdout)
  const line = (name) => result.stdout.split("\n").find((text) => text.startsWith(`${name}: `))?.slice(name.length + 2)
  assert.equal(line("target"), "plane None plane", "the target of the file the script's arguments name, or the one picked by output or id")
  // segments(r) = clamp(round(2πr·30/4), 6, 48): 21 around the body, 9 chord stations, 14 round a wheel, 6 round a strut.
  assert.deepEqual(JSON.parse(line("segments")), { Body: 1 + 3 * 21, Wing: 3 * 2 * 9, "Wheel R": 2 * 14, "Strut R": 2 * 6 })
  assert.equal(line("painted geometry"), "True", "text adds no geometry")
  assert.deepEqual(JSON.parse(line("baked")), { Paint: ["base_color", "roughness"] }, "one atlas set of the varying channels; the flat steel bakes nothing; painting's copies merge back")
  const atlas = JSON.parse(line("atlas"))
  assert.deepEqual(atlas.size, [512, 512])
  assert.ok(atlas.white > 50 && atlas.blue > 500, `the text and the roundel are in the atlas (${JSON.stringify(atlas)})`)
  assert.equal(line("scene kept"), "True", "export_glb leaves the scene as it was")
  // report() against the target.
  assert.match(result.stdout, /^target plane \(hero, 6 m, seen from 12 m\): [\d,]+ triangles, aim 3,000 \(ceiling 6,000\); 5 primitives once exported, aim 6 with 3 movers; 2\.7 MB decoded texture, aim 2\.7; atlas 512 px, largest image 512 px$/m)
  assert.match(result.stdout, /^heaviest: Spinner 126 \(\d+%\), Body 124 /m)
  assert.match(result.stdout, /^1 part under the 0\.1 m the view can show: Rivet; paint them \(nb\.text, nb\.decal\) or drop them$/m)
  assert.match(result.stdout, /^Spinner: 64 segments given; the target's would be 6$/m)
  assert.match(result.stdout, /^Step: bevel 0\.001 m skipped, under the 0\.1 m the view can show$/m)
  // The file: static parts joined into one mesh of one primitive per material, movers apart, the wheels sharing one mesh, WebP colour lossy and data lossless.
  const bytes = await readFile(path.join(root, "plane.glb"))
  const json = JSON.parse(bytes.subarray(20, 20 + bytes.readUInt32LE(12)))
  const binary = bytes.subarray(28 + bytes.readUInt32LE(12))
  assert.deepEqual(json.nodes.map((node) => node.name).sort(), ["Propeller", "Wheel L", "Wheel R", "Wing"], "the static parts are one node, named for the largest")
  const mesh = (name) => json.nodes.find((node) => node.name === name).mesh
  assert.equal(mesh("Wheel L"), mesh("Wheel R"), "repeats share one mesh")
  assert.equal(json.meshes[mesh("Wing")].primitives.length, 2)
  assert.deepEqual(json.extensionsRequired, ["EXT_texture_webp"])
  assert.deepEqual(json.images.map((image) => [image.mimeType, binary.subarray(json.bufferViews[image.bufferView].byteOffset + 12, json.bufferViews[image.bufferView].byteOffset + 16).toString()]).sort(),
    [["image/webp", "VP8 "], ["image/webp", "VP8L"]])
  const record = JSON.parse(await readFile(path.join(root, "plane.glb.asset.json"), "utf8"))
  assert.deepEqual({ ...record, at: undefined, tool: undefined }, { version: 1, id: "plane", route: "build", at: undefined, tool: undefined,
    transforms: ["joined 7 static parts into Wing: Body, Strut R, Strut L, Spinner, Step, ...", "Wheel L shares Wheel R's mesh", "2 images as WebP"],
    parts: { Propeller: "Propeller", "Wheel L": "Wheel L", "Wheel R": "Wheel R" } })
  assert.match(record.tool, /^nurelcode\/\d+\.\d+\.\d+/)
  // NurelCode's inspection holds it to the target, and renders a seventh view from 12 m.
  const model = result.outputs[0]
  assert.deepEqual([model.warnings, model.findings], [[], undefined], JSON.stringify(model))
  assert.equal(model.renders.labels.length, 7)
  assert.equal(model.renders.labels[6], "distance: from 12 m with a 36.8699 degree 320x240 px view, 30.0 px per meter, as the app shows it")
  assert.deepEqual([model.renders.distance.ppm, model.renders.distance.matches], [30, true])
  const [shot] = await listShots(root)
  assert.deepEqual(shot.views, [...VIEWS, DISTANCE_VIEW])
  for (const frame of shot.frames) assert.deepEqual([decodePNG(await readFile(frame.file)).width, decodePNG(await readFile(frame.file)).height], [320, 240])
})

// Three movers alike in points, UVs and material, two painted red and one blue through a colour
// attribute their material reads: only the red pair are repeats.
const TINTED = `import sys

import bpy
import nurel_bpy as nb

out = sys.argv[sys.argv.index("--") + 1]
bpy.ops.wm.read_factory_settings(use_empty=True)
material = bpy.data.materials.new("Tinted")
tint = material.node_tree.nodes.new("ShaderNodeVertexColor")
tint.layer_name = "Tint"
material.node_tree.links.new(tint.outputs["Color"], material.node_tree.nodes["Principled BSDF"].inputs["Base Color"])
for index, (name, rgba) in enumerate([("Red", (1, 0, 0, 1)), ("Blue", (0, 0, 1, 1)), ("Red 2", (1, 0, 0, 1))]):
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata([(0, 0, 0), (1, 0, 0), (0, 1, 0)], [], [(0, 1, 2)])
    mesh.materials.append(material)
    colors = mesh.color_attributes.new(name="Tint", type="FLOAT_COLOR", domain="CORNER")
    mesh.color_attributes.active_color = colors
    for datum in colors.data:
        datum.color = rgba
    item = bpy.data.objects.new(name, mesh)
    item.location.x = index * 2
    bpy.context.scene.collection.objects.link(item)
nb.export_glb(out)
`

test("a real Blender's export_glb keeps movers whose colour attributes differ apart: red and blue copies stay distinct, and only alike copies share a mesh", { skip: !real && "no Blender installed here", timeout: 300000 }, async (t) => {
  const root = await folder(t, "nurel-blender-tinted-")
  await writeFile(path.join(root, "tinted.py"), TINTED)
  const target = { ...PLANE, id: "tinted", movers: ["Red", "Blue", "Red 2"].map((name) => ({ name, pivot: "center", axis: "z" })) }
  await recordFindOutcome({ workspace: root, target, file: "tinted.glb", ranked: [] })
  const result = await runBlender({ workspace: root, directory: root, env: { ...process.env, NURELCODE_ASSET: JSON.stringify({ "tinted.glb": target }) },
    args: { script: "tinted.py", args: ["tinted.glb"], outputs: ["tinted.glb"], renders: { enabled: false } } })
  assert.equal(result.exitCode, 0, result.stderr || result.stdout)
  const bytes = await readFile(path.join(root, "tinted.glb"))
  const json = JSON.parse(bytes.subarray(20, 20 + bytes.readUInt32LE(12)))
  const binary = bytes.subarray(28 + bytes.readUInt32LE(12))
  const mesh = (name) => json.nodes.find((node) => node.name === name).mesh
  assert.equal(mesh("Red"), mesh("Red 2"), "alike copies still share one mesh")
  assert.notEqual(mesh("Red"), mesh("Blue"), "a copy painted another colour is no repeat")
  // Each mesh's first vertex colour, read from its COLOR_0 accessor as the app reads it.
  const color = (name) => {
    const accessor = json.accessors[json.meshes[mesh(name)].primitives[0].attributes.COLOR_0]
    const view = json.bufferViews[accessor.bufferView]
    const offset = view.byteOffset + (accessor.byteOffset ?? 0)
    const read = { 5126: (at) => binary.readFloatLE(at), 5123: (at) => binary.readUInt16LE(at) / 65535, 5121: (at) => binary.readUInt8(at) / 255 }[accessor.componentType]
    const size = { 5126: 4, 5123: 2, 5121: 1 }[accessor.componentType]
    return [0, 1, 2].map((channel) => Math.round(read(offset + channel * size)))
  }
  assert.deepEqual([color("Red"), color("Blue"), color("Red 2")], [[1, 0, 0], [0, 0, 1], [1, 0, 0]])
  const record = JSON.parse(await readFile(path.join(root, "tinted.glb.asset.json"), "utf8"))
  assert.deepEqual(record.transforms, ["Red 2 shares Red's mesh"])
})

// workflow_mesh's and workflow_video's Blender paths on a real Blender (skipped without one): a model
// made deliberately messy, and an H.264 clip Blender renders itself (no system ffmpeg).
const MESSY = `# A deliberately messy model: a dense sphere and a cube against it under an empty scaled 37 times,
# far off the origin, every vertex of the sphere doubled, exported with its node transforms.
import sys

import bmesh
import bpy

out = sys.argv[sys.argv.index("--") + 1]
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.object.empty_add(location=(4, -3, 2))
parent = bpy.context.object
parent.scale = (37, 37, 37)
bpy.ops.mesh.primitive_uv_sphere_add(segments=96, ring_count=48, radius=0.05, location=(0.2, 0.1, 0.3))
sphere = bpy.context.object
bpy.ops.mesh.primitive_cube_add(size=0.04, location=(0.265, 0.1, 0.25))
cube = bpy.context.object
for item in (sphere, cube):
    item.parent = parent
mesh = bmesh.new()
mesh.from_mesh(sphere.data)
bmesh.ops.duplicate(mesh, geom=mesh.verts[:] + mesh.edges[:] + mesh.faces[:])
mesh.to_mesh(sphere.data)
mesh.free()
material = bpy.data.materials.new("Blue")
material.diffuse_color = (0.1, 0.2, 0.9, 1)
sphere.data.materials.append(material)
bpy.ops.export_scene.gltf(filepath=out, export_format="GLB", export_yup=True, export_apply=False)
`
const CLIP = `# A two-second H.264 clip rendered by Blender itself: a color strip on the sequencer fading from red to
# blue at 160x90, 24 fps.
import os
import sys

import bpy

out = sys.argv[sys.argv.index("--") + 1]
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
editor = scene.sequence_editor_create()
strips = editor.strips if hasattr(editor, "strips") else editor.sequences
strip = strips.new_effect("color", "COLOR", 1, 1, length=48)
strip.color = (1, 0, 0)
strip.keyframe_insert("color", frame=1)
strip.color = (0, 0, 1)
strip.keyframe_insert("color", frame=48)
scene.frame_start, scene.frame_end = 1, 48
scene.render.fps = 24
scene.render.resolution_x, scene.render.resolution_y, scene.render.resolution_percentage = 160, 90, 100
settings = scene.render.image_settings
if hasattr(settings, "media_type"):
    settings.media_type = "VIDEO"
settings.file_format = "FFMPEG"
scene.render.ffmpeg.format = "MPEG4"
scene.render.ffmpeg.codec = "H264"
scene.render.filepath = os.path.abspath("clip-render-")
bpy.ops.render.render(animation=True)
os.replace(scene.render.frame_path(frame=scene.frame_start), os.path.abspath(out))
print("clip written", os.path.getsize(out))
`

test("a real Blender cleans up a messy model for the web: transforms baked, doubles merged, origin at its base, scaled, decimated with small parts whole", { skip: !real && "no Blender installed here", timeout: 600000 }, async (t) => {
  const root = await folder(t, "nurel-blender-real-mesh-")
  await writeFile(path.join(root, "messy.py"), MESSY)
  const { findGodot } = await import("../src/plugins/godot/install.js")
  const verify = Boolean(await findGodot())
  const made = await runBlender({ workspace: root, directory: root, args: { script: "messy.py", args: ["messy.glb"], outputs: ["messy.glb"], verify_godot: verify, renders: { enabled: false } } })
  if (verify) assert.equal(made.outputs[0].godot.triangles, 18060)
  assert.equal(made.exitCode, 0, made.stderr || made.stdout)
  assert.equal(made.outputs[0].warnings.length, 2, "it starts with its origin off the model and a node scale left")
  const started = performance.now()
  const checked = await checkModel({ workspace: root, directory: root, file: path.join(root, "messy.glb"), relative: "messy.glb", size: 2, maxTriangles: 2000 })
  t.diagnostic(`${real.label}: cleanup and renders ${Math.round(performance.now() - started) / 1000} s, ${JSON.stringify(checked.cleanup)}`)
  assert.equal(checked.error, undefined)
  assert.equal(checked.inspectError, undefined)
  assert.deepEqual([checked.cleanup.removed, checked.cleanup.before.triangles], [1, 18060], "the empty goes; the doubled sphere and the cube come in")
  assert.ok(checked.cleanup.merged >= 18000, `the doubled vertices are merged (${checked.cleanup.merged})`)
  assert.ok(checked.cleanup.decimated < 1 && checked.stats.triangles <= 2000 && checked.stats.triangles > 1800, `decimated to the budget (${checked.stats.triangles})`)
  assert.equal(checked.stats.meshes, 2, "the small cube stays beside the decimated sphere")
  const bounds = checked.stats.bounds
  assert.ok(Math.abs(Math.max(...bounds.size) - 2) < 0.01, `its largest side is 2 m (${bounds.size})`)
  assert.ok(Math.abs(bounds.min[1]) < 1e-3, "it stands on y = 0")
  assert.ok(Math.abs(bounds.min[0] + bounds.max[0]) < 0.01 && Math.abs(bounds.min[2] + bounds.max[2]) < 0.01, "centered on its base")
  assert.deepEqual(checked.warnings, [])
  const [shot] = await listShots(root)
  assert.deepEqual([shot.id, shot.kind, shot.model.file, shot.frames.length], [checked.renders.shot, "render", "messy.glb", 6])
  const resized = await checkModel({ workspace: root, directory: root, file: path.join(root, "messy.glb"), relative: "messy.glb", size: 1.5, sizeAxis: "height" })
  assert.ok(Math.abs(resized.stats.bounds.size[1] - 1.5) < 0.001)
  if (verify) {
    const { verifyGodot } = await import("../src/plugins/mesh/verify.js")
    const imported = await verifyGodot(path.join(root, "messy.glb"))
    assert.equal(imported.triangles, resized.stats.triangles)
  }
})

test("a real Blender reads evenly spaced frames of an H.264 clip it rendered itself", { skip: !real && "no Blender installed here", timeout: 600000 }, async (t) => {
  const root = await folder(t, "nurel-blender-real-video-")
  await writeFile(path.join(root, "clip.py"), CLIP)
  const made = await runBlender({ workspace: root, directory: root, args: { script: "clip.py", args: ["clip.mp4"] } })
  assert.equal(made.exitCode, 0, made.stderr || made.stdout)
  const started = performance.now()
  const read = await videoFrames({ workspace: root, file: path.join(root, "clip.mp4"), count: 4 })
  t.diagnostic(`${real.label}: four frames in ${Math.round(performance.now() - started) / 1000} s`)
  assert.equal(read.error, undefined)
  assert.deepEqual([read.width, read.height, read.seconds, read.times], [160, 90, 2, [0.25, 0.75, 1.25, 1.75]])
  // The clip fades from red to blue: the middle of each frame is bluer than the one before.
  const centers = read.frames.map((png) => {
    const picture = decodePNG(png)
    const at = (picture.width * Math.floor(picture.height / 2) + Math.floor(picture.width / 2)) * 4
    return [...picture.data.subarray(at, at + 3)]
  })
  assert.ok(centers[0][0] > centers[0][2] && centers[3][2] > centers[3][0], `red first, blue last (${JSON.stringify(centers)})`)
  assert.ok(centers.slice(1).every((center, index) => center[2] > centers[index][2]), `bluer frame by frame (${JSON.stringify(centers)})`)
})

test("a real Blender converts a clip for the web (H.264 MP4) and for Godot (Ogg Theora), with a poster frame, and the codec check reads the result", { skip: !real && "no Blender installed here", timeout: 600000 }, async (t) => {
  const { mp4VideoCodec } = await import("../src/plugins/video/place.js")
  const root = await folder(t, "nurel-blender-real-convert-")
  await writeFile(path.join(root, "clip.py"), CLIP.replace('scene.render.ffmpeg.codec = "H264"', 'scene.render.ffmpeg.codec = "H265"'))
  const made = await runBlender({ workspace: root, directory: root, args: { script: "clip.py", args: ["clip.mp4"] } })
  assert.equal(made.exitCode, 0, made.stderr || made.stdout)
  assert.equal(await mp4VideoCodec(path.join(root, "clip.mp4")), "hvc1", "the source is H.265, which not every browser plays")
  const web = await videoConvert({ workspace: root, file: path.join(root, "clip.mp4"), target: "web", output: path.join(root, "web.mp4"), poster: path.join(root, "poster.png") })
  assert.equal(web.error, undefined)
  assert.deepEqual([web.frames, web.seconds, web.sound], [48, 2, false])
  assert.equal(await mp4VideoCodec(path.join(root, "web.mp4")), "avc1")
  const poster = decodePNG(await readFile(path.join(root, "poster.png")))
  assert.deepEqual([poster.width, poster.height], [160, 90])
  const game = await videoConvert({ workspace: root, file: path.join(root, "clip.mp4"), target: "godot", output: path.join(root, "intro.ogv") })
  assert.equal(game.error, undefined)
  const ogg = await readFile(path.join(root, "intro.ogv"))
  assert.equal(ogg.toString("latin1", 0, 4), "OggS")
  assert.ok(ogg.includes(Buffer.from("theora", "latin1")), "an Ogg file with a Theora stream")
  const still = await videoConvert({ workspace: root, file: path.join(root, "web.mp4"), target: "poster", poster: path.join(root, "only.png") })
  assert.equal(still.error, undefined)
  assert.deepEqual([decodePNG(await readFile(path.join(root, "only.png"))).width], [160], "a poster alone encodes nothing")
})

test("a lathed body joined with a UV sphere still bakes its enamel and keeps it through the next join", { skip: !real, timeout: 120000 }, async (t) => {
  const root = await folder(t)
  await writeFile(path.join(root, "enamel.py"), `import bpy, nurel_bpy as nb
bpy.ops.wm.read_factory_settings(use_empty=True)
pot = nb.lathe([(0.1,0), (0.2,0.5), (0.1,0.8)])
knob = nb.sphere(0.1, center=(0,0,0.89))
nb.assign(pot, nb.pbr_material("Enamel", "#eeeecc"))
nb.assign(knob, nb.pbr_material("Knob", "#993322"))
body = nb.join([pot, knob])
baked = nb.bake_pbr(body, size=64, maps=["base_color"])
assert max(baked[body.material_slots[0].name]["base_color"].pixels[:][::4]) > 0.9
assert max(baked[body.material_slots[1].name]["base_color"].pixels[:][::4]) > 0.5
handle = nb.sweep([(0,0,0.2), (0.4,0,0.4), (0,0,0.7)], 0.02)
nb.assign(handle, nb.pbr_material("Handle", "#993322"))
joined = nb.join([handle, body])
for material in joined.data.materials:
    if material.name in baked:
        texture = next(node for node in material.node_tree.nodes if node.type == "TEX_IMAGE")
        uv = texture.inputs["Vector"].links[0].from_node.uv_map
        assert uv in joined.data.uv_layers
nb.export_glb("pot.glb")`)
  const result = await runBlender({ workspace: root, directory: root, findGate: false, args: { script: "enamel.py", outputs: ["pot.glb"], renders: { enabled: false } } })
  assert.equal(result.exitCode, 0, result.stderr)
  assert.equal(result.outputs[0].stats.textures.length, 2)
})

test("a Blender argument error returns installed helper signatures and a skipped export gets no new renders", { skip: !real, timeout: 120000 }, async (t) => {
  const root = await folder(t)
  const run = (args) => runBlender({ workspace: root, directory: root, args, findGate: false })
  const failed = await run({ script: "import nurel_bpy as nb\nnb.lathe([(0,0),(1,1)], steps=32)" })
  assert.match(failed.note, /nb\.lathe\(profile, segments=None/)
  assert.match(failed.note, /nb\.sweep\(points, radius, segments=None, steps=4/)
  assert.match(failed.note, /nb\.smooth_by_angle\(objs, degrees=30\)/)
  await writeFile(path.join(root, "old.glb"), "stale")
  const skipped = await run({ script: "print('nothing to export')", outputs: ["old.glb"] })
  assert.match(skipped.note, /Not written by this run: old.glb/)
  assert.ok(skipped.outputs[0].stale)
  assert.equal(skipped.outputs[0].inspectError, undefined)
})

test("preview modes require enabled renders and reject unknown layouts", async (t) => {
  const root = await folder(t)
  const plan = (renders) => planRun(root, { script: "print('preview')", renders })
  await assert.rejects(plan({ times: [0, 1] }), /renders.times/)
  for (const times of [[0], [0, 0], [1, 0], [-1, 0], [0, NaN], [0, 1, 2, 3, 4, 5, 6, 7]]) {
    await assert.rejects(plan({ mode: "motion", times }), /renders.times/)
  }
  await assert.rejects(plan({ mode: "turn" }), /renders.mode/)
  await assert.rejects(plan({ mode: "motion", enabled: false }), /requires renders.enabled/)
  assert.deepEqual(await plan({ mode: "full" }), await plan({}))
})

test("Blender reimports one synchronized clip and measures five poses without moving the camera", { skip: !real, timeout: 120000 }, async (t) => {
  const root = await folder(t)
  await writeFile(path.join(root, "lift.py"), `import bpy, nurel_bpy as nb
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.fps = 24
scene.frame_start, scene.frame_end = 1, 25
body = nb.box((1, .6, .8), center=(0, 0, .4), name="Body")
face = nb.sphere(.23, center=(0, -.31, .1), name="Face")
face.parent = body
face.shape_key_add(name="Basis")
blink = face.shape_key_add(name="Blink")
for v in blink.data:
    v.co.z *= .1
for frame, value in [(1, 0.), (13, 1.), (25, 0.)]:
    blink.value = value
    blink.keyframe_insert(data_path="value", frame=frame)
    body.location.z = .4 + value
    body.keyframe_insert(data_path="location", frame=frame)
scene.frame_set(7)
name = scene.name
modifier = face.modifiers.new("Detail", "BEVEL")
try:
    nb.export_glb("bot.glb", clip="Lift")
except ValueError as error:
    assert "Face: apply Detail before adding shape keys" in str(error)
else:
    raise AssertionError("export would lose the blink")
face.modifiers.remove(modifier)
nb.export_glb("bot.glb", clip="Lift")
assert scene.name == name and scene.frame_current == 7`)
  const run = (mode, script = "lift.py", times) => runBlender({ workspace: root, directory: root, native: true, findGate: false,
    args: { script, outputs: ["bot.glb"], renders: { mode, times } } })
  const result = await run("motion")
  assert.equal(result.exitCode, 0, result.stderr)
  const model = result.outputs[0]
  assert.equal(model.inspectError, undefined)
  assert.equal(model.stats.morphTargets, 1)
  assert.deepEqual(model.stats.clips, [{ name: "Lift", channels: 2, paths: ["translation", "weights"], start: 0, seconds: 1 }])
  assert.equal(model.renders.mode, "motion")
  assert.match(result.note, /Preview only/)
  const poses = model.renders.poses
  assert.deepEqual(poses.map((pose) => pose.seconds), [0, 0.25, 0.5, 0.75, 1])
  assert.deepEqual(poses[0].min, poses[4].min)
  assert.ok(Math.abs(poses[2].min[1] - poses[0].min[1] - 1) < 0.001)
  const times = [0, 0.125, 0.35, 0.5, 0.7, 0.95, 1]
  const timed = (await run("motion", "lift.py", times)).outputs[0]
  assert.deepEqual(timed.renders?.poses.map((pose) => pose.seconds), times, timed.inspectError)
  assert.deepEqual(timed.renders.poses[3], poses[2])
  assert.match((await run("motion", "lift.py", [0, 1.2])).outputs[0].inspectError, /exceeds/)
  const draft = (await run("draft")).outputs[0].renders
  assert.deepEqual(draft.views, ["draft-front", "draft-back"])
  assert.equal(draft.denoised, true)
  assert.equal(draft.adaptive, false)
  assert.match(draft.description, /Preview only/)
  const image = decodePNG(await readFile(path.join(root, draft.files[0])))
  assert.deepEqual([image.width, image.height], [512, 384])
  const still = await run("motion", "import nurel_bpy as nb\nnb.box((1,1,1))\nnb.export_glb('bot.glb')")
  assert.match(still.outputs[0].inspectError, /needs one timed clip/)
  assert.equal(still.outputs[0].renders, undefined)
})

test("Blender tool errors preserve diagnostics and never present a failed export as successful", async () => {
  const { blenderResponse } = await import("../src/plugins/blender/run.js")
  const failed = { status: "failed", exitCode: 1, stderr: "triangle budget exceeded" }
  assert.throws(() => blenderResponse(failed), /triangle budget exceeded/)
  assert.throws(() => blenderResponse({ status: "failed", exitCode: 0, outputs: [{ missing: true }] }), /missing/)
  const success = { status: "completed", exitCode: 0, outputs: [] }
  assert.deepEqual(JSON.parse(blenderResponse(success)), success)
})

test("panel grids share boundaries, keep depth, orientation and alternating materials through glTF", { skip: !real, timeout: 120000 }, async (t) => {
  const root = await folder(t, "nurel-grid-")
  const script = `import bpy, bmesh, nurel_bpy as nb
bpy.ops.wm.read_factory_settings(use_empty=True)
rim = nb.pbr_material("Frame", "#996633", metallic=.6)
pane = nb.pbr_material("Glass", "#135577", roughness=.14)
wall = nb.panel_grid((6,.4,4),3,2,.12,.25,rim,[pane,rim,pane]*2,angle=90)
bm = bmesh.new()
bm.from_mesh(wall.data)
assert all(e.is_contiguous for e in bm.edges)
assert bm.calc_volume(signed=True) > 0
assert len([f for f in bm.faces if f.material_index == 1]) == 4
bm.free()
nb.export_glb("grid.glb")`
  const result = await runBlender({ workspace: root, directory: root, findGate: false, args: { script, outputs: ["grid.glb"], renders: { enabled: false } } })
  assert.equal(result.exitCode, 0, result.stderr + result.stdout)
  assert.deepEqual(result.outputs[0].stats.bounds.size, [.4, 4, 6])
  assert.equal(result.outputs[0].stats.materials, 2)
})
