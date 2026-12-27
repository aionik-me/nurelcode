import { createHash } from "node:crypto"
import { createReadStream, createWriteStream } from "node:fs"
import { access, constants, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Readable, Transform } from "node:stream"
import { pipeline } from "node:stream/promises"
import zlib from "node:zlib"
import { withLock } from "../../lock.js"
import { GODOT_APP, pluginHome } from "../homes.js"
import { runTool } from "../libraries.js"
import { PROJECT_FILE } from "./index.js"

export { PROJECT_FILE } from "./index.js"

// NurelCode's own Godot for workflow_godot: the official editor build of one stable release,
// checked against the SHA-512 Godot publishes for it (SHA512-SUMS.txt of the release), installed
// into NurelCode's data folder, never into a project or the system, and never with root. macOS
// takes the universal zip (arm64 and x64), Linux the x86_64 one. A _sc_ file beside the editor puts
// it in Godot's self-contained mode, so its settings, caches and export templates live in
// editor_data beside it and never in the user's own Godot folders. Only the two no-threads web
// export templates are installed, into editor_data/export_templates/<version>, where that Godot
// looks for them: they are read out of the official 1.28 GB template archive by HTTP range (its
// central directory, then each entry), each checked against its CRC-32 and the SHA-256 pinned
// below, computed once from the archive that matched Godot's SHA-512. Where a range request is
// refused, the whole archive is downloaded and checked against that SHA-512 instead. Agents never
// install it: the user runs nurelcode plugin add godot (src/plugins/catalog.js).
const RELEASE = "https://github.com/godotengine/godot-builds/releases/download/4.7.2-stable"
const MAC = { file: "Godot_v4.7.2-stable_macos.universal.zip", executable: "Godot.app/Contents/MacOS/Godot", bytes: 170622178,
  sha512: "38aa16e5bba2083941fc5b3e54be0089bd4cc35e32415f5b9fd9a8a6a7b9818255d44532ea8ef94b5aef56c4b407c2d634fa4f657e4ebe681ebbf59b7bac69ca" }
export const GODOT = {
  version: "4.7.2",
  // What the editor's --version starts with, and the template folder it reads.
  build: "4.7.2.stable",
  label: "Godot 4.7.2",
  // godot-builds first, the main repository's copy of the same release second; the pinned checksums decide either way.
  sources: [RELEASE, "https://github.com/godotengine/godot/releases/download/4.7.2-stable"],
  archives: {
    "darwin-arm64": MAC,
    "darwin-x64": MAC,
    "linux-x64": { file: "Godot_v4.7.2-stable_linux.x86_64.zip", executable: "Godot_v4.7.2-stable_linux.x86_64", bytes: 77860424,
      sha512: "9aa00f7a605200940bce3027a567b782f49bd8e940dd06ae9e987bd65aee1b1467edd56ed84fcdcbdd44354bf613bdbb4e5d2913e925850368e150c59ed54c65" },
  },
  templates: { file: "Godot_v4.7.2-stable_export_templates.tpz", bytes: 1281349702,
    sha512: "ca4d71c4d7b81dfc15d1a98baa07534aa95b03fdda78a0075b06672e1648d2e5f40980c9adc28d23e1b92e732ee7bf3461997aa804af74ec2fcd7a93ccb84079",
    entries: [
      { name: "templates/web_nothreads_debug.zip", bytes: 10232720, sha256: "08962aefef811b603541d7951ac67ef00413aad2d978855183c28adee98f626a" },
      { name: "templates/web_nothreads_release.zip", bytes: 10245903, sha256: "d3ee2f08cef0cf3cf6678a6355a92a8db48ccdd35cbd2e8bfd5f0e8a0b4032a0" },
    ] },
}

const RECORD = "install.json"
// A download that sends no bytes for this long stops, as does one past its pinned size (which its
// checksum would refuse anyway).
const STALL_MS = 60000
export const APPLICATION = path.join(GODOT_APP, "Contents", "MacOS", "Godot")
// The file that makes a folder a Godot project. In backticks: a quoted "project.…" reads as one of the
// runtime's event names to the engine boundary inventory (test/engine-boundary.test.js).
export const OWN_GODOT = "Do not install Godot or export templates yourself (no brew, apt, snap, flatpak or downloads): NurelCode provides Godot."

// <data home>/nurelcode/godot, beside NurelCode's browsers and Blender.
export function godotHome(env = process.env) {
  return pluginHome("godot", env)
}

// The pinned build for this machine: where it downloads from and where it lands.
export function godotTarget({ env = process.env, pin = GODOT, platform = process.platform, arch = process.arch } = {}) {
  const archive = pin.archives[`${platform}-${arch}`]
  if (!archive) throw new Error(`NurelCode has no Godot build for ${platform}-${arch} (it installs the macOS universal and Linux x86_64 builds); set NURELCODE_GODOT to a Godot 4 editor executable instead`)
  const folder = path.join(godotHome(env), pin.version)
  return { version: pin.version, build: pin.build, label: pin.label, file: archive.file, bytes: archive.bytes, sha512: archive.sha512,
    urls: pin.sources.map((source) => `${source}/${archive.file}`), folder, executable: path.join(folder, archive.executable),
    templates: path.join(folder, "editor_data", "export_templates", pin.build) }
}

// The installed Godot of the pinned version as its record describes it, or undefined while it is
// not installed (or only partly: the record is written last).
export async function readGodot(options = {}) {
  const target = godotTarget(options)
  const record = await readFile(path.join(target.folder, RECORD), "utf8").then(JSON.parse, () => undefined)
  if (record?.version !== target.version || record.sha512 !== target.sha512) return
  return access(target.executable, constants.X_OK).then(() => ({ ...record, folder: target.folder, executable: target.executable, templateFolder: target.templates }), () => undefined)
}

// The Godot workflow_godot runs: NURELCODE_GODOT, NurelCode's own, then on macOS the one in
// /Applications. Undefined when there is none. { label, executable, env, own }: own says it is
// NurelCode's, with the web export templates it reads.
export async function findGodot({ env = process.env, pin = GODOT, platform = process.platform, arch = process.arch, application = APPLICATION } = {}) {
  if (env.NURELCODE_GODOT) {
    const usable = await access(env.NURELCODE_GODOT, constants.X_OK).then(() => true, () => false)
    if (!usable) throw new Error(`NURELCODE_GODOT names ${env.NURELCODE_GODOT}, which is not an executable; the user can correct or unset it`)
    return { label: `Godot at ${env.NURELCODE_GODOT} (NURELCODE_GODOT)`, executable: env.NURELCODE_GODOT, env: {}, own: false }
  }
  const record = pin.archives[`${platform}-${arch}`] ? await readGodot({ env, pin, platform, arch }) : undefined
  if (record) return { label: `NurelCode's ${record.label}`, executable: record.executable, env: {}, own: true }
  if (platform === "darwin" && await access(application, constants.X_OK).then(() => true, () => false))
    return { label: `Godot at ${path.dirname(path.dirname(path.dirname(application)))}`, executable: application, env: {}, own: false }
}

// Install the pinned Godot once: download and check the editor, unpack it in self-contained mode,
// fetch its web export templates, prove it runs headless, then record it. A second install while
// one runs waits for it; an install of the version already recorded does nothing.
export async function installGodot({ env = process.env, pin = GODOT, progress = () => {}, signal, platform = process.platform, arch = process.arch, run = runTool, stallMs = STALL_MS } = {}) {
  const target = godotTarget({ env, pin, platform, arch })
  await mkdir(target.folder, { recursive: true, mode: 0o700 })
  return withLock(path.join(path.dirname(target.folder), "install"), async () => {
    const existing = await readGodot({ env, pin, platform, arch })
    if (existing) return { record: existing, already: true }
    const source = await unpackGodot(target, { progress, signal })
    const templates = await installTemplates(target, pin.templates, pin.sources, { progress, signal, stallMs })
    const record = { version: target.version, label: target.label, platform: `${platform}-${arch}`, sha512: target.sha512, source, templates, installedAt: new Date().toISOString() }
    const checked = await checkGodot({ label: target.label, executable: target.executable, env: {} }, { progress, signal, run })
    if (!checked.version.startsWith(target.build)) throw new Error(`Godot reported version ${checked.version} instead of ${target.build}; nothing was recorded`)
    await writeFile(path.join(target.folder, `${RECORD}.${process.pid}`), `${JSON.stringify({ ...record, checked }, null, 2)}\n`, { mode: 0o600 })
    await rename(path.join(target.folder, `${RECORD}.${process.pid}`), path.join(target.folder, RECORD))
    // Builds of earlier pins are replaced by this one.
    const others = (await readdir(path.dirname(target.folder))).filter((name) => /^\d+\.\d+(?:\.\d+)?$/.test(name) && name !== target.version)
    await Promise.all(others.map((name) => rm(path.join(path.dirname(target.folder), name), { recursive: true, force: true })))
    return { record: { ...record, checked, folder: target.folder, executable: target.executable, templateFolder: target.templates }, already: false }
  }, { timeoutMs: 30 * 60000, operation: "godot install" })
}

// Remove every Godot NurelCode installed, with its editor data and templates.
export async function removeGodot({ env = process.env } = {}) {
  const home = godotHome(env)
  const present = await access(home).then(() => true, () => false)
  await rm(home, { recursive: true, force: true })
  return present ? home : undefined
}

// What nurelcode plugin status godot says about NurelCode's installed Godot.
export function godotDetail(record) {
  const templates = record.templates?.entries?.map((entry) => path.basename(entry.name)).join(", ") ?? "none"
  return [`NurelCode's ${record.label} (${record.platform}), installed ${record.installedAt}`, `Runs: ${record.executable}`,
    `Web export templates: ${templates} (${record.templates?.by === "range" ? "read from the official archive by range" : "from the whole official archive"})`,
    `Checked: Godot ${record.checked?.version ?? record.version} ran a script headless at ${record.checked?.at ?? record.installedAt}`].join("\n")
}

// The Godot workflow_godot would use now runs a script headless: nurelcode plugin status godot's
// health check, with its web templates when it is NurelCode's own. Resolves { ok, detail }.
export async function godotHealth({ env = process.env, run = runTool } = {}) {
  const launch = await findGodot({ env }).catch((error) => ({ error }))
  if (!launch || launch.error) return { ok: false, detail: launch?.error?.message ?? "No Godot to check: none is installed or found on this machine." }
  const record = launch.own ? await readGodot({ env }) : undefined
  const missing = record ? await missingTemplates(record) : []
  return checkGodot(launch, { run }).then((checked) => missing.length ? { ok: false, detail: `${launch.label} runs, but its web export templates are missing (${missing.join(", ")}); nurelcode plugin remove godot, then add, fetches them again.` }
    : { ok: true, detail: `${launch.label}: Godot ${checked.version} ran a script headless.${launch.own ? " Its web export templates are in place." : ""}` },
  (error) => ({ ok: false, detail: `${launch.label} could not run a script headless: ${error.message}` }))
}

export async function missingTemplates(record) {
  return (await Promise.all(GODOT.templates.entries.map((entry) => access(path.join(record.templateFolder, path.basename(entry.name))).then(() => [], () => [path.basename(entry.name)])))).flat()
}

// Download the pinned editor (each source in turn) and unpack it in place of any earlier,
// unrecorded attempt, with the _sc_ file that keeps its data beside it. Resolves the URL it came from.
async function unpackGodot(target, { progress, signal }) {
  const work = await mkdtemp(path.join(target.folder, "download-"))
  try {
    const archive = path.join(work, target.file)
    const source = await download({ label: target.label, file: target.file, bytes: target.bytes, sha512: target.sha512, urls: target.urls }, archive, { progress, signal })
    progress(`Unpacking ${target.label}`)
    const staging = path.join(work, "staging")
    await mkdir(staging)
    const reader = fileReader(archive, (await stat(archive)).size)
    for (const entry of await zipEntries(reader)) await extractEntry(reader, entry, staging, { signal })
    const inner = path.relative(target.folder, target.executable)
    await access(path.join(staging, inner), constants.X_OK).catch(() => { throw new Error(`${target.file} does not hold ${inner}; nothing was installed`) })
    const top = inner.split("/")[0]
    await rm(path.join(target.folder, top), { recursive: true, force: true })
    await rename(path.join(staging, top), path.join(target.folder, top))
    await writeFile(path.join(target.folder, "_sc_"), "")
    return source
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

// The web export templates, out of the official template archive into the folder the installed
// Godot reads them from: by range from the first source that answers one, else from the whole
// archive. A template that does not match its pin stops the install either way. Resolves
// { by, source, entries } for the record.
async function installTemplates(target, templates, sources, { progress, signal, stallMs }) {
  await mkdir(target.templates, { recursive: true })
  const total = megabytes(templates.entries.reduce((sum, entry) => sum + entry.bytes, 0))
  const failures = []
  for (const url of sources.map((source) => `${source}/${templates.file}`)) {
    progress(`Fetching the web export templates (${templates.entries.length} files, ${total}) from ${new URL(url).host} by range`)
    const reader = await rangeReader(url, signal, stallMs).catch((error) => ({ error }))
    if (reader.error) {
      signal?.throwIfAborted()
      failures.push(`${new URL(url).host}: ${reader.error.message}`)
      continue
    }
    await extractTemplates(reader, templates, target.templates, { progress, signal })
    return { by: "range", source: url, entries: templates.entries }
  }
  progress(`Range requests failed (${failures.join("; ")}); downloading the whole export template archive instead (${megabytes(templates.bytes)})`)
  const work = await mkdtemp(path.join(target.folder, "templates-"))
  try {
    const archive = path.join(work, templates.file)
    const source = await download({ label: "the export template archive", file: templates.file, bytes: templates.bytes, sha512: templates.sha512, urls: sources.map((item) => `${item}/${templates.file}`) }, archive, { progress, signal, stallMs })
    await extractTemplates(fileReader(archive, (await stat(archive)).size), templates, target.templates, { progress, signal })
    return { by: "archive", source, entries: templates.entries }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

// Each pinned template entry of the archive reader reads, inflated and checked against its CRC-32
// and pinned SHA-256 before it is renamed into folder under its own name.
async function extractTemplates(reader, templates, folder, { progress, signal }) {
  const entries = await zipEntries(reader)
  for (const pinned of templates.entries) {
    const entry = entries.find((item) => item.name === pinned.name)
    if (!entry) throw new Error(`the archive has no ${pinned.name}`)
    if (entry.size !== pinned.bytes) throw new Error(`${pinned.name} is ${entry.size} bytes in the archive, not the pinned ${pinned.bytes}`)
    progress(`Fetching ${path.basename(pinned.name)} (${megabytes(entry.compressed)})`)
    const file = path.join(folder, path.basename(pinned.name))
    const digest = await extractEntry(reader, { ...entry, name: `.${path.basename(pinned.name)}.part` }, folder, { signal })
    if (digest !== pinned.sha256) {
      await rm(path.join(folder, `.${path.basename(pinned.name)}.part`), { force: true })
      throw new Error(`${pinned.name} does not match its pinned checksum (SHA-256 ${digest}, expected ${pinned.sha256})`)
    }
    await rename(path.join(folder, `.${path.basename(pinned.name)}.part`), file)
  }
}

/**
 * A zip archive's entries from its central directory, read through reader ({ size, read(start,
 * end) }: a local file or an HTTP range source): { name, method, crc, compressed, size, offset,
 * mode, directory }. A ZIP64 archive is refused; Godot's archives are under 4 GB. limits ({ entries,
 * metadataBytes }, none when absent) are held before the directory is read or any entry allocated:
 * the count and directory length its end record declares are refused past them, as an error whose
 * limit names the one ("entries" or "metadata-bytes"), and no more entries than declared are read.
 */
export async function zipEntries(reader, limits = {}) {
  const tail = await reader.read(Math.max(0, reader.size - 65557), reader.size)
  const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (end < 0) throw new Error("the file is not a zip archive (no end of central directory)")
  const count = tail.readUInt16LE(end + 10)
  const length = tail.readUInt32LE(end + 12)
  const start = tail.readUInt32LE(end + 16)
  if (count === 0xffff || start === 0xffffffff || length === 0xffffffff) throw new Error("ZIP64 archives are not read")
  if (count > (limits.entries ?? Infinity)) throw Object.assign(new Error(`the archive declares ${count} entries, over ${limits.entries}`), { limit: "entries" })
  if (length > (limits.metadataBytes ?? Infinity)) throw Object.assign(new Error(`the archive's central directory is ${megabytes(length)}, over ${megabytes(limits.metadataBytes)}`), { limit: "metadata-bytes" })
  if (start + length > reader.size) throw new Error("the zip archive's central directory is damaged")
  const directory = await reader.read(start, start + length)
  const state = { at: 0 }
  return Array.from({ length: count }, () => {
    const at = state.at
    if (at + 46 > directory.length || directory.readUInt32LE(at) !== 0x02014b50) throw new Error("the zip archive's central directory is damaged")
    const names = directory.readUInt16LE(at + 28)
    state.at = at + 46 + names + directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32)
    if (state.at > directory.length) throw new Error("the zip archive's central directory is damaged")
    const name = directory.toString("utf8", at + 46, at + 46 + names)
    const fields = { name, method: directory.readUInt16LE(at + 10), crc: directory.readUInt32LE(at + 16), compressed: directory.readUInt32LE(at + 20),
      size: directory.readUInt32LE(at + 24), offset: directory.readUInt32LE(at + 42), mode: directory.readUInt32LE(at + 38) >>> 16, directory: name.endsWith("/") }
    if ([fields.compressed, fields.size, fields.offset].includes(0xffffffff)) throw new Error("ZIP64 archives are not read")
    return fields
  })
}

/**
 * One zip entry written under folder: a folder created, a stored or deflated file streamed through
 * its CRC-32 and size checks with its Unix mode (0644 when it has none). A name that leaves folder
 * (absolute, ..) or a link is refused. Resolves the file's SHA-256, or undefined for a folder.
 */
export async function extractEntry(reader, entry, folder, { signal } = {}) {
  const target = path.resolve(folder, entry.name)
  if (entry.name.startsWith("/") || entry.name.includes("\\") || !target.startsWith(`${path.resolve(folder)}${path.sep}`)) throw new Error(`the archive names a path outside its folder: ${entry.name}`)
  if ((entry.mode & 0o170000) === 0o120000) throw new Error(`the archive holds a link, which is not unpacked: ${entry.name}`)
  if (entry.directory) return mkdir(target, { recursive: true }).then(() => undefined)
  if (![0, 8].includes(entry.method)) throw new Error(`${entry.name} uses zip method ${entry.method}, which is not read`)
  await mkdir(path.dirname(target), { recursive: true })
  const header = await reader.read(entry.offset, entry.offset + 30)
  if (header.readUInt32LE(0) !== 0x04034b50) throw new Error(`${entry.name} has no local header where the archive says`)
  const data = entry.offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28)
  const hash = createHash("sha256")
  const state = { crc: 0, size: 0 }
  // zlib.crc32 arrived in Node 22.2; on an earlier 22 the size and SHA-256 still guard the data.
  const check = new Transform({ transform(chunk, _, done) {
    hash.update(chunk)
    state.size += chunk.length
    // Stopped as it streams: an entry that inflates past the size the archive declares is a zip bomb.
    if (state.size > entry.size) return done(new Error(`${entry.name} expands past the ${entry.size} bytes the archive declares`))
    if (zlib.crc32) state.crc = zlib.crc32(chunk, state.crc)
    done(null, chunk)
  } })
  await pipeline(entry.compressed ? await reader.stream(data, data + entry.compressed) : Readable.from([]), ...entry.method === 8 ? [zlib.createInflateRaw()] : [], check,
    createWriteStream(target, { mode: (entry.mode & 0o777) || 0o644 }), { signal })
  if (state.size !== entry.size || zlib.crc32 && state.crc >>> 0 !== entry.crc) throw new Error(`${entry.name} is damaged (its size or CRC-32 does not match the archive)`)
  return hash.digest("hex")
}

/** A local archive as a zip reader reads it: { size, read(start, end) to a buffer, stream(start, end) }. */
export function fileReader(file, size) {
  return { size, read: async (start, end) => Buffer.concat(await createReadStream(file, { start, end: end - 1 }).toArray()),
    stream: async (start, end) => createReadStream(file, { start, end: end - 1 }) }
}

// A remote archive read by HTTP range requests: its size from the first range's answer, refused
// when the server answers with anything other than 206 Partial Content. Each request stops, as a
// whole download does, once the server sends nothing for stallMs.
async function rangeReader(url, signal, stallMs = STALL_MS) {
  const ranged = async (start, end) => {
    const stalled = new AbortController()
    const idle = setTimeout(() => stalled.abort(new Error(`${new URL(url).host} sent nothing for ${stallMs / 1000} s`)), stallMs)
    const response = await fetch(url, { headers: { Range: `bytes=${start}-${end - 1}` }, signal: signal ? AbortSignal.any([signal, stalled.signal]) : stalled.signal })
      .catch((error) => { clearTimeout(idle); throw stalled.signal.aborted ? stalled.signal.reason : error })
    if (response.status !== 206 || !response.body) {
      clearTimeout(idle)
      await response.body?.cancel().catch(() => undefined)
      throw new Error(`it answered a range request with HTTP ${response.status}`)
    }
    // Each chunk puts the stall bound off again; the body's end, or its failure, lets it go.
    const body = Readable.from((async function* () {
      try {
        for await (const chunk of response.body) {
          idle.refresh()
          yield chunk
        }
      } catch (error) {
        throw stalled.signal.aborted ? stalled.signal.reason : error
      } finally {
        clearTimeout(idle)
      }
    })())
    return { headers: response.headers, body, cancel: () => { clearTimeout(idle); return response.body.cancel().catch(() => undefined) } }
  }
  const first = await ranged(0, 1)
  await first.cancel()
  const size = Number(/\/(\d+)$/.exec(first.headers.get("content-range") ?? "")?.[1])
  if (!size) throw new Error("it gave no size with its range answer")
  return { size, read: async (start, end) => Buffer.concat(await (await ranged(start, end)).body.toArray()), stream: async (start, end) => (await ranged(start, end)).body }
}

async function download(target, file, { progress, signal, stallMs = STALL_MS }) {
  const failures = []
  for (const url of target.urls) {
    progress(`Downloading ${target.label} (${megabytes(target.bytes)}) from ${new URL(url).host}`)
    const stalled = new AbortController()
    const idle = setTimeout(() => stalled.abort(new Error(`${new URL(url).host} sent nothing for ${stallMs / 1000} s`)), stallMs)
    const bound = signal ? AbortSignal.any([signal, stalled.signal]) : stalled.signal
    const response = await fetch(url, { signal: bound }).catch((error) => ({ failed: error }))
    if (response.failed || !response.ok || !response.body) {
      clearTimeout(idle)
      signal?.throwIfAborted()
      failures.push(`${new URL(url).host}: ${stalled.signal.aborted ? stalled.signal.reason.message : response.failed?.message ?? `HTTP ${response.status}`}`)
      await response.body?.cancel().catch(() => undefined)
      continue
    }
    const total = Number(response.headers.get("content-length")) || target.bytes
    const hash = createHash("sha512")
    const state = { received: 0, shown: -1 }
    await pipeline(Readable.fromWeb(response.body), async function* (source) {
      for await (const chunk of source) {
        idle.refresh()
        hash.update(chunk)
        state.received += chunk.length
        if (state.received > target.bytes) throw new Error(`${new URL(url).host} sent more than the ${target.bytes} bytes pinned for ${target.file}; nothing was installed`)
        const percent = Math.floor(state.received / total * 100)
        if (percent !== state.shown && percent % 10 === 0) { state.shown = percent; progress(`Downloading ${target.label}: ${percent}%`) }
        yield chunk
      }
    }, createWriteStream(file, { mode: 0o600 }), { signal: bound }).catch((error) => { throw stalled.signal.aborted ? stalled.signal.reason : error }).finally(() => clearTimeout(idle))
    const digest = hash.digest("hex")
    if (digest === target.sha512) return url
    failures.push(`${new URL(url).host}: the file does not match its pinned checksum (SHA-512 ${digest}, expected ${target.sha512})`)
    await rm(file, { force: true })
  }
  throw new Error(`Could not download ${target.file}; nothing was installed. ${failures.join("; ")}`)
}

// Prove Godot works the way workflow_godot uses it: headless, with a scratch HOME, running a script in
// a scratch project that prints the engine's version. Resolves that version.
async function checkGodot(launch, { progress = () => {}, signal, run }) {
  progress("Checking that Godot runs a script headless")
  const scratch = await mkdtemp(path.join(tmpdir(), "nurel-godot-check-"))
  try {
    await writeFile(path.join(scratch, PROJECT_FILE), "config_version=5\n\n[application]\nconfig/name=\"NurelCode check\"\n")
    await writeFile(path.join(scratch, "check.gd"), "extends SceneTree\n\nfunc _initialize() -> void:\n\tvar version := Engine.get_version_info()\n\tprint(\"NURELCODE_GODOT %d.%d.%d.%s\" % [version.major, version.minor, version.patch, version.status])\n\tquit(0)\n")
    await mkdir(path.join(scratch, "home"))
    const result = await run(launch.executable, ["--headless", "--path", scratch, "--script", "res://check.gd"], { env: { ...launch.env, HOME: path.join(scratch, "home"), XDG_DATA_HOME: path.join(scratch, "home") }, timeoutMs: 120000, signal })
    const found = /NURELCODE_GODOT (\S+)/.exec(result.stdout)?.[1]
    if (!found) throw new Error("Godot ran but did not report its version")
    return { version: found, at: new Date().toISOString() }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

const megabytes = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`
