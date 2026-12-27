import assert from "node:assert/strict"
import { mkdtemp, readFile, realpath, writeFile, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { spawn } from "node:child_process"
import { once } from "node:events"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { teamRegistry } from "./fixtures/team-registry.js"
import { updateReaSettings, loadReaSettings, saveReaSettings } from "../src/rea-settings.js"
import { removeLast } from "./fixtures/remove-last.js"

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url))
const image = "sha256:" + "a".repeat(64)
async function fixture(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-rea-command-")))
  removeLast(t, directory)
  const registry = path.join(directory, "workflow.json")
  const run = async (...args) => {
    const child = spawn(process.execPath, [cli, "--workspace", directory, "--registry", registry, ...args], {
      cwd: directory, env: { ...process.env, PATH: "", HOME: directory }, stdio: ["ignore", "pipe", "pipe"],
    })
    const output = [], errors = []
    child.stdout.on("data", (chunk) => output.push(chunk))
    child.stderr.on("data", (chunk) => errors.push(chunk))
    const [code] = await once(child, "close")
    return { code, output: Buffer.concat(output).toString(), errors: Buffer.concat(errors).toString() }
  }
  return { directory, registry, run }
}

test("REA show and all help work with no registry, Docker or model endpoint; showing absent state writes nothing", async (t) => {
  const f = await fixture(t)
  const shown = await f.run("rea", "show")
  assert.equal(shown.code, 0, shown.errors)
  assert.deepEqual(JSON.parse(shown.output), { version: 1, enabled: false, reaVersion: "6.4.0", scope: "project" })
  assert.deepEqual(await readdir(f.directory), [])
  for (const command of [[], ["show"], ["enable"], ["disable"]]) {
    const help = await f.run("rea", ...command, "-h")
    assert.equal(help.code, 0, help.errors)
    assert.match(help.output, /Examples:/)
    assert.match(help.output, /--workspace DIR/)
    assert.match(help.output, /--image/)
  }
  const disabled = await f.run("rea", "disable")
  assert.equal(disabled.code, 0, disabled.errors)
  assert.equal((await loadReaSettings(f.directory)).enabled, false)
})

test("REA enable uses an existing reviewer and pinned image, stays project-scoped, and disable preserves the selection", async (t) => {
  const f = await fixture(t)
  const text = JSON.stringify(teamRegistry())
  await writeFile(f.registry, text)
  const enabled = await f.run("rea", "enable", "--agent", "code-review", "--image", image, "--deadline-ms", "120000", "--memory-mib", "2048", "--cpus", "3")
  assert.equal(enabled.code, 0, enabled.errors)
  assert.deepEqual(await loadReaSettings(f.directory), { version: 1, enabled: true, agent: "code-review", image, timeoutMs: 120000, memoryMiB: 2048, cpus: 3 })
  assert.equal(await readFile(f.registry, "utf8"), text)
  assert.equal((await f.run("rea", "disable")).code, 0)
  assert.equal((await loadReaSettings(f.directory)).enabled, false)
  assert.equal((await f.run("rea", "enable")).code, 0)
  assert.equal((await loadReaSettings(f.directory)).enabled, true)
  assert.equal(await readFile(f.registry, "utf8"), text)
})

test("REA refuses coders, disabled/missing agents, mutable images, invalid resources and misplaced flags without changing settings", async (t) => {
  const f = await fixture(t)
  const registry = teamRegistry()
  registry.specialists.disabled = { ...registry.specialists["code-review"], enabled: false }
  await writeFile(f.registry, JSON.stringify(registry))
  const initial = { version: 1, enabled: false }
  await saveReaSettings(f.directory, initial)
  for (const args of [
    ["rea", "enable", "--agent", "glm-coder", "--image", image],
    ["rea", "enable", "--agent", "disabled", "--image", image],
    ["rea", "enable", "--agent", "missing", "--image", image],
    ["rea", "enable", "--agent", "code-review", "--image", "rea:latest"],
    ["rea", "enable", "--agent", "code-review", "--image", image, "--cpus", "0"],
    ["rea", "show", "--image", image], ["list", "--memory-mib", "2048"],
    ["rea", "enable", "extra"],
  ]) {
    const result = await f.run(...args)
    assert.equal(result.code, 1, args.join(" "))
    assert.deepEqual(await loadReaSettings(f.directory), initial)
  }
})

test("REA project updates serialize read-modify-write without losing concurrent settings", async (t) => {
  const f = await fixture(t)
  await saveReaSettings(f.directory, { version: 1, enabled: false })
  await Promise.all([
    updateReaSettings(f.directory, (value) => ({ ...value, cpus: 4 })),
    updateReaSettings(f.directory, (value) => ({ ...value, memoryMiB: 8192 })),
  ])
  assert.deepEqual(await loadReaSettings(f.directory), { version: 1, enabled: false, cpus: 4, memoryMiB: 8192 })
})

test("explicit REA disable can recover damaged opt-in settings without loading the shared registry", async (t) => {
  const f = await fixture(t)
  await saveReaSettings(f.directory, { version: 1, enabled: false })
  await writeFile(path.join(f.directory, ".nurel/rea.json"), "{broken")
  assert.equal((await f.run("rea", "show")).code, 1)
  const disabled = await f.run("rea", "disable")
  assert.equal(disabled.code, 0, disabled.errors)
  assert.deepEqual(await loadReaSettings(f.directory), { version: 1, enabled: false })
})
