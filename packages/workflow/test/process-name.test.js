import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { namedRuntime } from "../src/runtime.js"
import { removeLast } from "./fixtures/remove-last.js"

test("the private runtime starts as nurelcode, a hard link to the untouched binary; other runtimes start as they are", async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-named-")))
  removeLast(t, root)
  const folder = path.join(root, "runtime")
  const binary = path.join(folder, "node_modules/opencode-ai/bin/opencode.exe")
  await mkdir(path.dirname(binary), { recursive: true })
  await writeFile(binary, "#!/bin/sh\necho 1.19.3\n", { mode: 0o755 })
  await mkdir(path.join(folder, "node_modules/.bin"), { recursive: true })
  const launcher = path.join(folder, "node_modules/.bin/opencode")
  await symlink("../opencode-ai/bin/opencode.exe", launcher)
  const named = await namedRuntime(launcher, folder)
  assert.equal(named, path.join(folder, "bin", "nurelcode"))
  assert.equal((await stat(named)).ino, (await stat(binary)).ino, "the same file under another name")
  assert.equal(await namedRuntime(launcher, folder), named, "an up-to-date link is reused")
  // An updated runtime is a new file: the link follows it.
  await rm(binary)
  await writeFile(binary, "#!/bin/sh\necho 1.20.0\n", { mode: 0o755 })
  assert.equal((await stat(await namedRuntime(launcher, folder))).ino, (await stat(binary)).ino)
  const elsewhere = path.join(root, "opencode")
  await writeFile(elsewhere, "#!/bin/sh\n", { mode: 0o755 })
  assert.equal(await namedRuntime(elsewhere, folder), elsewhere, "a runtime outside the private folder starts as it is")
  assert.equal(await namedRuntime(path.join(root, "missing"), folder), path.join(root, "missing"))
})
