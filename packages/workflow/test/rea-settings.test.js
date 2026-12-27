import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { loadReaSettings, reaDockerCommand, saveReaSettings, validateReaSettings } from "../src/rea-settings.js"
import { removeLast } from "./fixtures/remove-last.js"

const image = "sha256:" + "1".repeat(64)
const enabled = () => ({ version: 1, enabled: true, agent: "code-review", image })
async function workspace(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel rea settings-"))
  removeLast(t, directory)
  return realpath(directory)
}

test("REA is absent by default; explicit disabled settings require no runtime or source agent", async (t) => {
  const directory = await workspace(t)
  assert.equal(await loadReaSettings(directory), undefined)
  await saveReaSettings(directory, { version: 1, enabled: false })
  assert.deepEqual(await loadReaSettings(directory), { version: 1, enabled: false })
  assert.deepEqual((await readdir(directory)), [".nurel"])
})

test("REA opt-in state is private, ignored and atomic; an existing ignore policy survives", async (t) => {
  const directory = await workspace(t)
  await saveReaSettings(directory, enabled())
  assert.deepEqual(await loadReaSettings(directory), enabled())
  assert.equal(await readFile(path.join(directory, ".nurel/.gitignore"), "utf8"), "*\n")
  if (process.platform !== "win32") assert.equal((await stat(path.join(directory, ".nurel/rea.json"))).mode & 0o077, 0)
  await writeFile(path.join(directory, ".nurel/.gitignore"), "*\n!.gitignore\n")
  await saveReaSettings(directory, { ...enabled(), enabled: false })
  assert.equal(await readFile(path.join(directory, ".nurel/.gitignore"), "utf8"), "*\n!.gitignore\n")
  assert.deepEqual((await readdir(path.join(directory, ".nurel"))).sort(), [".gitignore", "rea.json"])
})

test("REA settings refuse mutable image tags, unbounded resources and unexpected keys", () => {
  for (const value of [null, [], {}, { ...enabled(), image: "nurelcode-rea:latest" }, { ...enabled(), agent: "../main" },
    { ...enabled(), image: "--privileged" }, { ...enabled(), timeoutMs: 0 }, { ...enabled(), memoryMiB: 1 },
    { ...enabled(), cpus: 0 }, { ...enabled(), network: "host" }, { version: 1, enabled: true }]) assert.throws(() => validateReaSettings(value))
  assert.equal(validateReaSettings({ ...enabled(), image: "registry.example/nurel/rea@sha256:" + "a".repeat(64) }).enabled, true)
})

test("REA settings reject symlinked state rather than writing into another directory", async (t) => {
  const directory = await workspace(t)
  const elsewhere = await workspace(t)
  await symlink(elsewhere, path.join(directory, ".nurel"), "dir")
  await assert.rejects(saveReaSettings(directory, enabled()), /real .nurel/)
  await assert.rejects(loadReaSettings(directory), /real .nurel/)
  assert.deepEqual(await readdir(elsewhere), [])
})

test("REA settings reject a symlinked or oversized settings file", async (t) => {
  const directory = await workspace(t)
  await mkdir(path.join(directory, ".nurel"))
  const target = path.join(directory, "other.json")
  await writeFile(target, JSON.stringify(enabled()))
  await symlink(target, path.join(directory, ".nurel/rea.json"))
  await assert.rejects(loadReaSettings(directory))
  await rm(path.join(directory, ".nurel/rea.json"))
  await writeFile(path.join(directory, ".nurel/rea.json"), " ".repeat(16385))
  await assert.rejects(loadReaSettings(directory), /16 KiB/)
})

test("REA Docker keeps the project read-only, one job writable, network off and image acquisition explicit", async (t) => {
  const directory = await workspace(t)
  const evidence = path.join(directory, ".nurel/rea/job-" + "a".repeat(32))
  await mkdir(evidence, { recursive: true })
  const command = await reaDockerCommand(directory, evidence, enabled(), { uid: 501, gid: 20 })
  assert.deepEqual(command.slice(0, 8), ["docker", "run", "--interactive", "--rm", "--pull", "never", "--network", "none"])
  assert.ok(command.includes(`type=bind,source=${directory},target=${directory},readonly`))
  assert.ok(command.includes(`type=bind,source=${evidence},target=/nurel-evidence`))
  assert.equal(command.filter((value) => value.startsWith("type=bind")).length, 2)
  assert.ok(command.includes("501:20"))
  assert.ok(command.includes("--read-only"))
  assert.ok(command.includes("no-new-privileges"))
  assert.deepEqual(command.slice(-2), [image, "mcp"])
  assert.ok(!command.includes("--privileged"))
  assert.ok(command.every((value) => !value.includes("docker.sock")))
})

test("REA Docker refuses disabled features and evidence paths outside their own project job", async (t) => {
  const directory = await workspace(t)
  const evidence = path.join(directory, ".nurel/rea/job-" + "a".repeat(32))
  await mkdir(evidence, { recursive: true })
  await assert.rejects(reaDockerCommand(directory, evidence, { version: 1, enabled: false }), /disabled/)
  await assert.rejects(reaDockerCommand(directory, directory, enabled()), /one project investigation/)
  const other = await workspace(t)
  await assert.rejects(reaDockerCommand(directory, other, enabled()), /one project investigation/)
  await assert.rejects(reaDockerCommand(directory, evidence, enabled(), { uid: -1, gid: 20 }), /uid and gid/)
  const alias = path.join(directory, ".nurel/rea/job-" + "b".repeat(32))
  await symlink(evidence, alias, "dir")
  await assert.rejects(reaDockerCommand(directory, alias, enabled()), /real investigation directory/)
})
