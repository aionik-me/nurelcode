import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { BOUNDS, acquisition, download, fetchText, unpack } from "../src/asset-fetch.js"
import { zipEntries } from "../src/plugins/godot/install.js"
import { zipOf } from "./fixtures/asset-zip.js"
import { removeLast } from "./fixtures/remove-last.js"

// Bounded acquisition (FINAL §5) against a local server: every bound that runs out is a named gap,
// enforced while the bytes stream, and nothing partial is left behind.

async function folder(t) {
  const made = await mkdtemp(path.join(tmpdir(), "nurel-asset-fetch-"))
  removeLast(t, made)
  return made
}

async function serve(t, routes) {
  const server = createServer((request, response) => routes[request.url] ? routes[request.url](response) : response.writeHead(404).end())
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })
  return `http://127.0.0.1:${server.address().port}`
}

test("a download within its caps lands whole with its SHA-256 and MD5; one over its cap ends as the download gap before or while it streams, leaving no file", async (t) => {
  const body = Buffer.alloc(600, 7)
  const base = await serve(t, {
    "/small": (response) => response.end(body),
    "/declared": (response) => response.writeHead(200, { "content-length": "2000" }).end(Buffer.alloc(2000)),
    // No length declared: only the streamed bytes show it is too large.
    "/chunked": (response) => { response.write(body); response.write(body); response.end(body) },
  })
  const root = await folder(t)
  const got = await download(`${base}/small`, path.join(root, "small"), { maxBytes: 1000 })
  assert.deepEqual(got, { bytes: 600, sha256: createHash("sha256").update(body).digest("hex"), md5: createHash("md5").update(body).digest("hex") })
  await assert.rejects(download(`${base}/declared`, path.join(root, "declared"), { maxBytes: 1000 }), (error) => error.gap === "download-bytes" && /the download cap ran out: .* is 2 KB, over 1 KB/.test(error.message))
  await assert.rejects(download(`${base}/chunked`, path.join(root, "chunked"), { maxBytes: 1000 }), (error) => error.gap === "download-bytes" && /sent more than 1 KB/.test(error.message))
  assert.deepEqual(await readdir(root), ["small"], "no partial download is left")
})

test("a download that stalls ends at its deadline as the deadline gap, its part file removed; the caller's own cancel stays a cancel", async (t) => {
  const base = await serve(t, { "/stall": (response) => { response.writeHead(200, { "content-length": "100000" }); response.write(Buffer.alloc(100)) } })
  const root = await folder(t)
  const bound = acquisition(undefined, 300)
  t.after(bound.clear)
  await assert.rejects(download(`${base}/stall`, path.join(root, "stalled"), { signal: bound.signal }), (error) => error.gap === "deadline" && /the time limit ran out/.test(error.message))
  const cancel = new AbortController()
  const cancelled = download(`${base}/stall`, path.join(root, "cancelled"), { signal: cancel.signal })
  setTimeout(() => cancel.abort(), 100)
  await assert.rejects(cancelled, (error) => error.gap === undefined)
  assert.deepEqual(await readdir(root), [])
})

test("a download whose file cannot be written rejects with why, neither crashing the process nor waiting forever on a drain", { timeout: 10000 }, async (t) => {
  const root = await folder(t)
  // Larger than the write stream's buffer, so the first write waits for a drain that never comes.
  const transport = async () => new Response(Buffer.alloc(256 * 1024, 1))
  await assert.rejects(download("https://assets.invalid/model.glb", path.join(root, "missing", "model.glb"), { transport }), { code: "ENOENT" })
  assert.deepEqual(await readdir(root), [])
})

test("a metadata document past its cap is the metadata gap; the default caps are FINAL's", async (t) => {
  const base = await serve(t, { "/index": (response) => response.end("x".repeat(500)) })
  await assert.rejects(fetchText(`${base}/index`, { maxBytes: 100 }), (error) => error.gap === "metadata-bytes")
  assert.equal(await fetchText(`${base}/index`), "x".repeat(500))
  assert.deepEqual(BOUNDS, { ms: 120000, downloadBytes: 200 * 1024 * 1024, expandedBytes: 500 * 1024 * 1024, entries: 10000, metadataBytes: 16 * 1024 * 1024 })
})

test("an archive entry that inflates past its declared size stops while streaming as the unpacked gap and is removed; too many entries or too large a declared total write nothing", async (t) => {
  const root = await folder(t)
  const bomb = path.join(root, "bomb.zip")
  await writeFile(bomb, zipOf({ "ok.txt": "fine", "big.bin": Buffer.alloc(200000) }, { declared: { "big.bin": 1000 } }))
  const out = path.join(root, "out")
  await assert.rejects(unpack(bomb, out), (error) => error.gap === "expanded-bytes" && /big\.bin expands past the 1000 bytes the archive declares/.test(error.message))
  assert.deepEqual(await readdir(out), ["ok.txt"], "the bomb's partial file is gone; what unpacked whole before it stays for the caller to remove")
  const many = path.join(root, "many.zip")
  await writeFile(many, zipOf({ a: "1", b: "2", c: "3" }))
  await assert.rejects(unpack(many, path.join(root, "many"), { bounds: { ...BOUNDS, entries: 2 } }), (error) => error.gap === "entries" && /3 entries, over 2/.test(error.message))
  await assert.rejects(unpack(many, path.join(root, "large"), { bounds: { ...BOUNDS, expandedBytes: 2 } }), (error) => error.gap === "expanded-bytes")
  assert.deepEqual((await readdir(root)).sort(), ["bomb.zip", "many.zip", "out"], "refused before anything was written")
  const kept = await unpack(many, path.join(root, "kept"), { only: (name) => name !== "b" })
  assert.deepEqual(kept.map((file) => file.name), ["a", "c"])
  assert.equal(await readFile(path.join(root, "kept", "c"), "utf8"), "3")
})

test("a zip whose end record declares more entries or a larger central directory than the caps is refused up front, its directory never read, writing nothing", async (t) => {
  const root = await folder(t)
  // The end of central directory record is the archive's last 22 bytes: its total entry count at 10,
  // the directory's length at 12. One real entry, forged to declare far more.
  const forged = (offset, write) => {
    const bytes = Buffer.from(zipOf({ "only.txt": "tiny" }))
    write(bytes, bytes.length - 22 + offset)
    return bytes
  }
  const many = forged(10, (bytes, at) => bytes.writeUInt16LE(20000, at))
  const large = forged(12, (bytes, at) => bytes.writeUInt32LE(17 * 1024 * 1024, at))
  const reads = []
  const reader = (bytes) => ({ size: bytes.length, read: async (start, end) => { reads.push([start, end]); return bytes.subarray(start, end) } })
  await assert.rejects(zipEntries(reader(many), BOUNDS), (error) => error.limit === "entries" && /declares 20000 entries, over 10000/.test(error.message))
  await assert.rejects(zipEntries(reader(large), BOUNDS), (error) => error.limit === "metadata-bytes" && /central directory is 17\.0 MB, over 16\.0 MB/.test(error.message))
  assert.deepEqual(reads.map((range) => range[1]), [many.length, large.length], "only each archive's tail was read, never its central directory")
  await writeFile(path.join(root, "many.zip"), many)
  await writeFile(path.join(root, "large.zip"), large)
  await assert.rejects(unpack(path.join(root, "many.zip"), path.join(root, "many")), (error) => error.gap === "entries" && /the archive entry cap ran out: the archive declares 20000 entries/.test(error.message))
  await assert.rejects(unpack(path.join(root, "large.zip"), path.join(root, "large")), (error) => error.gap === "metadata-bytes" && /the metadata cap ran out/.test(error.message))
  assert.deepEqual((await readdir(root)).sort(), ["large.zip", "many.zip"], "nothing was unpacked")
  assert.deepEqual((await zipEntries(reader(zipOf({ a: "1", b: "2" })), BOUNDS)).map((entry) => entry.name), ["a", "b"], "an archive within the caps reads whole")
})
