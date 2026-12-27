import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFile, mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { reservedName } from "../../reserved-folder.js"
import { locate } from "../../runtime.js"
import { stillsFolder } from "../../storyboard.js"
import { fileHash } from "../../video-use.js"

export const STAGES = ["preview", "render", "paint", "produce", "track", "finish"]

// Resolve each dependency of the operator's data-only project. The renderer
// gets a private snapshot with fixed file names, never paths from a prompt.
export async function studioProject(workspace, shot) {
  const root = await realpath(workspace)
  async function input(dir, name, extension, max = 2 * 1024 ** 2) {
    if (typeof name !== "string" || path.isAbsolute(name) || !extension.test(name)) throw new Error("Use a project-relative Studio file of the expected type")
    const file = path.resolve(dir, name)
    if (!file.startsWith(dir + path.sep) || reservedName(path.relative(root, file).split(path.sep)[0])
      || await realpath(file).catch(() => undefined) !== file) throw new Error(`Missing or unsafe Studio input ${name}. Keep all files inside the project without links.`)
    const info = await stat(file)
    if (!info.isFile() || !info.size || info.size > max) throw new Error(`Empty, oversized or invalid Studio input ${name}`)
    return file
  }
  const spec = await input(root, shot.studio, /\.json$/i)
  const base = path.dirname(spec)
  const config = JSON.parse(await readFile(spec, "utf8"))
  const sceneFile = await input(base, config.scene, /\.json$/i)
  const scene = JSON.parse(await readFile(sceneFile, "utf8"))
  if (!Array.isArray(scene.objects) || !scene.objects.length || !Array.isArray(scene.size) || scene.size.length !== 2
    || !scene.size.every((n) => Number.isInteger(n) && n >= 64 && n <= 1920 && !(n % 2))
    || !Number.isInteger(scene.frames) || scene.frames < 3 || scene.frames > 1440
    || !Number.isInteger(scene.samples ?? 4) || (scene.samples ?? 4) < 1 || scene.samples > 64)
    throw new Error("Check Studio scene objects, even dimensions, frame count and samples")
  if (shot.seconds && Math.abs(shot.seconds * 24 - scene.frames) > 1.01) throw new Error("Studio scene length differs from the planned shot at 24 fps")
  const ids = scene.objects.map((item) => item.id)
  if (new Set(ids).size !== ids.length || !ids.every((n) => Number.isInteger(n) && n >= 1 && n <= 32767)) throw new Error("Use unique positive Studio object IDs up to 32767")
  const assets = new Map()
  for (const item of scene.objects) {
    if (item.glb === undefined) continue
    const file = await input(path.dirname(sceneFile), item.glb, /\.glb$/i, 256 * 1024 ** 2)
    // A GLB may itself name external textures or buffers.
    const bytes = await readFile(file)
    if (bytes.toString("ascii", 0, 4) !== "glTF" || bytes.toString("ascii", 16, 20) !== "JSON") throw new Error("Invalid Studio GLB")
    const model = JSON.parse(bytes.toString("utf8", 20, 20 + bytes.readUInt32LE(12)))
    if ([...(model.images ?? []), ...(model.buffers ?? [])].some((part) => part.uri && !part.uri.startsWith("data:"))) throw new Error("Use a self-contained Studio GLB")
    item.glb = `${await fileHash(file)}.glb`
    assets.set(item.glb, file)
  }
  const prompt = async (name) => (await readFile(await input(base, name, /\.txt$/i, 65536), "utf8")).trim()
  const style = await prompt(config.style)
  const action = await prompt(config.action)
  const { seed = 1520, lane = "restyle", box, layers = [] } = config
  if (!style || !action || !Number.isSafeInteger(seed) || seed < 0 || !["restyle", "vace"].includes(lane)) throw new Error("Studio needs style and action text, a nonnegative seed and the restyle or vace lane")
  if (box !== undefined && (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isInteger) || box[0] < 0 || box[1] < 0
    || box[2] <= box[0] || box[3] <= box[1] || box[2] > 640 || box[3] > 352)) throw new Error("Select a first-frame box inside the 640×352 working take, in left, top, right, bottom order")
  if (!Array.isArray(layers) || layers.length > 64) throw new Error("Use up to 64 Studio layers")
  for (const layer of layers) {
    if (!["recolor", "title", "artwork", "beam", "portal"].includes(layer?.op)
      || [layer.mask, layer.exclude].some((value) => value !== undefined && value !== "target")) throw new Error("Choose a supported Studio layer and use target for its mask or exclusion")
    if (layer.image !== undefined || layer.op === "artwork") {
      const file = await input(base, layer.image, /\.png$/i, 20 * 1024 ** 2)
      layer.image = `${await fileHash(file)}.png`
      assets.set(layer.image, file)
    }
  }
  const key = (...values) => createHash("sha256").update(JSON.stringify(values)).digest("hex")
  const preview = key(scene)
  const paint = key(preview, style, action, seed, lane)
  const track = key(paint, box)
  const keys = { preview, render: preview, paint, produce: paint, track, finish: key(track, layers) }
  return { root, scene, style, action, seed, lane, box, layers, keys, assets }
}

export async function studioFolder(root, plan, number) {
  const work = path.join(root, stillsFolder(plan), `studio-${number}`)
  let parent = root
  for (const name of path.relative(root, work).split(path.sep)) {
    parent = path.join(parent, name)
    await mkdir(parent, { mode: 0o700 }).catch((error) => { if (error.code !== "EEXIST") throw error })
    if (await realpath(parent) !== parent) throw new Error("Studio work folders cannot be links")
  }
  // The runner resumes within existing stage directories. Refuse redirects
  // before handing it a directory that may have come from a checkout.
  for (const item of await readdir(work, { withFileTypes: true, recursive: true })) {
    if (!item.isFile() && !item.isDirectory()) throw new Error("Studio cache contains a link or special file")
  }
  return work
}

export async function snapshot(project, dir) {
  for (const [name, file] of project.assets) {
    await copyFile(file, path.join(dir, name))
    if (!name.startsWith(await fileHash(path.join(dir, name)))) throw new Error("Studio asset changed during preparation")
  }
  const spec = { scene: "scene.json", style: "style.txt", action: "action.txt", seed: project.seed, lane: project.lane, box: project.box, layers: project.layers }
  await Promise.all(Object.entries({ "project.json": JSON.stringify(spec), "scene.json": JSON.stringify(project.scene), "style.txt": project.style, "action.txt": project.action })
    .map(([file, text]) => writeFile(path.join(dir, file), text, { mode: 0o600, flag: "wx" })))
  return path.join(dir, "project.json")
}

// The operator installs the launcher separately. Do not run a project's own
// executable or expose general command, environment or argument fields.
export async function studioRunner(root, env) {
  const search = (env.PATH ?? "").split(path.delimiter).filter((dir) => path.isAbsolute(dir) && dir !== root && !dir.startsWith(root + path.sep)).join(path.delimiter)
  const pin = env.NURELCODE_STUDIO
  if (pin !== undefined && (!path.isAbsolute(pin) || path.basename(pin) !== "nurel-studio" || pin.startsWith(root + path.sep)))
    throw new Error("NURELCODE_STUDIO must name the installed nurel-studio executable outside the project")
  const file = pin !== undefined ? await locate(pin) : search && await locate("nurel-studio", search)
  if (pin && !file) throw new Error("NURELCODE_STUDIO is missing or not executable. Check the operator launcher.")
  const target = file && await realpath(file)
  if (!target || target.startsWith(root + path.sep)) throw new Error("No installed nurel-studio on this host. Use a local media operator with the runner on PATH or supply a motion guide and use workflow_video_edit.")
  return target
}

export async function invokeStudio(runner, args, { work, context, env, deadline }) {
  const signal = AbortSignal.any([AbortSignal.timeout(Math.max(0, Math.min(3600000, deadline - Date.now()))), ...(context.abort ? [context.abort] : [])])
  signal.throwIfAborted()
  const result = await new Promise((resolve, reject) => {
    const child = spawn(runner, args, { cwd: work, detached: true, env, stdio: ["ignore", "pipe", "pipe"] })
    const kill = () => { try { if (child.pid) process.kill(-child.pid, "SIGKILL") } catch {} }
    signal.addEventListener("abort", kill, { once: true })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk
      if (stdout.length > 1024 * 1024) kill()
    })
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-2000)
      for (const line of chunk.split("\n")) {
        const update = /^(preview|render|paint|zpass|restyle|vace|matte|finish|review) (cached|ready)\b/.exec(line)
        if (update) context.metadata?.({ title: `Studio · ${update[0]}` })
      }
    })
    child.on("error", reject)
    child.on("close", (code) => {
      signal.removeEventListener("abort", kill)
      if (signal.aborted) return reject(signal.reason)
      if (code || code === null || stdout.length > 1024 * 1024)
        return reject(new Error(`Studio ${args[0]} interrupted or failed. Kept partial stages. ${stderr.trim().slice(-600)}`))
      resolve(stdout)
    })
  })
  return JSON.parse(result)
}

// Discovery is entirely local, including for a laptop without the media host.
export async function studioGuide(workspace, env) {
  const runner = await studioRunner(await realpath(workspace), env).catch(() => undefined)
  if (!runner) return { installed: false, next: "Use a storyboard motion guide with workflow_video_edit here, or open this project on the media host. Do not contact private workers." }
  return {
    installed: true,
    project: { scene: "shot.json", style: "style.txt", action: "action.txt", lane: "restyle", seed: 1520, layers: [] },
    scene: { size: [640, 352], frames: 73, samples: 5, space: true,
      materials: { gold: [0.98, 0.45, 0.03, 0.6, 0.25] },
      objects: [{ id: 1, name: "Beacon", parts: [["ring", [0, 0, 0], [2, 2, 0.5], "gold", [90, 0, 0]]],
        keys: [{ frame: 0, pos: [-1, 0, 0] }, { frame: 72, pos: [1, 0, 0], rot: [0, 0, 45] }] }],
      camera: [{ frame: 0, pos: [0, -7, 1], look: [0, 0, 0], lens: 45 }, { frame: 72, pos: [0, -6, 1], look: [0, 0, 0], lens: 45 }] },
    format: "Use unique object IDs. Parts are box, sphere, cylinder or ring with XYZ position, size, material and optional XYZ degrees. Materials use linear RGB, metallic, roughness and optional emission. Objects can use a trusted self-contained glb relative to the scene. Keys are zero-based at 24 fps.",
    next: "Write these JSON files and both text prompts together. Set the shot's studio to the project JSON path. Use action studio with its number for the poses. Restyle uses motion guidance. Experimental vace uses depth. For tracking, set box to first-frame pixel edges [left,top,right,bottom]. Use target for a layer's mask or exclude.",
  }
}
