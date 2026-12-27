import { createHash } from "node:crypto"
import { createWriteStream } from "node:fs"
import { access, constants, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { withLock } from "../../lock.js"
import { BLENDER_APP, pluginHome } from "../homes.js"
import { runTool } from "../libraries.js"

// NurelCode's own Blender for workflow_blender: an official portable build of one LTS release,
// checked against the SHA-256 Blender publishes for it, installed into NurelCode's data folder,
// never into a project or the system, and never with root. Linux takes the x64 tarball; the
// shared libraries a minimal system lacks for it come from the distribution's own packages,
// unpacked beside it without root (../libraries.js). macOS takes the arm64 disk image, mounted
// read-only by the user's own hdiutil and copied out. Agents never install it: the user runs
// nurelcode plugin add blender (src/plugins/catalog.js).
export const BLENDER = {
  version: "5.2.2",
  label: "Blender 5.2.2 LTS",
  series: "Blender5.2",
  // download.blender.org first. It sometimes answers scripted downloads with a browser check, so
  // Blender's mirrors of the same release folder follow; the pinned checksum decides either way.
  sources: ["https://download.blender.org/release", "https://mirrors.ocf.berkeley.edu/blender/release",
    "https://ftp.halifax.rwth-aachen.de/blender/release", "https://mirrors.dotsrc.org/blender/release"],
  archives: {
    "linux-x64": { file: "blender-5.2.2-linux-x64.tar.xz", root: "blender-5.2.2-linux-x64", executable: "blender",
      sha256: "84098912789dc450e95697c4184fb8a90acbe5111c2ba4aede3fecb57806a168" },
    "darwin-arm64": { file: "blender-5.2.2-macos-arm64.dmg", root: "Blender.app", executable: "Contents/MacOS/Blender",
      sha256: "dc4125399b8bfefe283cc1624d6cfc7809d1cac20ace51072127eb371f31f210" },
  },
}

const RECORD = "install.json"
export const APPLICATION = path.join(BLENDER_APP, "Contents", "MacOS", "Blender")
// Agents once improvised a browser's libraries themselves; Blender is the user's to install.
export const OWN_BLENDER = "Do not install Blender, system packages or shared libraries for it yourself (no apt, snap, pip, apt-get download, dpkg-deb or LD_LIBRARY_PATH): NurelCode provides Blender."

// <data home>/nurelcode/blender, beside NurelCode's browsers.
export function blenderHome(env = process.env) {
  return pluginHome("blender", env)
}

// The pinned build for this machine: where it downloads from and where it lands.
export function blenderTarget({ env = process.env, pin = BLENDER, platform = process.platform, arch = process.arch } = {}) {
  const archive = pin.archives[`${platform}-${arch}`]
  if (!archive) throw new Error(`NurelCode has no Blender build for ${platform}-${arch} (it installs the Linux x64 and macOS arm64 builds); set NURELCODE_BLENDER to a Blender executable instead`)
  const folder = path.join(blenderHome(env), pin.version)
  return { version: pin.version, label: pin.label, file: archive.file, sha256: archive.sha256, urls: pin.sources.map((source) => `${source}/${pin.series}/${archive.file}`),
    folder, root: path.join(folder, archive.root), executable: path.join(folder, archive.root, archive.executable) }
}

// The installed Blender of the pinned version as its record describes it, or undefined while it is
// not installed (or only partly: the record is written last).
export async function readBlender(options = {}) {
  const target = blenderTarget(options)
  const record = await readFile(path.join(target.folder, RECORD), "utf8").then(JSON.parse, () => undefined)
  if (record?.version !== target.version || record.sha256 !== target.sha256) return
  return access(target.executable, constants.X_OK).then(() => ({ ...record, folder: target.folder, executable: target.executable }), () => undefined)
}

// The Blender workflow_blender runs: NURELCODE_BLENDER, NurelCode's own, then on macOS the one in
// /Applications. Undefined when there is none. { label, executable, env }
export async function findBlender({ env = process.env, pin = BLENDER, platform = process.platform, arch = process.arch, application = APPLICATION } = {}) {
  if (env.NURELCODE_BLENDER) {
    const usable = await access(env.NURELCODE_BLENDER, constants.X_OK).then(() => true, () => false)
    if (!usable) throw new Error(`NURELCODE_BLENDER names ${env.NURELCODE_BLENDER}, which is not an executable; the user can correct or unset it`)
    return { label: `Blender at ${env.NURELCODE_BLENDER} (NURELCODE_BLENDER)`, executable: env.NURELCODE_BLENDER, env: {} }
  }
  const record = pin.archives[`${platform}-${arch}`] ? await readBlender({ env, pin, platform, arch }) : undefined
  if (record) return blenderLaunch(record)
  if (platform === "darwin" && await access(application, constants.X_OK).then(() => true, () => false))
    return { label: `Blender at ${path.dirname(path.dirname(path.dirname(application)))}`, executable: application, env: {} }
}

// How NurelCode starts its own Blender: the libraries unpacked for it belong to it alone.
export function blenderLaunch(record) {
  const own = path.join(record.folder, "libs")
  const libraries = (record.libraries?.path ?? []).map((folder) => path.join(own, folder))
  return { label: `NurelCode's ${record.label ?? `Blender ${record.version}`}`, executable: record.executable,
    env: libraries.length ? { LD_LIBRARY_PATH: [...libraries, process.env.LD_LIBRARY_PATH].filter(Boolean).join(":") } : {} }
}

// Install the pinned Blender once: download and check, unpack, give it the libraries it lacks,
// prove it renders, then record it. A second install while one runs waits for it; an install of
// the version already recorded does nothing.
export async function installBlender({ env = process.env, pin = BLENDER, progress = () => {}, signal, platform = process.platform, arch = process.arch, run = runTool } = {}) {
  const target = blenderTarget({ env, pin, platform, arch })
  await mkdir(target.folder, { recursive: true, mode: 0o700 })
  return withLock(path.join(path.dirname(target.folder), "install"), async () => {
    const existing = await readBlender({ env, pin, platform, arch })
    if (existing) return { record: existing, already: true }
    const source = await unpackBlender(target, { platform, progress, signal, run })
    const libraries = platform === "linux" ? await linuxLibraries(target, { env, progress, signal, run }) : undefined
    const record = { version: target.version, label: target.label, platform: `${platform}-${arch}`, sha256: target.sha256, source, installedAt: new Date().toISOString(),
      ...(libraries ? { libraries } : {}) }
    const checked = await checkBlender(blenderLaunch({ ...record, folder: target.folder, executable: target.executable }), { progress, signal, run })
    if (!checked.version.startsWith(target.version)) throw new Error(`Blender reported version ${checked.version} instead of ${target.version}; nothing was recorded`)
    await writeFile(path.join(target.folder, `${RECORD}.${process.pid}`), `${JSON.stringify({ ...record, checked }, null, 2)}\n`, { mode: 0o600 })
    await rename(path.join(target.folder, `${RECORD}.${process.pid}`), path.join(target.folder, RECORD))
    // Builds of earlier pins are replaced by this one.
    const others = (await readdir(path.dirname(target.folder))).filter((name) => /^\d+\.\d+\.\d+$/.test(name) && name !== target.version)
    await Promise.all(others.map((name) => rm(path.join(path.dirname(target.folder), name), { recursive: true, force: true })))
    return { record: { ...record, checked, folder: target.folder, executable: target.executable }, already: false }
  }, { timeoutMs: 30 * 60000, operation: "blender install" })
}

// Remove every Blender NurelCode installed.
export async function removeBlender({ env = process.env } = {}) {
  const home = blenderHome(env)
  const present = await access(home).then(() => true, () => false)
  await rm(home, { recursive: true, force: true })
  return present ? home : undefined
}

// What nurelcode plugin status blender says about NurelCode's installed Blender.
export function blenderDetail(record) {
  const libraries = record.libraries?.packages?.length ? `\nLibraries: ${record.libraries.packages.length} ${record.libraries.manager} packages unpacked in ${path.join(record.folder, "libs")} (${record.libraries.packages.map((item) => item.name).join(", ")})` : ""
  return [`NurelCode's ${record.label} (${record.platform}), installed ${record.installedAt}`, `Runs: ${record.executable}`,
    `Checked: Blender ${record.checked?.version ?? record.version} rendered a test frame at ${record.checked?.at ?? record.installedAt}${libraries}`].join("\n")
}

// Download the pinned archive (each source in turn) and unpack it in place of any earlier,
// unrecorded attempt. Resolves the URL it came from.
async function unpackBlender(target, { platform, progress, signal, run }) {
  const work = await mkdtemp(path.join(target.folder, "download-"))
  try {
    const archive = path.join(work, target.file)
    const source = await download(target, archive, { progress, signal })
    progress(`Unpacking ${target.label}`)
    const staging = path.join(work, "staging")
    await mkdir(staging)
    if (platform === "darwin") await copyFromImage(archive, staging, path.basename(target.root), { run, signal })
    // GNU and BSD tar both read .tar.xz (GNU tar through xz); members outside staging are refused.
    else await run("tar", ["-xJf", archive, "-C", staging], { timeoutMs: 15 * 60000, signal }).catch((error) => {
      throw new Error(`Unpacking ${target.file} failed (${error.message}); it needs tar with xz support`)
    })
    await access(path.join(staging, path.relative(target.folder, target.executable)), constants.X_OK).catch(() => {
      throw new Error(`${target.file} does not hold ${path.relative(target.folder, target.executable)}; nothing was installed`)
    })
    await rm(target.root, { recursive: true, force: true })
    await rename(path.join(staging, path.basename(target.root)), target.root)
    return source
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

// A download that sends no bytes for STALL_MS stops, as does one past MOST_BYTES (the pins carry no
// size; every Blender archive is well under it), before its checksum is ever taken.
const STALL_MS = 60000
const MOST_BYTES = 1024 ** 3

async function download(target, file, { progress, signal }) {
  const failures = []
  for (const url of target.urls) {
    progress(`Downloading ${target.label} from ${new URL(url).host}`)
    const stalled = new AbortController()
    const idle = setTimeout(() => stalled.abort(new Error(`${new URL(url).host} sent nothing for ${STALL_MS / 1000} s`)), STALL_MS)
    const bound = signal ? AbortSignal.any([signal, stalled.signal]) : stalled.signal
    const response = await fetch(url, { signal: bound }).catch((error) => ({ failed: error }))
    if (response.failed || !response.ok || !response.body) {
      clearTimeout(idle)
      signal?.throwIfAborted()
      failures.push(`${new URL(url).host}: ${stalled.signal.aborted ? stalled.signal.reason.message : response.failed?.message ?? `HTTP ${response.status}`}`)
      await response.body?.cancel().catch(() => undefined)
      continue
    }
    const total = Number(response.headers.get("content-length")) || 0
    const hash = createHash("sha256")
    const state = { received: 0, shown: -1 }
    await pipeline(Readable.fromWeb(response.body), async function* (source) {
      for await (const chunk of source) {
        idle.refresh()
        hash.update(chunk)
        state.received += chunk.length
        if (state.received > MOST_BYTES) throw new Error(`${new URL(url).host} sent more than ${MOST_BYTES / 1024 ** 2} MB for ${target.label}; nothing was installed`)
        const percent = total ? Math.floor(state.received / total * 100) : -1
        if (percent !== state.shown && percent % 10 === 0) { state.shown = percent; progress(`Downloading ${target.label}: ${percent}%`) }
        yield chunk
      }
    }, createWriteStream(file, { mode: 0o600 }), { signal: bound }).catch((error) => { throw stalled.signal.aborted ? stalled.signal.reason : error }).finally(() => clearTimeout(idle))
    const digest = hash.digest("hex")
    if (digest === target.sha256) return url
    failures.push(`${new URL(url).host}: the file does not match its pinned checksum (SHA-256 ${digest}, expected ${target.sha256})`)
    await rm(file, { force: true })
  }
  throw new Error(`Could not download ${target.file}; nothing was installed. ${failures.join("; ")}`)
}

// The disk image is mounted read-only and hidden, by the user's own hdiutil (no root), its app
// copied out with ditto, which keeps Apple's signature intact, and the image detached again.
async function copyFromImage(image, staging, app, { run, signal }) {
  const mount = await mkdtemp(path.join(tmpdir(), "nurel-blender-image-"))
  try {
    await run("hdiutil", ["attach", image, "-nobrowse", "-readonly", "-noautoopen", "-mountpoint", mount], { timeoutMs: 5 * 60000, signal })
    try {
      await run("ditto", [path.join(mount, app), path.join(staging, app)], { timeoutMs: 15 * 60000, signal })
    } finally {
      await run("hdiutil", ["detach", mount], { timeoutMs: 60000 }).catch(() => run("hdiutil", ["detach", "-force", mount], { timeoutMs: 60000 })).catch(() => undefined)
    }
  } finally {
    await rm(mount, { recursive: true, force: true }).catch(() => undefined)
  }
}

// The shared libraries Blender's tarball links that this system lacks (X11 client libraries and
// libGL on a minimal server), fetched without root; none when the system has them all.
async function linuxLibraries(target, { env, progress, signal, run }) {
  const { missingLibraries, resolveLibraries } = await import("../libraries.js")
  if (!(await missingLibraries(target.executable, { env, run })).length) return
  progress("Fetching the system libraries Blender needs without root")
  return resolveLibraries({ executable: target.executable, folder: path.join(target.folder, "libs"), env, progress, signal, run, label: "NurelCode's Blender", fonts: false })
}

// The Blender workflow_blender would use now renders a test frame: nurelcode plugin status blender's
// health check. Resolves { ok, detail }.
export async function blenderHealth({ env = process.env, run = runTool } = {}) {
  const launch = await findBlender({ env }).catch((error) => ({ error }))
  if (!launch || launch.error) return { ok: false, detail: launch?.error?.message ?? "No Blender to check: none is installed or found on this machine." }
  return checkBlender(launch, { run }).then((checked) => ({ ok: true, detail: `${launch.label}: Blender ${checked.version} rendered a test frame headless.` }),
    (error) => ({ ok: false, detail: `${launch.label} could not render a test frame: ${error.message}` }))
}

// Prove Blender works the way workflow_blender uses it: headless, with factory settings, rendering a
// small frame of its default scene on the CPU. Resolves the version it reports.
async function checkBlender(launch, { progress = () => {}, signal, run }) {
  progress("Checking that Blender renders headless")
  const scratch = await mkdtemp(path.join(tmpdir(), "nurel-blender-check-"))
  try {
    const frame = path.join(scratch, "check.png")
    const script = ["import bpy", "scene = bpy.context.scene", "scene.render.engine = 'CYCLES'", "scene.cycles.device = 'CPU'", "scene.cycles.samples = 1",
      "scene.render.resolution_x, scene.render.resolution_y = 64, 48", `scene.render.filepath = ${JSON.stringify(frame)}`,
      "bpy.ops.render.render(write_still=True)", "print('NURELCODE_BLENDER', bpy.app.version_string)"].join("\n")
    const result = await run(launch.executable, ["-b", "--factory-startup", "--python-exit-code", "1", "--python-expr", script],
      { env: { ...launch.env, BLENDER_USER_RESOURCES: scratch }, timeoutMs: 180000, signal })
    const found = /NURELCODE_BLENDER (\S+)/.exec(result.stdout)?.[1]
    if (!found) throw new Error("Blender ran but did not report its version")
    await access(frame).catch(() => { throw new Error("Blender ran but wrote no test frame") })
    return { version: found, at: new Date().toISOString() }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
