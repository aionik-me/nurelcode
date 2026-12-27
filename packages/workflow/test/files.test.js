import { test } from "node:test"
import assert from "node:assert/strict"
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { localAccess, resolveInside, openLocal, checkNewFile, saveFile, localSizes, diskText } from "../src/files.js"
import { removeLast } from "./fixtures/remove-last.js"

async function project(t) {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-files-")))
  removeLast(t, base)
  const root = path.join(base, "project")
  await mkdir(path.join(root, "src"), { recursive: true })
  await mkdir(path.join(root, ".git"))
  await mkdir(path.join(root, ".nurel", "worktrees", "coder-1"), { recursive: true })
  await writeFile(path.join(root, "src", "main.js"), "console.log(1)\n")
  await writeFile(path.join(root, ".git", "config"), "[core]\n")
  await writeFile(path.join(base, "outside.txt"), "secret\n")
  return { base, root }
}

test("the guard keeps paths inside the project and out of .git, through symlinks", async (t) => {
  const { base, root } = await project(t)
  // These spellings need real folders on a case-sensitive filesystem, as well as on macOS.
  await mkdir(path.join(root, ".GIT"), { recursive: true })
  await mkdir(path.join(root, ".NUREL", "worktrees", "coder-1"), { recursive: true })
  await symlink(path.join(base, "outside.txt"), path.join(root, "escape.txt"))
  await symlink(base, path.join(root, "up"))
  await symlink(path.join(root, ".git", "config"), path.join(root, "gitlink"))
  await symlink(path.join(root, "src", "main.js"), path.join(root, "alias.js"))
  assert.deepEqual(await resolveInside(root, "src/main.js"), { real: path.join(root, "src", "main.js"), harness: false })
  assert.equal((await resolveInside(root, "alias.js")).real, path.join(root, "src", "main.js"), "a symlink inside the project resolves to its target")
  assert.equal((await resolveInside(root, "src/new.txt")).real, path.join(root, "src", "new.txt"), "a new file resolves through its folder")
  await assert.rejects(resolveInside(root, "../outside.txt"), /is outside the project folder/)
  await assert.rejects(resolveInside(root, "src/../../outside.txt"), /is outside the project folder/)
  await assert.rejects(resolveInside(root, path.join(base, "outside.txt")), /is not a path inside the project/)
  await assert.rejects(resolveInside(root, ""), /is not a path inside the project/)
  await assert.rejects(resolveInside(root, "."), /is outside the project folder/, "the project folder itself is not a file to write")
  await assert.rejects(resolveInside(root, "escape.txt"), /leads outside the project folder/)
  await assert.rejects(resolveInside(root, "up/outside.txt"), /leads outside the project folder/)
  await assert.rejects(resolveInside(root, ".git/config"), /is inside \.git/)
  await assert.rejects(resolveInside(root, ".GIT/config"), /is inside \.git|outside/i)
  await assert.rejects(resolveInside(root, "gitlink"), /is inside \.git/, "a symlink into .git is refused too")
  await mkdir(path.join(root, "vendor", "lib", ".git"), { recursive: true })
  await assert.rejects(resolveInside(root, "vendor/lib/.git/HEAD"), /is inside \.git/, "a nested repository's .git too, even for a new file")
  await assert.rejects(resolveInside(root, "src/.git"), /is inside \.git/)
  await assert.rejects(resolveInside(root, "missing/new.txt"), /The folder missing does not exist/)
  assert.ok((await resolveInside(root, "..name")).real.endsWith("..name"), "a name starting with two dots is still inside")
  assert.equal((await resolveInside(root, ".nurel/worktrees/coder-1/a.js")).harness, true)
  assert.equal((await resolveInside(root, ".NUREL/worktrees/coder-1/a.js")).harness, true, "harness folders match in any case, as macOS folders do")
  assert.equal((await resolveInside(path.join(root, ".nurel", "worktrees", "coder-1"), "a.js")).harness, true, "a project inside a harness folder is one too")
})

test("saving is atomic, keeps the file's mode and leaves no temporary file", async (t) => {
  const { root } = await project(t)
  const file = path.join(root, "src", "main.js")
  await chmod(file, 0o750)
  await saveFile(root, "src/main.js", "console.log(2)\n", { expected: "console.log(1)\n" })
  assert.equal(await readFile(file, "utf8"), "console.log(2)\n")
  assert.equal((await stat(file)).mode & 0o7777, 0o750)
  assert.deepEqual(await readdir(path.join(root, "src")), ["main.js"])
})

test("saving through a symlink inside the project writes its target and keeps the link", async (t) => {
  const { root } = await project(t)
  await symlink(path.join(root, "src", "main.js"), path.join(root, "alias.js"))
  await saveFile(root, "alias.js", "changed\n", { expected: "console.log(1)\n" })
  assert.equal(await readFile(path.join(root, "src", "main.js"), "utf8"), "changed\n")
  assert.ok((await lstat(path.join(root, "alias.js"))).isSymbolicLink())
})

test("a file that changed or vanished on disk since it was opened is not overwritten", async (t) => {
  const { root } = await project(t)
  const file = path.join(root, "src", "main.js")
  await writeFile(file, "someone else\n")
  await assert.rejects(saveFile(root, "src/main.js", "mine\n", { expected: "console.log(1)\n" }), { code: "ECHANGED", message: /changed on disk since you opened it; not saved/ })
  assert.equal(await readFile(file, "utf8"), "someone else\n")
  await rm(file)
  await assert.rejects(saveFile(root, "src/main.js", "mine\n", { expected: "someone else\n" }), /was deleted on disk/)
  await assert.rejects(stat(file), { code: "ENOENT" })
  assert.deepEqual(await readdir(path.join(root, "src")), [], "no temporary file is left behind")
})

test("an agent's edit that lands while a save is being written is kept, and the save refused", async (t) => {
  const { root } = await project(t)
  const file = path.join(root, "src", "main.js")
  // A large save writes its temporary file over many turns: the edit lands once it has begun.
  const saving = saveFile(root, "src/main.js", "x".repeat(32 * 1024 * 1024), { expected: "console.log(1)\n" })
  const begun = async () => (await readdir(path.join(root, "src"))).some((name) => name.endsWith(".nurel-save"))
  while (!await begun()) await new Promise((resolve) => setImmediate(resolve))
  await writeFile(file, "the agent's edit\n")
  await assert.rejects(saving, { code: "ECHANGED", message: /changed on disk since you opened it; not saved/ })
  assert.equal(await readFile(file, "utf8"), "the agent's edit\n")
  assert.deepEqual(await readdir(path.join(root, "src")), ["main.js"], "no temporary file is left behind")
})

test("a user who chose to overwrite a changed file replaces it, still only inside the guard", async (t) => {
  const { root } = await project(t)
  const file = path.join(root, "src", "main.js")
  await writeFile(file, "someone else\n")
  await saveFile(root, "src/main.js", "mine\n", { expected: "console.log(1)\n", overwrite: true })
  assert.equal(await readFile(file, "utf8"), "mine\n")
  await rm(file)
  await saveFile(root, "src/main.js", "again\n", { expected: "mine\n", overwrite: true })
  assert.equal(await readFile(file, "utf8"), "again\n", "a file deleted meanwhile is written again")
  await assert.rejects(saveFile(root, ".git/config", "x\n", { overwrite: true }), /inside \.git/)
  await assert.rejects(saveFile(root, ".nurel/worktrees/coder-1/a.js", "x\n", { overwrite: true }), /confirm before saving there/)
  assert.deepEqual(await readdir(path.join(root, "src")), ["main.js"])
})

test("a new file is created only where nothing exists yet", async (t) => {
  const { root } = await project(t)
  await checkNewFile(root, "src/notes.md")
  await saveFile(root, "src/notes.md", "# Notes\n")
  assert.equal(await readFile(path.join(root, "src", "notes.md"), "utf8"), "# Notes\n")
  await assert.rejects(checkNewFile(root, "src/notes.md"), /already exists/)
  await assert.rejects(saveFile(root, "src/notes.md", "again\n"), /now exists on disk; not saved/)
  assert.equal(await readFile(path.join(root, "src", "notes.md"), "utf8"), "# Notes\n")
  await assert.rejects(checkNewFile(root, "../escape.md"), /outside the project folder/)
  await assert.rejects(checkNewFile(root, ".git/hooks-new"), /inside \.git/)
  assert.deepEqual((await readdir(path.join(root, "src"))).sort(), ["main.js", "notes.md"])
})

test("saving inside .nurel needs an explicit confirmation", async (t) => {
  const { root } = await project(t)
  await assert.rejects(saveFile(root, ".nurel/worktrees/coder-1/a.js", "x\n"), /harness folder \(\.nurel\); confirm before saving there/)
  await assert.rejects(stat(path.join(root, ".nurel", "worktrees", "coder-1", "a.js")), { code: "ENOENT" })
  assert.equal((await saveFile(root, ".nurel/worktrees/coder-1/a.js", "x\n", { allowHarness: true })).harness, true)
  assert.equal(await readFile(path.join(root, ".nurel", "worktrees", "coder-1", "a.js"), "utf8"), "x\n")
})

test("the runtime's own folder on disk, which Files leaves out of the runtime's listing, still leaves the folder shared and untouched", async (t) => {
  const { root } = await project(t)
  await mkdir(path.join(root, ".opencode", "plans"), { recursive: true })
  await writeFile(path.join(root, ".opencode", "package.json"), "{}\n")
  assert.deepEqual(await localAccess(root, ["src", ".nurel"]), { writable: true, local: true })
  assert.deepEqual(await localAccess(root, ["src", ".nurel", ".opencode"]), { writable: true, local: true }, "a runtime that still lists it compares alike")
  assert.deepEqual((await readdir(path.join(root, ".opencode"))).sort(), ["package.json", "plans"])
  assert.equal(await readFile(path.join(root, ".opencode", "package.json"), "utf8"), "{}\n")
})

test("this machine shares the runtime's folder only when it exists here with the names the runtime listed", async (t) => {
  const { base, root } = await project(t)
  assert.deepEqual(await localAccess(root, ["src", ".nurel"]), { writable: true, local: true }, ".git is not listed by the runtime")
  const elsewhere = await localAccess(path.join(base, "missing"), ["src"])
  assert.equal(elsewhere.writable, false)
  assert.match(elsewhere.reason, /is not on this machine; the runtime runs elsewhere\. Saving needs nurelcode running on the machine that holds the files, for example over SSH in tmux\./)
  // A folder at the runtime's path that is not its folder (another machine's at the same path) does
  // not hold the project's files: nothing at a path in it is taken for the runtime's file.
  const differs = await localAccess(root, ["src", ".nurel", "other"])
  assert.match(differs.reason, /is not the folder the runtime lists/)
  assert.equal(differs.local, undefined)
  assert.equal(elsewhere.local, undefined)
  assert.equal((await localAccess(root, ["src", "src"])).writable, false, "a duplicate cannot stand in for the missing harness folder")
  assert.equal((await localAccess(root, [".nurel", ".nurel"])).writable, false, "a duplicate cannot stand in for the missing source folder")
  await writeFile(path.join(root, ".README.md.0a1b2c3d.nurel-save"), "")
  assert.deepEqual(await localAccess(root, ["src", ".nurel", ".other.ffffffff.nurel-save"]), { writable: true, local: true }, "a save in progress on either side is not a difference")
  assert.equal((await localAccess("", [])).writable, false)
})

test("an unreadable local folder cannot match an empty runtime listing", async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-unreadable-folder-")))
  t.after(async () => {
    await chmod(root, 0o700)
    await rm(root, { recursive: true, force: true })
  })
  await chmod(root, 0)
  const denied = await readdir(root).then(() => undefined, (error) => error)
  if (!denied) return t.skip("This process can read a directory with no read permissions")
  assert.equal(denied.code, "EACCES", "the real directory read is denied")
  assert.equal((await localAccess(root, [])).writable, false)
})

test("a file opens for editing only as plain UTF-8 text that matches what the runtime read", async (t) => {
  const { root } = await project(t)
  assert.deepEqual(await openLocal(root, "src/main.js", "console.log(1)", 1024), { text: "console.log(1)\n", harness: false }, "the runtime's trimmed text matches")
  assert.match((await openLocal(root, "src/main.js", "something else", 1024)).reason, /differs from what the runtime read/)
  await writeFile(path.join(root, "image.bin"), Buffer.from([1, 0, 2]))
  assert.match((await openLocal(root, "image.bin", undefined, 1024)).reason, /is binary/)
  await writeFile(path.join(root, "latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9]))
  assert.match((await openLocal(root, "latin1.txt", undefined, 1024)).reason, /not UTF-8 text/)
  await writeFile(path.join(root, "big.txt"), "x".repeat(2048))
  assert.match((await openLocal(root, "big.txt", undefined, 1024)).reason, /is 2\.0 KB; the editor opens files up to 1\.0 KB/)
  assert.match((await openLocal(root, "src", undefined, 1024)).reason, /not a regular file/)
  assert.match((await openLocal(root, "src/absent.js", "", 1024)).reason, /is not on this machine/)
  assert.match((await openLocal(root, ".git/config", undefined, 1024)).reason, /inside \.git/)
})

test("sizes come from this machine's files; folders have none", async (t) => {
  const { root } = await project(t)
  const sizes = await localSizes(root, ["src/main.js", "src", "gone.txt"])
  assert.deepEqual([...sizes], [["src/main.js", 15], ["src", undefined], ["gone.txt", undefined]])
})

test("revert reads the file on disk through the guard, and a save after it expects that text", async (t) => {
  const { root } = await project(t)
  await writeFile(path.join(root, "src", "main.js"), "someone else\n")
  const disk = await diskText(root, "src/main.js")
  assert.equal(disk, "someone else\n")
  await saveFile(root, "src/main.js", "mine\n", { expected: disk })
  assert.equal(await readFile(path.join(root, "src", "main.js"), "utf8"), "mine\n")
  assert.equal(await diskText(root, "src/gone.js"), undefined, "a file not on disk reads as gone")
  await assert.rejects(diskText(root, "../outside.txt"), /outside the project/)
  await assert.rejects(diskText(root, ".git/config"), /inside \.git/)
})
