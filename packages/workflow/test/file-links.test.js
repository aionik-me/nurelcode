import { test } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import net from "node:net"
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, truncate, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { crc32, gunzipSync, inflateRawSync } from "node:zlib"
import { testBrowser } from "./fixtures/browser.js"
import { openPage } from "../src/app-view.js"
import { startGallery } from "../src/gallery-server.js"
import { LINK_LIFETIME, MANAGE_LIFETIME } from "../src/file-links.js"
import { loadThemes } from "../src/theme.js"
import { avatarFrames } from "../src/ui/avatars.js"
import { managerPage } from "./fixtures/manager-page.js"
import { removeLast } from "./fixtures/remove-last.js"

// A raw request on its own connection: the Host header goes exactly as given, and the body as the
// chunks given, each written after the one before has been flushed.
function request(port, { method = "GET", target = "/", host = `localhost:${port}`, headers = {}, chunks = [] } = {}) {
  return new Promise((resolve, reject) => {
    const sent = http.request({ host: "127.0.0.1", port, method, path: target, headers: { host, ...headers }, agent: false }, (response) => {
      const parts = []
      response.on("data", (chunk) => parts.push(chunk))
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(parts) }))
      response.on("error", reject)
    })
    sent.on("error", reject)
    void chunks.reduce((before, chunk) => before.then(() => new Promise((done) => sent.write(chunk, done))), Promise.resolve()).then(() => sent.end())
  })
}

function multipart(files, boundary = "----nurel-test-boundary") {
  const body = Buffer.concat([...files.flatMap((file) => [Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${file.field ?? "file"}"${file.name === undefined ? "" : `; filename="${file.name}"`}\r\n`
    + "Content-Type: application/octet-stream\r\n\r\n"), Buffer.from(file.bytes), Buffer.from("\r\n")]), Buffer.from(`--${boundary}--\r\n`)])
  return { body, headers: { "content-type": `multipart/form-data; boundary=${boundary}`, "content-length": body.length } }
}

// The entries of a tar archive, as the test reads its headers (pax records override the next entry's path).
function untar(bytes) {
  const entries = []
  const state = { at: 0, pax: {} }
  while (state.at + 512 <= bytes.length) {
    const block = bytes.subarray(state.at, state.at + 512)
    if (block.every((byte) => byte === 0)) break
    const text = (start, length) => block.subarray(start, start + length).toString("utf8").replace(/\0.*$/s, "")
    const sum = block.reduce((total, byte, index) => total + (index >= 148 && index < 156 ? 32 : byte), 0)
    assert.equal(parseInt(text(148, 8), 8), sum, "each header's checksum holds")
    assert.equal(text(257, 6), "ustar")
    const size = parseInt(text(124, 12), 8)
    const flag = text(156, 1)
    const data = bytes.subarray(state.at + 512, state.at + 512 + size)
    state.at += 512 + Math.ceil(size / 512) * 512
    if (flag === "x") {
      state.pax = Object.fromEntries(data.toString("utf8").split("\n").filter(Boolean).map((record) => {
        const [length, rest] = [record.slice(0, record.indexOf(" ")), record.slice(record.indexOf(" ") + 1)]
        assert.equal(Number(length), Buffer.byteLength(record) + 1, "a pax record counts its own length")
        return [rest.slice(0, rest.indexOf("=")), rest.slice(rest.indexOf("=") + 1)]
      }))
      continue
    }
    entries.push({ name: state.pax.path ?? text(0, 100), flag, size, link: state.pax.linkpath ?? text(157, 100), data: Buffer.from(data), mode: parseInt(text(100, 8), 8) })
    state.pax = {}
  }
  return entries
}

// The entries of a .zip as its central directory lists them, each read from its local header and
// checked against its checksum.
function unzip(bytes) {
  const end = bytes.subarray(bytes.length - 22)
  assert.equal(end.readUInt32LE(0), 0x06054b50)
  const entries = []
  const state = { at: end.readUInt32LE(16) }
  for (let index = 0; index < end.readUInt16LE(10); index++) {
    const record = bytes.subarray(state.at)
    assert.equal(record.readUInt32LE(0), 0x02014b50)
    const [method, crc, packed, size, nameLength, offset] = [record.readUInt16LE(10), record.readUInt32LE(16), record.readUInt32LE(20), record.readUInt32LE(24), record.readUInt16LE(28), record.readUInt32LE(42)]
    assert.equal(record.readUInt16LE(8) & 0x800, 0x800, "names are UTF-8")
    const name = record.subarray(46, 46 + nameLength).toString("utf8")
    const local = bytes.subarray(offset)
    assert.equal(local.readUInt32LE(0), 0x04034b50)
    const start = 30 + local.readUInt16LE(26) + local.readUInt16LE(28)
    const raw = local.subarray(start, start + packed)
    const data = method === 8 ? inflateRawSync(raw) : Buffer.from(raw)
    assert.equal(data.length, size, name)
    assert.equal(crc32(data), crc, name)
    entries.push({ name, data, packed, mode: record.readUInt32LE(38) >>> 16 })
    state.at += 46 + nameLength + record.readUInt16LE(30) + record.readUInt16LE(32)
  }
  return entries
}

async function project(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-links-")))
  removeLast(t, root)
  await mkdir(path.join(root, "src", "deep"), { recursive: true })
  await mkdir(path.join(root, ".nurel"), { recursive: true })
  await mkdir(path.join(root, ".git"), { recursive: true })
  await writeFile(path.join(root, "notes.txt"), "first line\nsecond line\n")
  await writeFile(path.join(root, ".env"), "API_KEY=secret")
  await writeFile(path.join(root, ".nurel", "connect.json"), "{\"token\":\"secret\"}")
  await writeFile(path.join(root, ".git", "config"), "[core]")
  return root
}

async function gallery(t, workspace, links = {}) {
  const server = await startGallery({ workspace, links })
  t.after(() => server.close())
  return server
}

test("a download link serves its one file with its own token, until it expires or is revoked", async (t) => {
  const root = await project(t)
  const clock = { now: 1_000_000 }
  const server = await gallery(t, root, { now: () => clock.now })
  const link = await server.links.create({ root, path: "notes.txt", kind: "download" })
  assert.match(link.href, /^\/get\/[A-Za-z0-9_-]{32}\/notes\.txt$/)
  assert.equal(link.expires, clock.now + LINK_LIFETIME)
  const got = await request(server.port, { target: link.href })
  assert.equal(got.status, 200)
  assert.equal(got.body.toString(), "first line\nsecond line\n")
  assert.equal(got.headers["content-type"], "application/octet-stream")
  assert.equal(got.headers["content-length"], "23")
  assert.match(got.headers["content-disposition"], /^attachment; filename="notes\.txt"; filename\*=UTF-8''notes\.txt$/)
  assert.equal(got.headers["referrer-policy"], "no-referrer")
  assert.equal(got.headers["cache-control"], "no-store")
  assert.equal((await request(server.port, { method: "HEAD", target: link.href })).status, 200)
  assert.equal((await request(server.port, { target: link.href })).status, 200, "a link works again until it expires, for a retried download")
  // Neither another token nor the gallery's own opens the file, nor the link under another name or route.
  const other = link.href.replace(link.token, link.token.replace(/^./, (char) => char === "A" ? "B" : "A"))
  for (const target of [other, `/get/${server.token}/notes.txt`, `/get/${link.token}/other.txt`, `/get/${link.token}/`, `/get/${link.token}`, `/put/${link.token}`,
    `/get/${link.token}/..%2F.env`, `/get/${link.token}/notes.txt/x`]) {
    const answer = await request(server.port, { target })
    assert.ok([403, 404].includes(answer.status), `${target}: ${answer.status}`)
    assert.ok(!answer.body.toString().includes("first line"), target)
  }
  assert.equal((await request(server.port, { target: link.href, host: `evil.example:${server.port}` })).status, 403, "another host name")
  assert.equal((await request(server.port, { method: "POST", target: link.href })).status, 405)
  assert.equal((await request(server.port, { target: `/?t=${link.token}` })).status, 403, "a link's token is no key to the gallery")
  clock.now += LINK_LIFETIME
  const expired = await request(server.port, { target: link.href })
  assert.equal(expired.status, 410)
  assert.match(expired.body.toString(), /expired.*\^d downloads, \^u manages a folder/)
  const second = await server.links.create({ root, path: "notes.txt", kind: "download" })
  assert.notEqual(second.token, link.token, "each link has its own token")
  assert.equal(server.links.revoke(second.token), true)
  assert.equal((await request(server.port, { target: second.href })).status, 403, "a revoked link is gone")
})

test("links stay inside the project, out of .git and .nurel, and never share credential files", async (t) => {
  const root = await project(t)
  const outside = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-links-outside-")))
  removeLast(t, outside)
  await writeFile(path.join(outside, "secret.txt"), "outside secret")
  await symlink(path.join(outside, "secret.txt"), path.join(root, "escape.txt"))
  await symlink(outside, path.join(root, "escape-dir"))
  await symlink(path.join(root, ".nurel", "connect.json"), path.join(root, "harmless.json"))
  await writeFile(path.join(root, "src", "server.pem"), "-----BEGIN PRIVATE KEY-----")
  const server = await gallery(t, root)
  const refused = async (relative, kind, pattern) => assert.rejects(server.links.create({ root, path: relative, kind }), pattern, `${kind} ${relative}`)
  await refused("../etc/passwd", "download", /outside the project folder/)
  await refused("src/../../x", "download", /outside the project folder/)
  await refused(path.join(root, "notes.txt"), "download", /not a path inside the project/)
  await refused("escape.txt", "download", /leads outside the project folder/)
  await refused("escape-dir", "manage", /leads outside the project folder/)
  await refused(".git/config", "download", /inside \.git/)
  await refused(".git", "manage", /inside \.git/)
  await refused(".nurel/connect.json", "download", /NurelCode's own folder/)
  await refused(".nurel", "manage", /NurelCode's own folder/)
  await refused("harmless.json", "download", /NurelCode's own folder/)
  await refused(".env", "download", /may hold credentials/)
  await refused("src/server.pem", "download", /may hold credentials/)
  await refused("notes.txt", "manage", /not a folder/)
  await refused("notes.txt", "upload", /downloads or manages, not "upload"/)
  await refused("missing.txt", "download", /missing\.txt is not in the project folder/)
  await refused("", "download", /Select a file or folder/)
  // A path that was fine when the link was made and leads outside since is refused when it is used.
  await writeFile(path.join(root, "later.txt"), "inside")
  const link = await server.links.create({ root, path: "later.txt", kind: "download" })
  await rm(path.join(root, "later.txt"))
  await symlink(path.join(outside, "secret.txt"), path.join(root, "later.txt"))
  const answer = await request(server.port, { target: link.href })
  assert.equal(answer.status, 403)
  assert.ok(!answer.body.toString().includes("outside secret"))
  // A file replaced by a folder of the same name is no longer what the link names.
  const swapped = await server.links.create({ root, path: "notes.txt", kind: "download" })
  await rm(path.join(root, "notes.txt"))
  await mkdir(path.join(root, "notes.txt"))
  assert.equal((await request(server.port, { target: swapped.href })).status, 410)
})

test("Files streams folder ZIPs and marked items with exact relative names and no duplicate subtrees", async (t) => {
  const root = await project(t)
  await writeFile(path.join(root, "src", "notes.txt"), "second")
  await writeFile(path.join(root, "src", ".env"), "private")
  const server = await gallery(t, root)
  const create = (paths) => server.links.create({ kind: "download", root, paths })
  const folder = await server.links.create({ root, kind: "download", path: "src", format: "zip" })
  assert.equal(folder.name, "src.zip")
  const members = async (link) => {
    const response = await request(server.port, { target: link.href })
    assert.equal(response.status, 200)
    assert.equal(response.headers["content-type"], "application/zip")
    return unzip(response.body).map((item) => [item.name, item.data.toString()])
  }
  const nested = [["src/", ""], ["src/deep/", ""], ["src/notes.txt", "second"]]
  assert.deepEqual(await members(folder), nested)
  const paths = ["src/deep", "notes.txt", "src", "src/notes.txt", "src"]
  const link = await create(paths)
  paths.push("other.txt")
  assert.equal(link.count, 2)
  assert.equal(link.name, "selection.zip")
  assert.deepEqual(await members(link), [["notes.txt", "first line\nsecond line\n"], ...nested])
  await rm(path.join(root, "notes.txt"))
  await mkdir(path.join(root, "notes.txt"))
  assert.equal((await request(server.port, { target: link.href })).status, 410)
  for (const bad of [[], ["src", "src/../notes.txt"], ["src/.env"], [".nurel/connect.json"], [".git/config"], ["missing"], [""]])
    await assert.rejects(create(bad))
  server.links.revoke(link.token)
  assert.equal((await request(server.port, { target: link.href })).status, 403)
})

test("the browser ZIP form downloads only items within the manager folder and keeps UTF-8 paths", async (t) => {
  const root = await project(t)
  const server = await gallery(t, root)
  const link = await server.links.create({ root, path: "src", kind: "manage" })
  await writeFile(path.join(root, "src", "ñ & +.txt"), "first")
  await writeFile(path.join(root, "src", "deep", "ñ & +.txt"), "second")
  const zip = (paths) => request(server.port, { method: "POST", target: link.href + "zip",
    headers: { "content-type": "application/x-www-form-urlencoded" }, chunks: [new URLSearchParams({ paths: JSON.stringify(paths) }).toString()] })
  const response = await zip(["ñ & +.txt", "deep/ñ & +.txt"])
  assert.equal(response.status, 200)
  assert.deepEqual(unzip(response.body).map((item) => [item.name, item.data.toString()]), [["ñ & +.txt", "first"], ["deep/ñ & +.txt", "second"]])
  await symlink("../notes.txt", path.join(root, "src", "outside"))
  for (const bad of ["outside", "../notes.txt", "/notes.txt", ".env", null]) assert.equal((await zip(["deep", bad])).status, 403)
})

test("a folder downloads as a .tar.gz of its files, links kept as links, without .git, .nurel or credentials", async (t) => {
  const root = await project(t)
  const name = `${"long-name-".repeat(12)}é.txt`
  await writeFile(path.join(root, "src", "index.js"), "export const a = 1\n")
  await writeFile(path.join(root, "src", "empty.txt"), "")
  await writeFile(path.join(root, "src", "deep", name), "über")
  await writeFile(path.join(root, "src", "deep", "big.bin"), Buffer.alloc(70000, 7))
  await writeFile(path.join(root, "src", ".env.local"), "TOKEN=secret")
  await writeFile(path.join(root, "src", ".env.example"), "TOKEN=")
  await writeFile(path.join(root, "src", "id_ed25519"), "private key")
  await mkdir(path.join(root, "src", ".git"))
  await writeFile(path.join(root, "src", ".git", "HEAD"), "ref")
  await mkdir(path.join(root, "src", ".nurel"))
  await writeFile(path.join(root, "src", ".nurel", "keys.json"), "secret")
  await writeFile(path.join(root, "src", ".notes.txt.1a2b.nurel-save"), "half saved")
  await symlink("../notes.txt", path.join(root, "src", "notes-link"))
  await symlink("/etc/passwd", path.join(root, "src", "passwd-link"))
  const server = await gallery(t, root)
  const link = await server.links.create({ root, path: "src", kind: "download" })
  assert.equal(link.name, "src.tar.gz")
  assert.equal(link.folder, true)
  assert.match(link.href, /\/src\.tar\.gz$/)
  const got = await request(server.port, { target: link.href })
  assert.equal(got.status, 200)
  assert.equal(got.headers["content-type"], "application/gzip")
  assert.match(got.headers["content-disposition"], /filename="src\.tar\.gz"/)
  const entries = untar(gunzipSync(got.body))
  assert.deepEqual(entries.map((entry) => `${entry.flag} ${entry.name}`).sort(), [
    "0 src/.env.example", `0 src/deep/${name}`, "0 src/deep/big.bin", "0 src/empty.txt", "0 src/index.js",
    "2 src/notes-link", "2 src/passwd-link", "5 src/", "5 src/deep/"].sort())
  const entry = (wanted) => entries.find((item) => item.name === wanted)
  assert.equal(entry("src/index.js").data.toString(), "export const a = 1\n")
  assert.equal(entry(`src/deep/${name}`).data.toString(), "über")
  assert.ok(entry("src/deep/big.bin").data.equals(Buffer.alloc(70000, 7)))
  assert.equal(entry("src/empty.txt").size, 0)
  assert.equal(entry("src/notes-link").link, "../notes.txt")
  assert.equal(entry("src/passwd-link").link, "/etc/passwd", "a link goes in as a link, never what it points to")
  assert.equal(entry("src/passwd-link").size, 0)
  assert.equal(entry("src/index.js").mode, (await stat(path.join(root, "src", "index.js"))).mode & 0o7777)
  assert.ok(!gunzipSync(got.body).includes("secret"), "nothing protected is in the archive")
})

test("a manager link uploads files into its folder or below it, streamed, under free names, each one reported", async (t) => {
  const root = await project(t)
  await writeFile(path.join(root, "src", "photo.jpg"), "already here")
  const uploaded = []
  const changed = []
  const server = await gallery(t, root, { onUpload: (item) => uploaded.push(item), onChange: (event) => changed.push(event.folders) })
  const link = await server.links.create({ root, path: "src", kind: "manage" })
  assert.match(link.href, /^\/m\/[A-Za-z0-9_-]{32}\/$/)
  const big = Buffer.alloc(3 * 1024 * 1024 + 17, 0).map((_, index) => index % 251)
  const form = multipart([{ name: "photo.jpg", bytes: "new photo" }, { field: "note", bytes: "a field, not a file" }, { name: "../../escape.txt", bytes: "climbed?" },
    { name: "big.bin", bytes: big }, { name: "", bytes: "" }, { name: "photo.jpg", bytes: "third photo" }, { name: "quote%22d %E2.txt", bytes: "q" }, { name: "ünïcødé 名前.txt", bytes: "u" }])
  // In small pieces, so delimiters fall across chunk edges.
  const chunks = Array.from({ length: Math.ceil(form.body.length / 7919) }, (_, index) => form.body.subarray(index * 7919, (index + 1) * 7919))
  const answer = await request(server.port, { method: "POST", target: `${link.href}upload`, headers: { ...form.headers, accept: "application/json" }, chunks })
  assert.equal(answer.status, 200, answer.body.toString())
  const reply = JSON.parse(answer.body)
  assert.deepEqual(reply.saved.map((item) => [item.name, item.as, item.size]), [["photo.jpg", "photo-2.jpg", 9], ["escape.txt", "escape.txt", 8], ["big.bin", "big.bin", big.length],
    ["photo.jpg", "photo-3.jpg", 11], ['quote"d %E2.txt', "quote-d %E2.txt", 1], ["ünïcødé 名前.txt", "ünïcødé 名前.txt", 1]], "a browser's %22 is a quote, which a saved name never has")
  assert.equal(await readFile(path.join(root, "src", "photo.jpg"), "utf8"), "already here", "nothing is overwritten")
  assert.equal(await readFile(path.join(root, "src", "photo-2.jpg"), "utf8"), "new photo")
  assert.equal(await readFile(path.join(root, "src", "photo-3.jpg"), "utf8"), "third photo")
  assert.equal(await readFile(path.join(root, "src", "escape.txt"), "utf8"), "climbed?")
  assert.equal(await readFile(path.join(root, "src", "ünïcødé 名前.txt"), "utf8"), "u")
  assert.ok((await readFile(path.join(root, "src", "big.bin"))).equals(big))
  assert.equal(await stat(path.join(root, "escape.txt")).catch(() => "absent"), "absent")
  assert.deepEqual(uploaded.slice(0, 4).map((item) => [item.folder, item.path, item.as]), [["src", "src/photo-2.jpg", "photo-2.jpg"], ["src", "src/escape.txt", "escape.txt"], ["src", "src/big.bin", "big.bin"], ["src", "src/photo-3.jpg", "photo-3.jpg"]])
  assert.deepEqual(changed, [["src"]])
  assert.deepEqual((await readdir(path.join(root, "src"))).filter((entry) => entry.endsWith(".nurel-save")), [], "no temporary file is left")
  // A folder's files keep their places in it: the folders on the way are made, and stay below the link's folder.
  const nested = multipart([{ name: "one.txt", bytes: "1" }])
  assert.equal((await request(server.port, { method: "POST", target: `${link.href}upload?dir=${encodeURIComponent("album/2026 trip")}`, headers: { ...nested.headers, accept: "application/json" }, chunks: [nested.body] })).status, 200)
  assert.equal(await readFile(path.join(root, "src", "album", "2026 trip", "one.txt"), "utf8"), "1")
  assert.equal(uploaded.at(-1).path, "src/album/2026 trip/one.txt")
  for (const dir of ["..", "../x", "a/../../x", ".git", ".nurel", "keys.pem"]) {
    const refused = await request(server.port, { method: "POST", target: `${link.href}upload?dir=${encodeURIComponent(dir)}`, headers: { ...nested.headers, accept: "application/json" }, chunks: [nested.body] })
    assert.ok([400, 403].includes(refused.status), `${dir}: ${refused.status}`)
  }
  assert.deepEqual((await readdir(root)).filter((name) => name === "x" || name === "one.txt"), [])
  // Without scripts the page's own form gets a page back; a name is never a hidden file.
  const plain = multipart([{ name: ".bashrc", bytes: "x" }])
  const html = await request(server.port, { method: "POST", target: `${link.href}upload`, headers: plain.headers, chunks: [plain.body] })
  assert.equal(html.status, 200)
  assert.match(html.body.toString(), /Saved 1 file into src\//)
  assert.equal(await readFile(path.join(root, "src", "bashrc"), "utf8"), "x")
  // Into the project folder itself, from a link made for it.
  const top = await server.links.create({ root, path: "", kind: "manage" })
  const one = multipart([{ name: "notes.txt", bytes: "pasted" }])
  assert.equal((await request(server.port, { method: "POST", target: `${top.href}upload`, headers: one.headers, chunks: [one.body] })).status, 200)
  assert.equal(await readFile(path.join(root, "notes-2.txt"), "utf8"), "pasted")
  assert.equal(await readFile(path.join(root, "notes.txt"), "utf8"), "first line\nsecond line\n")
  // An upload a crash cut short left its hidden temporary file: the next upload there removes it,
  // never one still being written.
  const [stale, fresh] = [".nurel-upload-0123456789ab.nurel-save", ".nurel-upload-ba9876543210.nurel-save"]
  await writeFile(path.join(root, stale), "half of a big file")
  await writeFile(path.join(root, fresh), "being written")
  const old = new Date(Date.now() - 2 * 3600 * 1000)
  await utimes(path.join(root, stale), old, old)
  const next = multipart([{ name: "later.txt", bytes: "x" }])
  assert.equal((await request(server.port, { method: "POST", target: `${top.href}upload`, headers: next.headers, chunks: [next.body] })).status, 200)
  assert.deepEqual((await readdir(root)).filter((name) => name.startsWith(".nurel-upload-")), [fresh])
})

test("a manager page lists its folder and the folders below it, never above, and makes, moves, deletes and restores there", async (t) => {
  const root = await project(t)
  await writeFile(path.join(root, "src", "a.txt"), "a")
  await writeFile(path.join(root, "src", "server.pem"), "key")
  await writeFile(path.join(root, "src", ".notes.txt.1a2b.nurel-save"), "half saved")
  await writeFile(path.join(root, "src", "deep", "b.txt"), "bb")
  await symlink(path.join(root, "notes.txt"), path.join(root, "src", "up-link"))
  const changed = []
  const server = await gallery(t, root, { onChange: (event) => changed.push(event.folders) })
  const link = await server.links.create({ root, path: "src", kind: "manage" })
  const page = await request(server.port, { target: link.href })
  assert.equal(page.status, 200)
  const html = page.body.toString()
  assert.match(html, /<nav aria-label="Folder path"><h1 id="crumbs"><span aria-current="page">src\/<\/span><\/h1><\/nav>/, "the heading is the breadcrumb, the link's folder current")
  assert.equal([...html.matchAll(/<h1/g)].length, 1, "one heading, the path shown once")
  assert.match(html, /webkitdirectory/, "a whole folder can be picked")
  assert.match(html, /<form method="post" enctype="multipart\/form-data" action="upload">/, "without scripts it still uploads")
  const nonce = /<script nonce="([^"]+)">/.exec(html)[1]
  assert.match(page.headers["content-security-policy"], new RegExp(`script-src 'nonce-${nonce.replace(/[+/]/g, "\\$&")}'; .*connect-src 'self'; form-action 'self'`))
  assert.equal((await request(server.port, { target: link.href.slice(0, -1) })).headers.location, `${link.token}/`, "the link without its slash leads to the page")
  const json = { accept: "application/json" }
  const entries = async (dir) => {
    const answer = await request(server.port, { target: `${link.href}entries?dir=${encodeURIComponent(dir)}`, headers: json })
    return { status: answer.status, ...JSON.parse(answer.body) }
  }
  const listed = await entries("")
  assert.equal(listed.status, 200)
  assert.deepEqual(listed.entries.map((item) => [item.name, item.kind, item.size, item.link]), [["deep", "folder", undefined, false], ["a.txt", "file", 1, false], ["up-link", "file", 23, true]],
    "folders first; no credentials or temporary files")
  assert.deepEqual((await entries("deep")).entries.map((item) => item.name), ["b.txt"])
  for (const dir of ["..", "../.git", "deep/../..", ".nurel", "up-link/.."]) assert.ok([400, 403, 404].includes((await entries(dir)).status), dir)
  const change = async (body, headers = {}) => {
    const answer = await request(server.port, { method: "POST", target: `${link.href}op`, headers: { "content-type": "application/json", ...json, ...headers }, chunks: [JSON.stringify(body)] })
    return { ...JSON.parse(answer.body), status: answer.status }
  }
  assert.deepEqual(await change({ op: "mkdir", path: "docs/notes" }), { status: 200, path: "docs/notes" })
  assert.deepEqual(await change({ op: "move", path: "a.txt", to: "docs/notes/a.txt" }), { status: 200, from: "a.txt", path: "docs/notes/a.txt" })
  assert.equal(await readFile(path.join(root, "src", "docs", "notes", "a.txt"), "utf8"), "a")
  assert.deepEqual(await change({ op: "move", path: "deep/b.txt", to: "docs/notes/a.txt" }), { status: 409, error: "docs/notes/a.txt already exists", exists: "docs/notes/a.txt" })
  assert.deepEqual(await change({ op: "copy", path: "deep/b.txt", to: "docs/notes/a.txt", free: true }), { status: 200, from: "deep/b.txt", path: "docs/notes/a-2.txt" })
  const deleted = await change({ op: "delete", paths: ["docs", "deep/b.txt"] })
  assert.equal(deleted.status, 200)
  assert.deepEqual(deleted.paths, ["docs", "deep/b.txt"])
  assert.equal(await stat(path.join(root, "src", "docs")).catch(() => "gone"), "gone")
  assert.equal(await readFile(path.join(root, ".nurel", "trash", deleted.batch, "src", "docs", "notes", "a.txt"), "utf8"), "a")
  assert.deepEqual((await change({ op: "restore", entry: deleted.batch })).paths.sort(), ["deep/b.txt", "docs"])
  assert.equal(await readFile(path.join(root, "src", "docs", "notes", "a.txt"), "utf8"), "a")
  assert.deepEqual(changed.slice(0, 2), [["src/docs"], ["src", "src/docs/notes"]])
  // Never above the link's folder, nor at it.
  for (const body of [{ op: "move", path: "deep", to: "../moved" }, { op: "move", path: "../notes.txt", to: "notes.txt" }, { op: "delete", paths: [""] }, { op: "mkdir", path: "up-link/x" },
    { op: "restore", entry: `${deleted.batch}/notes.txt` }, { op: "delete", paths: ["server.pem"] }, { op: "chmod", path: "deep" }])
    assert.ok([400, 403].includes((await change(body)).status), JSON.stringify(body))
  assert.equal(await readFile(path.join(root, "notes.txt"), "utf8"), "first line\nsecond line\n")
  // Changes come only from the page itself: another site's form or script is refused, as is a body that is not JSON.
  assert.equal((await change({ op: "mkdir", path: "evil" }, { origin: "http://evil.example" })).status, 403)
  assert.equal((await change({ op: "mkdir", path: "evil" }, { "sec-fetch-site": "cross-site" })).status, 403)
  assert.equal((await request(server.port, { method: "POST", target: `${link.href}op`, headers: { "content-type": "text/plain", ...json }, chunks: ['{"op":"mkdir","path":"evil"}'] })).status, 415)
  assert.equal((await change({ op: "mkdir", path: "same" }, { origin: `http://localhost:${server.port}`, "sec-fetch-site": "same-origin" })).status, 200)
  assert.equal(await stat(path.join(root, "src", "evil")).catch(() => "absent"), "absent")
  assert.equal((await request(server.port, { method: "GET", target: `${link.href}op` })).status, 405)
})

test("the generated manager keeps the latest folder through delayed answers and automatic refreshes", { timeout: 15000 }, async (t) => {
  const root = await project(t)
  await Promise.all(["a", "b"].map((name) => mkdir(path.join(root, name))))
  await writeFile(path.join(root, "a", "note.txt"), "owned navigation fixture\n")
  const server = await gallery(t, root)
  const link = await server.links.create({ root, kind: "manage" })
  const base = `http://127.0.0.1:${server.port}${link.href}`
  const html = (await request(server.port, { target: link.href })).body.toString()
  for (const [name, old, fallback] of [["old success", "a"], ["old error", "missing"], ["old fallback", "missing", ""]]) await t.test(name, async (t) => {
    const page = await managerPage(html, base)
    t.after(page.release)
    const entered = page.pause(old)
    const first = page.run(`load(${JSON.stringify(old)}${fallback === undefined ? "" : `, ${JSON.stringify(fallback)}`})`)
    await entered
    await page.run('load("b")')
    page.release()
    await first
    assert.equal(page.directory, "b")
    assert.equal(page.hash, "#b")
    assert.equal(page.status, "")
  })
  await t.test("a new successful navigation clears only the prior navigation error", async () => {
    const page = await managerPage(html, base)
    await page.run('load("missing")')
    assert.match(page.status, /missing/)
    await page.run('load("b")')
    assert.equal(page.directory, "b")
    assert.equal(page.status, "")
  })
  await t.test("a completed move refreshes the requested folder and keeps its result notice", async (t) => {
    const page = await managerPage(html, base)
    t.after(page.release)
    await page.run('load("a")')
    const entered = page.pause("b")
    const first = page.run('load("b")')
    await entered
    await page.run('move("a/note.txt", "a/renamed.txt")')
    page.release()
    await first
    assert.equal(page.directory, "b")
    assert.equal(page.hash, "#b")
    assert.match(page.status, /Moved a\/note.txt to a\/renamed.txt/)
    assert.equal(await readFile(path.join(root, "a", "renamed.txt"), "utf8"), "owned navigation fixture\n")
  })
})

// The text a page shows, without its markup.
const shownText = (html) => html.replace(/<[^>]+>/g, "").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")

test("a manager page wears the theme in use, its design and its team's avatars, within its size budget and asking nothing of another site", async (t) => {
  const root = await project(t)
  const { themes } = await loadThemes()
  const worn = { theme: themes.get("castle-keep"), themes, team: [{ title: "Main", pack: "dragon", color: "accent" }, { title: "Coders", pack: "golem", color: "warning" }, { title: "Reviewers", pack: "ghost", color: "nope" }] }
  const server = await gallery(t, root, { look: () => worn })
  const link = await server.links.create({ root, kind: "manage" })
  const page = async () => (await request(server.port, { target: link.href })).body.toString()
  const castle = await page()
  assert.match(castle, /^<!doctype html>\n<html lang="en" data-finish="stone banner battlements torch">/)
  assert.match(castle, /<style>:root\{color-scheme:dark;--bg:#16171a;--panel:#1d1f23;--element:#262930;--border:#4a4f57;--edge:#9c8650;--text:#e7e2d4;--muted:#a29f94;--primary:#e8b04a;[^}]*--frame:3px double;--radius:4px;--flicker:torchlight [^}]*\}/,
    "castle-keep's palette as custom properties, its double border as a double frame, its torchlight flickering")
  assert.match(castle, /<span id="logo" class="logo" aria-hidden="true">◢▲◣<\/span>/, "the design's logo")
  // The marks and the theme menu's arrow are the ground's own (src/web-look.js WEB_GROUNDS), drawn in the theme's colors.
  assert.match(castle, /input\[type=checkbox\]\{appearance:none;[^}]*border:1px solid var\(--muted\)[^}]*\}/)
  assert.match(castle, /select:not\(\[multiple\]\)\{appearance:none;[^}]*var\(--muted\)/)
  assert.doesNotMatch(castle, /input\[type=checkbox\][^{]*\{[^}]*accent-color|#look\{|#look,/, "nothing of the manager's own outranks them")
  assert.match(castle, /style="--n:4"><span id="frames"><i>◇<\/i><i>◈<\/i><i>◆<\/i><i>◈<\/i><\/span>/, "the design's spinner, a frame a cell")
  const header = /<header class="top">[\s\S]*<\/header>/.exec(castle)[0]
  const art = (pack, activity) => avatarFrames(pack, activity, { tier: "full" }).frames[0].rows.join("\n")
  for (const [pack, activity] of [["dragon", "idle"], ["dragon", "writing"], ["dragon", "error"], ["golem", "idle"], ["ghost", "idle"]]) assert.ok(shownText(header).includes(art(pack, activity)), `${pack} ${activity}`)
  assert.match(header, /<figure role="img" aria-label="Main" title="Main" style="--who:var\(--accent\)"><div class="stack"><span class="idle" data-every="6" data-seq="000012"><pre class="av">/,
    "main in its own color, named for assistive technology, its idle frames as the TUI steps them and its moods stacked")
  assert.match(header, /<figure role="img" aria-label="Reviewers" title="Reviewers" style="--who:var\(--primary\)"><span class="idle" data-every="4" data-seq="010121">/, "a color the page lacks gives way to the primary")
  assert.equal([...header.matchAll(/<pre class="av">/g)].length, 3 + 2 + 3, "each distinct idle frame drawn once")
  assert.doesNotMatch(header, /figcaption|>(Main|Coders|Reviewers)</, "no name shown")
  assert.match(castle, /<div id="empty" class="empty" hidden style="--who:var\(--accent\)"><span aria-hidden="true"><span class="idle" data-every="6" data-seq="000012"><pre class="av">/, "an empty folder shows main")
  // Another theme, chosen in NurelCode, is what the next page wears.
  worn.theme = themes.get("paper")
  const paper = await page()
  assert.match(paper, /data-finish="plain"><head>[\s\S]*<style>:root\{color-scheme:light;--bg:#f7f4ec;/)
  assert.doesNotMatch(paper, /--bg:#16171a/)
  worn.theme = themes.get("phosphor")
  assert.match(await page(), /data-finish="crt"/)
  // Nothing is fetched from anywhere: no URLs, fonts, images or stylesheets of another site.
  assert.doesNotMatch(castle, /https?:|url\(|@import|@font-face|<link|<img|\ssrc=/)
  for (const html of [castle, paper]) assert.ok(Buffer.byteLength(html) <= 41600, `the manager page is ${Buffer.byteLength(html)} bytes`)
  const packed = await request(server.port, { target: link.href, headers: { "accept-encoding": "gzip, deflate, br" } })
  assert.equal(packed.headers["content-encoding"], "gzip")
  assert.equal(packed.headers.vary, "accept-encoding")
  assert.ok(packed.body.length < 14000, `gzipped it is ${packed.body.length} bytes`)
  assert.match(gunzipSync(packed.body).toString(), /^<!doctype html>\n<html lang="en" data-finish="crt">[\s\S]*<\/html>$/)
  const nonce = /<script nonce="([^"]+)">/.exec(castle)[1]
  assert.equal([...castle.matchAll(/<script\b/g)].length, 1, "one script, the nonce's")
  assert.match((await request(server.port, { target: link.href })).headers["content-security-policy"], /^default-src 'none'; script-src 'nonce-[^']+'; style-src 'unsafe-inline'; connect-src 'self'/)
  assert.ok(nonce.length >= 22)
  // The upload page answered without scripts wears the theme too.
  const sent = multipart([{ name: "a.txt", bytes: "a" }])
  const uploaded = (await request(server.port, { method: "POST", target: `${link.href}upload`, headers: sent.headers, chunks: [sent.body] })).body.toString()
  assert.match(uploaded, /<html lang="en" data-finish="crt">[\s\S]*<style>:root\{color-scheme:dark;--bg:#020a03;/)
})

test("the manager's theme menu previews every theme from its table, and NurelCode's own when left", async (t) => {
  const root = await project(t)
  const { themes } = await loadThemes()
  const server = await gallery(t, root, { look: () => ({ theme: themes.get("castle-keep"), themes }) })
  const link = await server.links.create({ root, kind: "manage" })
  const html = (await request(server.port, { target: link.href })).body.toString()
  const looks = JSON.parse(/\nconst LOOKS = (.*)\n/.exec(html)[1])
  assert.deepEqual(Object.keys(looks), ["Adventure", "NurelCode"])
  assert.deepEqual(Object.values(looks).flat().map((item) => item[0]).sort(), [...themes.keys()].sort(), "every theme, each once")
  const page = await managerPage(html, `http://127.0.0.1:${server.port}${link.href}`)
  assert.equal(page.node("look").value, "castle-keep")
  assert.equal(page.node("look").hidden, false)
  assert.deepEqual(page.node("look").children.map((group) => [group.label, group.children.length]), [["Adventure", 9], ["NurelCode", 9]])
  assert.ok(page.node("look").children[0].children.some((option) => option.textContent === "Castle Keep (NurelCode's)"))
  await page.run('paint("paper")')
  const top = page.run("document.documentElement")
  assert.equal(top.style["--bg"], "rgb(247,244,236)", "paper's background, from the table's bytes")
  assert.equal(top.style["--frame"], "1px solid")
  assert.equal(top.style.colorScheme, "light")
  assert.equal(top.dataset.finish, "plain")
  assert.deepEqual(page.node("frames").children.map((frame) => frame.textContent), [..."⣾⣽⣻⢿⡿⣟⣯⣷"], "paper's spinner")
  assert.equal(page.node("spin").style["--n"], 8)
  await page.run("paint(NOW)")
  assert.equal(top.style["--bg"], "rgb(22,23,26)")
  assert.equal(top.dataset.finish, "stone banner battlements torch")
})

test("the manager shows a folder of 2,000 entries a page at a time, the first at once, and sorts and filters them as asked", async (t) => {
  const root = await project(t)
  const server = await gallery(t, root)
  const link = await server.links.create({ root, kind: "manage" })
  const page = await managerPage((await request(server.port, { target: link.href })).body.toString(), `http://127.0.0.1:${server.port}${link.href}`)
  assert.equal(page.node("empty").hidden, true)
  await page.run('load("src/deep")')
  assert.deepEqual([page.node("empty").hidden, page.node("listing").hidden], [false, true], "main keeps an empty folder company, in place of the list")
  const rows = () => page.node("rows").children
  const names = () => rows().map((row) => row.dataset.path.slice("src/deep/".length))
  page.run(`state.items = Array.from({ length: 2000 }, (_, i) => ({ name: (i % 10 ? "file-" : "Folder-") + i, kind: i % 10 ? "file" : "folder",
    size: i % 10 ? (i * 7919) % 100003 : undefined, modified: 1767225600000 + ((i * 104729) % 2000) * 1000, link: false })); render()`)
  // At once: the first render draws only the first page of rows, and each later page joins the rows
  // already shown, which stay as they were drawn: the rows drawn are the work, counted whatever the load.
  assert.equal(rows().length, 200, "the first page shows at once")
  assert.deepEqual([page.node("empty").hidden, page.node("listing").hidden], [true, false])
  assert.deepEqual(names().slice(0, 3), ["Folder-0", "Folder-10", "Folder-20"], "folders first, numbers in their order")
  assert.deepEqual([page.node("more").hidden, page.node("more").textContent, page.node("foot").hidden], [false, "Show 200 more of 1,800", false])
  const drawn = [...rows()]
  const counts = []
  while (!page.node("more").hidden) {
    page.run("more()")
    counts.push(rows().length)
  }
  assert.deepEqual(counts, Array.from({ length: 9 }, (_, index) => 400 + index * 200), "a page of 200 at a time")
  assert.ok(drawn.every((row, index) => rows()[index] === row), "no row is drawn again")
  assert.equal(page.node("foot").hidden, true, "nothing more to show")
  assert.deepEqual(names().slice(199, 202), ["Folder-1990", "file-1", "file-2"], "then the files, by name")
  assert.equal(names().at(-1), "file-1999")
  assert.deepEqual(rows()[200].children.slice(2, 4).map((cell) => [cell.className, cell.textContent.length > 0]), [["sz", true], ["dt", true]], "size and date in cells of their own")
  // Size and date sort folders first still, then biggest or newest first; again, the other way.
  const item = (name) => page.run(`state.items.find((item) => item.name === ${JSON.stringify(name)})`)
  const sorted = (key, dir) => {
    page.run(`state.sort = { key: ${JSON.stringify(key)}, dir: ${dir} }; list(); while (!$("more").hidden) more()`)
    const values = names().map((name) => item(name))
    assert.ok(values.slice(0, 200).every((entry) => entry.kind === "folder") && values.slice(200).every((entry) => entry.kind === "file"), `${key}: folders first`)
    values.slice(201).forEach((entry, index) => assert.ok(dir * (entry[key] - values[200 + index][key]) >= 0, `${key} ${dir > 0 ? "rises" : "falls"} at ${entry.name}`))
    return values
  }
  sorted("size", -1)
  sorted("size", 1)
  const newest = sorted("modified", -1)
  assert.ok(newest.slice(1, 200).every((entry, index) => entry.modified <= newest[index].modified), "folders by date too")
  page.run('state.sort = { key: "name", dir: -1 }; list()')
  assert.deepEqual(names().slice(0, 2), ["Folder-1990", "Folder-1980"])
  page.run('state.sort = { key: "name", dir: 1 }; list()')
  // The filter keeps the names holding what is typed, whatever its case, a page at a time as well.
  const filter = (text) => { page.node("filter").value = text; page.run('$("filter").oninput()') }
  filter("file-")
  page.run("more()")
  const visible = [...rows()]
  page.run('$("all").checked = true; $("all").onchange()')
  assert.equal(page.run("state.marked.size"), 1800)
  assert.ok(visible.every((row, index) => rows()[index] === row && row.children[0].checked))
  page.run("more()")
  assert.equal(rows().at(-1).children[0].checked, true)
  page.run('$("clear").onclick()')
  assert.equal(rows().length, 600)
  assert.ok(rows().every((row) => !row.children[0].checked))
  filter("  FILE-19 ")
  assert.deepEqual(names(), ["file-19", ...Array.from({ length: 9 }, (_, i) => `file-${191 + i}`), ...Array.from({ length: 100 }, (_, i) => `file-${1900 + i}`).filter((name) => !name.endsWith("0"))])
  assert.equal(page.node("foot").hidden, true)
  page.run('$("all").checked = true; $("all").onchange()')
  assert.equal(page.run("state.marked.size"), names().length)
  page.run('$("clear").onclick()')
  filter("folder-")
  assert.ok(drawn.every((row, index) => rows()[index] === row), "filtering reuses the sorted listing’s rows")
  assert.equal(rows().length, 200)
  assert.equal(page.node("more").hidden, true)
  filter("<b>nothing")
  assert.deepEqual([rows().length, page.node("foot").hidden, page.node("more").hidden, page.node("none").textContent], [0, false, true, "Nothing here matches “<b>nothing”."])
  // A refresh keeps the filter; another folder clears it.
  await page.run('state.items = []; refresh()')
  assert.equal(page.run("state.filter"), "<b>nothing")
  await page.run('load("src")')
  assert.deepEqual([page.run("state.filter"), page.node("filter").value, rows().map((row) => row.dataset.path)], ["", "", ["src/deep"]])
})

test("a manager link works until a quarter of an hour after its last use, at most eight hours", async (t) => {
  const root = await project(t)
  const clock = { now: 1_000_000 }
  const server = await gallery(t, root, { now: () => clock.now })
  const link = await server.links.create({ root, path: "src", kind: "manage" })
  const used = async () => (await request(server.port, { target: `${link.href}entries`, headers: { accept: "application/json" } })).status
  clock.now += LINK_LIFETIME - 1000
  assert.equal(await used(), 200)
  clock.now += LINK_LIFETIME - 1000
  assert.equal(await used(), 200, "each use keeps it working")
  clock.now += LINK_LIFETIME
  assert.equal(await used(), 410)
  const long = await server.links.create({ root, path: "src", kind: "manage" })
  const step = async () => (await request(server.port, { target: `${long.href}entries`, headers: { accept: "application/json" } })).status
  const steps = Math.ceil(MANAGE_LIFETIME / (LINK_LIFETIME - 1000))
  const statuses = []
  for (let index = 0; index < steps + 1; index++) {
    clock.now += LINK_LIFETIME - 1000
    statuses.push(await step())
  }
  assert.equal(statuses.at(-1), 410, "eight hours is the most")
  assert.ok(statuses.slice(0, steps - 1).every((status) => status === 200))
})

test("a manager lists and packs no runtime folder, opens it only when its path is named, and leaves it on disk", async (t) => {
  const root = await project(t)
  await mkdir(path.join(root, ".opencode", "plans"), { recursive: true })
  await writeFile(path.join(root, ".opencode", "package.json"), "{}")
  await mkdir(path.join(root, "src", ".OpenCode"))
  await writeFile(path.join(root, "src", ".OpenCode", "tui.json"), "{}")
  await writeFile(path.join(root, "src", "index.js"), "export {}\n")
  const server = await gallery(t, root)
  const link = await server.links.create({ root, path: "", kind: "manage" })
  const entries = async (dir) => JSON.parse((await request(server.port, { target: `${link.href}entries?dir=${encodeURIComponent(dir)}`, headers: { accept: "application/json" } })).body).entries.map((item) => item.name)
  assert.deepEqual(await entries(""), ["src", "notes.txt"])
  assert.deepEqual(await entries("src"), ["deep", "index.js"])
  assert.deepEqual(await entries(".opencode"), ["plans", "package.json"], "named outright, it still opens")
  const packed = unzip((await request(server.port, { target: `${link.href}get?as=zip&path=` })).body).map((entry) => entry.name)
  assert.deepEqual(packed.filter((name) => /opencode/i.test(name)), [])
  assert.ok(packed.includes("project/src/index.js") || packed.some((name) => name.endsWith("/src/index.js")))
  assert.deepEqual((await readdir(path.join(root, ".opencode"))).sort(), ["package.json", "plans"])
  assert.deepEqual(await readdir(path.join(root, "src", ".OpenCode")), ["tui.json"])
})

test("a manager downloads a file, and a folder as a .zip or a .tar.gz, without what the listing leaves out", async (t) => {
  const root = await project(t)
  await writeFile(path.join(root, "src", "index.js"), "export const a = 1\n")
  await writeFile(path.join(root, "src", "empty.txt"), "")
  await writeFile(path.join(root, "src", "deep", "über.txt"), "über")
  await writeFile(path.join(root, "src", "deep", "big.bin"), Buffer.alloc(200000, 7))
  await writeFile(path.join(root, "src", ".env.local"), "TOKEN=secret")
  await mkdir(path.join(root, "src", ".git"))
  await writeFile(path.join(root, "src", ".git", "HEAD"), "ref")
  await symlink("../notes.txt", path.join(root, "src", "notes-link"))
  const server = await gallery(t, root)
  const link = await server.links.create({ root, path: "src", kind: "manage" })
  const file = await request(server.port, { target: `${link.href}get?path=${encodeURIComponent("deep/über.txt")}` })
  assert.equal(file.status, 200)
  assert.equal(file.body.toString(), "über")
  assert.match(file.headers["content-disposition"], /filename\*=UTF-8''%C3%BCber\.txt/)
  const zipped = await request(server.port, { target: `${link.href}get?as=zip&path=` })
  assert.equal(zipped.status, 200)
  assert.equal(zipped.headers["content-type"], "application/zip")
  assert.match(zipped.headers["content-disposition"], /filename="src\.zip"/)
  const entries = unzip(zipped.body)
  assert.deepEqual(entries.map((entry) => entry.name).sort(), ["src/", "src/deep/", "src/deep/big.bin", "src/deep/über.txt", "src/empty.txt", "src/index.js", "src/notes-link"].sort())
  const entry = (wanted) => entries.find((item) => item.name === wanted)
  assert.equal(entry("src/index.js").data.toString(), "export const a = 1\n")
  assert.ok(entry("src/deep/big.bin").data.equals(Buffer.alloc(200000, 7)))
  assert.ok(entry("src/deep/big.bin").packed < 10000, "files are deflated")
  assert.equal(entry("src/empty.txt").data.length, 0)
  assert.equal(entry("src/notes-link").data.toString(), "../notes.txt", "a link is stored as its target")
  assert.equal((entry("src/notes-link").mode & 0o170000), 0o120000)
  assert.equal(entry("src/index.js").mode & 0o777, (await stat(path.join(root, "src", "index.js"))).mode & 0o777)
  assert.ok(!zipped.body.includes("TOKEN=secret") && !zipped.body.includes("ref"), "nothing protected is in the archive")
  const sub = await request(server.port, { target: `${link.href}get?as=tar.gz&path=deep` })
  assert.match(sub.headers["content-disposition"], /filename="deep\.tar\.gz"/)
  assert.deepEqual(untar(gunzipSync(sub.body)).map((item) => item.name).sort(), ["deep/", "deep/big.bin", "deep/über.txt"])
  for (const target of [`${link.href}get?path=..%2Fnotes.txt`, `${link.href}get?path=.env.local`, `${link.href}get?path=notes-link%2F..`, `${link.href}get?path=.git%2FHEAD`])
    assert.ok([400, 403, 404].includes((await request(server.port, { target })).status), target)
})

test("an upload streams to disk as it arrives and refuses a file over the limit, keeping the ones before it", async (t) => {
  const root = await project(t)
  const settings = { bytes: 64 * 1024 }
  const server = await gallery(t, root, { limit: () => settings.bytes })
  const link = await server.links.create({ root, path: "src", kind: "manage" })
  // The first file's bytes reach disk before the request has ended.
  const boundary = "----stream"
  const sent = http.request({ host: "127.0.0.1", port: server.port, method: "POST", path: `${link.href}upload`, agent: false,
    headers: { host: `localhost:${server.port}`, "content-type": `multipart/form-data; boundary=${boundary}`, accept: "application/json" } })
  const reply = new Promise((resolve, reject) => sent.on("response", (response) => {
    const parts = []
    response.on("data", (chunk) => parts.push(chunk)).on("end", () => resolve({ status: response.statusCode, body: Buffer.concat(parts) }))
  }).on("error", reject))
  sent.write(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="slow.txt"\r\n\r\n${"a".repeat(40000)}`)
  const partial = await waitFor(async () => {
    const temps = (await readdir(path.join(root, "src"))).filter((entry) => entry.endsWith(".nurel-save"))
    const sizes = await Promise.all(temps.map((entry) => stat(path.join(root, "src", entry)).then((info) => info.size)))
    return sizes.find((size) => size > 30000)
  })
  assert.ok(partial > 30000, "the part under way is on disk already")
  // A settings change applies to the next request on this link, not the active upload.
  settings.bytes = 8
  assert.equal(server.links.limit, 8)
  assert.equal(await stat(path.join(root, "src", "slow.txt")).catch(() => "absent"), "absent", "no half-written file shows under its name")
  sent.end(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="huge.bin"\r\n\r\n${"b".repeat(70000)}\r\n--${boundary}--\r\n`)
  const answer = await reply
  assert.equal(answer.status, 413)
  const result = JSON.parse(answer.body)
  assert.deepEqual(result.saved.map((item) => item.as), ["slow.txt"])
  assert.match(result.error, /huge\.bin exceeds the 64 KB per-file upload limit/)
  assert.equal((await readFile(path.join(root, "src", "slow.txt"))).length, 40000)
  assert.deepEqual((await readdir(path.join(root, "src"))).filter((entry) => entry.endsWith(".nurel-save") || entry.startsWith("huge")), [], "the refused part is removed")
  const next = multipart([{ name: "exact.bin", bytes: "12345678" }, { name: "over.bin", bytes: "123456789" }])
  const again = await request(server.port, { method: "POST", target: `${link.href}upload`, headers: { ...next.headers, accept: "application/json" }, chunks: [next.body] })
  assert.equal(again.status, 413)
  assert.equal(await readFile(path.join(root, "src", "exact.bin"), "utf8"), "12345678")
  assert.match(JSON.parse(again.body).error, /over\.bin exceeds the 8 B/)
  settings.bytes = 64 * 1024
  const notMultipart = await request(server.port, { method: "POST", target: `${link.href}upload`, headers: { "content-type": "application/octet-stream" }, chunks: ["raw"] })
  assert.equal(notMultipart.status, 415)
  const cut = await request(server.port, { method: "POST", target: `${link.href}upload`, headers: { "content-type": `multipart/form-data; boundary=${boundary}`, accept: "application/json" },
    chunks: [`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="cut.txt"\r\n\r\nno end`] })
  assert.equal(cut.status, 400)
  assert.deepEqual((await readdir(path.join(root, "src"))).filter((entry) => entry.startsWith("cut") || entry.endsWith(".nurel-save")), [])
})

test("closing the gallery ends the links: uploads under way are removed and nothing listens", async (t) => {
  const root = await project(t)
  const server = await startGallery({ workspace: root })
  const link = await server.links.create({ root, path: "src", kind: "manage" })
  const sent = http.request({ host: "127.0.0.1", port: server.port, method: "POST", path: `${link.href}upload`, agent: false,
    headers: { host: `localhost:${server.port}`, "content-type": "multipart/form-data; boundary=x" } })
  sent.on("error", () => {})
  sent.write(`--x\r\nContent-Disposition: form-data; name="file"; filename="pending.txt"\r\n\r\n${"p".repeat(20000)}`)
  await waitFor(async () => (await readdir(path.join(root, "src"))).some((entry) => entry.endsWith(".nurel-save")))
  await server.close()
  assert.deepEqual((await readdir(path.join(root, "src"))).filter((entry) => entry.endsWith(".nurel-save") || entry.startsWith("pending")), [], "the partial upload is removed")
  const refused = await new Promise((resolve) => net.connect(server.port, "127.0.0.1").on("connect", function () { this.destroy(); resolve(false) }).on("error", (error) => resolve(error.code)))
  assert.equal(refused, "ECONNREFUSED", "nothing listens on the gallery's port")
  await assert.rejects(server.links.create({ root, path: "notes.txt", kind: "download" }), /closed/)
})

test("a link shared on the network answers there with its own token, and only there", async (t) => {
  const root = await project(t)
  const server = await gallery(t, root)
  const link = await server.links.create({ root, path: "notes.txt", kind: "download" })
  const share = await server.share("127.0.0.1")
  const got = await request(share.port, { target: link.href, host: `127.0.0.1:${share.port}` })
  assert.equal(got.status, 200)
  assert.equal(got.body.toString(), "first line\nsecond line\n")
  assert.equal((await request(share.port, { target: link.href, host: `localhost:${share.port}` })).status, 403, "the share answers only at its own address")
})

test("a folder's name reaches the manager page as text: its heading, upload hint, drop overlay and script", async (t) => {
  const root = await project(t)
  const name = `a<img src=x onerror=alert(1)>"'&b<!--`
  await mkdir(path.join(root, name))
  const server = await gallery(t, root)
  const link = await server.links.create({ root, path: name, kind: "manage" })
  const html = (await request(server.port, { target: link.href })).body.toString()
  assert.doesNotMatch(html, /<img|<!--/, "never as markup")
  const shown = "a&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;b&lt;!--/"
  for (const id of ["into", "target"]) assert.ok(html.includes(`id="${id}">${shown}<`), id)
  assert.ok(html.includes(`<h1 id="crumbs"><span aria-current="page">${shown}</span></h1>`), "the heading")
  assert.ok(html.includes(`const into = (dir) => dir ? join(${JSON.stringify(name).replaceAll("<", "\\u003c")}, dir) + "/" : ${JSON.stringify(`${name}/`).replaceAll("<", "\\u003c")}`), "a script literal")
})

const browser = await testBrowser()

// The page as the user's browser shows it, reached through a forward on another port as ssh -L and
// the Mac companion make (Host: localhost:<that port>). With NURELCODE_TEST_SHOTS naming a folder,
// each state is saved there as files-manager-<state>.png for a person to look at.
test("in a real browser through a forwarded port the manager loads whole, its upload controls in view, and uploads what is picked, dropped or pasted, with progress and cancel", { skip: !browser && "no Chrome or Chromium on this machine", timeout: 120000 }, async (t) => {
  const root = await project(t)
  await mkdir(path.join(root, "src", "empty"))
  await Promise.all(Array.from({ length: 12 }, (_, index) => writeFile(path.join(root, "src", `file-${index}.txt`), "x".repeat(index * 100))))
  const { themes } = await loadThemes()
  const server = await gallery(t, root, { look: () => ({ theme: themes.get("castle-keep"), themes }) })
  const link = await server.links.create({ root, path: "src", kind: "manage" })
  const sockets = new Set()
  const forward = net.createServer((socket) => {
    const upstream = net.connect(server.port, "127.0.0.1")
    ;[socket, upstream].forEach((end) => { sockets.add(end); end.on("error", () => {}); end.on("close", () => sockets.delete(end)) })
    socket.pipe(upstream).pipe(socket)
  })
  await new Promise((resolve) => forward.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => { sockets.forEach((end) => end.destroy()); forward.close(resolve) }))
  const port = forward.address().port
  assert.equal((await request(port, { target: link.href, host: `evil.example:${port}` })).status, 403, "the forward changes nothing of the host check")
  const outside = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-links-outside-")))
  removeLast(t, outside)
  await writeFile(path.join(outside, "picked.txt"), "picked through the page's own input")
  await writeFile(path.join(outside, "dropped.txt"), "dropped on the page")
  await mkdir(path.join(outside, "album", "inner"), { recursive: true })
  await writeFile(path.join(outside, "album", "inner", "one.txt"), "one")
  await writeFile(path.join(outside, "big.bin"), Buffer.alloc(3 * 1024 * 1024, 7))
  const shots = process.env.NURELCODE_TEST_SHOTS
  const report = await openPage(`http://localhost:${port}${link.href}`, { browser, width: 1280, height: 800, deadline: Date.now() + 100000 }, async (session) => {
    const page = session.page
    const value = async (expression) => {
      const reply = await page("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text)
      return reply.result.value
    }
    const until = (expression, label) => waitFor(() => value(expression), 15000).catch(() => assert.fail(label))
    const toasted = (text) => until(`[...document.querySelectorAll("#toasts .toast")].some((toast) => toast.textContent === ${JSON.stringify(text)})`, `a toast says ${text}`)
    const shoot = async (name) => { if (shots) await writeFile(path.join(shots, `files-manager-${name}.png`), Buffer.from((await page("Page.captureScreenshot", { format: "png" })).data, "base64")) }
    const pick = async (selector, files) => page("DOM.setFileInputFiles", { files,
      nodeId: (await page("DOM.querySelector", { nodeId: (await page("DOM.getDocument", {})).root.nodeId, selector })).nodeId })
    const inView = `[...document.querySelectorAll(".tools label.button, .hint")].map((item) => { const box = item.getBoundingClientRect()
      return [item.textContent.trim().split(" ").slice(0, 3).join(" "), box.width > 0 && box.height > 0 && box.top >= 0 && box.bottom <= innerHeight] })`
    const controls = [["Upload files", true], ["Upload folder", true], ["Or drop files", true]]
    await until("document.querySelectorAll('#rows .row').length === 14", "the folder's entries all show")
    assert.deepEqual(await value(inView), controls, "Upload files, Upload folder and how to drop or paste are in view at 1280×800")
    assert.match(await value("document.querySelector('.hint').textContent"), /drop files and folders anywhere on this page, or paste an image, to upload into src\/\. Up to 1\.0 GB a file; nothing is overwritten\./)
    await shoot("desktop")
    // Picked with the page's own input, sent as multipart: it lands, a toast says so, the listing has it.
    await pick("#pick", [path.join(outside, "picked.txt")])
    await toasted("Uploaded 1 file to src/.")
    assert.equal(await readFile(path.join(root, "src", "picked.txt"), "utf8"), "picked through the page's own input")
    await until("[...document.querySelectorAll('#rows .row')].some((row) => row.dataset.path === 'picked.txt')", "the listing is read again")
    // Dragged in from the desktop: the overlay names the folder; a file and a whole folder land.
    const dragged = { items: [], files: [path.join(outside, "dropped.txt"), path.join(outside, "album")], dragOperationsMask: 1 }
    await page("Input.dispatchDragEvent", { type: "dragEnter", x: 640, y: 500, data: dragged })
    await page("Input.dispatchDragEvent", { type: "dragOver", x: 640, y: 500, data: dragged })
    assert.deepEqual(await value("[document.getElementById('overlay').hidden, document.getElementById('overlay').textContent]"), [false, "Drop to upload to src/"])
    await shoot("drop")
    await page("Input.dispatchDragEvent", { type: "drop", x: 640, y: 500, data: dragged })
    await toasted("Uploaded 2 files to src/.")
    assert.equal(await value("document.getElementById('overlay').hidden"), true)
    assert.equal(await readFile(path.join(root, "src", "dropped.txt"), "utf8"), "dropped on the page")
    assert.equal(await readFile(path.join(root, "src", "album", "inner", "one.txt"), "utf8"), "one")
    await shoot("uploaded")
    // Pasted: a picture on the clipboard is named for when it was pasted.
    await value(`(() => { const data = new DataTransfer(); data.items.add(new File([new Uint8Array([137, 80, 78, 71])], "image.png", { type: "image/png" }))
      document.body.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })) })()`)
    const pasted = await waitFor(async () => (await readdir(path.join(root, "src"))).find((name) => /^pasted-\d{8}-\d{6}\.png$/.test(name)))
    assert.deepEqual([...await readFile(path.join(root, "src", pasted))], [137, 80, 78, 71])
    // Over a slow link an upload shows its progress and a cancel; cancelled, nothing of it is kept.
    await page("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: 256 * 1024 })
    await pick("#pick", [path.join(outside, "big.bin")])
    const big = "[...document.querySelectorAll('#sent li')].find((line) => line.firstChild.textContent === 'big.bin')"
    await until(`${big} && /^[1-9]\\d?%$/.test(${big}.children[1].textContent) && !${big}.querySelector("progress").hidden && !${big}.querySelector("button").hidden`, "the upload shows its progress and a cancel")
    await shoot("progress")
    await value(`${big}.querySelector("button").click()`)
    await toasted("Nothing was uploaded. 1 upload cancelled.")
    await page("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })
    await waitFor(async () => !(await readdir(path.join(root, "src"))).some((name) => name.startsWith("big") || name.endsWith(".nurel-save")))
    // On a phone the upload controls are in view without scrolling too.
    await page("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    await value("scrollTo(0, 0)")
    assert.deepEqual(await value(inView), controls, "in view at phone width")
    await shoot("phone")
    // An empty folder says how to fill it, and uploads go there now.
    await value('load("empty")')
    await until("!document.getElementById('empty').hidden", "the empty folder shows its hint")
    assert.match(await value("document.getElementById('empty').textContent"), /This folder is empty\. Drag files here or use Upload files above\./)
    assert.deepEqual(await value("['crumbs', 'into', 'target'].map((id) => document.getElementById(id).textContent)"), ["src/empty/", "src/empty/", "src/empty/"], "the heading, the hint and the overlay name the folder shown")
    await shoot("empty")
    return session.report
  })
  assert.deepEqual(report, { consoleErrors: [], consoleWarnings: [], pageErrors: [], failedRequests: [] }, "the page loads and works with no error and no failed request")
})

// The manager fills the window and steps down with it: a table with columns that sort on a wide
// screen, size and date sharing a column and actions as icons at medium width, stacked rows on a
// phone. Its header and upload bar stay in view as a long folder scrolls, and scrolling adds the
// rows past the first page. With NURELCODE_TEST_SHOTS naming a folder, each width is saved there as
// files-manager-wide-<width>-<theme>.png, in Castle Keep and Paper.
test("in a real browser the manager fills the window, steps down with its width and keeps its upload bar in view over 2,000 entries", { skip: !browser && "no Chrome or Chromium on this machine", timeout: 120000 }, async (t) => {
  const root = await project(t)
  await mkdir(path.join(root, "big"))
  const names = Array.from({ length: 2000 }, (_, i) => i % 100 ? `${["report", "notes", "photo", "data"][i % 4]}-${i}.${["txt", "md", "png", "json"][i % 4]}` : `album-${i}`)
  await Promise.all(names.map(async (name, i) => {
    const full = path.join(root, "big", name)
    await (i % 100 ? writeFile(full, "x".repeat((i * 7919) % 5000)) : mkdir(full))
    if (i % 250 === 1) await truncate(full, i * 40000)
    await utimes(full, new Date(), new Date(1767225600000 + ((i * 104729) % 2000) * 60000))
  }))
  const { themes } = await loadThemes()
  const server = await gallery(t, root, { look: () => ({ theme: themes.get("castle-keep"), themes }) })
  const link = await server.links.create({ root, path: "big", kind: "manage" })
  // The page keeps its size budget (the theme test's), whatever the folder holds; the folder's 2,000 entries are read at once.
  const built = performance.now()
  const html = await request(server.port, { target: link.href })
  const pageMs = performance.now() - built
  const listed = performance.now()
  const entries = JSON.parse((await request(server.port, { target: `${link.href}entries`, headers: { accept: "application/json" } })).body)
  const entriesMs = performance.now() - listed
  assert.equal(entries.entries.length, 2000)
  assert.ok(html.body.length <= 41600, `the page is ${html.body.length} bytes`)
  assert.ok(pageMs < 300, `the page was made in ${pageMs.toFixed(1)} ms`)
  assert.ok(entriesMs < 1500, `2,000 entries were listed in ${entriesMs.toFixed(1)} ms`)
  const shots = process.env.NURELCODE_TEST_SHOTS
  const report = await openPage(`http://localhost:${server.port}${link.href}`, { browser, width: 1920, height: 1080, deadline: Date.now() + 100000 }, async (session) => {
    const page = session.page
    const value = async (expression) => {
      const reply = await page("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text)
      return reply.result.value
    }
    const until = (expression, label) => waitFor(() => value(expression), 15000).catch(() => assert.fail(label))
    const rows = "document.querySelectorAll('#rows .row').length"
    const resize = async (width, height) => {
      await page("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 })
      await value("scrollTo(0, 0)")
    }
    const shoot = async (name) => {
      if (!shots) return
      for (const theme of ["castle-keep", "paper"]) {
        await value(`$("look").value = ${JSON.stringify(theme)}; paint(${JSON.stringify(theme)})`)
        await writeFile(path.join(shots, `files-manager-wide-${name}-${theme}.png`), Buffer.from((await page("Page.captureScreenshot", { format: "png" })).data, "base64"))
      }
      await value("$(\"look\").value = NOW; paint(NOW)")
    }
    const click = async (selector) => {
      const [x, y] = await value(`(() => { const box = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [box.left + box.width / 2, box.top + box.height / 2] })()`)
      for (const type of ["mousePressed", "mouseReleased"]) await page("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 })
    }
    const layout = () => value(`(() => {
      const box = (node) => { const b = node.getBoundingClientRect(); return { left: Math.round(b.left), right: Math.round(b.right), top: Math.round(b.top), bottom: Math.round(b.bottom), width: Math.round(b.width) } }
      const row = document.querySelector("#rows .row.file")
      const cols = document.getElementById("cols")
      return { list: box(document.getElementById("listing")), cols: getComputedStyle(cols).display, heads: [...cols.querySelectorAll("button")].map(box),
        name: box(row.querySelector(".name")), sz: box(row.querySelector(".sz")), dt: box(row.querySelector(".dt")), acts: [...row.querySelector(".acts").children].map((node) => ({ ...box(node), label: node.textContent, title: node.title })) }
    })()`)
    // The upload controls are in view after scrolling to the end of the list.
    const barInView = async (label) => {
      await value("scrollTo(0, document.documentElement.scrollHeight)")
      assert.ok(await value("scrollY > 1000"), `${label}: the list scrolls`)
      assert.deepEqual(await value(`[...document.querySelectorAll(".tools label.button, #mkdir, .hint")].map((item) => { const box = item.getBoundingClientRect()
        return [item.textContent.trim().split(" ").slice(0, 3).join(" "), box.width > 0 && box.height > 0 && box.top >= 0 && box.bottom <= innerHeight] })`),
      [["Upload files", true], ["Upload folder", true], ["New folder", true], ["Or drop files", true]], `${label}: the upload controls stay in view`)
      await value("scrollTo(0, 0)")
    }
    // The first page of rows shows at once and the rest wait for a scroll.
    await until(`${rows} === 200`, "the first page of rows shows")
    const firstRows = await value("performance.now()")
    assert.ok(firstRows < 3000, `the first rows showed ${firstRows.toFixed(0)} ms after the page was asked for`)
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.equal(await value(rows), 200, "the rest wait for a scroll")
    assert.equal(await value("document.getElementById('more').textContent"), "Show 200 more of 1,800")
    // Wide: the list fills the window, a table with its own columns for name, size, date and actions.
    const wide = await layout()
    assert.ok(wide.list.width >= 0.9 * 1920, `the list is ${wide.list.width} px of 1920`)
    assert.equal(wide.cols, "grid", "column headers show")
    assert.ok(wide.name.right <= wide.sz.left && wide.sz.right <= wide.dt.left && wide.dt.right <= wide.acts[0].left, "name, size, date and actions side by side")
    assert.equal(wide.sz.top, wide.dt.top, "on one line")
    assert.ok(Math.abs(wide.sz.right - wide.heads[1].right) <= 1, "sizes align right under their heading")
    assert.deepEqual(wide.acts.map((act) => [act.label, act.width > 50]), [["Download", true], ["Rename/move", true], ["Delete", true]], "actions named in full")
    await shoot("wide")
    // Scrolling adds the rest, a page at a time.
    await until(`(scrollTo(0, document.documentElement.scrollHeight), ${rows} === 2000)`, "scrolling adds every row")
    assert.equal(await value("document.getElementById('foot').hidden"), true)
    await barInView("1920×1080")
    // A heading sorts by its column, again the other way; folders stay first.
    const order = (key) => value(`[...document.querySelectorAll("#rows .row")].slice(0, 60).map((row) => { const item = state.items.find((each) => each.name === row.dataset.path.split("/").pop()); return [item.kind, item[${JSON.stringify(key)}]] })`)
    const runs = (pairs, dir) => pairs.slice(21).every(([, value], index) => dir * (value - pairs[20 + index][1]) >= 0)
    await click("#cols [data-sort=size]")
    const bySize = await order("size")
    assert.ok(bySize.slice(0, 20).every(([kind]) => kind === "folder") && runs(bySize, -1), "biggest first")
    assert.equal(await value("document.querySelector('#cols [data-sort=size]').className"), "down")
    await click("#cols [data-sort=size]")
    assert.ok(runs(await order("size"), 1), "smallest first")
    await click("#cols [data-sort=modified]")
    assert.ok(runs(await order("modified"), -1), "newest first")
    await click("#cols [data-sort=name]")
    assert.equal(await value("document.querySelector('#rows .row').dataset.path"), "album-0")
    // Typing filters the rows at once.
    await value("document.getElementById('filter').focus()")
    await page("Input.insertText", { text: "Report-19" })
    const matching = names.filter((name) => name.includes("report-19"))
    assert.deepEqual(await value(`[...document.querySelectorAll("#rows .row")].map((row) => row.dataset.path).sort()`), [...matching].sort())
    assert.ok(await value(`(() => { const box = document.getElementById("filter"); const started = performance.now(); box.value = "photo"; box.dispatchEvent(new Event("input")); return performance.now() - started })()`) < 50, "filtering 2,000 entries takes under 50 ms")
    assert.equal(await value(rows), 200)
    await value(`(() => { const box = document.getElementById("filter"); box.value = ""; box.dispatchEvent(new Event("input")) })()`)
    await resize(1280, 800)
    const laptop = await layout()
    assert.equal(laptop.cols, "grid")
    assert.ok(laptop.list.width >= 0.9 * 1280, `the list is ${laptop.list.width} px of 1280`)
    assert.ok(laptop.sz.right <= laptop.dt.left && laptop.sz.top === laptop.dt.top && laptop.acts[0].width > 50, "still a table with named actions at 1280")
    await barInView("1280×800")
    // Medium: size and date share a column; actions are icons, named in their tooltips and text.
    await resize(1024, 768)
    const medium = await layout()
    assert.equal(medium.cols, "grid")
    assert.ok(Math.abs(medium.sz.right - medium.dt.right) <= 1 && medium.dt.top >= medium.sz.bottom - 1, "size above date, in one column")
    assert.deepEqual(medium.acts.map((act) => [act.label, act.title, act.width <= 40]), [["Download", "Download", true], ["Rename/move", "Rename or move", true], ["Delete", "Delete to NurelCode's trash", true]])
    await shoot("medium")
    await barInView("1024×768")
    // Phone: stacked rows as before, the actions under the name.
    await resize(390, 844)
    const phone = await layout()
    assert.equal(phone.cols, "none")
    assert.ok(phone.acts[0].top >= phone.name.bottom && phone.dt.left >= phone.sz.right && phone.acts[0].width > 50, "name, then size and date, then named actions")
    assert.ok(await value("document.getElementById('filter').getBoundingClientRect().height >= 40"), "the empty phone filter is visible")
    await value("document.getElementById('filter').focus()")
    assert.equal(await value("document.activeElement.id"), "filter", "the phone filter can receive typing")
    await page("Input.insertText", { text: "Report-19" })
    assert.deepEqual(await value(`[...document.querySelectorAll("#rows .row")].map((row) => row.dataset.path).sort()`), [...matching].sort(), "typing in the phone filter finds matching entries")
    await value(`(() => { const box = document.getElementById("filter"); box.value = ""; box.dispatchEvent(new Event("input")) })()`)
    assert.ok(await value("document.getElementById('filter').getBoundingClientRect().height >= 40"), "clearing the phone filter leaves it visible")
    await shoot("phone")
    await barInView("390×844")
    return session.report
  })
  assert.deepEqual(report, { consoleErrors: [], consoleWarnings: [], pageErrors: [], failedRequests: [] })
})

// The folder's path is the page's one heading, a breadcrumb whose folders above the one shown open
// when clicked, and the team above it moves with the TUI's own idle frames (src/ui/avatars.js),
// named for assistive technology only, and holds its first frame when motion is reduced. With
// NURELCODE_TEST_SHOTS naming a folder, the page is saved there in Parchment Map and Castle Keep,
// wide and on a phone, as files-header-<theme>-<width>.png.
test("in a real browser the path is one breadcrumb whose folders open, and the team moves with the TUI's idle frames, held still when motion is reduced", { skip: !browser && "no Chrome or Chromium on this machine", timeout: 120000 }, async (t) => {
  const root = await project(t)
  await mkdir(path.join(root, "src", "deep", "inner"), { recursive: true })
  await Promise.all(["plane.blend", "plane.glb", "notes.md"].map((name) => writeFile(path.join(root, "src", "deep", "inner", name), name)))
  const { themes } = await loadThemes()
  const worn = { theme: themes.get("parchment-map"), themes }
  const server = await gallery(t, root, { look: () => worn })
  const link = await server.links.create({ root, kind: "manage", start: "src/deep/inner" })
  const url = `http://localhost:${server.port}${link.href}`
  const shots = process.env.NURELCODE_TEST_SHOTS
  const report = await openPage(url, { browser, width: 1280, height: 800, deadline: Date.now() + 100000 }, async (session) => {
    const page = session.page
    const value = async (expression) => {
      const reply = await page("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text)
      return reply.result.value
    }
    const until = (expression, label, timeout = 15000) => waitFor(() => value(expression), timeout).catch(() => assert.fail(label))
    const open = async (theme, finish) => {
      worn.theme = themes.get(theme)
      await session.reload()
      await until(`document.documentElement.dataset.finish === ${JSON.stringify(finish)} && typeof state === "object" && document.querySelectorAll("#rows .row").length === 3`, `${theme} shows src/deep/inner`)
    }
    for (const [theme, finish] of [["castle-keep", "stone banner battlements torch"], ["parchment-map", "parchment banner"]]) {
      await open(theme, finish)
      for (const [name, width, height] of [["wide", 1280, 800], ["phone", 390, 844]]) {
        await page("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 })
        if (shots) await writeFile(path.join(shots, `files-header-${theme}-${name}.png`), Buffer.from((await page("Page.captureScreenshot", { format: "png" })).data, "base64"))
      }
      await page("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    }
    // One heading, the breadcrumb, in a navigation landmark: every folder above the one shown is a
    // button, the one shown is marked current and is not a control, and the path is shown once.
    const crumbs = () => value(`[...document.querySelectorAll("h1 > *")].map((node) => [node.tagName, node.textContent, node.getAttribute("aria-current")])`)
    assert.deepEqual(await crumbs(), [["BUTTON", "project/", null], ["BUTTON", "src/", null], ["BUTTON", "deep/", null], ["SPAN", "inner/", "page"]])
    assert.deepEqual(await value(`[document.querySelectorAll("h1").length, document.querySelector("h1").parentElement.tagName, document.querySelector("h1").parentElement.getAttribute("aria-label")]`), [1, "NAV", "Folder path"])
    assert.deepEqual(await value(`[...document.querySelectorAll(".head *")].filter((node) => !node.children.length && node.textContent.includes("inner/") && !node.closest("h1")).map((node) => node.id)`), ["into"],
      "beside the heading only the upload hint names the folder")
    assert.equal(await value(`document.querySelectorAll(".head a:not([href]), .head a[href='#'], .head a[href='']").length`), 0, "no dead links")
    const click = async (text) => {
      const [x, y] = await value(`(() => { const box = [...document.querySelectorAll("h1 button")].find((node) => node.textContent === ${JSON.stringify(text)}).getBoundingClientRect(); return [box.left + box.width / 2, box.top + box.height / 2] })()`)
      for (const type of ["mousePressed", "mouseReleased"]) await page("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 })
    }
    assert.equal(await value('new URL($("folder-zip").href).searchParams.get("path")'), "src/deep/inner")
    await value('$("all").click()')
    assert.equal(await value('state.marked.size'), 3)
    await click("deep/")
    await until(`state.dir === "src/deep" && document.querySelectorAll("#rows .row").length === 1`, "deep/ opens src/deep")
    assert.deepEqual(await crumbs(), [["BUTTON", "project/", null], ["BUTTON", "src/", null], ["SPAN", "deep/", "page"]])
    await click("project/")
    await until(`state.dir === "" && [...document.querySelectorAll("#rows .row")].some((row) => row.dataset.path === "notes.txt")`, "project/ opens the project's folder")
    assert.deepEqual(await crumbs(), [["SPAN", "project/", "page"]])
    assert.equal(await value('new URL($("folder-zip").href).searchParams.get("path")'), "")
    await value(`document.querySelector('[data-path="notes.txt"] input').click()`)
    assert.deepEqual(await value('[$("zip-marked").textContent, $("delete-marked").hidden, $("move-marked").hidden]'), ["ZIP 4 marked", true, true])
    await page("Page.setDownloadBehavior", { behavior: "allow", downloadPath: root })
    await value('$("zip-marked").click()')
    await waitFor(() => stat(path.join(root, "selection.zip")).catch(() => undefined), 10000)
      .catch(async () => assert.fail(await value("document.body.innerText.slice(0, 200)")))
    assert.deepEqual(unzip(await readFile(path.join(root, "selection.zip"))).map((item) => item.name).sort(),
      ["notes.txt", "src/deep/inner/notes.md", "src/deep/inner/plane.blend", "src/deep/inner/plane.glb"])
    await value('$("clear").click()')
    assert.equal(await value('$("bundle").hidden'), true)
    // The team: each member labelled, no name shown, wearing the cast's packs as the TUI draws them.
    const team = await value(`[...document.querySelectorAll("#team figure")].map((figure) => [figure.getAttribute("role"), figure.getAttribute("aria-label"), figure.title, figure.querySelector("figcaption"), figure.innerText.includes(figure.title)])`)
    assert.deepEqual(team, [["img", "Main", "Main", null, false], ["img", "Coders", "Coders", null, false], ["img", "Reviewers", "Reviewers", null, false]])
    // Each member steps through its idle frames: the frames seen are the TUI's own, in time all of them.
    const idle = (pack) => [...new Set(avatarFrames(pack, "idle", { tier: "full" }).frames.map((frame) => frame.rows.join("\n")))].sort()
    const watch = `(() => { const seen = [...document.querySelectorAll("#team .idle")].map(() => new Set()); window.seen = seen
      const look = () => document.querySelectorAll("#team .idle").forEach((motion, index) => seen[index].add([...motion.children].find((art) => getComputedStyle(art).opacity === "1")?.textContent))
      look(); window.watching = setInterval(look, 40) })()`
    const seen = () => value("window.seen.map((frames) => [...frames].sort())")
    await value(watch)
    const packs = ["wizard", "bot", "critter"]
    await until(`window.seen.every((frames, index) => frames.size === ${JSON.stringify(packs.map((pack) => idle(pack).length))}[index])`, "every member shows each of its idle frames", 10000)
    assert.deepEqual(await seen(), packs.map(idle), "the frames are the TUI's")
    // Reduced motion holds every member on its first frame.
    await page("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] })
    await value("clearInterval(window.watching)")
    // The browser reports the change at its next rendering step.
    await until(`[...document.querySelectorAll("#team .idle")].every((motion) => getComputedStyle(motion.children[0]).opacity === "1")`, "reduced, each member goes back to its first frame")
    await value(watch)
    await new Promise((resolve) => setTimeout(resolve, 1500))
    assert.deepEqual(await seen(), packs.map((pack) => [avatarFrames(pack, "idle", { tier: "full" }).frames[0].rows.join("\n")]), "still, on the first frame")
    return session.report
  })
  assert.deepEqual(report, { consoleErrors: [], consoleWarnings: [], pageErrors: [], failedRequests: [] })
})

async function waitFor(check, timeout = 5000) {
  const started = Date.now()
  const poll = async () => {
    const value = await check()
    if (value) return value
    if (Date.now() - started > timeout) throw new Error("Timed out")
    await new Promise((resolve) => setTimeout(resolve, 20))
    return poll()
  }
  return poll()
}
