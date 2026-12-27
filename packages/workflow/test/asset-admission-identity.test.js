import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { taskAssets } from "../src/asset-admission.js"
import { freezeTask } from "../src/team-config.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { removeLast } from "./fixtures/remove-last.js"

for (const state of ["absent", "empty", "valid", "invalid", "too-large", "directory", "link-inside", "link-outside"]) test(`asset-free admission preserves permission and snapshot bytes: ${state}`, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-asset-authority-"))
  removeLast(t, directory)
  const workspace = path.join(directory, "workspace")
  const file = path.join(workspace, "assets/assets.json")
  await mkdir(path.dirname(file), { recursive: true })
  if (["empty", "valid", "invalid", "too-large"].includes(state)) await writeFile(file,
    state === "empty" ? "" : state === "valid" ? JSON.stringify({ version: 1, assets: [] }) : state === "invalid" ? "not a manifest\n" : " ".repeat(256 * 1024 + 1))
  if (state === "directory") await mkdir(file)
  if (state.startsWith("link-")) {
    const target = path.join(state === "link-inside" ? workspace : directory, "target.json")
    await writeFile(target, JSON.stringify({ version: 1, assets: [] }))
    await symlink(target, file)
  }
  const assets = await import("../src/assets.js")
  const expected = state === "absent" ? {} : { manifest: "assets/assets.json" }
  assert.deepEqual(await assets.taskAssets(workspace), expected)
  assert.deepEqual(await taskAssets(workspace), expected)
  assert.equal(JSON.stringify(freezeTask(teamRegistry(), "glm-coder", await taskAssets(workspace))),
    JSON.stringify(freezeTask(teamRegistry(), "glm-coder", await assets.taskAssets(workspace))))
})

test("asset-free admission keeps the base commit's manifest when working settings move it", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-asset-base-authority-"))
  removeLast(t, workspace)
  const git = (args) => execFileSync("git", args, { cwd: workspace, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
  git(["init", "-q"])
  git(["config", "user.name", "Fixture"])
  git(["config", "user.email", "fixture@invalid.example"])
  await mkdir(path.join(workspace, ".nurel"))
  await mkdir(path.join(workspace, "design"))
  await writeFile(path.join(workspace, ".nurel/testing.json"), JSON.stringify({ assets: "design/frozen.json" }))
  await writeFile(path.join(workspace, "design/frozen.json"), "malformed but protected\n")
  git(["add", "."])
  git(["commit", "-qm", "fixture base"])
  const commit = git(["rev-parse", "HEAD"])
  await writeFile(path.join(workspace, ".nurel/testing.json"), JSON.stringify({ assets: "design/working.json" }))
  await rm(path.join(workspace, "design/frozen.json"))
  const assets = await import("../src/assets.js")
  assert.deepEqual(await taskAssets(workspace, undefined, commit), { manifest: "design/frozen.json" })
  assert.deepEqual(await taskAssets(workspace), {})
  assert.equal(JSON.stringify(freezeTask(teamRegistry(), "glm-coder", await taskAssets(workspace, undefined, commit))),
    JSON.stringify(freezeTask(teamRegistry(), "glm-coder", await assets.taskAssets(workspace, undefined, commit))))
})
