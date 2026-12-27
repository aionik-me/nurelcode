import { createHash, randomUUID } from "node:crypto"
import { access, chmod, constants, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { gunzipSync } from "node:zlib"
import { RIPGREP, runtimeFolders } from "./engine/index.js"
import { locate } from "./runtime.js"

// The runtime's file search (its glob and grep tools) runs ripgrep: rg on PATH, else the one in its
// cache folder, else it downloads one on first use, and the tool fails while that download does
// (offline, or stalled). Setup places the pinned build (RIPGREP in src/engine) in NurelCode's
// runtime cache, verified against the pin, so no launch downloads it; runtime sandboxes seed the
// same build (src/runtime-sandbox.js).

// A folder URL serving the same archives as RIPGREP.release, for a machine that cannot reach
// GitHub. What it serves is verified against the same pin, so a mirror cannot change what runs.
const MIRROR_VARIABLE = "NURELCODE_RIPGREP_MIRROR"
// The archive is about 2 MB: a download that takes longer has stalled.
const DOWNLOAD_MS = 60000
const PLATFORM = `${process.arch}-${process.platform}`

/**
 * Which rg NurelCode's runtime runs for the home `env` names, without changing anything:
 * { state, file?, problem? }. `state` is "path" (rg on PATH, which the runtime runs first),
 * "pinned" (the executable pinned build in NurelCode's runtime cache), "unusable" (its pinned bytes
 * without execute permission), "other" (another rg there, which the runtime still runs),
 * "missing" (none: the runtime downloads one on first use) or "unsupported"
 * (no pinned build for this platform). `file` is the rg found, or where setup places it.
 * @param {Record<string, string | undefined>} [env]
 * @param {{ target: string, archive: string, binary: string }} [pin]
 */
export async function inspectRipgrep(env = process.env, pin = RIPGREP.archives[PLATFORM]) {
  const onPath = await locate(RIPGREP.binary, env.PATH)
  if (onPath) return { state: "path", file: onPath }
  if (!pin) return { state: "unsupported" }
  const folders = runtimeFolders(env)
  if (!folders) return { state: "missing", problem: "no home folder is set (HOME)" }
  const file = path.join(folders.cache.own, RIPGREP.folder, RIPGREP.binary)
  const found = await readFile(file).catch(() => undefined)
  if (!found) return { state: "missing", file }
  if (sha256(found) !== pin.binary) return { state: "other", file }
  return access(file, constants.X_OK).then(() => ({ state: "pinned", file }), () => ({ state: "unusable", file }))
}

/**
 * Makes the pinned rg the one NurelCode's runtime runs, for the home `env` names: nothing when rg
 * is on PATH or the executable pinned build is in place. Pinned bytes without execute permission
 * have their mode repaired and are checked again; otherwise it downloads the archive from `release`
 * and places the rg inside in NurelCode's runtime cache, once both match the pin. Never throws: what
 * it could not do leaves what was there, and `problem` says why. Returns inspectRipgrep's answer,
 * with state "placed" once placed.
 * @param {{ env?: Record<string, string | undefined>, release?: string, pin?: { target: string, archive: string, binary: string } }} [options]
 */
export async function provideRipgrep({ env = process.env, release = env[MIRROR_VARIABLE] || RIPGREP.release, pin = RIPGREP.archives[PLATFORM] } = {}) {
  const found = await inspectRipgrep(env, pin)
  if (found.state === "unusable") return chmod(found.file, 0o755).then(() => inspectRipgrep(env, pin))
    .catch((error) => ({ ...found, problem: error.message }))
  if (!["missing", "other"].includes(found.state) || !found.file) return found
  return placeRipgrep(found.file, { release, pin }).then(() => ({ state: "placed", file: found.file }), (error) => ({ ...found, problem: error.message }))
}

/**
 * A verified copy of the pinned rg for runtime sandboxes to seed their cache folders with: setup's,
 * else the sandboxes' own, downloaded and verified once: the file NURELCODE_TEST_RIPGREP names (so
 * runs on fresh homes, such as release gates, share one), else one beside NurelCode's runtime cache.
 * Undefined when none is there nor can be had (offline): a sandboxed runtime then downloads one.
 * @param {Record<string, string | undefined>} [env]
 */
export async function sandboxRipgrep(env = process.env) {
  const pin = RIPGREP.archives[PLATFORM]
  const folders = runtimeFolders(env)
  if (!pin || !folders) return undefined
  const placed = path.join(folders.cache.own, RIPGREP.folder, RIPGREP.binary)
  if (await verified(placed, pin)) return placed
  // Else CACHE/nurelcode/sandbox, beside CACHE/nurelcode/runtime/opencode.
  const own = env.NURELCODE_TEST_RIPGREP ? path.resolve(env.NURELCODE_TEST_RIPGREP)
    : path.resolve(folders.cache.own, "..", "..", "sandbox", `ripgrep-${RIPGREP.version}`, RIPGREP.binary)
  if (await verified(own, pin)) return own
  return placeRipgrep(own, { release: env[MIRROR_VARIABLE] || RIPGREP.release, pin }).then(() => own, () => undefined)
}

/**
 * What setup and doctor say of inspectRipgrep's or provideRipgrep's answer, in one line.
 * @param {{ state: string, file?: string, problem?: string }} found
 */
export function ripgrepNotice(found, platform = process.platform) {
  const install = platform === "darwin" ? "brew install ripgrep" : "your package manager, for example sudo apt install ripgrep"
  const why = found.problem ? ` (${found.problem})` : ""
  if (found.state === "path") return `File search: rg on PATH (${found.file}), which the glob and grep tools use`
  if (found.state === "pinned") return `File search: ripgrep ${RIPGREP.version}, pinned and verified, in NurelCode's runtime cache`
  if (found.state === "placed") return `File search: placed ripgrep ${RIPGREP.version} in NurelCode's runtime cache (sha256 verified), so the glob and grep tools never download it`
  if (found.state === "unusable") return `File search: the pinned ripgrep ${RIPGREP.version} is not executable${why}; run ./setup.sh to repair its permissions, or install ripgrep with ${install}`
  if (found.state === "other") return `File search: the rg in NurelCode's runtime cache is not the pinned ripgrep ${RIPGREP.version}${why}; the glob and grep tools still use it, and ./setup.sh replaces it`
  if (found.state === "unsupported") return `File search: NurelCode pins no ripgrep for ${PLATFORM}; the glob and grep tools need rg on PATH: install ripgrep with ${install}`
  return `File search: ripgrep is missing${why}. The glob and grep tools need rg: install ripgrep with ${install} and NurelCode uses it from PATH, or run ./setup.sh again once online and it fetches the pinned ripgrep ${RIPGREP.version}. Until then the runtime tries to download it the first time they run`
}

// Downloads the pinned archive from `release`, checks it and the rg inside against `pin`, and puts
// that rg at `file` in one step (a rename), so no reader sees part of it. Throws why it could not.
async function placeRipgrep(file, { release, pin }) {
  const name = `ripgrep-${RIPGREP.version}-${pin.target}`
  const url = `${release.replace(/\/+$/, "")}/${name}.tar.gz`
  const archive = await download(url)
  if (sha256(archive) !== pin.archive) throw new Error(`what ${url} served is not the pinned ripgrep ${RIPGREP.version} (sha256 ${sha256(archive)}, pinned ${pin.archive}), so it was not used`)
  const binary = tarEntry(gunzipSync(archive), `${name}/${RIPGREP.binary}`)
  if (!binary || sha256(binary) !== pin.binary) throw new Error(`the rg in ${url} is not the pinned build, so it was not used`)
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const staged = `${file}.${randomUUID()}.partial`
  await writeFile(staged, binary, { mode: 0o755 }).then(() => chmod(staged, 0o755)).then(() => rename(staged, file))
    .catch(async (error) => {
      await rm(staged, { force: true })
      throw error
    })
}

async function download(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_MS) }).catch((error) => {
    throw new Error(`could not download ${url}: ${error.name === "TimeoutError" ? `no answer within ${DOWNLOAD_MS / 1000} s` : error.cause?.code ?? error.cause?.message ?? error.message}`)
  })
  if (!response.ok) throw new Error(`could not download ${url}: it answered ${response.status}`)
  return Buffer.from(await response.arrayBuffer().catch((error) => {
    throw new Error(`could not download ${url}: ${error.name === "TimeoutError" ? `it stalled past ${DOWNLOAD_MS / 1000} s` : error.message}`)
  }))
}

async function verified(file, pin) {
  return readFile(file).then((bytes) => sha256(bytes) === pin.binary, () => false)
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")

// The regular file `name` in a tar archive: 512-byte headers, each followed by its file's bytes
// padded to 512, ended by an empty block. A POSIX (ustar) header may carry a prefix of the name.
function tarEntry(bytes, name) {
  for (let offset = 0; offset + 512 <= bytes.length;) {
    const header = bytes.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) return undefined
    const field = (start, length) => header.toString("latin1", start, start + length).replace(/\0[\s\S]*$/, "")
    const size = Number.parseInt(field(124, 12).trim() || "0", 8)
    if (!Number.isSafeInteger(size) || size < 0) return undefined
    const prefix = header.toString("latin1", 257, 263) === "ustar\0" ? field(345, 155) : ""
    const entry = prefix ? `${prefix}/${field(0, 100)}` : field(0, 100)
    if (entry === name && ["0", ""].includes(field(156, 1))) return bytes.subarray(offset + 512, offset + 512 + size)
    offset += 512 + Math.ceil(size / 512) * 512
  }
  return undefined
}
