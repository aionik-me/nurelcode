import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { buildConfig } from "../../src/config.js"
import { freezeTask } from "../../src/team-config.js"
import { teamStore } from "../../src/team-store.js"
import { teamRegistry } from "./team-registry.js"

const directory = process.argv[2]
const planned = process.argv[3] === "planned"
const modelCalls = []
const requests = []
const lifecycle = { root: undefined, coder: undefined }
const server = createServer((request, response) => {
  requests.push(request.method)
  response.writeHead(503, { "content-type": "application/json" })
  response.end(JSON.stringify({ error: "No inference in this initialization fixture" }))
})
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
try {
  const workspace = path.join(directory, "workspace")
  await mkdir(workspace)
  execFileSync("git", ["init", "-q"], { cwd: workspace })
  const registry = teamRegistry()
  for (const provider of Object.values(registry.providers)) provider.baseURL = `http://127.0.0.1:${server.address().port}`
  const registryFile = path.join(directory, "registry.json")
  await writeFile(registryFile, JSON.stringify(registry))
  const assets = planned ? await import("../../src/assets.js").then((module) => ({
    manifestSha: "a".repeat(64), files: { box: "src/api/box.glb" },
    targets: module.assetTargets([{ id: "box", file: "src/api/box.glb", role: "prop", size_m: 1 }]).targets,
  })) : undefined
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_coord", directory: workspace }
  await store.registerCoordinator(coordinator)
  const task = await store.createTask({ coordinator, title: "Private fixture", prompt: "Build it", baseCommit: "a".repeat(40), baseTree: "a".repeat(40),
    snapshot: freezeTask(registry, "glm-coder", { assets, ...assets ? { manifest: "assets/assets.json" } : {} }) })
  await mkdir(task.worktree, { recursive: true })
  const bound = await store.bindSession(task.id, { revision: task.revision, sessionID: "ses_coder" })
  await store.transition(task.id, { revision: bound.revision, state: "running", phase: "executing" })
  const { teamEventPlugin } = await import("./session-events.js")
  const { admissionHooks } = await import("../../src/team-admission-hooks.js")
  const denied = async (name) => { modelCalls.push(name); throw new Error(`No ${name} in this initialization fixture`) }
  const client = { session: {
    status: async () => ({ data: { ses_coder: { type: "busy" } } }), list: async () => ({ data: [] }),
    get: async (input) => ({ data: { id: input.path?.id, directory: workspace } }), messages: async () => ({ data: [] }),
    create: () => denied("create"), prompt: () => denied("prompt"), promptAsync: () => denied("promptAsync"), abort: () => denied("abort"),
  }, tui: { showToast: async () => ({ data: true }) } }
  const options = buildConfig(registry, registryFile, workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  lifecycle.root = await teamEventPlugin({ directory: workspace, client }, { ...options, plugins: [] })
  lifecycle.coder = await teamEventPlugin({ directory: task.worktree, client }, { ...options, plugins: [] })
  assert.ok(lifecycle.root.tool?.workflow_task_start)
  assert.ok(lifecycle.coder.tool?.workflow_task_done)
  for (const plugin of [lifecycle.root, lifecycle.coder]) await plugin.config(buildConfig(registry, registryFile, workspace))
  const actor = await store.actor({ sessionID: "ses_coder", directory: task.worktree })
  assert.equal(actor.role, "coder")
  const notes = await Promise.all(admissionHooks(workspace).map((callback) => callback(actor,
    { id: `admission-${"4".repeat(32)}`, kind: "task" }, { signal: AbortSignal.timeout(5000) })))
  await lifecycle.coder.dispose()
  lifecycle.coder = undefined
  await lifecycle.root.dispose()
  lifecycle.root = undefined
  const loaded = (await readFile(process.env.NUREL_TEST_ASSET_IMPORT_LOG, "utf8")).trim().split("\n")
  const assetNotes = notes.filter((note) => typeof note === "string" && note.startsWith("[Assets]"))
  await writeFile(path.join(directory, "result.json"), JSON.stringify({ planned, loaded, assetNotes, modelCalls, requests,
    fixture: fileURLToPath(import.meta.url), callbacks: notes.length }, null, 2) + "\n")
  assert.deepEqual(modelCalls, [])
  assert.deepEqual(requests, [])
} finally {
  await lifecycle.coder?.dispose()
  await lifecycle.root?.dispose()
  await new Promise((resolve) => server.close(resolve))
}
