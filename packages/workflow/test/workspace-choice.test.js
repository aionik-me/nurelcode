import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readdir, realpath, rename, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import { findProject } from "../src/project-root.js"
import { chooseWorkspace } from "../src/workspace-choice.js"
import { removeLast } from "./fixtures/remove-last.js"

async function project(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-choice-")))
  removeLast(t, root)
  const parent = path.join(root, "project")
  const child = path.join(parent, "empty")
  await mkdir(child, { recursive: true })
  await mkdir(path.join(parent, ".nurel"))
  const link = path.join(root, "alias")
  await symlink(child, link)
  return { parent, child, link, found: await findProject(link) }
}

async function prompt(box) {
  const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode(on) { this.isRaw = on } })
  const output = Object.assign(new PassThrough(), { isTTY: true })
  const ready = Promise.withResolvers()
  output.once("data", (chunk) => ready.resolve(chunk.toString()))
  const result = chooseWorkspace(box.link, box.found, { input, output })
  const menu = await Promise.race([ready.promise, result])
  assert.ok(menu.includes(box.child) && menu.includes(box.parent))
  assert.equal(input.isRaw, true)
  return { input, menu, result }
}

test("the choice requires a selection, respects canonical paths, and releases input without creating project state", async (t) => {
  const box = await project(t)
  for (const [key, expected] of [["1\r", box.child], ["2\r", box.parent], ["\x1b", undefined], ["\x1b\x1b", undefined], ["\x03", undefined]]) {
    const view = await prompt(box)
    view.input.write("\r")
    view.input.write("9\r")
    view.input.write(key)
    assert.equal(await view.result, expected)
    assert.equal(view.input.isRaw, false)
    assert.equal(view.input.listenerCount("data"), 0)
    assert.deepEqual(await readdir(box.child), [])
    assert.deepEqual(await readdir(path.join(box.parent, ".nurel")), [])
  }
  await assert.rejects(chooseWorkspace(box.link, box.found, { input: new PassThrough() }), /--workspace/)
})

test("shared Git is explicit and a new nested checkout invalidates a pending choice", async (t) => {
  const box = await project(t)
  execFileSync("git", ["init", "-q", box.parent])
  const view = await prompt(box)
  assert.match(view.menu, /shares Git/)
  execFileSync("git", ["init", "-q", box.child])
  view.input.write("2\r")
  await assert.rejects(view.result, /changed/)
  assert.deepEqual(await findProject(box.link), { folder: box.child })
  assert.deepEqual(await readdir(box.child), [".git"])
})

test("a folder replaced at the same path cannot inherit the pending choice", async (t) => {
  const box = await project(t)
  const view = await prompt(box)
  await rename(box.child, box.child + "-old")
  await mkdir(box.child)
  view.input.write("1\r")
  await assert.rejects(view.result, /changed/)
})

test("switching branches on the same commit invalidates the parent choice", async (t) => {
  const box = await project(t)
  const git = (...args) => execFileSync("git", ["-C", box.parent, ...args])
  git("init", "-q", "-b", "main")
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "base")
  const view = await prompt(box)
  git("switch", "-qc", "other")
  view.input.write("2\r")
  await assert.rejects(view.result, /changed/)
  assert.equal(git("branch", "--show-current").toString().trim(), "other")
})
