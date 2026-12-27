import { createHash } from "node:crypto"
import { createWriteStream } from "node:fs"
import { access, chmod, constants, copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { withLock } from "../../lock.js"
import { pluginHome } from "../homes.js"
import { runTool } from "../libraries.js"
import { extractEntry, fileReader, zipEntries } from "../godot/install.js"

// NurelCode's own FFmpeg for its video tools (workflow_video's placing and review, and
// workflow_video_compose): static release builds of one FFmpeg version, with ffprobe, from Martin
// Riedl's FFmpeg build server, each checked against its pinned SHA-256. They are GPL builds with
// H.264 (x264), Theora, Vorbis, VP9, Opus, and drawtext through FreeType and HarfBuzz; they need only the
// C library. A pinned open font (Inter, SIL Open Font License) comes with them, because a headless
// server has no fonts for drawtext to find. All of it goes into NurelCode's data folder, never a
// project or the system, never with root; agents never install it: the user runs nurelcode plugin
// add ffmpeg (src/plugins/catalog.js).
const SERVER = "https://ffmpeg.martin-riedl.de/download"
export const FFMPEG = {
  version: "9.0.2",
  label: "FFmpeg 9.0.2",
  builds: {
    "darwin-arm64": { folder: "macos/arm64/1789931890_9.0.2",
      ffmpeg: { bytes: 28395699, sha256: "c8ed4c4e6978a03c485edbfe4e0a5dc2380f8a30bba5150531b31b094492d924" },
      ffprobe: { bytes: 28317701, sha256: "fcbe839537485eaee7a7a8bc5cbc0f90d53617e80943e8a5b2e31cb851197ea6" } },
    "linux-x64": { folder: "linux/amd64/1789931100_9.0.2",
      ffmpeg: { bytes: 33326445, sha256: "fa8ecf4abbd290d98f7d188b8649cc6b391ae209a98452be955a15aab1909d7f" },
      ffprobe: { bytes: 33223234, sha256: "3f428c49070be3d24ec338602b76d412e401ffcb8a5641ef0e729181a232fc32" } },
    "linux-arm64": { folder: "linux/arm64/1789931697_9.0.2",
      ffmpeg: { bytes: 28753826, sha256: "93a76ae90db5474eecdf951a729857c64f3de23567228d6a7d5e6e8e3cd1021b" },
      ffprobe: { bytes: 28655683, sha256: "bcbe80fb741c180083327afaf5434812e006b33cacde2016b9aeaf6936128330" } },
  },
  font: { label: "Inter 4.1", url: "https://github.com/rsms/inter/releases/download/v4.1/Inter-4.1.zip", bytes: 33707794,
    sha256: "9883fdd4a49d4fb66bd8177ba6625ef9a64aa45899767dde3d36aa425756b11e",
    files: { regular: "extras/ttf/Inter-Regular.ttf", bold: "extras/ttf/Inter-Bold.ttf", license: "LICENSE.txt" } },
}

const RECORD = "install.json"
export const OWN_FFMPEG = "Do not install FFmpeg, codecs or fonts yourself (no apt, brew, pip, npm ffmpeg packages or downloaded binaries): NurelCode provides FFmpeg."

// <data home>/nurelcode/ffmpeg, beside NurelCode's Blender and browsers.
export function ffmpegHome(env = process.env) {
  return pluginHome("ffmpeg", env)
}

// The pinned build for this machine: where its archives come from and where it lands.
export function ffmpegTarget({ env = process.env, pin = FFMPEG, platform = process.platform, arch = process.arch } = {}) {
  const build = pin.builds[`${platform}-${arch}`]
  if (!build) throw new Error(`NurelCode has no FFmpeg build for ${platform}-${arch} (it installs the macOS arm64, Linux x64 and Linux arm64 builds); set NURELCODE_FFMPEG to an ffmpeg executable instead`)
  const folder = path.join(ffmpegHome(env), pin.version)
  return { version: pin.version, label: pin.label, folder, build, platform: `${platform}-${arch}`,
    archives: ["ffmpeg", "ffprobe"].map((name) => ({ name, url: `${SERVER}/${build.folder}/${name}.zip`, file: `${name}.zip`, ...build[name] })),
    ffmpeg: path.join(folder, "bin", "ffmpeg"), ffprobe: path.join(folder, "bin", "ffprobe"),
    fonts: { regular: path.join(folder, "fonts", "Inter-Regular.ttf"), bold: path.join(folder, "fonts", "Inter-Bold.ttf") } }
}

// The installed FFmpeg of the pinned version as its record describes it, or undefined while it is not
// installed (or only partly: the record is written last).
export async function readFFmpeg(options = {}) {
  const target = ffmpegTarget(options)
  const record = await readFile(path.join(target.folder, RECORD), "utf8").then(JSON.parse, () => undefined)
  if (record?.version !== target.version || record.platform !== target.platform) return
  const usable = await Promise.all([target.ffmpeg, target.ffprobe].map((file) => access(file, constants.X_OK).then(() => true, () => false)))
  return usable.every(Boolean) ? { ...record, folder: target.folder, ffmpeg: target.ffmpeg, ffprobe: target.ffprobe, fonts: target.fonts } : undefined
}

/**
 * The FFmpeg NurelCode's video tools run: NURELCODE_FFMPEG (an ffmpeg executable, with the ffprobe
 * beside it, or NURELCODE_FFPROBE), else NurelCode's own. Never one merely on PATH: what it can do
 * (encoders, drawtext, fonts) would differ from machine to machine. Undefined when there is none.
 * { label, ffmpeg, ffprobe, fonts: { regular, bold } | undefined }
 */
export async function findFFmpeg({ env = process.env, pin = FFMPEG, platform = process.platform, arch = process.arch } = {}) {
  if (env.NURELCODE_FFMPEG) {
    const ffprobe = env.NURELCODE_FFPROBE ?? path.join(path.dirname(env.NURELCODE_FFMPEG), "ffprobe")
    const usable = await Promise.all([env.NURELCODE_FFMPEG, ffprobe].map((file) => access(file, constants.X_OK).then(() => true, () => false)))
    if (!usable[0]) throw new Error(`NURELCODE_FFMPEG names ${env.NURELCODE_FFMPEG}, which is not an executable; the user can correct or unset it`)
    if (!usable[1]) throw new Error(`NURELCODE_FFMPEG has no ffprobe beside it at ${ffprobe}; set NURELCODE_FFPROBE to one`)
    const own = pin.builds[`${platform}-${arch}`] ? await readFFmpeg({ env, pin, platform, arch }) : undefined
    return { label: `FFmpeg at ${env.NURELCODE_FFMPEG} (NURELCODE_FFMPEG)`, ffmpeg: env.NURELCODE_FFMPEG, ffprobe, fonts: own?.fonts }
  }
  const record = pin.builds[`${platform}-${arch}`] ? await readFFmpeg({ env, pin, platform, arch }) : undefined
  if (record) return { label: `NurelCode's ${record.label ?? `FFmpeg ${record.version}`}`, ffmpeg: record.ffmpeg, ffprobe: record.ffprobe, fonts: record.fonts }
}

// Install the pinned FFmpeg once: download and check its two archives and the font, unpack them,
// prove it encodes and draws text, then record it. A second install while one runs waits for it;
// an install of the version already recorded does nothing.
export async function installFFmpeg({ env = process.env, pin = FFMPEG, progress = () => {}, signal, platform = process.platform, arch = process.arch, run = runTool, fetcher = fetch } = {}) {
  const target = ffmpegTarget({ env, pin, platform, arch })
  await mkdir(target.folder, { recursive: true, mode: 0o700 })
  return withLock(path.join(path.dirname(target.folder), "install"), async () => {
    const existing = await readFFmpeg({ env, pin, platform, arch })
    if (existing) return { record: existing, already: true }
    const work = await mkdtemp(path.join(target.folder, "download-"))
    try {
      await rm(path.join(target.folder, "bin"), { recursive: true, force: true })
      await mkdir(path.join(target.folder, "bin"), { recursive: true })
      const sources = []
      for (const archive of target.archives) {
        const file = path.join(work, archive.file)
        sources.push(await download({ label: `${pin.label} ${archive.name}`, ...archive }, file, { progress, signal, fetcher }))
        await unpackOne(file, archive.name, path.join(target.folder, "bin", archive.name), { signal })
        await chmod(path.join(target.folder, "bin", archive.name), 0o755)
      }
      const fontArchive = path.join(work, "font.zip")
      sources.push(await download({ label: pin.font.label, url: pin.font.url, file: "font.zip", bytes: pin.font.bytes, sha256: pin.font.sha256 }, fontArchive, { progress, signal, fetcher }))
      await rm(path.join(target.folder, "fonts"), { recursive: true, force: true })
      await mkdir(path.join(target.folder, "fonts"))
      for (const [name, inner] of Object.entries(pin.font.files))
        await unpackOne(fontArchive, inner, path.join(target.folder, "fonts", name === "license" ? "Inter-LICENSE.txt" : path.basename(inner)), { signal })
      const record = { version: target.version, label: target.label, platform: target.platform, sources, installedAt: new Date().toISOString() }
      const checked = await checkFFmpeg({ ffmpeg: target.ffmpeg, ffprobe: target.ffprobe, fonts: target.fonts }, { progress, signal, run })
      if (!checked.version.startsWith(target.version)) throw new Error(`FFmpeg reported version ${checked.version} instead of ${target.version}; nothing was recorded`)
      await writeFile(path.join(target.folder, `${RECORD}.${process.pid}`), `${JSON.stringify({ ...record, checked }, null, 2)}\n`, { mode: 0o600 })
      await rename(path.join(target.folder, `${RECORD}.${process.pid}`), path.join(target.folder, RECORD))
      // Builds of earlier pins are replaced by this one.
      const others = (await readdir(path.dirname(target.folder))).filter((name) => /^\d+\.\d+(\.\d+)?$/.test(name) && name !== target.version)
      await Promise.all(others.map((name) => rm(path.join(path.dirname(target.folder), name), { recursive: true, force: true })))
      return { record: { ...record, checked, folder: target.folder, ffmpeg: target.ffmpeg, ffprobe: target.ffprobe, fonts: target.fonts }, already: false }
    } finally {
      await rm(work, { recursive: true, force: true })
    }
  }, { timeoutMs: 20 * 60000, operation: "ffmpeg install" })
}

// Remove every FFmpeg NurelCode installed.
export async function removeFFmpeg({ env = process.env } = {}) {
  const home = ffmpegHome(env)
  const present = await access(home).then(() => true, () => false)
  await rm(home, { recursive: true, force: true })
  return present ? home : undefined
}

// What nurelcode plugin status ffmpeg says about NurelCode's installed FFmpeg.
export function ffmpegDetail(record) {
  return [`NurelCode's ${record.label} (${record.platform}), installed ${record.installedAt}`, `Runs: ${record.ffmpeg} and ${record.ffprobe}`,
    `Font for text: ${record.fonts?.regular ?? "none"}`, `Checked: FFmpeg ${record.checked?.version ?? record.version} encoded H.264 and Theora and drew text at ${record.checked?.at ?? record.installedAt}`].join("\n")
}

// The FFmpeg the video tools would use now encodes and draws text: nurelcode plugin status ffmpeg's
// health check. Resolves { ok, detail }.
export async function ffmpegHealth({ env = process.env, run = runTool } = {}) {
  const found = await findFFmpeg({ env }).catch((error) => ({ error }))
  if (!found || found.error) return { ok: false, detail: found?.error?.message ?? "No FFmpeg to check: NurelCode's is not installed (nurelcode plugin add ffmpeg)." }
  return checkFFmpeg(found, { run }).then((checked) => ({ ok: true, detail: `${found.label}: FFmpeg ${checked.version} encoded H.264 and Theora and drew text.` }),
    (error) => ({ ok: false, detail: `${found.label} could not encode a test clip: ${error.message}` }))
}

// One entry of a downloaded zip (by its name inside) written to file, checked against the archive's
// own size and CRC-32. Nothing else in the archive is unpacked.
async function unpackOne(archive, inner, file, { signal }) {
  const reader = fileReader(archive, (await stat(archive)).size)
  const entry = (await zipEntries(reader, { entries: 4096, metadataBytes: 4 * 1024 * 1024 })).find((item) => item.name === inner)
  if (!entry) throw new Error(`${path.basename(archive)} does not hold ${inner}; nothing was installed`)
  const staging = await mkdtemp(path.join(path.dirname(file), ".unpack-"))
  try {
    await extractEntry(reader, { ...entry, name: path.basename(inner) }, staging, { signal })
    await rename(path.join(staging, path.basename(inner)), file)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

async function download(target, file, { progress, signal, fetcher }) {
  progress(`Downloading ${target.label} (${Math.round(target.bytes / 1024 / 1024)} MB) from ${new URL(target.url).host}`)
  const response = await fetcher(target.url, { signal }).catch((error) => ({ failed: error }))
  if (response.failed || !response.ok || !response.body) {
    signal?.throwIfAborted()
    await response.body?.cancel().catch(() => undefined)
    throw new Error(`Could not download ${target.label} from ${new URL(target.url).host} (${response.failed?.message ?? `HTTP ${response.status}`}); nothing was installed`)
  }
  const hash = createHash("sha256")
  const state = { received: 0, shown: -1 }
  await pipeline(Readable.fromWeb(response.body), async function* (source) {
    for await (const chunk of source) {
      hash.update(chunk)
      state.received += chunk.length
      const percent = Math.floor(state.received / target.bytes * 100)
      if (percent !== state.shown && percent % 25 === 0) { state.shown = percent; progress(`Downloading ${target.label}: ${Math.min(100, percent)}%`) }
      yield chunk
    }
  }, createWriteStream(file, { mode: 0o600 }), { signal })
  const digest = hash.digest("hex")
  if (digest !== target.sha256) {
    await rm(file, { force: true })
    throw new Error(`${target.label} from ${new URL(target.url).host} does not match its pinned checksum (SHA-256 ${digest}, expected ${target.sha256}); nothing was installed`)
  }
  return target.url
}

// Prove FFmpeg works the way the video tools use it: a second of test video with a tone, text drawn
// with the font, encoded as H.264 with AAC and as Theora with Vorbis, then read back by ffprobe.
// Resolves the version it reports.
async function checkFFmpeg(found, { progress = () => {}, signal, run }) {
  progress("Checking that FFmpeg encodes video and draws text")
  const { stdout } = await run(found.ffmpeg, ["-hide_banner", "-version"], { timeoutMs: 30000, signal })
  const version = /ffmpeg version (\S+)/.exec(stdout)?.[1]
  if (!version) throw new Error("FFmpeg ran but did not report its version")
  const scratch = await mkdtemp(path.join((await import("node:os")).tmpdir(), "nurel-ffmpeg-check-"))
  try {
    // The font goes into the scratch folder, named there: a filter cannot quote a path with an apostrophe.
    if (found.fonts?.regular) await copyFile(found.fonts.regular, path.join(scratch, "font.ttf"))
    const font = found.fonts?.regular ? "fontfile=font.ttf:" : ""
    const input = ["-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24:duration=1", "-f", "lavfi", "-i", "sine=frequency=220:duration=1"]
    const text = `drawtext=${font}text='NurelCode':fontcolor=white:fontsize=32:x=(w-tw)/2:y=(h-th)/2`
    await run(found.ffmpeg, ["-hide_banner", "-loglevel", "error", ...input, "-vf", text, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", "-y", path.join(scratch, "check.mp4")], { timeoutMs: 120000, signal, cwd: scratch })
    await run(found.ffmpeg, ["-hide_banner", "-loglevel", "error", ...input, "-c:v", "libtheora", "-q:v", "6", "-c:a", "libvorbis", "-shortest", "-y", path.join(scratch, "check.ogv")], { timeoutMs: 120000, signal })
    const probed = JSON.parse((await run(found.ffprobe, ["-v", "error", "-show_entries", "stream=codec_name", "-of", "json", path.join(scratch, "check.mp4")], { timeoutMs: 30000, signal })).stdout)
    const codecs = (probed.streams ?? []).map((stream) => stream.codec_name)
    if (!codecs.includes("h264") || !codecs.includes("aac")) throw new Error(`the test clip came out as ${codecs.join(", ") || "nothing"}, not H.264 with AAC`)
    return { version, at: new Date().toISOString() }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
