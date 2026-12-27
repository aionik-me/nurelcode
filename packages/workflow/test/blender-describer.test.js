import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { describeFrames } from "../src/app-shot.js"
import { machinePool } from "../src/machine-pool.js"
import { encodePNG } from "../src/png.js"
import { adaptModel, checkModel, runBlender } from "../src/plugins/blender/run.js"
import { saveRegistry } from "../src/registry.js"
import { listShots } from "../src/screenshots.js"

// The exporter, importers and inspector are owned stand-ins. The pool and vision HTTP transport
// are real: keep the response open after Blender exits to exercise cancellation at that boundary.
async function renderFixture(t, body = false, status = 200) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-render-describer-")))
  const arrived = Promise.withResolvers()
  const reply = Promise.withResolvers()
  const closed = Promise.withResolvers()
  const requests = []
  const pending = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    requests.push(JSON.parse(Buffer.concat(chunks).toString()))
    response.once("close", () => closed.resolve(true))
    if (body) {
      response.writeHead(200, { "content-type": "application/json" })
      response.write('{"choices":[')
    }
    arrived.resolve()
    await reply.promise
    if (response.destroyed) return
    if (!body) {
      response.statusCode = status
      response.setHeader("content-type", "application/json")
    }
    response.end(body ? '{"message":{"content":"A fixture box."}}]}' : JSON.stringify({ choices: [{ message: { content: "A fixture box." } }] }))
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(async () => {
    reply.resolve()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await Promise.all(pending)
    await rm(root, { recursive: true, force: true })
  })
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  registry.providers.lan.models.glm.id = "glm"
  registry.providers.ollama.baseURL = `http://127.0.0.1:${server.address().port}/v1`
  registry.providers.ollama.models.eyes = { id: "eyes:latest", vision: true }
  registry.specialists["image-to-text"] = { ...registry.specialists["image-to-text"], enabled: true, model: "ollama/eyes" }
  registry.machine = { heavySlots: 1, nice: 0 }
  const filename = path.join(root, "workflow.json")
  await saveRegistry(filename, registry)
  await writeFile(path.join(root, "build.py"), "import bpy\n")
  await writeFile(path.join(root, "source.glb"), "glTF")
  await writeFile(path.join(root, "frame.png"), encodePNG({ width: 2, height: 2, data: Buffer.alloc(16, 200) }))
  const executable = path.join(root, "blender.mjs")
  await writeFile(executable, `#!${process.execPath}
import { copyFile, writeFile } from "node:fs/promises"
import path from "node:path"
const args = process.argv.slice(2)
const script = args[args.lastIndexOf("-P") + 1]
const extra = args.slice(args.indexOf("--") + 1)
if (script.endsWith("/inspect.py")) {
  const views = await Promise.all(["front", "right", "back", "left", "material", "wireframe"].map(async (view) => {
    const file = path.join(extra[2], view + ".png")
    await copyFile("frame.png", file)
    return { view, label: view + " view", file, seconds: 0.01 }
  }))
  await writeFile(extra[1], JSON.stringify({ format: "glb", gltf: { version: "2.0", generator: "fixture", extensionsUsed: [], extensionsRequired: [], scaledNodes: [], scaledNodeCount: 0, matrixNodes: 0 },
    fileBytes: 4, externalBytes: 0, objects: 1, meshes: 1, meshData: 1, triangles: 12, vertices: 24, materials: 1, materialNames: ["Red"], textures: [], textureCount: 0, animations: 0,
    bounds: { min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5], size: [1, 1, 1], center: [0, 0.5, 0] },
    renders: { engine: extra[3], samples: Number(extra[4]), width: Number(extra[5]), height: Number(extra[6]), views } }))
} else if (script.endsWith("/cleanup.py") || script.endsWith("/adapt.py")) {
  await copyFile(extra[0], extra[1])
  await writeFile(extra[2], "{}")
} else {
  await Promise.all(extra.map((file) => writeFile(file, "glTF")))
}
`, { mode: 0o700 })
  const pool = machinePool({ registry: filename, directory: path.join(root, "slots"), pollMs: 10 })
  const commands = []
  const machine = { ...pool, run: async (options) => {
    assert.equal((await pool.peek()).running.length, 1, "each owned Blender command holds the real slot")
    commands.push(options.command)
    return pool.run(options)
  } }
  return { root, registry: filename, pool, machine, commands, requests, pending, arrived: arrived.promise, closed: closed.promise, reply: () => reply.resolve(), blender: { label: "fixture Blender", executable, env: {} } }
}

async function within(pending, ms) {
  const timer = new AbortController()
  return Promise.race([pending, setTimeout(ms, { pending: true }, { signal: timer.signal })]).finally(() => timer.abort())
}

for (const action of ["export", "cleanup", "static", "articulated"])
  for (const end of ["abort", "deadline"])
    test(`${action} releases its real Blender slot and stops a held describer at ${end}`, { timeout: 15000 }, async (t) => {
      const fixture = await renderFixture(t, end === "deadline")
      const controller = new AbortController()
      const reason = new Error("The fixture caller stopped this task")
      const deadline = end === "deadline" ? Date.now() + 5000 : Infinity
      const options = { workspace: fixture.root, directory: fixture.root, registry: fixture.registry, machine: fixture.machine, deadline,
        context: { abort: controller.signal }, find: async () => fixture.blender }
      const pending = (action === "export"
        ? runBlender({ ...options, args: { script: "build.py", args: ["made.glb"], outputs: ["made.glb"] } })
        : action === "cleanup"
          ? checkModel({ ...options, file: path.join(fixture.root, "source.glb"), relative: "source.glb" })
          : adaptModel({ ...options, source: path.join(fixture.root, "source.glb"), file: path.join(fixture.root, "made.glb"), relative: "made.glb", route: action, options: {} }))
        .then((value) => ({ value }), (error) => ({ error }))
      fixture.pending.push(pending)
      assert.equal(await within(Promise.race([fixture.arrived.then(() => "arrived"), pending]), 4000), "arrived", "the owned commands reach the describer")
      assert.equal(fixture.commands.length, 2)
      assert.equal((await fixture.pool.peek()).running.length, 0, "no Blender lease is held during inference")
      const next = await fixture.pool.acquire({ command: "fixture next task", project: fixture.root, until: Date.now() + 1000, holdMs: 1000 })
      await next.release()
      if (end === "abort") controller.abort(reason)
      const outcome = await within(pending, end === "abort" ? 1500 : Math.max(1, deadline - Date.now() + 1500))
      // Release even a broken implementation before asserting, so its eventual successful request
      // and file writes finish inside this owned fixture rather than surviving the failed test.
      fixture.reply()
      await pending
      assert.equal(outcome.pending, undefined, "the describer must stop without waiting for its held reply")
      if (end === "abort") assert.equal(outcome.error, reason, "cancellation keeps the caller's reason")
      if (end === "deadline") assert.equal(outcome.error?.name, "TimeoutError")
      assert.equal(await within(fixture.closed, 1000), true, "the request socket is closed")
      assert.equal(fixture.requests.length, 1)
      assert.equal((await fixture.pool.peek()).running.length, 0)
      const shots = await listShots(fixture.root)
      assert.deepEqual(shots.filter((shot) => shot.recorded), [], "a stopped description is not published as a completed render")
      assert.equal(shots.length, 1, "the already saved render images remain available")
      assert.equal(shots[0].frames.length, 6)
      assert.equal(await readFile(path.join(fixture.root, action === "cleanup" ? "source.glb" : "made.glb"), "utf8"), "glTF", "the completed model is preserved")
    })

test("a pre-aborted render description makes no provider request", async (t) => {
  const fixture = await renderFixture(t)
  const reason = new Error("Already stopped")
  fixture.reply()
  await assert.rejects(describeFrames({ workspace: fixture.root, registry: fixture.registry, files: [path.join(fixture.root, "frame.png")], question: "What is visible?", signal: AbortSignal.abort(reason) }), (error) => error === reason)
  assert.equal(fixture.requests.length, 0)
})

test("an expired render description makes no provider request", async (t) => {
  const fixture = await renderFixture(t)
  fixture.reply()
  await assert.rejects(describeFrames({ workspace: fixture.root, registry: fixture.registry, files: [path.join(fixture.root, "frame.png")], question: "What is visible?", deadline: Date.now() - 1 }), { name: "TimeoutError" })
  assert.equal(fixture.requests.length, 0)
})

test("a completed render description still returns the model's answer", async (t) => {
  const fixture = await renderFixture(t)
  fixture.reply()
  assert.equal(await describeFrames({ workspace: fixture.root, registry: fixture.registry, files: [path.join(fixture.root, "frame.png")], question: "What is visible?", deadline: Date.now() + 5000 }), "A fixture box.")
  assert.equal(fixture.requests.length, 1)
})

test("an ordinary provider failure remains a render description note", async (t) => {
  const fixture = await renderFixture(t, false, 503)
  fixture.reply()
  assert.match(await describeFrames({ workspace: fixture.root, registry: fixture.registry, files: [path.join(fixture.root, "frame.png")], question: "What is visible?", signal: new AbortController().signal }), /^The vision model could not describe it: .*HTTP 503$/)
  assert.equal(fixture.requests.length, 1)
})
