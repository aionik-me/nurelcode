import { test } from "node:test"
import assert from "node:assert/strict"
import { isGodotImportSidecar, validateArtifacts, matchesArtifact, taskArtifacts } from "../src/team-artifacts.js"
import { validateRegistry } from "../src/registry.js"
import { freezeTask, teamReport, updateTeam } from "../src/team-config.js"
import { teamRegistry } from "./fixtures/team-registry.js"

test("artifact allowances are explicit relative paths, with native wildcards and no runtime-root access", () => {
  for (const list of [[], ["node_modules", "coverage"], ["build/*", "cache-?.json"]]) assert.equal(validateArtifacts(list), list)
  for (const value of [null, "node_modules", ["/tmp"], ["../foo"], ["a/../b"], ["C:\\outside"], ["\\outside"], [".GIT/*"], [".nurel"], ["./.opencode/*"], ["*"], [".*"], [" "]])
    assert.throws(() => validateArtifacts(value), /worktreeArtifacts/)
  const patterns = ["node_modules", "coverage/*", "cache-?.json"]
  for (const name of ["node_modules/", "node_modules/deep/file.js", "coverage/", "coverage/deep/file.json", "cache-a.json"])
    assert.equal(matchesArtifact(name, patterns), true, name)
  for (const name of [".env", "src/api/app.js", "node_modules-other/file", "cache-ab.json", ".git/config"])
    assert.equal(matchesArtifact(name, patterns), false, name)
})

test("**/NAME allows a folder at any depth, never under a reserved folder; untracked dependency folders count nested", () => {
  for (const list of [["**/node_modules"], ["**/dist", "web/dist"]]) assert.equal(validateArtifacts(list), list)
  for (const value of [["**/.git"], ["**/.nurel"], ["**/*"], ["**/a/b"], ["**/.."]]) assert.throws(() => validateArtifacts(value), /worktreeArtifacts/)
  for (const name of ["node_modules/", "web/node_modules/", "web/node_modules/.bin/vitest", "packages/a/node_modules/x/index.js"])
    assert.equal(matchesArtifact(name, ["**/node_modules"]), true, name)
  for (const name of ["web/node_modules_old/x", "web/dist/", ".nurel/cache/node_modules/x", "web/.git/node_modules"])
    assert.equal(matchesArtifact(name, ["**/node_modules"]), false, name)
  // Dependency folders the base tracks nowhere count at any depth, root-only when only nested ones are tracked.
  assert.deepEqual(taskArtifacts({ worktreeArtifacts: ["web/dist"] }, ["**/node_modules", "target", "**/.venv"]), ["web/dist", "**/node_modules", "target", "**/.venv"])
  assert.deepEqual(taskArtifacts({}, ["**/dist", "src"]), [], "only dependency folders are added")
})

test("team artifact settings replace or clear the list, freeze per task and explain missing outputs", () => {
  const base = teamRegistry()
  const updated = updateTeam(base, { "worktree-setup": "npm ci", artifact: ["node_modules", "coverage", "coverage"] })
  validateRegistry(updated)
  assert.deepEqual(updated.team.worktreeArtifacts, ["node_modules", "coverage"])
  assert.equal(base.team?.worktreeArtifacts, undefined)
  const frozen = freezeTask(updated, "glm-coder")
  updated.team.worktreeArtifacts.push("build")
  assert.deepEqual(frozen.team.artifacts, ["node_modules", "coverage"])
  assert.match(teamReport(updated), /Worktree artifacts: node_modules, coverage, build/)
  const cleared = updateTeam(updated, { artifact: ["none"] })
  validateRegistry(cleared)
  assert.equal(cleared.team.worktreeArtifacts, undefined)
  assert.match(teamReport(cleared), /need them declared with --artifact/)
  assert.throws(() => updateTeam(updated, { artifact: ["none", "coverage"] }), /none alone/)
})

test("L53: isGodotImportSidecar matches only untracked .import files beside tracked Godot-importable peers, and validateArtifacts explains **/NAME vs **/*.ext", () => {
  const tracked = new Set(["models/pedestrian.glb", "models/car.glb", "models/car.glb.import", "textures/road.png", "scripts/street.gd"])
  assert.equal(isGodotImportSidecar("models/pedestrian.glb.import", tracked), true)
  assert.equal(isGodotImportSidecar("textures/road.png.import", tracked), true)
  assert.equal(isGodotImportSidecar("models/car.glb.import", tracked), false, "already-tracked sidecar is tracked source, not a generated extra")
  assert.equal(isGodotImportSidecar("models/orphan.glb.import", tracked), false, "orphan sidecar without tracked peer must be refused")
  assert.equal(isGodotImportSidecar("scripts/street.gd.import", tracked), false, "non-importable script extension must be refused")
  assert.equal(isGodotImportSidecar(".git/car.glb.import", tracked), false)
  assert.equal(isGodotImportSidecar("../models/pedestrian.glb.import", tracked), false)
  assert.throws(() => validateArtifacts(["**/*.glb.import"], "artifacts"), /not \*\*\/\*\.ext/)
})
