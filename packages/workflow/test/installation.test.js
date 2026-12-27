import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, readdir, symlink, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { installation, installRelease } from "../src/installation.js"
import { launcherScript, readLauncher } from "../src/shortcut.js"
import { removeLast } from "./fixtures/remove-last.js"

const run = promisify(execFile)

async function fixture(t) {
  const home = await mkdtemp(path.join(tmpdir(), "installation-"))
  removeLast(t, home)
  const root = path.join(home, "old checkout")
  const searchPath = path.join(home, "bin")
  const main = path.join(searchPath, "nurelcode")
  const short = path.join(searchPath, "ncode")
  const registry = path.join(root, ".nurel/workflow.json")
  const settings = { entry: path.join(root, "packages/workflow/src/entry.js"), node: process.execPath, runtime: process.execPath, registry, short: "ncode" }
  await mkdir(path.dirname(registry), { recursive: true })
  await mkdir(searchPath)
  await writeFile(registry, '{"version":1}')
  const original = launcherScript(settings)
  for (const file of [main, short]) await writeFile(file, original, { mode: 0o755 })
  return { home, root, searchPath, main, short, registry, original, settings }
}

test("uninstall previews, preserves data and ignores a shortcut now owned by another checkout", async (t) => {
  const box = await fixture(t)
  const other = launcherScript({ ...box.settings, entry: path.join(box.home, "other/entry.js") })
  await writeFile(box.short, other)
  assert.match(await installation("uninstall", { check: true }, box), /Remove these managed commands/)
  assert.equal(await readFile(box.main, "utf8"), box.original)
  await installation("uninstall", { yes: true }, box)
  await assert.rejects(readFile(box.main), { code: "ENOENT" })
  assert.equal(await readFile(box.short, "utf8"), other)
  assert.equal(await readFile(box.registry, "utf8"), '{"version":1}')
  assert.match(await installation("uninstall", { yes: true }, box), /No managed launchers/)
})

test("a symlink in the launcher pair cannot remove its target or strand the main command", async (t) => {
  const box = await fixture(t)
  const target = path.join(box.home, "protected")
  await writeFile(target, box.original)
  await unlink(box.short)
  await symlink(target, box.short)
  await assert.rejects(installation("uninstall", { yes: true }, box), /link/)
  assert.equal(await readFile(box.main, "utf8"), box.original)
  assert.equal(await readFile(target, "utf8"), box.original)
})

test("migration refuses unrelated or untagged history and a broken candidate, then moves both commands to a verified tag", async (t) => {
  const box = await fixture(t)
  const source = path.join(box.home, "releases")
  await mkdir(source)
  const git = async (...args) => (await run("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: source })).stdout.trim()
  await git("init", "-b", "main")
  const file = path.join(source, "packages/workflow/src/entry.js")
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(path.join(source, "package.json"), '{"version":"1.0.0"}')
  await writeFile(file, "process.exit(1)")
  await git("add", ".")
  await git("commit", "-m", "initial")
  const ancestor = await git("rev-parse", "HEAD")
  const migrate = (id) => installation("migrate", { yes: true }, { ...box, source, ancestor: id })
  await assert.rejects(migrate(ancestor), /no NurelCode release/)
  await git("tag", "nurelcode-v1.0.0")
  await assert.rejects(migrate("a".repeat(40)), /merge-base/)
  await assert.rejects(migrate(ancestor), /entry.js/)
  assert.equal(await readFile(box.main, "utf8"), box.original)
  assert.deepEqual(await readdir(path.join(box.home, ".local/share/nurelcode/installs")), [])
  await writeFile(file, 'console.log("NurelCode 1.0.1 (runtime 1.19.4)")')
  await writeFile(path.join(source, "package.json"), '{"version":"1.0.1"}')
  await git("commit", "-am", "fixed")
  await git("tag", "nurelcode-v1.0.1")
  await writeFile(file, "process.exit(1)")
  await git("commit", "-am", "unreleased")
  await assert.rejects(installRelease({ ...box, source, ancestor, launchers: [], expected: {
    tag: "nurelcode-v1.0.1", commit: ancestor,
  } }), /release changed/)
  assert.equal(await readFile(box.main, "utf8"), box.original)
  assert.deepEqual(await readdir(path.join(box.home, ".local/share/nurelcode/installs")), [])
  assert.match(await migrate(ancestor), /1.0.1/)
  const updated = await readFile(box.main, "utf8")
  assert.equal(await readFile(box.short, "utf8"), updated)
  const next = readLauncher(updated)
  assert.notEqual(next.registry, box.registry)
  assert.equal(await readFile(next.registry, "utf8"), await readFile(box.registry, "utf8"))
  assert.equal(next.runtime, box.settings.runtime)
  assert.match((await run(box.main, ["--version"])).stdout, /1.0.1/)
  assert.match(await installation("uninstall", { yes: true }, box), /No managed launchers/)
})
