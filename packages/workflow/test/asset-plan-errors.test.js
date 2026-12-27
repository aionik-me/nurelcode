import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { planAssets } from "../src/assets.js"
import { runGit } from "../src/team-worktree.js"
import { removeLast } from "./fixtures/remove-last.js"

async function gitRepo(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "nurel-plan-err-"))
  removeLast(t, dir)
  await runGit(dir, ["init", "-b", "main"])
  await runGit(dir, ["config", "user.name", "Test"])
  await runGit(dir, ["config", "user.email", "test@example.com"])
  await writeFile(path.join(dir, "README.md"), "# demo\n")
  await runGit(dir, ["add", "README.md"])
  await runGit(dir, ["commit", "-m", "init"])
  return dir
}

function extractExample(message) {
  const marker = "Corrected example"
  const idx = message.indexOf(marker)
  assert.ok(idx >= 0, `expected "${marker}" in refusal:\n${message}`)
  const start = message.indexOf("{", idx)
  const end = message.lastIndexOf("}")
  assert.ok(start >= 0 && end > start, `expected JSON object after "${marker}" in:\n${message}`)
  return JSON.parse(message.slice(start, end + 1))
}

test("L40 #4 + S69: first refusal with unknown key, missing limits.reason, and 151 simultaneous pedestrians surfaces the scene floor tradeoff and gives a complete validated call that succeeds on one retry", async (t) => {
  const workspace = await gitRepo(t)
  const err = await planAssets(workspace, {
    assets: [
      { id: "protagonist", file: "public/models/protagonist.glb", role: "character", size_m: 1.75, style: "retro realistic", budget: 5000, limits: { tris: 8000 } },
      { id: "pedestrian", file: "public/models/pedestrian.glb", role: "character", size_m: 1.7, instances: 151 },
    ],
  }, { target: "main" }).then(() => null, (error) => error)

  assert.ok(err, "invalid plan must refuse")
  assert.match(err.message, /unknown key budget/)
  assert.match(err.message, /limits\.reason/)
  // S69: scene floor overflow and tradeoff MUST be visible on the VERY FIRST refusal!
  assert.match(err.message, /150,000/)
  assert.match(err.message, /choice|tradeoff|instances|scene/i)

  const example = extractExample(err.message)
  assert.equal(example.assets.length, 2)
  assert.equal(example.assets[0].id, "protagonist")
  assert.equal(example.assets[0].style, "retro realistic", "valid fields must be preserved")
  assert.equal(example.assets[0].budget, undefined, "unknown keys must be omitted")
  assert.equal(example.assets[0].limits, undefined, "unauthorized limits without reason must be omitted")
  assert.ok(example.assets[1].instances <= 149, `pedestrian instances must fit the 150,000 allowance alongside protagonist, got ${example.assets[1].instances}`)

  // One retry using the exact corrected example MUST succeed!
  const planned = await planAssets(workspace, example, { target: "main" })
  assert.match(planned, /planned protagonist, pedestrian/)
})

test("L40 #4 + S69: corrected example validates against the merged existing plan and preserves existing scene allowance", async (t) => {
  const workspace = await gitRepo(t)
  // Pre-existing plan with a smaller phone scene allowance (60,000 tris) and an existing hero (floor 2,000).
  await planAssets(workspace, {
    scene: { tris: 60000, decodedMB: 64 },
    assets: [{ id: "hero-car", file: "public/models/car.glb", role: "hero", size_m: 4 }],
  }, { target: "main" })

  // Add 60 pedestrians (60 * 1000 = 60,000 + hero 2,000 = 62,000 > 60,000) + an unknown key.
  const err = await planAssets(workspace, {
    assets: [{ id: "pedestrian", file: "public/models/pedestrian.glb", role: "character", size_m: 1.7, instances: 60, extraKey: true }],
  }, { target: "main" }).then(() => null, (error) => error)

  assert.ok(err)
  assert.match(err.message, /unknown key extraKey/)
  assert.match(err.message, /60,000/)
  const example = extractExample(err.message)
  assert.ok(example.assets[0].instances <= 58, `merged allowance is 60,000 with 2,000 hero floor -> at most 58 pedestrians, got ${example.assets[0].instances}`)

  // One retry against the existing manifest succeeds immediately!
  const planned = await planAssets(workspace, example, { target: "main" })
  assert.match(planned, /planned pedestrian/)
})

test("S69: non-array assets with nonempty remove throws a structured validation error instead of a bare TypeError", async (t) => {
  const workspace = await gitRepo(t)
  await planAssets(workspace, { assets: [{ id: "crate", file: "public/models/crate.glb", role: "prop", size_m: 1 }] }, { target: "main" })
  const err = await planAssets(workspace, { assets: "not-an-array", remove: ["crate"] }, { target: "main" }).then(() => null, (error) => error)
  assert.ok(err)
  assert.ok(!(err instanceof TypeError), `must not throw bare TypeError, got: ${err.stack}`)
  assert.match(err.message, /Nothing was planned:\nassets: must be a list/)
})
