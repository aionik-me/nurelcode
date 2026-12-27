import { test } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import { installAccess } from "../src/plugins/catalog.js"
import { buildConfig } from "../src/config.js"
import { writerConfig, writerPermissions } from "../src/team-writer.js"
import { taskScratch } from "../src/team-worktree.js"
import { snapshot } from "./fixtures/team-snapshot.js"

const env = { HOME: "/Users/u" }
const workspace = "/Users/u/Coding/orrery"
// The runtime asks external_directory for a file's folder followed by /*, and edit for a write's
// path relative to the worktree (a coder's lies under .nurel/worktrees).
const exporter = "/Applications/Blender.app/Contents/Resources/4.2/scripts/addons/io_scene_gltf2/blender/exp/gltf2_blender_export.py"
const coderWorktree = path.join(workspace, ".nurel", "worktrees", `task-${"1".repeat(32)}`)

test("the ready plugins' installs are readable and every form of a write into them is named", () => {
  const mac = installAccess(["blender", "browser"], { workspace, env, platform: "darwin" })
  assert.deepEqual(mac.read, ["/Users/u/.local/share/nurelcode/browsers/*", "/Users/u/.local/share/nurelcode/blender/*", "/Applications/Blender.app/*"])
  assert.deepEqual(mac.write, ["*.local/share/nurelcode/browsers*", "*.local/share/nurelcode/blender*", "*Applications/Blender.app*"])
  // Each write pattern is a fragment found anywhere: in the absolute path, in edit's path relative
  // to the main checkout and to a coder's worktree, and in a bash command naming it.
  const fragment = mac.write[2].slice(1, -1)
  for (const written of [exporter, path.relative(workspace, exporter), path.relative(coderWorktree, exporter), `cp patch.py ${path.dirname(exporter)}/`])
    assert.ok(written.includes(fragment), written)
  assert.ok(`${path.dirname(exporter)}/*`.startsWith(mac.read[2].slice(0, -1)), "a read of the bundled glTF exporter asks for a folder under the app")

  const linux = installAccess(["blender"], { workspace, env: { ...env, XDG_DATA_HOME: "/data" }, platform: "linux" })
  assert.deepEqual(linux, { read: ["/data/nurelcode/blender/*"], write: ["*data/nurelcode/blender*"] }, "no macOS app on Linux")
  assert.deepEqual(installAccess(["blender"], { workspace, env: { ...env, NURELCODE_BLENDER: "/opt/Blender.app/Contents/MacOS/Blender" }, platform: "linux" }).read,
    ["/Users/u/.local/share/nurelcode/blender/*", "/opt/Blender.app/*"], "a NURELCODE_BLENDER inside an app is that app")
  assert.deepEqual(installAccess(["blender"], { workspace, env: { ...env, NURELCODE_BLENDER: "/opt/blender-4.2/blender" }, platform: "linux" }).read,
    ["/Users/u/.local/share/nurelcode/blender/*", "/opt/blender-4.2/*"], "any other is its folder")
  for (const ready of [[], ["image", "vision"]])
    assert.deepEqual(installAccess(ready, { workspace, env, platform: "darwin" }), { read: [], write: [] }, "nothing for plugins that are not ready or install nothing")
})

test("main reads a ready plugin's install without asking, and a write there asks as outside writes do", () => {
  const registry = { version: 1, main: "lan/glm", specialists: {},
    providers: { lan: { kind: "openai-compatible", baseURL: "http://127.0.0.1:9101/v1", models: { glm: { id: "glm", tools: true, context: 32768 } } } } }
  const build = (plugins) => buildConfig(structuredClone(registry), `${workspace}/.nurel/workflow.json`, workspace, env, new Set(), {}, plugins).agent.nurel.permission
  const access = installAccess(["blender"], { workspace, env })
  const permission = build(["blender"])
  assert.equal(permission.external_directory["*"], "ask")
  for (const pattern of access.read) assert.equal(permission.external_directory[pattern], "allow")
  assert.deepEqual(Object.entries(permission.edit), [["*", "allow"], ...access.write.map((pattern) => [pattern, "ask"])])
  assert.deepEqual(Object.entries(permission.bash).slice(-access.write.length), access.write.map((pattern) => [pattern, "ask"]), "bash naming it asks, after every allow")
  const plain = build([])
  assert.equal(plain.edit, undefined, "without a ready install, main's permission is as before")
  assert.deepEqual(Object.keys(plain.external_directory), Object.keys(permission.external_directory).slice(0, Object.keys(plain.external_directory).length))
})

test("a coder reads a ready plugin's install and never writes there, by native and session rules alike", () => {
  const access = installAccess(["blender"], { workspace, env, platform: "darwin" })
  const open = { id: path.basename(coderWorktree), worktree: coderWorktree, snapshot: { ...snapshot(), permission: { ...snapshot().permission, maximumPaths: null, bash: null } } }
  const rules = writerPermissions(open, access)
  const action = (permission, pattern) => rules.findLast((rule) => rule.permission === permission && rule.pattern === pattern)?.action
  assert.equal(action("external_directory", "*"), "deny")
  for (const pattern of access.read) assert.equal(action("external_directory", pattern), "allow")
  for (const pattern of access.write) assert.deepEqual([action("edit", pattern), action("bash", pattern)], ["deny", "deny"])
  assert.deepEqual([action("edit", "*"), action("bash", "*")], ["allow", "allow"])
  const coder = { id: path.basename(coderWorktree), agent: "backend", worktree: coderWorktree, snapshot: snapshot() }
  const limited = writerConfig(coder, workspace, { FIXTURE_KEY: "fixture" }, { installs: access }).agent["nurel-writer"].permission
  const scratch = taskScratch(coder)
  assert.deepEqual(limited.edit, { "*": "deny", "src/**": "allow", [`${path.relative(coderWorktree, scratch)}/*`]: "allow", ...Object.fromEntries(access.write.map((pattern) => [pattern, "deny"])) })
  assert.deepEqual(limited.external_directory, { "*": "deny", [scratch]: "allow", [`${scratch}/*`]: "allow", ...Object.fromEntries(access.read.map((pattern) => [pattern, "allow"])) })
  assert.deepEqual(writerConfig(coder, workspace, { FIXTURE_KEY: "fixture" }).agent["nurel-writer"].permission.external_directory, { "*": "deny", [scratch]: "allow", [`${scratch}/*`]: "allow" },
    "without a ready install, a coder reaches outside its worktree only its scratch folder")
})
