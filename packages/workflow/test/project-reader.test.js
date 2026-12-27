import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rename, stat, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { loadRegistry, projectReader, saveRegistry } from "../src/registry.js"
import { removeLast } from "./fixtures/remove-last.js"

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-project-reader-"))
  removeLast(t, directory)
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, { version: 1, main: "fixture/one", specialists: {}, providers: {
    fixture: { kind: "openai-compatible", baseURL: "http://fixture.invalid/v1", models: {
      one: { id: "one", tools: true }, two: { id: "two", tools: true },
    } },
  } })
  return { directory, filename }
}

test("a project's cached reader follows an atomic replacement that preserves modification time and size", async (t) => {
  const project = await fixture(t)
  await utimes(project.filename, 1000000000, 1000000000)
  const read = projectReader(project.filename, project.directory)
  assert.equal((await read()).main, "fixture/one")
  const before = await stat(project.filename)
  const replacement = path.join(project.directory, "replacement.json")
  await saveRegistry(replacement, { ...await loadRegistry(project.filename), main: "fixture/two" })
  await utimes(replacement, 1000000000, 1000000000)
  await rename(replacement, project.filename)
  const after = await stat(project.filename)
  assert.deepEqual([after.mtimeMs, after.size], [before.mtimeMs, before.size])
  assert.notEqual(after.ino, before.ino, "an actual replacement, with a different inode")
  assert.equal((await loadRegistry(project.filename, project.directory)).main, "fixture/two")
  assert.equal((await read()).main, "fixture/two", "the next request uses the replacement registry")
})

test("a project's cached reader recovers from an unsuccessful load when repaired contents keep modification time and size", async (t) => {
  const project = await fixture(t)
  const contents = await readFile(project.filename)
  // A real parse failure exercises the reader's failed-load path on every platform and user ID.
  await writeFile(project.filename, Buffer.alloc(contents.length, 0x20))
  await utimes(project.filename, 1000000000, 1000000000)
  const read = projectReader(project.filename, project.directory)
  await assert.rejects(loadRegistry(project.filename, project.directory), (error) => error.code === "EREGISTRY" && error.message.includes(`${project.filename} cannot be used: it is not valid JSON`))
  assert.equal(await read(), undefined)
  const before = await stat(project.filename)
  await writeFile(project.filename, contents)
  await utimes(project.filename, 1000000000, 1000000000)
  const after = await stat(project.filename)
  assert.deepEqual([after.mtimeMs, after.size, after.ino], [before.mtimeMs, before.size, before.ino])
  assert.equal((await loadRegistry(project.filename, project.directory)).main, "fixture/one")
  assert.equal((await read())?.main, "fixture/one", "a failed load must not make the reader permanently unavailable")
})
