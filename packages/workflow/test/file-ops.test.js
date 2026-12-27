import { test } from "node:test"
import assert from "node:assert/strict"
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { TRASH, fileOp } from "../src/file-ops.js"
import { FILE_REQUESTS, serveFileRequest } from "../src/files.js"
import { remoteFiles } from "../src/ui/files-remote.js"
import inlineCommandsPlugin from "../src/inline-commands-plugin.js"
import { removeLast } from "./fixtures/remove-last.js"

async function project(t) {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-file-ops-")))
  removeLast(t, base)
  const root = path.join(base, "project")
  await mkdir(path.join(root, "src", "lib"), { recursive: true })
  await mkdir(path.join(root, ".git"))
  await mkdir(path.join(root, ".nurel"))
  await mkdir(path.join(base, "outside"))
  await writeFile(path.join(root, "src", "a.txt"), "a\n")
  await writeFile(path.join(root, "src", "lib", "b.js"), "b\n")
  await writeFile(path.join(root, ".git", "config"), "[core]\n")
  await writeFile(path.join(root, ".env"), "KEY=1\n")
  await writeFile(path.join(base, "outside", "secret.txt"), "secret\n")
  return { base, root }
}

const exists = (file) => lstat(file).then(() => true, () => false)
const batches = async (root) => (await readdir(path.join(root, ".nurel", "trash")).catch(() => [])).filter((name) => name !== ".gitignore")

// Each operation as the panel on this machine runs it, and as one attached from elsewhere sends it
// to the server: a file request line answered by serveFileRequest. Both report a taken target as
// EEXIST with its path.
const ways = {
  local: (root) => (request) => fileOp(root, request),
  served: (root) => async (request) => {
    const result = await serveFileRequest(root, `${FILE_REQUESTS.command} ${JSON.stringify({ id: "0123456789abcdef", ...request })}`)
    assert.equal(result.id, "0123456789abcdef")
    if (result.status === "exists") throw Object.assign(new Error(result.message), { code: "EEXIST", path: result.path })
    if (result.status !== "ok") throw new Error(result.message)
    const { id, ...rest } = result
    return rest
  },
}

for (const [way, make] of Object.entries(ways)) {
  test(`${way}: a new folder is made with the folders above it, never over one that exists unless given a free name`, async (t) => {
    const { root } = await project(t)
    const op = make(root)
    assert.deepEqual(await op({ op: "mkdir", path: "docs/notes/2026/" }), { status: "ok", path: "docs/notes/2026" })
    assert.ok((await stat(path.join(root, "docs", "notes", "2026"))).isDirectory())
    await assert.rejects(op({ op: "mkdir", path: "docs/notes/2026" }), { code: "EEXIST", path: "docs/notes/2026", message: "docs/notes/2026 already exists" })
    await assert.rejects(op({ op: "mkdir", path: "src/a.txt" }), { code: "EEXIST" })
    assert.deepEqual(await op({ op: "mkdir", path: "docs/notes/2026", free: true }), { status: "ok", path: "docs/notes/2026-2" })
    assert.deepEqual(await op({ op: "mkdir", path: "my.photos", free: true }), { status: "ok", path: "my.photos" })
    assert.deepEqual(await op({ op: "mkdir", path: "my.photos", free: true }), { status: "ok", path: "my.photos-2" }, "a folder's name has no extension to keep")
  })

  test(`${way}: a move renames, goes into another folder (made when missing) and never overwrites`, async (t) => {
    const { root } = await project(t)
    const op = make(root)
    assert.deepEqual(await op({ op: "move", path: "src/a.txt", to: "src/renamed.txt" }), { status: "ok", from: "src/a.txt", path: "src/renamed.txt" })
    assert.deepEqual(await op({ op: "move", path: "src/renamed.txt", to: "archive/2026/renamed.txt" }), { status: "ok", from: "src/renamed.txt", path: "archive/2026/renamed.txt" })
    assert.equal(await readFile(path.join(root, "archive", "2026", "renamed.txt"), "utf8"), "a\n")
    assert.equal(await exists(path.join(root, "src", "renamed.txt")), false)
    await writeFile(path.join(root, "src", "c.txt"), "c\n")
    await assert.rejects(op({ op: "move", path: "src/c.txt", to: "archive/2026/renamed.txt" }), { code: "EEXIST", path: "archive/2026/renamed.txt" })
    assert.equal(await readFile(path.join(root, "archive", "2026", "renamed.txt"), "utf8"), "a\n", "the taken target is untouched")
    assert.equal(await readFile(path.join(root, "src", "c.txt"), "utf8"), "c\n", "the refused source is where it was")
    assert.deepEqual(await op({ op: "move", path: "src/c.txt", to: "archive/2026/renamed.txt", free: true }), { status: "ok", from: "src/c.txt", path: "archive/2026/renamed-2.txt" })
    // An empty folder in the way would be replaced by rename; it is refused as any target is.
    await mkdir(path.join(root, "empty"))
    await assert.rejects(op({ op: "move", path: "src/lib", to: "empty" }), { code: "EEXIST", path: "empty" })
    assert.deepEqual(await op({ op: "move", path: "src/lib", to: "lib" }), { status: "ok", from: "src/lib", path: "lib" })
    assert.equal(await readFile(path.join(root, "lib", "b.js"), "utf8"), "b\n")
    assert.deepEqual(await op({ op: "move", path: "lib", to: "LIB" }), { status: "ok", from: "lib", path: "LIB" }, "a change of case alone renames, on any disk")
    assert.deepEqual((await readdir(root)).filter((name) => name.toLowerCase() === "lib"), ["LIB"])
  })

  test(`${way}: a folder never goes inside itself, and nothing is made trying`, async (t) => {
    const { root } = await project(t)
    const op = make(root)
    await assert.rejects(op({ op: "move", path: "src", to: "src/lib/deeper/src" }), /src cannot go inside itself/)
    await assert.rejects(op({ op: "copy", path: "src", to: "src/copy" }), /src cannot go inside itself/)
    assert.equal(await exists(path.join(root, "src", "lib", "deeper")), false)
  })

  test(`${way}: every path stays inside the project, out of .git and .nurel, and away from credential files`, async (t) => {
    const { base, root } = await project(t)
    const op = make(root)
    await symlink(path.join(base, "outside"), path.join(root, "out"))
    await mkdir(path.join(root, "app", "config"), { recursive: true })
    await writeFile(path.join(root, "app", "config", ".env"), "TOKEN=2\n")
    await mkdir(path.join(root, "vendor", "lib", ".git"), { recursive: true })
    const refused = [
      [{ op: "mkdir", path: "../escape" }, /is not a path inside the project/],
      [{ op: "mkdir", path: path.join(base, "escape") }, /is not a path inside the project/],
      [{ op: "mkdir", path: "src/../../escape" }, /is not a path inside the project/],
      [{ op: "mkdir", path: "out/escape" }, /leads outside the project folder/],
      [{ op: "move", path: "src/a.txt", to: "out/a.txt" }, /leads outside the project folder/],
      [{ op: "move", path: "out/secret.txt", to: "stolen.txt" }, /leads outside the project folder/],
      [{ op: "copy", path: "out/secret.txt", to: "stolen.txt" }, /leads outside the project folder/],
      [{ op: "move", path: "src/a.txt", to: ".git/hooks/pre-commit" }, /inside \.git/],
      [{ op: "delete", paths: [".git/config"] }, /inside \.git/],
      [{ op: "delete", paths: [".GIT/config"] }, /inside \.git/],
      [{ op: "move", path: "src/a.txt", to: ".nurel/a.txt" }, /NurelCode's own folder/],
      [{ op: "delete", paths: [".nurel"] }, /NurelCode's own folder/],
      [{ op: "move", path: ".env", to: "env.txt" }, /may hold credentials/],
      [{ op: "copy", path: ".env", to: "env.txt" }, /may hold credentials/],
      [{ op: "delete", paths: [".env"] }, /may hold credentials/],
      [{ op: "move", path: "src/a.txt", to: "server.pem" }, /may hold credentials/],
      // Named in another case: the same file on a disk that ignores case, and refused on any.
      [{ op: "copy", path: ".ENV", to: "leak.txt" }, /may hold credentials/],
      [{ op: "move", path: ".Env", to: "leak.txt" }, /may hold credentials/],
      [{ op: "move", path: "src/a.txt", to: "SERVER.PEM" }, /may hold credentials/],
      [{ op: "copy", path: "src/a.txt", to: ".npmrc" }, /may hold credentials/],
      [{ op: "copy", path: "src/a.txt", to: ".netrc" }, /may hold credentials/],
      [{ op: "copy", path: "src/a.txt", to: ".envrc" }, /may hold credentials/],
      [{ op: "copy", path: "src/a.txt", to: ".git-credentials" }, /may hold credentials/],
      // A folder holding credentials or a repository of its own is never moved to the trash with them.
      [{ op: "delete", paths: ["app"] }, /app holds app\/config\/\.env, which Files leaves alone/],
      [{ op: "delete", paths: ["vendor"] }, /vendor holds vendor\/lib\/\.git, which Files leaves alone/],
      [{ op: "delete", paths: [] }, /names 1 to 1000 paths/],
      [{ op: "chmod", path: "src/a.txt" }, /Unknown file/],
      [{ op: "move", path: "src/a.txt", to: "b.txt", free: "yes" }, /not true or false/],
      [{ op: "restore", entry: "../../etc" }, /does not name a deletion in the trash/],
    ]
    for (const [request, message] of refused) await assert.rejects(op(request), message, JSON.stringify(request))
    assert.equal(await readFile(path.join(base, "outside", "secret.txt"), "utf8"), "secret\n")
    assert.deepEqual((await readdir(path.join(base, "outside"))).sort(), ["secret.txt"])
    assert.equal(await readFile(path.join(root, ".git", "config"), "utf8"), "[core]\n")
    assert.equal(await readFile(path.join(root, ".env"), "utf8"), "KEY=1\n")
    assert.equal(await exists(path.join(root, "stolen.txt")), false)
    assert.equal(await exists(path.join(root, "leak.txt")), false)
    assert.equal(await readFile(path.join(root, "app", "config", ".env"), "utf8"), "TOKEN=2\n")
    assert.ok(await exists(path.join(root, "vendor", "lib", ".git")))
  })

  test(`${way}: a symbolic link is moved, copied and deleted as the link itself`, async (t) => {
    const { base, root } = await project(t)
    const op = make(root)
    await symlink(path.join(base, "outside", "secret.txt"), path.join(root, "src", "link"))
    assert.equal((await op({ op: "move", path: "src/link", to: "moved/link" })).path, "moved/link")
    assert.equal(await readlink(path.join(root, "moved", "link")), path.join(base, "outside", "secret.txt"))
    assert.equal((await op({ op: "copy", path: "moved/link", to: "moved/link", free: true })).path, "moved/link-2")
    assert.ok((await lstat(path.join(root, "moved", "link-2"))).isSymbolicLink())
    const deleted = await op({ op: "delete", paths: ["moved/link"] })
    assert.ok((await lstat(path.join(root, ".nurel", "trash", deleted.batch, "moved", "link"))).isSymbolicLink())
    assert.equal(await readFile(path.join(base, "outside", "secret.txt"), "utf8"), "secret\n", "the link's target is untouched")
  })

  test(`${way}: a copy duplicates a file with its mode, or a folder without .git and .nurel inside, never over anything`, async (t) => {
    const { root } = await project(t)
    const op = make(root)
    await chmod(path.join(root, "src", "a.txt"), 0o640)
    assert.deepEqual(await op({ op: "copy", path: "src/a.txt", to: "src/a.txt", free: true }), { status: "ok", from: "src/a.txt", path: "src/a-2.txt" })
    assert.equal((await stat(path.join(root, "src", "a-2.txt"))).mode & 0o777, 0o640)
    await assert.rejects(op({ op: "copy", path: "src/lib/b.js", to: "src/a.txt" }), { code: "EEXIST", path: "src/a.txt" })
    assert.equal(await readFile(path.join(root, "src", "a.txt"), "utf8"), "a\n")
    await mkdir(path.join(root, "src", "lib", ".git"))
    await writeFile(path.join(root, "src", "lib", ".git", "HEAD"), "ref\n")
    await mkdir(path.join(root, "src", "lib", "deep"))
    await writeFile(path.join(root, "src", "lib", "deep", "c.js"), "c\n")
    assert.deepEqual(await op({ op: "copy", path: "src/lib", to: "copies/lib" }), { status: "ok", from: "src/lib", path: "copies/lib" })
    assert.deepEqual((await readdir(path.join(root, "copies", "lib"))).sort(), ["b.js", "deep"])
    assert.equal(await readFile(path.join(root, "copies", "lib", "deep", "c.js"), "utf8"), "c\n")
    await assert.rejects(op({ op: "copy", path: "src/lib", to: "copies/lib" }), { code: "EEXIST", path: "copies/lib" })
    assert.equal((await op({ op: "copy", path: "src/lib", to: "copies/lib", free: true })).path, "copies/lib-2")
  })

  test(`${way}: delete moves items into one trash batch under their paths, and restore puts them back`, async (t) => {
    const { root } = await project(t)
    const op = make(root)
    await writeFile(path.join(root, "top.txt"), "top\n")
    const deleted = await op({ op: "delete", paths: ["src/a.txt", "src/lib", "src/lib/b.js", "top.txt"] })
    assert.match(deleted.batch, /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[a-f0-9]{4}$/)
    assert.deepEqual(deleted.paths, ["src/a.txt", "src/lib", "top.txt"], "an item inside another listed goes with it")
    const bin = path.join(root, ".nurel", "trash")
    assert.equal(await readFile(path.join(bin, deleted.batch, "src", "a.txt"), "utf8"), "a\n")
    assert.equal(await readFile(path.join(bin, deleted.batch, "src", "lib", "b.js"), "utf8"), "b\n")
    assert.equal(await readFile(path.join(bin, ".gitignore"), "utf8"), "*\n", "the trash stays out of git")
    assert.deepEqual(await readdir(path.join(root, "src")), [])
    // One item first, then the rest of the batch; the folders it left empty in the trash go.
    assert.deepEqual(await op({ op: "restore", entry: `${deleted.batch}/top.txt` }), { status: "ok", paths: ["top.txt"] })
    assert.equal(await readFile(path.join(root, "top.txt"), "utf8"), "top\n")
    assert.deepEqual((await op({ op: "restore", entry: deleted.batch })).paths.sort(), ["src/a.txt", "src/lib"])
    assert.equal(await readFile(path.join(root, "src", "lib", "b.js"), "utf8"), "b\n")
    assert.deepEqual(await batches(root), [], "an emptied batch is gone")
    await assert.rejects(op({ op: "restore", entry: deleted.batch }), /is not in the trash/)
  })

  test(`${way}: a restore never overwrites: refused whole unless given free names, and merged into a folder made again meanwhile`, async (t) => {
    const { root } = await project(t)
    const op = make(root)
    const deleted = await op({ op: "delete", paths: ["src"] })
    await mkdir(path.join(root, "src"))
    await writeFile(path.join(root, "src", "a.txt"), "new a\n")
    await writeFile(path.join(root, "src", "other.txt"), "other\n")
    await assert.rejects(op({ op: "restore", entry: deleted.batch }), { code: "EEXIST", path: "src/a.txt" })
    assert.equal(await exists(path.join(root, "src", "lib")), false, "a refused restore moves nothing")
    assert.deepEqual((await op({ op: "restore", entry: deleted.batch, free: true })).paths.sort(), ["src/a-2.txt", "src/lib"])
    assert.equal(await readFile(path.join(root, "src", "a.txt"), "utf8"), "new a\n")
    assert.equal(await readFile(path.join(root, "src", "a-2.txt"), "utf8"), "a\n")
    assert.equal(await readFile(path.join(root, "src", "lib", "b.js"), "utf8"), "b\n")
    assert.equal(await readFile(path.join(root, "src", "other.txt"), "utf8"), "other\n")
  })
}

test("the trash drops batches older than its days, and the oldest while it is over its size, never the newest", async (t) => {
  const { root } = await project(t)
  const bin = path.join(root, ".nurel", "trash")
  const old = `${new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString().replace(/[:.]/g, "-")}-aaaa`
  const recent = `${new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString().replace(/[:.]/g, "-")}-bbbb`
  for (const batch of [old, recent]) {
    await mkdir(path.join(bin, batch, "x"), { recursive: true })
    await writeFile(path.join(bin, batch, "x", "file.txt"), "12345")
  }
  await mkdir(path.join(bin, "not-a-batch"), { recursive: true })
  const first = await fileOp(root, { op: "delete", paths: ["src/a.txt"] })
  assert.deepEqual((await readdir(bin)).sort(), [".gitignore", recent, first.batch, "not-a-batch"].sort(), "a week-old batch went; what is not a batch stays")
  // Over the limit the oldest batches go; the newest stays even when it alone is over it.
  const second = await fileOp(root, { op: "delete", paths: ["src/lib"] }, { trash: { ...TRASH, bytes: 3 } })
  assert.deepEqual((await readdir(bin)).sort(), [".gitignore", second.batch, "not-a-batch"].sort())
  assert.equal(await readFile(path.join(bin, second.batch, "src", "lib", "b.js"), "utf8"), "b\n")
})

test("the current deletion is the sole protected trash batch even when a retained batch has a later timestamp", async (t) => {
  const { root } = await project(t)
  const bin = path.join(root, ".nurel", "trash")
  // A moved trash folder or a clock correction can leave an older deletion with a later
  // name. It must not get the extra protection that belongs to this deletion alone.
  const future = "2099-01-01T00-00-00-000Z-ffff"
  await mkdir(path.join(bin, future), { recursive: true })
  await writeFile(path.join(bin, future, "file.txt"), "12345")
  const deleted = await fileOp(root, { op: "delete", paths: ["src/a.txt"] }, { trash: { ...TRASH, bytes: 3 } })
  assert.deepEqual((await readdir(bin)).sort(), [".gitignore", deleted.batch].sort())
  assert.equal(await readFile(path.join(bin, deleted.batch, "src", "a.txt"), "utf8"), "a\n")
})

test("a scope keeps every operation inside its folder, which itself is never moved or deleted", async (t) => {
  const { root } = await project(t)
  const scoped = (request) => fileOp(root, request, { scope: "src" })
  assert.equal((await scoped({ op: "mkdir", path: "src/new/deeper" })).path, "src/new/deeper")
  assert.equal((await scoped({ op: "move", path: "src/a.txt", to: "src/new/a.txt" })).path, "src/new/a.txt")
  await symlink(path.join(root, "docs-elsewhere"), path.join(root, "src", "away")).then(() => mkdir(path.join(root, "docs-elsewhere")))
  for (const request of [{ op: "mkdir", path: "other" }, { op: "move", path: "src/new/a.txt", to: "a.txt" }, { op: "move", path: "src/new/a.txt", to: "src/away/a.txt" },
    { op: "copy", path: "src/lib/b.js", to: "docs/b.js" }, { op: "delete", paths: ["src"] }, { op: "move", path: "src", to: "src/../moved" }]) await assert.rejects(scoped(request), JSON.stringify(request))
  assert.equal(await exists(path.join(root, "other")), false)
  assert.equal(await exists(path.join(root, "docs")), false, "no folder is made outside the scope")
  assert.equal(await exists(path.join(root, "docs-elsewhere", "a.txt")), false, "a link inside the scope does not lead out of it")
  const deleted = await scoped({ op: "delete", paths: ["src/new"] })
  await rm(path.join(root, "src"), { recursive: true })
  await mkdir(path.join(root, "src"))
  assert.deepEqual(await scoped({ op: "restore", entry: deleted.batch }), { status: "ok", paths: ["src/new"] })
})

test("the panel attached from elsewhere carries out each operation on the server through its hidden session", async (t) => {
  const { root } = await project(t)
  const hooks = await inlineCommandsPlugin({ directory: root, client: { tui: { publish: async () => {}, showToast: async () => {} },
    session: { get: async () => ({ data: { id: "ses_files", title: FILE_REQUESTS.session } }) } } }, { workspace: root, coordinator: "nurel", chatAgents: [] })
  const send = async (_title, text) => {
    const output = { message: { id: "msg_files", sessionID: "ses_files", role: "user" }, parts: [{ type: "text", text }] }
    return hooks["chat.message"]({ sessionID: "ses_files", messageID: "msg_files" }, output).then(() => ({ stored: true }), () => ({ refused: true }))
  }
  const files = remoteFiles(send, async (relative) => ({ kind: "text", text: await readFile(path.join(root, relative), "utf8") }))
  assert.equal((await files.op({ op: "mkdir", path: "docs" })).path, "docs")
  assert.equal((await files.op({ op: "move", path: "src/a.txt", to: "docs/a.txt" })).path, "docs/a.txt")
  await assert.rejects(files.op({ op: "copy", path: "src/lib/b.js", to: "docs/a.txt" }), { code: "EEXIST", path: "docs/a.txt" })
  const deleted = await files.op({ op: "delete", paths: ["docs/a.txt"] })
  assert.equal(await exists(path.join(root, "docs", "a.txt")), false)
  assert.deepEqual((await files.op({ op: "restore", entry: deleted.batch })).paths, ["docs/a.txt"])
  assert.equal(await readFile(path.join(root, "docs", "a.txt"), "utf8"), "a\n")
  await assert.rejects(files.op({ op: "delete", paths: [".git"] }), /inside \.git/)
})

test("the trash is only ever a folder of the project's own: a link at .nurel or its trash refuses a delete before anything is written", async (t) => {
  const outside = await project(t)
  await rm(path.join(outside.root, ".nurel"), { recursive: true })
  await symlink(path.join(outside.base, "outside"), path.join(outside.root, ".nurel"))
  await assert.rejects(fileOp(outside.root, { op: "delete", paths: ["src/a.txt"] }), /The trash \(\.nurel\/trash\) is not a folder of the project's own; nothing was deleted/)
  assert.deepEqual(await readdir(path.join(outside.base, "outside")), ["secret.txt"])
  assert.equal(await readFile(path.join(outside.root, "src", "a.txt"), "utf8"), "a\n")
  const git = await project(t)
  await symlink("../.git", path.join(git.root, ".nurel", "trash"))
  await assert.rejects(fileOp(git.root, { op: "delete", paths: ["src/a.txt"] }), /nothing was deleted/)
  await assert.rejects(fileOp(git.root, { op: "restore", entry: "2026-10-29T00-00-00-000Z-abcd" }), /nothing was restored/)
  assert.deepEqual(await readdir(path.join(git.root, ".git")), ["config"])
  assert.equal(await readFile(path.join(git.root, "src", "a.txt"), "utf8"), "a\n")
})

test("a scoped restore never follows a trashed link: a link deleted where the scope's folder now is stays in the trash", async (t) => {
  const { base, root } = await project(t)
  await symlink(path.join(base, "outside"), path.join(root, "docs"))
  const deleted = await fileOp(root, { op: "delete", paths: ["docs"] })
  await mkdir(path.join(root, "docs"))
  await assert.rejects(fileOp(root, { op: "restore", entry: deleted.batch }, { scope: "docs" }), /docs was not a folder; restore it from the folder that holds it/)
  assert.deepEqual(await readdir(path.join(base, "outside")), ["secret.txt"])
  assert.deepEqual(await readdir(path.join(root, "docs")), [])
  assert.equal(await readlink(path.join(root, ".nurel", "trash", deleted.batch, "docs")), path.join(base, "outside"))
})

test("moves to one name at once: one takes it, every other is refused as taken, and no file is lost", async (t) => {
  const { root } = await project(t)
  const names = Array.from({ length: 16 }, (_, at) => `source-${at}.txt`)
  await Promise.all(names.map((name) => writeFile(path.join(root, name), `${name}\n`)))
  await mkdir(path.join(root, "one"))
  await mkdir(path.join(root, "two"))
  const results = await Promise.allSettled([...names.map((name) => fileOp(root, { op: "move", path: name, to: "chosen.txt" })),
    ...["one", "two"].map((name) => fileOp(root, { op: "move", path: name, to: "folder" }))])
  assert.equal(results.slice(0, 16).filter((result) => result.status === "fulfilled").length, 1)
  assert.equal(results.slice(16).filter((result) => result.status === "fulfilled").length, 1)
  assert.ok(results.filter((result) => result.status === "rejected").every((result) => result.reason.code === "EEXIST"))
  const left = await Promise.all(names.map((name) => readFile(path.join(root, name), "utf8").catch(() => undefined)))
  assert.deepEqual([...left.filter(Boolean), await readFile(path.join(root, "chosen.txt"), "utf8")].sort(), names.map((name) => `${name}\n`).sort())
  assert.equal([await exists(path.join(root, "one")), await exists(path.join(root, "two"))].filter(Boolean).length, 1)
})
