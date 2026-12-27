import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { createTeamBroker } from "../../src/team-broker.js"
import { teamRegistry } from "./team-registry.js"

const [directory, mode] = process.argv.slice(2)
const workspace = path.join(directory, "workspace")
await mkdir(workspace)
const git = (args) => execFileSync("git", args, { cwd: workspace, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
git(["init", "-q"])
git(["config", "user.name", "Fixture"])
git(["config", "user.email", "fixture@invalid.example"])
await mkdir(path.join(workspace, "src/api"), { recursive: true })
await writeFile(path.join(workspace, "src/api/base.js"), "export const base = true\n")
if (mode !== "absent") {
  const file = mode === "custom" ? "design/frozen.json" : "assets/assets.json"
  await mkdir(path.dirname(path.join(workspace, file)), { recursive: true })
  await writeFile(path.join(workspace, file), mode === "invalid" ? "private malformed manifest\n" : JSON.stringify({ version: 1,
    assets: mode === "planned" ? [{ id: "box", file: "src/api/box.glb", role: "prop", size_m: 1 }] : [] }))
}
if (mode === "custom") {
  await mkdir(path.join(workspace, ".nurel"))
  await writeFile(path.join(workspace, ".nurel/testing.json"), JSON.stringify({ assets: "design/frozen.json" }))
}
git(["add", "."])
git(["commit", "-qm", "fixture base"])
if (mode === "custom") await writeFile(path.join(workspace, ".nurel/testing.json"), JSON.stringify({ assets: "design/working.json" }))
const registry = teamRegistry()
for (const provider of Object.values(registry.providers)) provider.baseURL = "http://127.0.0.1:1"
const nativeCalls = []
const denied = async (name) => { nativeCalls.push(name); throw new Error(`Unexpected SDK ${name} in admission fixture`) }
const broker = await createTeamBroker({ workspace, readRegistry: async () => registry,
  client: { session: Object.fromEntries(["list", "create", "status", "get", "messages", "prompt", "promptAsync", "abort"].map((name) => [name, () => denied(name)])) },
  discoveryFetch: () => assert.fail("manual fixture context needs no discovery or model request"),
  bootstrap: () => { throw new Error("Private admission fixture stops before SDK initialization") },
})
const coordinator = { sessionID: "ses_private_asset_main", directory: workspace }
await broker.registerCoordinator(coordinator)
const task = await broker.start(coordinator, { agent: "glm-coder", title: "Private API task", prompt: "Build the private API", paths: ["src/api/**"],
  ...mode === "planned" ? { assets: ["box"] } : {} })
await broker.wait(task.id)
const settled = await broker.store.task(task.id)
assert.match(settled.lastError, /Private admission fixture stops before SDK initialization/)
assert.deepEqual(nativeCalls, [])
const loaded = (await readFile(process.env.NUREL_TEST_ASSET_IMPORT_LOG, "utf8")).trim().split("\n")
await writeFile(path.join(directory, "result.json"), JSON.stringify({ mode, nativeCalls, fixtureStoppedBeforeSDK: true,
  manifest: task.snapshot.permission.manifest ?? null, hasAssets: Object.hasOwn(task.snapshot, "assets"), files: task.snapshot.assets?.files, loaded }, null, 2) + "\n")
