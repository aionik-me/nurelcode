import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { saveRegistry, updateRegistry } from "../src/registry.js"
import { selectModel } from "../src/agents.js"
import { pluginState } from "../src/plugins/catalog.js"
import { runVideo } from "../src/plugins/video/run.js"
import { settledAll } from "../src/continuity.js"
import { runMesh } from "../src/plugins/mesh/run.js"
import { PNG } from "./fixtures/connect-media.js"
import { sample } from "./fixtures/nurel-gateway.js"
import { removeLast } from "./fixtures/remove-last.js"

test("image-reading state uses the project's main model", async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-project-vision-")))
  removeLast(t, root)
  const workspace = path.join(root, "project")
  await mkdir(workspace)
  const registry = path.join(root, "workflow.json")
  await saveRegistry(registry, { version: 1, main: "fixture/text", providers: { fixture: {
    kind: "openai-compatible", baseURL: "http://127.0.0.1:1/v1", models: {
      text: { id: "fixture-text", tools: true }, eyes: { id: "fixture-eyes", tools: true, vision: true },
    },
  } }, specialists: {} })
  await updateRegistry(registry, (current) => selectModel(current, "fixture/eyes"), { workspace })
  const state = await pluginState("vision", { registry, workspace })
  assert.equal(state.state, "ready")
  assert.equal(state.backing.model, "fixture/eyes")
})

// Each test has gateways of its own: a connect document read moments ago is reused (connectRefreshDelay),
// so one test's document must not answer for the other's.
for (const [name, run, args, route, port] of [["video", runVideo, { prompt: "Private fixture" }, "videos", 18181], ["mesh", runMesh, { image: "fixture.png" }, "meshes", 18183]])
  test(`${name} follows the project's main gateway before the shared default`, async (t) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), `nurel-project-${name}-`)))
    t.after(() => settledAll().then(() => rm(root, { recursive: true, force: true })))
    const workspace = path.join(root, "project")
    await mkdir(workspace)
    await writeFile(path.join(workspace, "fixture.png"), PNG)
    const registry = path.join(root, "workflow.json")
    const provider = (port) => ({ kind: "nurel", baseURL: `http://127.0.0.1:${port}/v1`, apiKeyEnv: "MEDIA_CONNECT_KEY", models: {
      main: { id: "@main", tools: true, gateway: { role: "main", state: "ready", streams: 1 } },
    } })
    await saveRegistry(registry, { version: 1, main: "first/main", providers: { first: provider(port), second: provider(port + 1) }, specialists: {} })
    await updateRegistry(registry, (current) => selectModel(current, "second/main"), { workspace })
    const posts = []
    const transport = async (url, init = {}) => {
      const parsed = new URL(url)
      if ((init.method ?? "GET") === "GET" && parsed.pathname === "/nurel/v1/connect")
        return Response.json({ ...structuredClone(sample), roles: { ...sample.roles, [name]: ["pennyroyal"] } })
      assert.equal(init.method, "POST")
      assert.equal(parsed.pathname, `/v1/${route}`)
      posts.push(parsed.host)
      // Stop at the selected URL: the fixture starts no model job or result processing.
      return Response.json({ error: { message: "private fixture stopped before a model job" } }, { status: 400 })
    }
    await assert.rejects(run({ workspace, directory: workspace, registry, args, env: { MEDIA_CONNECT_KEY: "private-fixture-key" }, transport }))
    assert.deepEqual(posts, [`127.0.0.1:${port + 1}`])
  })
