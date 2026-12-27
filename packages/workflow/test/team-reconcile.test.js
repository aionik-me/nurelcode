import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { buildConfig } from "../src/config.js"
import { integrate, openIntegration } from "../src/team-integrate.js"
import { repository } from "./fixtures/team-repo.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { removeLast } from "./fixtures/remove-last.js"

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url))
function run(workspace, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, "--workspace", workspace, "--registry", path.join(workspace, ".nurel", "workflow.json"), ...args], { stdio: ["ignore", "pipe", "pipe"] })
    let output = ""
    let errors = ""
    child.stdout.on("data", (chunk) => { output += chunk })
    child.stderr.on("data", (chunk) => { errors += chunk })
    child.on("close", (code) => resolve({ code, output, errors }))
  })
}

// An integration whose target moved under it: files applied, ref left alone.
async function unknownIntegration(repo) {
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "export const app = 3\n" })
  const elsewhere = repo.commit(base.commit, { "src/other.js": "other\n" })
  const result = await integrate(repo.store, { taskID: repo.taskID, target: "main", base, candidate },
    { afterPhase: (phase) => { if (phase === "tree-updated") repo.git(["update-ref", "refs/heads/main", elsewhere.commit]) } })
  assert.equal(result.outcome, "unknown")
  return { base, candidate, intentID: result.intentID }
}

test("team reconcile reports a clean workspace without creating team state", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-reconcile-"))
  removeLast(t, directory)
  const result = await run(directory, ["team", "reconcile"])
  assert.equal(result.code, 0, result.errors)
  assert.match(result.output, /No integration is open/)
  await assert.rejects(stat(path.join(directory, ".nurel")), /ENOENT/)
})

test("team reconcile explains an unresolved integration and finishes it once the user restores the base", async (t) => {
  const repo = await repository(t)
  const { base, candidate, intentID } = await unknownIntegration(repo)
  const stuck = await run(repo.directory, ["team", "reconcile"])
  assert.equal(stuck.code, 1)
  assert.match(stuck.output, new RegExp(`Integration ${intentID} for ${repo.taskID} is unresolved`))
  assert.match(stuck.output, /could not be advanced/)
  assert.match(stuck.output, /Now: Found branch refs\/heads\/main/)
  repo.git(["update-ref", "refs/heads/main", base.commit])
  const finished = await run(repo.directory, ["team", "reconcile"])
  assert.equal(finished.code, 0, finished.errors)
  assert.match(finished.output, new RegExp(`Integration ${intentID} for ${repo.taskID}: merged`))
  assert.deepEqual(repo.checkout(), { ref: candidate.commit, index: candidate.tree, status: "" })
})

test("team reconcile --resolve closes only the named unknown integration and never touches git", async (t) => {
  const repo = await repository(t)
  const { intentID } = await unknownIntegration(repo)
  const before = repo.checkout()
  const wrong = await run(repo.directory, ["team", "reconcile", "--resolve", `int-${"0".repeat(32)}`])
  assert.equal(wrong.code, 1)
  assert.match(wrong.errors, /not the open integration/)
  const resolved = await run(repo.directory, ["team", "reconcile", "--resolve", intentID])
  assert.equal(resolved.code, 0, resolved.errors)
  assert.match(resolved.output, /Resolved by the user/)
  assert.deepEqual(repo.checkout(), before)
  assert.equal(await openIntegration(repo.store), undefined)
  assert.equal((await run(repo.directory, ["team", "show", "--resolve", intentID])).code, 1, "--resolve applies to team reconcile only")
})

test("the integration gate loads only for a team with an enabled coder", () => {
  const plugin = (config) => config.plugin.find((item) => Array.isArray(item) && String(item[0]).endsWith("/integrate-plugin.js"))
  assert.deepEqual(plugin(buildConfig(teamRegistry(), "/tmp/registry.json", "/tmp/project"))?.[1], { workspace: "/tmp/project" })
  const without = teamRegistry()
  without.specialists["glm-coder"].enabled = false
  assert.equal(plugin(buildConfig(without, "/tmp/registry.json", "/tmp/project")), undefined)
})
