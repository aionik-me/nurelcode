import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, realpath, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { removeLast } from "./fixtures/remove-last.js"

const execute = promisify(execFile)

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-git-scope-"))
  removeLast(t, directory)
  return directory
}

async function selected(directory, name) {
  await mkdir(path.dirname(path.join(directory, name)), { recursive: true })
  await writeFile(path.join(directory, name), "selected Git fixture; never executed\n", { mode: 0o755 })
  return realpath(path.join(directory, name))
}

async function prepare(directory, git, options = {}) {
  const environment = { ...process.env, NUREL_GIT: git, PATH: (options.search ?? []).join(path.delimiter) }
  delete environment.NODE_OPTIONS
  delete environment.NODE_TEST_CONTEXT
  const result = await execute(process.execPath, ["--input-type=module", "-e",
    `import { gitPathFolder } from ${JSON.stringify(new URL("../src/git-binary.js", import.meta.url).href)};
const folders = await Promise.all(Array.from({ length: ${options.count ?? 1} }, () => gitPathFolder(${JSON.stringify(path.join(directory, "shared-bin"))}, { directory: ${JSON.stringify(options.workspace ?? directory)} })));
process.stdout.write(JSON.stringify({ folders }) + "\\n");`], { cwd: directory, env: environment })
    .then(result => ({ code: 0, ...result }), error => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }))
  assert.equal(result.code, 0, result.stderr)
  return JSON.parse(result.stdout).folders
}

async function target(folder) {
  return realpath(path.join(folder, "git")).catch(() => undefined)
}

test("an absolute Git choice resolves without executing it", async t => {
  const directory = await fixture(t)
  const git = await selected(directory, "first-git")
  assert.equal(await target((await prepare(directory, git))[0]), git)
})

test("a named Git override resolves from the runtime's original PATH", async t => {
  const directory = await fixture(t)
  const git = await selected(directory, "search/custom-git")
  assert.equal(await target((await prepare(directory, "custom-git", { search: [path.join(directory, "search")] }))[0]), git)
})

test("a relative Git override resolves inside the selected runtime workspace", async t => {
  const directory = await fixture(t)
  const git = await selected(directory, "workspace/tools/custom-git")
  assert.equal(await target((await prepare(directory, "./tools/custom-git", { workspace: path.join(directory, "workspace") }))[0]), git)
})

test("another launch cannot retarget an earlier launch's Git choice", async t => {
  const directory = await fixture(t)
  const first = await selected(directory, "first-git")
  const second = await selected(directory, "second-git")
  const firstFolder = (await prepare(directory, first))[0]
  const secondFolder = (await prepare(directory, second))[0]
  assert.equal(await target(firstFolder), first)
  assert.equal(await target(secondFolder), second)
  assert.notEqual(firstFolder, secondFolder)
})

test("the literal git choice keeps the existing PATH without making a folder", async t => {
  const directory = await fixture(t)
  assert.equal((await prepare(directory, "git"))[0], null)
  await assert.rejects(stat(path.join(directory, "shared-bin")), { code: "ENOENT" })
})

test("concurrent preparation of one Git choice is idempotent", async t => {
  const directory = await fixture(t)
  const git = await selected(directory, "first-git")
  const folders = await prepare(directory, git, { count: 8 })
  assert.equal(new Set(folders).size, 1)
  assert.equal(await target(folders[0]), git)
})

test("repeated preparation keeps the same immutable Git folder", async t => {
  const directory = await fixture(t)
  const git = await selected(directory, "first-git")
  const first = (await prepare(directory, git))[0]
  const second = (await prepare(directory, git))[0]
  assert.equal(first, second)
  assert.equal(await target(first), git)
})
