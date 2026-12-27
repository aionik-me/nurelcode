import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "node:os"
import { promisify } from "node:util"
import { saveRegistry } from "../src/registry.js"
import { pluginState, readyPlugins } from "../src/plugins/catalog.js"
import { connectRole, refreshGatewayMedia, status } from "../src/plugins/connect.js"
import { cachedConnect, connectCacheWritten, documentKey, readConnect, refreshMesh, useConnectCache } from "../src/nurel-connect.js"
import { meshNotes, runMesh } from "../src/plugins/mesh/run.js"
import { GLB, PNG, connectGateway } from "./fixtures/connect-media.js"

const MESH = { model: "sculptor", role: "@mesh", status: "qualified", engine: "ready", format: "glb" }

async function setup(t, options = {}) {
  const served = await connectGateway({ roles: { coder: ["flash"] }, ...options })
  t.after(() => served.close())
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-mesh-discovery-"))
  t.after(async () => { await connectCacheWritten(); await rm(directory, { recursive: true, force: true }) })
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  registry.providers.connect = { kind: "nurel", baseURL: served.url, apiKeyEnv: "MESH_KEY", models: {} }
  const file = path.join(directory, "workflow.json")
  await saveRegistry(file, registry)
  return { served, registry, directory, file, env: { MESH_KEY: served.key } }
}

test("a capability-only @mesh enables the tool, saves a polled job, and survives a cache-only launch", async (t) => {
  const { served, registry, directory, file, env } = await setup(t, { mesh: [MESH] })
  const cache = path.join(directory, "connect-cache.json")
  await useConnectCache(cache)
  t.after(async () => { await connectCacheWritten(); await useConnectCache(undefined) })
  assert.equal((await pluginState("mesh", { registry: file, env })).state, "ready")
  await refreshGatewayMedia(registry, { env })
  await connectCacheWritten()
  const persisted = JSON.parse(await readFile(cache, "utf8"))
  assert.ok(Object.values(persisted.documents).some((entry) => entry.mesh?.entry?.model === MESH.model))
  const offline = () => { throw new Error("a launch never asks the gateway") }
  assert.ok((await readyPlugins({ registry: file, env, cached: true, transport: offline })).includes("mesh"))
  const relaunched = await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", `
    import { useConnectCache } from ${JSON.stringify(new URL("../src/nurel-connect.js", import.meta.url).href)};
    import { pluginState } from ${JSON.stringify(new URL("../src/plugins/catalog.js", import.meta.url).href)};
    await useConnectCache(${JSON.stringify(cache)});
    console.log((await pluginState("mesh", {registry: ${JSON.stringify(file)}, env: ${JSON.stringify(env)}, cached: true,
      transport: () => { throw new Error("cache only") }})).state);
  `])
  assert.equal(relaunched.stdout.trim(), "ready", "a fresh process discovers mesh without a network read")
  assert.equal((await connectRole(registry, "mesh", { env, recheck: true })).serves, MESH.model)
  assert.ok(served.requests.some((request) => request.path === "/v1/meshes/capabilities" && request.conditional), "mesh rechecks use their own ETag")
  await writeFile(path.join(directory, "chair.png"), PNG)
  const result = await runMesh({ workspace: directory, directory, registry: file, env, findGate: false, find: async () => undefined, delayMs: 1,
    args: { image: "chair.png", output: "chair.glb" } })
  assert.deepEqual(await readFile(path.join(directory, "chair.glb")), GLB)
  assert.match(result.madeBy, /@mesh.*sculptor/)
  assert.equal(served.requests.filter((request) => request.method === "POST" && request.path === "/v1/meshes").length, 1)
})

test("a 403 revokes cached mesh readiness even when a legacy connect document lists it", async (t) => {
  const { served, registry, file, env } = await setup(t, { roles: { mesh: ["sculptor"] }, mesh: [MESH] })
  assert.equal((await connectRole(registry, "mesh", { env })).serves, MESH.model)
  served.meshStatus = 403
  const refused = await connectRole(registry, "mesh", { env, recheck: true })
  assert.match(refused.missing, /403|not permitted|not allowed/i)
  assert.equal((await pluginState("mesh", { registry: file, env, cached: true })).state, "needs-model")
  served.meshStatus = undefined
  served.mesh = [{ ...MESH, status: "unavailable" }]
  assert.ok((await connectRole(registry, "mesh", { env, recheck: true })).missing, "a current unavailable capability overrides a legacy listing")
  assert.ok(!served.requests.some((request) => request.method === "POST"), "a refused capability read never submits a job")
})

test("a late older mesh document cannot undo a newer refusal", async (t) => {
  const { served, registry, env } = await setup(t, { mesh: [MESH] })
  const provider = registry.providers.connect
  await readConnect(provider, env)
  const pending = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const older = refreshMesh(provider, env, () => { entered.resolve(); return pending.promise }, { force: true })
  await entered.promise
  served.meshStatus = 403
  await refreshMesh(provider, env, fetch, { force: true })
  pending.resolve(Response.json({ data: [MESH] }))
  await older
  assert.equal(cachedConnect(provider, env).mesh.denied, 403)
})

test("a delayed mesh success cannot replace a later refusal saved by another process", async (t) => {
  const { served, registry, directory, env } = await setup(t, { mesh: [MESH] })
  const cache = path.join(directory, "connect-cache.json")
  await useConnectCache(cache)
  t.after(async () => { await connectCacheWritten(); await useConnectCache(undefined) })
  const provider = registry.providers.connect
  await readConnect(provider, env)
  await connectCacheWritten()
  const pending = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const older = refreshMesh(provider, env, () => { entered.resolve(); return pending.promise }, { force: true })
  await entered.promise
  served.meshStatus = 403
  await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", `
    import { connectCacheWritten, refreshMesh, useConnectCache } from ${JSON.stringify(new URL("../src/nurel-connect.js", import.meta.url).href)};
    await useConnectCache(${JSON.stringify(cache)});
    await refreshMesh(${JSON.stringify(provider)}, ${JSON.stringify(env)}, fetch, {force: true});
    await connectCacheWritten();
  `])
  const denied = JSON.parse(await readFile(cache, "utf8")).documents[documentKey(provider, env)].mesh
  assert.equal(denied.denied, 403)
  pending.resolve(Response.json({ data: [MESH] }))
  await older
  await connectCacheWritten()
  assert.deepEqual(JSON.parse(await readFile(cache, "utf8")).documents[documentKey(provider, env)].mesh, denied,
    "the older successful request does not overwrite the other process's refusal")
  await useConnectCache(cache)
  assert.equal(cachedConnect(provider, env).mesh.denied, 403)
})

test("a mesh refusal wins a cache timestamp tie", async (t) => {
  const { registry, directory, env } = await setup(t, { mesh: [MESH] })
  const cache = path.join(directory, "connect-cache.json")
  await useConnectCache(cache)
  t.after(async () => { await connectCacheWritten(); await useConnectCache(undefined) })
  await connectRole(registry, "mesh", { env })
  await connectCacheWritten()
  const ready = JSON.parse(await readFile(cache, "utf8"))
  const key = documentKey(registry.providers.connect, env)
  const denied = structuredClone(ready)
  denied.documents[key].mesh = { at: ready.documents[key].mesh.at, known: true, denied: 403 }
  await writeFile(cache, JSON.stringify(denied))
  await useConnectCache(cache)
  assert.equal(cachedConnect(registry.providers.connect, env).mesh.denied, 403)
  await writeFile(cache, JSON.stringify(ready))
  await useConnectCache(cache)
  assert.equal(cachedConnect(registry.providers.connect, env).mesh.denied, 403, "a tied allowed snapshot cannot restore access")
})

test("a connect refresh in flight preserves a newer mesh refusal", async (t) => {
  const { served, registry, env } = await setup(t, { mesh: [MESH] })
  const provider = registry.providers.connect
  await connectRole(registry, "mesh", { env })
  const doc = cachedConnect(provider, env).doc
  const pending = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const connecting = readConnect(provider, env, () => { entered.resolve(); return pending.promise })
  await entered.promise
  served.meshStatus = 403
  await refreshMesh(provider, env, fetch, { force: true })
  pending.resolve(Response.json({ ...doc, rev: doc.rev + 1 }))
  await connecting
  assert.equal(cachedConnect(provider, env).mesh.denied, 403)
})

test("saving a mesh change preserves newer text and video metadata written by another process", async (t) => {
  const { served, registry, directory, env } = await setup(t, { mesh: [MESH] })
  const cache = path.join(directory, "connect-cache.json")
  await useConnectCache(cache)
  t.after(async () => { await connectCacheWritten(); await useConnectCache(undefined) })
  await connectRole(registry, "mesh", { env })
  await connectCacheWritten()
  const document = JSON.parse(await readFile(cache, "utf8"))
  const key = documentKey(registry.providers.connect, env)
  const entry = document.documents[key]
  entry.at += 10000
  entry.doc.rev = 99
  entry.mediaAt = Date.now() + 10000
  entry.media = { video: { model: "new-video", role: "@video" } }
  entry.mesh.at -= 1
  await writeFile(cache, JSON.stringify(document))
  served.meshStatus = 403
  await refreshMesh(registry.providers.connect, env, fetch, { force: true })
  await connectCacheWritten()
  const saved = JSON.parse(await readFile(cache, "utf8")).documents[key]
  assert.equal(saved.mesh.denied, 403)
  assert.equal(saved.doc.rev, 99)
  assert.equal(saved.media.video.model, "new-video")
})

test("mesh discovery follows keys, unavailable status and provider changes", async (t) => {
  const first = await setup(t, { mesh: [MESH] })
  assert.equal((await connectRole(first.registry, "mesh", { env: first.env })).serves, MESH.model)
  assert.ok((await connectRole(first.registry, "mesh", { env: { MESH_KEY: "another-key" } })).missing, "another key never inherits readiness")
  first.served.mesh = [{ ...MESH, status: "unavailable", status_reason: "engine disabled" }]
  assert.ok((await connectRole(first.registry, "mesh", { env: first.env, recheck: true })).missing)
  const other = await setup(t, { mesh: [{ ...MESH, model: "other-sculptor" }] })
  first.registry.providers.connect.baseURL = other.served.url
  assert.equal((await connectRole(first.registry, "mesh", { env: { MESH_KEY: other.served.key } })).serves, "other-sculptor")
})

test("startup discovers capability-only images once per account and a relaunch sees revocation", async (t) => {
  const { served, registry, directory, file, env } = await setup(t, { images: { model: "painter", role: "@image" } })
  const cache = path.join(directory, "connect-cache.json")
  await useConnectCache(cache)
  t.after(async () => { await connectCacheWritten(); await useConnectCache(undefined) })
  const provider = registry.providers.connect
  await readConnect(provider, env)
  await refreshGatewayMedia({ ...registry, providers: { connect: provider, duplicate: provider } }, { env })
  await connectCacheWritten()
  assert.equal(served.requests.filter((item) => item.path === "/v1/images/capabilities").length, 1)
  const launch = async () => (await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", `
    import { useConnectCache } from ${JSON.stringify(new URL("../src/nurel-connect.js", import.meta.url).href)}
    import { pluginState } from ${JSON.stringify(new URL("../src/plugins/catalog.js", import.meta.url).href)}
    await useConnectCache(${JSON.stringify(cache)})
    console.log((await pluginState("image", {registry: ${JSON.stringify(file)}, env: ${JSON.stringify(env)}, cached: true})).state)
  `])).stdout.trim()
  assert.equal(await launch(), "ready")
  assert.ok((await connectRole(registry, "image", { cached: true, env: { MESH_KEY: "other" } })).missing)
  const refused = await connectRole(registry, "image", { env, recheck: true, transport: async () => Response.json({}, { status: 403 }) })
  assert.ok(refused.missing)
  await connectCacheWritten()
  assert.equal(await launch(), "needs-model")
  assert.ok(served.requests.every((item) => item.method === "GET"))
})

test("image and video refusals override old roles including a stale video response", async (t) => {
  const { registry, directory, env } = await setup(t, { roles: { image: ["draw"], video: ["film"], "video-edit": ["cut"] } })
  const cache = path.join(directory, "access.json")
  await useConnectCache(cache)
  t.after(async () => { await connectCacheWritten(); await useConnectCache(undefined) })
  const provider = registry.providers.connect
  await readConnect(provider, env)
  const transport = async () => Response.json({}, { status: 403 })
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  const delayed = connectRole(registry, "video", { env, recheck: true, transport: async () => {
    started.resolve()
    await release.promise
    return Response.json({ data: [{ role: "@video", model: "film" }] })
  } })
  await started.promise
  await refreshGatewayMedia(registry, { env, transport })
  release.resolve()
  assert.match((await delayed).missing, /403/)
  for (const role of ["image", "video", "video-edit"]) assert.match((await connectRole(registry, role, { cached: true, env })).missing, /403/)
  await connectCacheWritten()
  const saved = JSON.parse(await readFile(cache, "utf8")).documents[documentKey(provider, env)]
  assert.equal(saved.image.denied, 403)
  assert.equal(saved.mediaDenied, 403)
  assert.equal(saved.media, undefined)
})

const DUST = { object: "mesh.engine", role: "@mesh", model: "dust-2b", engine: "dust-2b", status: "experimental",
  tasks: ["text-to-3d", "image-to-3d"], forms: ["parts", "flat"], largest_dimension_mm: [1, 1000000] }

test("text selects advertised Dust, converts metres and keeps the standard GLB job lifecycle", async (t) => {
  const { served, directory, file, env } = await setup(t, { mesh: [MESH, DUST] })
  const result = await runMesh({ workspace: directory, directory, registry: file, env, findGate: false, find: async () => undefined, delayMs: 1,
    args: { prompt: "A six-sided brass knob", size_m: 0.05, form: "flat", output: "knob.glb" } })
  assert.deepEqual(await readFile(path.join(directory, "knob.glb")), GLB)
  assert.equal(result.engine, DUST.model)
  assert.equal(result.status, "unverified")
  assert.equal(result.bytes, GLB.length)
  assert.match(result.sha256, /^[0-9a-f]{64}$/)
  assert.deepEqual(served.requests.find((r) => r.path === "/v1/meshes" && r.method === "POST").body,
    { model: "dust-2b", prompt: "A six-sided brass knob", largest_dimension_mm: 50, form: "flat", format: "glb" })
  assert.equal(status({ status: "completed", object: "mesh", progress: 1 }), "completed 100%")
  assert.equal(status({ status: "in_progress", object: "video", progress: 1 }), "in_progress 1%")
})

test("explicit image reconstruction and default textured requests stay distinct", async (t) => {
  const { served, directory, file, env } = await setup(t, { mesh: [MESH, DUST] })
  await writeFile(path.join(directory, "prop.png"), PNG)
  const opts = { workspace: directory, directory, registry: file, env, findGate: false, find: async () => undefined, delayMs: 1 }
  await runMesh({ ...opts, args: { image: "prop.png", engine: "dust-2b" } })
  await runMesh({ ...opts, args: { image: "prop.png", prompt: "Plain" } })
  const posts = served.requests.filter((r) => r.method === "POST" && r.path === "/v1/meshes")
  assert.deepEqual(posts.map((r) => r.body), [
    { model: "dust-2b", image: PNG.toString("base64"), format: "glb" },
    { model: "@mesh", image: PNG.toString("base64"), prompt: "Plain", texture: true, format: "glb" },
  ])
})

test("unsupported inputs or a missing engine never start a mesh job", async (t) => {
  const { served, directory, file, env } = await setup(t, { mesh: [MESH] })
  const opts = { workspace: directory, directory, registry: file, env, findGate: false }
  await assert.rejects(runMesh({ ...opts, args: { prompt: "A green cup" } }), /does not offer text-to-3d/)
  await assert.rejects(runMesh({ ...opts, args: { engine: "dust-2b", image: "cup.png", prompt: "A mug" } }), /image or prompt/)
  await assert.rejects(runMesh({ ...opts, args: { prompt: " " } }), /Describe/)
  assert.equal(served.requests.some((r) => r.method === "POST"), false)
})

test("mesh auto-selection follows compatible gateway order and validates dimensions before submission", async (t) => {
  const mesh = [
    { ...DUST, model: "image-only", tasks: ["image-to-3d"] },
    { ...DUST, model: "flat-only", forms: ["flat"] },
    { ...DUST, model: "small", largest_dimension_mm: [10, 100] },
    { ...DUST, model: "large", largest_dimension_mm: [100, 500] },
  ]
  const { served, directory, file, env } = await setup(t, { mesh })
  const make = (args) => runMesh({ workspace: directory, directory, registry: file, env, findGate: false, find: async () => undefined,
    delayMs: 1, args: { prompt: "A brass handle", form: "parts", ...args } })
  assert.equal((await make({ size_m: 0.1 })).engine, "small")
  assert.equal((await make({ size_m: 0.101 })).engine, "large")
  assert.equal((await make({ engine: "large", size_m: 0.1 })).engine, "large")
  await assert.rejects(make({ size_m: 0.501 }), /dimension limits/)
  await assert.rejects(make({ engine: "small", size_m: 0.009 }), /dimension limits/)
  await assert.rejects(make({ engine: "flat-only" }), /form parts/)
  await assert.rejects(make({ engine: "unknown" }), /does not offer text-to-3d/)
  assert.equal(served.requests.filter((r) => r.method === "POST" && r.path === "/v1/meshes").length, 3)
})

test("invalid GLB downloads leave the previous prop intact and axis requests skip the longest-side hint", async (t) => {
  const { served, directory, file, env } = await setup(t, { mesh: [MESH, DUST] })
  const output = path.join(directory, "prop.glb")
  await writeFile(output, GLB)
  served.glb = Buffer.from("glTF truncated")
  const options = { workspace: directory, directory, registry: file, env, findGate: false, find: async () => undefined, delayMs: 1 }
  const args = { prompt: "Tower", output: "prop.glb", size_axis: "height", size_m: 1.5 }
  await assert.rejects(runMesh({ ...options, args: { ...args, size_axis: "unknown" } }), /size_axis/)
  await assert.rejects(runMesh({ ...options, args }), /invalid or empty GLB/)
  assert.deepEqual(await readFile(output), GLB)
  const posts = served.requests.filter((r) => r.method === "POST")
  assert.equal(posts.length, 1)
  assert.equal(posts[0].body.largest_dimension_mm, undefined)
  served.glb = GLB
  await writeFile(output, "existing asset")
  await assert.rejects(runMesh({ ...options, args: { ...args, prompt: "Another tower" } }), /Kept the existing prop.glb/)
  assert.equal(await readFile(output, "utf8"), "existing asset")
})

test("mesh selection hints follow known capabilities and leave legacy offers unspecified", () => {
  assert.equal(meshNotes(), "")
  assert.equal(meshNotes(MESH), "")
  assert.match(meshNotes({ engines: [MESH, DUST] }), /advertises text-to-3D/)
  assert.match(meshNotes({ model: "image", tasks: ["image-to-3d"] }), /no text-to-3D route/)
})

test("textured prompt chains one concept into the image route, checks maps and reuses an existing reference", async (t) => {
  const { served, directory, file, env } = await setup(t, { roles: { image: ["painter"] }, mesh: [MESH, DUST] })
  const opts = { workspace: directory, directory, registry: file, env, findGate: false, find: async () => undefined, delayMs: 1 }
  const args = { textured: true, prompt: "Patinated brass latch", output: "latch.glb" }
  await assert.rejects(runMesh({ ...opts, args }), /image plugin/)
  await assert.rejects(runMesh({ ...opts, canDraw: true, args: { ...args, form: "flat" } }), /omit engine/)
  const result = await runMesh({ ...opts, canDraw: true, args })
  assert.equal(result.status, "unverified")
  assert.ok(result.issues.some((text) => text.includes("texture maps")))
  const posts = () => served.requests.filter((item) => item.method === "POST")
  assert.deepEqual(posts().map((item) => item.path), ["/v1/images/generations", "/v1/meshes"])
  assert.match(posts()[0].body.prompt, /Patinated brass latch/)
  assert.deepEqual(posts()[1].body, { model: "@mesh", image: PNG.toString("base64"), texture: true, format: "glb" })
  await runMesh({ ...opts, args: { image: result.from, textured: true, output: "reuse.glb" } })
  assert.equal(posts().length, 3)
  assert.equal(posts().at(-1).path, "/v1/meshes")
})
