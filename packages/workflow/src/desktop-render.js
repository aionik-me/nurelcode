import { execFile } from "node:child_process"
import { mkdir, mkdtemp, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { nurelFolders } from "./folders.js"
import { translatePath } from "./wsl-desktop.js"

const run = promisify(execFile)
const script = fileURLToPath(new URL("./desktop-blender.py", import.meta.url))
const backends = ["CPU", "OPTIX", "CUDA", "HIP", "ONEAPI", "METAL"]

// Only remember a result for the same executable and never launch a path read
// from cache. Users explicitly run the calibration, never setup or agent jobs.
export async function desktopRender(apps, file, workspace, env = process.env) {
  const mode = env.NURELCODE_DESKTOP || "auto"
  const candidates = []
  for (const side of ["linux", "windows"]) {
    const app = apps[side].blender
    if (!app || mode !== "auto" && mode !== side) continue
    const info = await stat(app.executable)
    candidates.push({ side, app, identity: [side, app.executable, info.size, info.mtimeMs].join(":") })
  }
  if (!candidates.length) throw new Error("No Blender found. Check nurelcode desktop show.")
  const cache = path.join(nurelFolders(env).cache, "desktop")
  const report = path.join(cache, "cycles.json")
  await mkdir(cache, { recursive: true, mode: 0o700 })
  if (!file) {
    const results = []
    const lines = []
    const folder = await mkdtemp(path.join(cache, "probe-"))
    try {
      for (const item of candidates) {
        process.stderr.write("Testing " + item.side + " Blender. A first render may compile shaders and take several minutes.\n")
        const output = path.join(folder, item.side + ".png")
        const result = await renderFrame(item.app, undefined, output, "probe").catch(error => ({
          failure: error.killed ? "timed out after five minutes" : error.code === "ENOENT" ? "executable unavailable" : "test render failed",
        }))
        if (!backends.includes(result.backend)) {
          lines.push(item.side + " · " + (result.failure ?? "unrecognized device"))
          continue
        }
        results.push({ identity: item.identity, ...result })
        lines.push(item.side + " · " + result.backend + " · 64×64 PNG in " + result.ms + " ms")
      }
      const pending = path.join(folder, "cycles.json")
      await writeFile(pending, JSON.stringify({ at: Date.now(), results }), { mode: 0o600 })
      await rename(pending, report)
      if (!results.length) throw new Error(lines.join("\n") + "\nCheck Blender, drivers and filesystem access.")
      const chosen = preferredRender(candidates, results)
      return [...lines, "Selected " + chosen.side + " " + chosen.backend + " for desktop Cycles renders for up to 24 hours."].join("\n")
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  }
  const last = await readFile(report, "utf8").then(JSON.parse).catch(() => undefined)
  const recent = Number.isFinite(last?.at) && last.at <= Date.now() && Date.now() - last.at < 86400000
  const chosen = recent && Array.isArray(last.results) && preferredRender(candidates, last.results)
  const item = chosen || candidates[0]
  const root = await realpath(workspace)
  const folder = await mkdtemp(path.join(root, "nurel-render-"))
  const output = path.join(folder, "frame.png")
  process.stderr.write("Rendering the current frame with " + item.side + " Blender…\n")
  const result = await renderFrame(item.app, file, output, item.backend ?? "CPU").catch(() => {
    throw new Error("Blender did not produce a verified PNG. Check the camera, project paths and nurelcode desktop gpu. Output folder: " + folder)
  })
  return item.side + " · " + result.backend + " · " + output
}

export function preferredRender(candidates, results) {
  return candidates.flatMap(item => {
    const match = results.find(result => result?.identity === item.identity && backends.includes(result.backend) &&
      Number.isSafeInteger(result.ms) && result.ms >= 0)
    return match ? [{ ...item, backend: match.backend, ms: match.ms }] : []
  }).sort((a, b) => Number(a.backend === "CPU") - Number(b.backend === "CPU") || a.ms - b.ms)[0]
}

async function renderFrame(app, file, output, request) {
  const convert = name => app.windows ? translatePath(name) : name
  const args = ["--background", "--factory-startup", "--disable-autoexec", ...file ? [await convert(file)] : [],
    "--python-exit-code", "1", "--python", await convert(script), "--", await convert(output), request]
  const { stdout } = await run(app.executable, args, { env: { ...process.env, ...app.env }, cwd: "/",
    timeout: file ? 600000 : 300000, maxBuffer: 4 * 1024 * 1024, killSignal: "SIGKILL" })
  const result = JSON.parse(stdout.match(/^NUREL_RENDER (.+)$/m)?.[1])
  const handle = await open(output, "r")
  try {
    const header = Buffer.alloc(24)
    await handle.read(header)
    if (header.toString("hex", 0, 8) !== "89504e470d0a1a0a" || !header.readUInt32BE(16) || !header.readUInt32BE(20))
      throw new Error("Missing PNG output.")
    return result
  } finally {
    await handle.close()
  }
}
