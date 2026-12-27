import { createHash, randomUUID } from "node:crypto"
import { lookup } from "node:dns/promises"
import { createReadStream, createWriteStream } from "node:fs"
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises"
import { BlockList, isIP } from "node:net"
import path from "node:path"
import { Transform } from "node:stream"
import { pipeline } from "node:stream/promises"
import { extractEntry, fileReader, zipEntries } from "./plugins/godot/install.js"
import { timeBound } from "./timeout-signal.js"

// Bounded acquisition for the asset catalogue (FINAL §5): every download, metadata document and
// archive that `nurelcode assets sync` and workflow_asset_use take in is held to a deadline, a
// download byte cap, an expanded byte cap, an entry cap and a metadata cap, each enforced while the
// bytes stream and before anything larger is allocated. A partial file is removed on any failure.
// A bound that runs out is a named gap (error.gap), never a usable acquisition. A library, not a plugin.

export const ASSET_HEADERS = { "user-agent": "NurelCode asset catalogue (+https://nurel.co)" }
export const BOUNDS = { ms: 120000, downloadBytes: 200 * 1024 * 1024, expandedBytes: 500 * 1024 * 1024, entries: 10000, metadataBytes: 16 * 1024 * 1024 }
// The bound each gap names, as a result prints it.
const GAPS = { deadline: "the time limit", "download-bytes": "the download cap", "expanded-bytes": "the unpacked size cap", entries: "the archive entry cap", "metadata-bytes": "the metadata cap" }

/** An error naming the bound that ran out (one of GAPS' keys) as its gap. */
export function gapError(gap, message) {
  return Object.assign(new Error(`Not acquired, ${GAPS[gap]} ran out: ${message}`), { gap })
}

/**
 * One acquisition's deadline (ms, default 120 s) joined with the caller's signal: { signal, clear }.
 * clear() releases the timer once the acquisition settles.
 */
export function acquisition(signal, ms = BOUNDS.ms) {
  const bound = timeBound(ms)
  return { signal: signal ? AbortSignal.any([signal, bound.signal]) : bound.signal, clear: bound.clear, ms }
}

// The addresses a catalogue download never goes to: this machine, the LAN, link-local (a cloud's
// metadata service), carrier-grade NAT, multicast and reserved ranges. An IPv4-mapped IPv6 address
// meets the IPv4 rules.
const PRIVATE = new BlockList()
;[["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4]].forEach(([address, prefix]) => PRIVATE.addSubnet(address, prefix, "ipv4"))
;[["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["64:ff9b::", 96]].forEach(([address, prefix]) => PRIVATE.addSubnet(address, prefix, "ipv6"))

/**
 * fetch for the catalogue's downloads: refused when url's host is, or resolves to, a private,
 * loopback or link-local address (a listing that changed could name one). The URL parser has already
 * made a decimal or hex IPv4 host (http://2130706433/, http://0x7f.1/) its dotted form. The address
 * is resolved again when fetch connects, so this does not stop a name that answers differently then.
 */
export async function publicFetch(url, init) {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "")
  const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host, { all: true })
  const blocked = addresses.find((item) => PRIVATE.check(item.address, item.family === 6 ? "ipv6" : "ipv4"))
  if (blocked) throw new Error(`Not fetched: ${url} is ${blocked.address}, a private, loopback or link-local address`)
  return fetch(url, init)
}

/**
 * url's body streamed into file (written beside it as a part file, renamed into place once whole),
 * refused past maxBytes by its declared length and again as it streams. Resolves { bytes, sha256,
 * md5 }. A time limit that ran out is the deadline gap; the caller's own cancellation is passed on.
 * hosts: the only hosts (and those below them) it and its redirects may name, over https.
 */
export async function download(url, file, { headers = {}, maxBytes = BOUNDS.downloadBytes, signal, transport = fetch, hosts, onChunk } = {}) {
  const part = `${file}.${randomUUID().slice(0, 8)}.part`
  return guarded(signal, url, async () => {
    const response = await follow(url, { headers, signal, transport, hosts })
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => undefined)
      throw new Error(`${url} answered HTTP ${response.status}`)
    }
    const declared = Number(response.headers.get("content-length"))
    if (declared > maxBytes) {
      await response.body.cancel().catch(() => undefined)
      throw gapError("download-bytes", `${url} is ${megabytes(declared)}, over ${megabytes(maxBytes)}`)
    }
    const sha256 = createHash("sha256")
    const md5 = createHash("md5")
    const state = { bytes: 0 }
    // The part file is opened before anything streams and closed before it is removed: a stream that
    // opened its own file could still be opening it when a refused download was cleaned up, which left
    // the part file behind.
    const handle = await open(part, "wx", 0o600).catch(async (error) => {
      await response.body.cancel().catch(() => undefined)
      throw error
    })
    try {
      // The pipeline owns the part file's stream: a write that fails (a full disk), even while waiting
      // for it to drain, rejects here, as does signal, and the body is cancelled.
      await pipeline(response.body, async function* (chunks) {
        for await (const chunk of chunks) {
          state.bytes += chunk.length
          onChunk?.(chunk.length)
          if (state.bytes > maxBytes) throw gapError("download-bytes", `${url} sent more than ${megabytes(maxBytes)}`)
          sha256.update(chunk)
          md5.update(chunk)
          yield chunk
        }
      }, handle.createWriteStream(), { signal })
      await rename(part, file)
      return { bytes: state.bytes, sha256: sha256.digest("hex"), md5: md5.digest("hex") }
    } finally {
      await handle.close().catch(() => undefined)
      await rm(part, { force: true })
    }
  })
}

/** url's body as text (an HTML page, a JSON index), refused past maxBytes (16 MB) as it streams; hosts as download's. */
export async function fetchText(url, { headers = {}, maxBytes = BOUNDS.metadataBytes, signal, transport = fetch, hosts } = {}) {
  return guarded(signal, url, async () => {
    const response = await follow(url, { headers, signal, transport, hosts })
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => undefined)
      throw new Error(`${url} answered HTTP ${response.status}`)
    }
    const chunks = []
    const state = { bytes: 0 }
    for await (const chunk of response.body) {
      state.bytes += chunk.length
      if (state.bytes > maxBytes) throw gapError("metadata-bytes", `${url} is larger than ${megabytes(maxBytes)}`)
      chunks.push(chunk)
    }
    return Buffer.concat(chunks).toString("utf8")
  })
}

/**
 * The entries of the zip archive (a local file) that only(name) keeps, unpacked under folder:
 * [{ name, file, sha256 }]. The entry count and central directory length the archive declares are
 * checked before its directory is read, the kept entries' declared sizes before anything is written,
 * and each entry is stopped as it streams once it inflates past its declared size. A name leaving folder, a link or ZIP64 is refused (src/plugins/godot/install.js).
 */
export async function unpack(archive, folder, { only = () => true, bounds = BOUNDS, signal } = {}) {
  const reader = fileReader(archive, (await stat(archive)).size)
  const entries = await zipEntries(reader, bounds).catch((error) => { throw error.limit ? gapError(error.limit, error.message) : error })
  const kept = entries.filter((entry) => only(entry.name))
  const expanded = kept.reduce((sum, entry) => sum + entry.size, 0)
  if (expanded > bounds.expandedBytes) throw gapError("expanded-bytes", `its files unpack to ${megabytes(expanded)}, over ${megabytes(bounds.expandedBytes)}`)
  return kept.reduce(async (previous, entry) => {
    const done = await previous
    signal?.throwIfAborted()
    // An entry that fails partway is removed: no half-written file is left to be taken for whole.
    const sha256 = await extractEntry(reader, entry, folder, { signal }).catch(async (error) => {
      const written = path.resolve(folder, entry.name)
      if (!entry.directory && written.startsWith(`${path.resolve(folder)}${path.sep}`)) await rm(written, { force: true })
      throw /expands past/.test(error.message) ? gapError("expanded-bytes", error.message) : error
    })
    return entry.directory ? done : [...done, { name: entry.name, file: path.join(folder, entry.name), sha256 }]
  }, Promise.resolve([]))
}

/**
 * file copied to target (its folder made), its bytes counted as they stream against budget ({ bytes,
 * max }), which every copy of one payload shares: the copy that takes the total past max stops there
 * as the unpacked size gap, its partial file removed.
 */
export async function copyBounded(file, target, budget, { signal } = {}) {
  await mkdir(path.dirname(target), { recursive: true })
  const count = new Transform({ transform(chunk, _, done) {
    budget.bytes += chunk.length
    if (budget.bytes > budget.max) return done(gapError("expanded-bytes", `${path.basename(target)} takes the files copied past ${megabytes(budget.max)}`))
    done(null, chunk)
  } })
  await pipeline(createReadStream(file), count, createWriteStream(target), { signal }).catch(async (error) => {
    await rm(target, { force: true })
    throw error
  })
}

/**
 * A local .gltf and every file it consumes, read under bounds: its JSON (within the metadata cap) and
 * each buffer and image it names by a relative uri (data: uris are inside the JSON), at most the
 * entry cap of them and the download cap in all, sized before any is read. A uri leaving the
 * model's folder is refused. Resolves [{ path, bytes }], the .gltf first, paths relative to its folder.
 */
export async function localGltf(file, { bounds = BOUNDS, signal } = {}) {
  signal?.throwIfAborted()
  const name = path.basename(file)
  if ((await stat(file)).size > bounds.metadataBytes) throw gapError("metadata-bytes", `${name} is over ${megabytes(bounds.metadataBytes)}`)
  const json = await readFile(file, { signal })
  const document = JSON.parse(json.toString("utf8"))
  const uris = [...new Set([...document.buffers ?? [], ...document.images ?? []].map((item) => item?.uri).filter((uri) => typeof uri === "string" && !uri.startsWith("data:")))]
  if (uris.length >= bounds.entries) throw gapError("entries", `${name} names ${uris.length} files, over ${bounds.entries}`)
  const relatives = uris.map((uri) => decodeURIComponent(uri)).map((relative) => relative.split(/[\\/]/).includes("..") || path.isAbsolute(relative)
    ? fail(`${name} names a file outside its folder: ${relative}`) : relative)
  const sizes = await Promise.all(relatives.map(async (relative) => (await stat(path.join(path.dirname(file), relative))).size))
  const total = sizes.reduce((sum, size) => sum + size, json.length)
  if (total > bounds.downloadBytes) throw gapError("download-bytes", `${name} and the files it names are ${megabytes(total)}, over ${megabytes(bounds.downloadBytes)}`)
  const parts = await relatives.reduce(async (previous, relative) => {
    const done = await previous
    signal?.throwIfAborted()
    const bytes = await readFile(path.join(path.dirname(file), relative), { signal })
    // A file that grew since it was sized is held to the cap all the same.
    if (done.reduce((sum, part) => sum + part.bytes.length, json.length + bytes.length) > bounds.downloadBytes) throw gapError("download-bytes", `${name}'s files grew past ${megabytes(bounds.downloadBytes)}`)
    return [...done, { path: relative, bytes }]
  }, Promise.resolve([]))
  return [{ path: name, bytes: json }, ...parts]
}

// work() with a deadline that ran out named as the deadline gap.
// url's response, its redirects (at most 5) followed here so each address is checked before it is
// asked: with hosts, only https on one of them or a host below it; transport checks the rest.
async function follow(url, { headers, signal, transport, hosts }, hops = 0) {
  const target = new URL(url)
  if (hosts && !(target.protocol === "https:" && hosts.some((host) => target.hostname === host || target.hostname.endsWith(`.${host}`))))
    throw new Error(`Not fetched: ${url} is not https on ${hosts.join(" or ")}, where this source's files come from`)
  const response = await transport(url, { headers, signal, redirect: "manual" })
  if (![301, 302, 303, 307, 308].includes(response.status) || !response.headers.get("location")) return response
  await response.body?.cancel().catch(() => undefined)
  if (hops >= 5) throw new Error(`${url} redirected more than 5 times`)
  return follow(new URL(response.headers.get("location"), url).href, { headers, signal, transport, hosts }, hops + 1)
}

async function guarded(signal, url, work) {
  return work().catch((error) => {
    if (signal?.aborted && signal.reason?.name === "TimeoutError") throw gapError("deadline", `${url} did not finish in time`)
    throw error
  })
}

export const megabytes = (bytes) => bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`

function fail(message) {
  throw new Error(message)
}
