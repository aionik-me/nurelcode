import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { encodePNG } from "../src/png.js"
import { connectRefreshDelay } from "../src/nurel-connect.js"
import { runImage } from "../src/plugins/image/run.js"
import { browserFrames, runVideo } from "../src/plugins/video/run.js"
import { saveRegistry } from "../src/registry.js"
import { settledAll } from "../src/continuity.js"
import { listShots } from "../src/screenshots.js"
import { MP4, connectGateway } from "./fixtures/connect-media.js"
import { testBrowser } from "./fixtures/browser.js"

// No browser is selected or discovered on macOS. The launch-boundary cases join the existing
// Linux container gate; even there their injected launcher refuses rather than starting a browser.
const browserAvailable = process.platform === "linux" && await testBrowser()

async function mediaFixture(t, stage = "describe", body = false) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-media-stop-")))
  const arrived = Promise.withResolvers()
  const released = Promise.withResolvers()
  const closed = Promise.withResolvers()
  const requests = []
  const pending = []
  const picture = encodePNG({ width: 2, height: 2, data: Buffer.alloc(16, 200) })
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const kind = request.url.includes("/nurel/v1/connect") ? "connect" : request.url.endsWith("/images/generations") ? "draw" : "describe"
    requests.push({ kind, body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined })
    if (kind === stage) {
      response.once("close", () => closed.resolve(true))
      if (body) {
        response.writeHead(200, { "content-type": "application/json" })
        response.write(kind === "draw" ? '{"data":[' : '{"choices":[')
      }
      arrived.resolve()
      await released.promise
    }
    if (response.destroyed) return
    const result = kind === "connect" ? { schema: "nurel.connect/v1", rev: 1, gateway: { id: "held-media", name: "held fixture" }, user: { name: "tester" },
      models: [{ alias: "painter", state: "ready", caps: { tools: false, vision: false, embeddings: false }, concurrency: { streams: 2 } }], roles: { image: ["painter"] }, refresh: { max_age_s: 60 } }
      : kind === "draw" ? { data: [{ b64_json: picture.toString("base64") }] } : { choices: [{ message: { content: "A fixture picture." } }] }
    if (kind === stage && body) return response.end(JSON.stringify(result).slice(kind === "draw" ? 9 : 12))
    response.setHeader("content-type", "application/json")
    response.end(JSON.stringify(result))
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const served = await connectGateway({ roles: { video: ["clipper"] } })
  t.after(async () => {
    released.resolve()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await served.close()
    await Promise.all(pending)
    // A video take's continuity check runs in the background; let it finish before the folder goes.
    await settledAll()
    await rm(root, { recursive: true, force: true })
  })
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  registry.providers.lan.models.glm.id = "glm"
  registry.providers["image-local"].baseURL = `http://127.0.0.1:${server.address().port}/v1`
  registry.providers["image-local"].models.painter = { id: "painter", image: true }
  registry.specialists["text-to-image"] = { ...registry.specialists["text-to-image"], enabled: true, model: "image-local/painter" }
  registry.providers.ollama.baseURL = registry.providers["image-local"].baseURL
  registry.providers.ollama.models.eyes = { id: "eyes:latest", vision: true }
  registry.specialists["image-to-text"] = { ...registry.specialists["image-to-text"], enabled: true, model: "ollama/eyes" }
  registry.providers.connect = { kind: "nurel", baseURL: served.url, apiKeyEnv: "MEDIA_CONNECT_KEY", models: {} }
  const filename = path.join(root, "workflow.json")
  await saveRegistry(filename, registry)
  await writeFile(path.join(root, "frame.png"), picture)
  const executable = path.join(root, "frames.mjs")
  await writeFile(executable, `#!${process.execPath}
import { copyFile, writeFile } from "node:fs/promises"
import path from "node:path"
const args = process.argv.slice(process.argv.indexOf("--") + 1)
const shots = await Promise.all(Array.from({ length: Number(args[3]) }, async (_, index) => {
  const file = path.join(args[1], "frame-" + index + ".png")
  await copyFile("frame.png", file)
  return { file, time: index + 0.5 }
}))
await writeFile(args[2], JSON.stringify({ width: 2, height: 2, fps: 24, frames: 96, seconds: 4, shots }))
`, { mode: 0o700 })
  return { root, registry: filename, picture, served, requests, pending, url: `http://127.0.0.1:${server.address().port}/v1`, arrived: arrived.promise, closed: closed.promise,
    reply: () => released.resolve(), find: async () => ({ executable, env: {}, label: "owned frame extractor" }) }
}

function mediaCall(fixture, kind, options = {}) {
  return (kind === "image" ? runImage : runVideo)({ workspace: fixture.root, directory: fixture.root, registry: fixture.registry,
    env: { ...process.env, MEDIA_CONNECT_KEY: fixture.served.key }, args: { prompt: "Private fixture picture", output: kind === "image" ? "made.png" : "made.mp4", ...(kind === "video" ? { frames: 2 } : {}) },
    find: fixture.find, browser: async () => undefined, delayMs: 10, maxDelayMs: 20, ...options })
}

async function within(pending, ms) {
  const timer = new AbortController()
  return Promise.race([pending, setTimeout(ms, { pending: true }, { signal: timer.signal })]).finally(() => timer.abort())
}

for (const kind of ["image", "video"])
  for (const end of ["abort", "deadline"])
    test(`${kind} stops its held media description at ${end}`, { timeout: 15000 }, async (t) => {
      const fixture = await mediaFixture(t, "describe", end === "deadline")
      const caller = new AbortController()
      const reason = new Error("The fixture media task stopped")
      const deadline = end === "deadline" ? Date.now() + 5000 : Infinity
      const pending = mediaCall(fixture, kind, { context: { abort: caller.signal }, deadline }).then((value) => ({ value }), (error) => ({ error }))
      fixture.pending.push(pending)
      assert.equal(await within(Promise.race([fixture.arrived.then(() => "arrived"), pending]), 4000), "arrived")
      if (end === "abort") caller.abort(reason)
      const outcome = await within(pending, end === "abort" ? 1500 : Math.max(1, deadline - Date.now() + 1500))
      fixture.reply()
      await pending
      assert.equal(outcome.pending, undefined, "a stopped media call must not wait for its held description")
      if (end === "abort") assert.equal(outcome.error, reason)
      if (end === "deadline") assert.equal(outcome.error?.name, "TimeoutError")
      assert.equal(await within(fixture.closed, 1000), true)
      const shots = await listShots(fixture.root)
      assert.deepEqual(shots.filter((shot) => shot.recorded), [])
      assert.equal(shots.length, 1, "raw pictures remain available")
      assert.deepEqual(await readFile(path.join(fixture.root, kind === "image" ? "made.png" : "made.mp4")), kind === "image" ? fixture.picture : MP4)
    })

for (const body of [false, true])
  test(`image generation obeys its caller deadline with held ${body ? "body" : "headers"}`, { timeout: 10000 }, async (t) => {
    const fixture = await mediaFixture(t, "draw", body)
    const deadline = Date.now() + 1500
    const pending = mediaCall(fixture, "image", { deadline, native: true }).then((value) => ({ value }), (error) => ({ error }))
    fixture.pending.push(pending)
    assert.equal(await within(Promise.race([fixture.arrived.then(() => "arrived"), pending]), 1000), "arrived")
    const outcome = await within(pending, Math.max(1, deadline - Date.now() + 1500))
    fixture.reply()
    await pending
    assert.equal(outcome.pending, undefined, "image generation must end at the task deadline")
    assert.equal(outcome.error?.name, "TimeoutError")
    assert.equal(await within(fixture.closed, 1000), true)
    assert.equal(await readFile(path.join(fixture.root, "made.png")).then(() => true, () => false), false)
  })

test("an expired image task sends no generation request", async (t) => {
  const fixture = await mediaFixture(t)
  fixture.reply()
  await assert.rejects(mediaCall(fixture, "image", { deadline: Date.now() - 1 }), { name: "TimeoutError" })
  assert.equal(fixture.requests.length, 0)
})

test("image gateway discovery obeys the task deadline before generation", { timeout: 10000 }, async (t) => {
  const fixture = await mediaFixture(t, "connect")
  const registry = JSON.parse(await readFile(fixture.registry, "utf8"))
  registry.specialists["text-to-image"].enabled = false
  registry.providers.connect.baseURL = fixture.url
  await saveRegistry(fixture.registry, registry)
  const deadline = Date.now() + 1500
  const pending = mediaCall(fixture, "image", { deadline }).then((value) => ({ value }), (error) => ({ error }))
  fixture.pending.push(pending)
  assert.equal(await within(Promise.race([fixture.arrived.then(() => "arrived"), pending]), 1000), "arrived")
  const outcome = await within(pending, Math.max(1, deadline - Date.now() + 1500))
  fixture.reply()
  await pending
  assert.equal(outcome.pending, undefined, "discovery must not outlive the task deadline")
  assert.equal(outcome.error?.name, "TimeoutError")
  assert.equal(fixture.requests.filter((request) => request.kind === "draw").length, 0)
  assert.equal(await within(fixture.closed, 1000), true)
  assert.equal(connectRefreshDelay(registry.providers.connect, { MEDIA_CONNECT_KEY: fixture.served.key }), 0, "a task deadline is not a gateway failure/backoff")
})

for (const end of ["abort", "deadline"])
  test(`video does not select a browser after ${end} during frame discovery`, async (t) => {
    const fixture = await mediaFixture(t)
    const caller = new AbortController()
    const reason = new Error("The fixture stopped while finding an extractor")
    const deadline = end === "deadline" ? Date.now() + 3000 : Infinity
    const selected = []
    // A stand-in FFmpeg that is not there: with none at all, the gateway's own frames are read and
    // no extractor is ever looked for, so the test would hold only where NurelCode's FFmpeg is installed.
    const ffmpeg = async () => ({ ffmpeg: path.join(fixture.root, "missing-ffmpeg"), ffprobe: path.join(fixture.root, "missing-ffprobe"), label: "stand-in FFmpeg" })
    const pending = mediaCall(fixture, "video", { context: { abort: caller.signal }, deadline, native: true, ffmpeg,
      find: async () => {
        if (end === "abort") caller.abort(reason)
        if (end === "deadline") await setTimeout(Math.max(1, deadline - Date.now() + 10))
        return undefined
      }, browser: async () => { selected.push(true); return undefined } }).then((value) => ({ value }), (error) => ({ error }))
    fixture.pending.push(pending)
    const outcome = await pending
    assert.equal(selected.length, 0, "even the inert browser chooser must not run for a stopped call")
    if (end === "abort") assert.equal(outcome.error, reason)
    if (end === "deadline") assert.equal(outcome.error?.name, "TimeoutError")
    assert.deepEqual(await readFile(path.join(fixture.root, "made.mp4")), MP4)
  })

for (const kind of ["image", "video"])
  test(`${kind} still records a completed generated result`, async (t) => {
    const fixture = await mediaFixture(t)
    fixture.reply()
    const result = await mediaCall(fixture, kind)
    assert.equal(result[kind === "image" ? "image" : "frames"].description, "A fixture picture.")
    const [shot] = await listShots(fixture.root)
    assert.equal(shot.kind, kind)
    assert.equal(shot.recorded, true)
  })

for (const end of ["abort", "deadline"])
  test(`video's browser frame reader rejects before launch at ${end}`, { skip: !browserAvailable && "No browser here: browser boundaries run only in Linux containers" }, async (t) => {
    const fixture = await mediaFixture(t)
    await writeFile(path.join(fixture.root, "input.mp4"), MP4)
    const reason = new Error("Already stopped before opening a page")
    const selected = []
    const browser = { label: "refusing fixture", launch: async () => { selected.push(true); assert.fail("a stopped frame reader must not launch") } }
    await assert.rejects(browserFrames({ file: path.join(fixture.root, "input.mp4"), count: 2, browser,
      ...(end === "abort" ? { signal: AbortSignal.abort(reason) } : { deadline: Date.now() - 1 }) }),
    end === "abort" ? (error) => error === reason : { name: "TimeoutError" })
    assert.equal(selected.length, 0)
  })

test("video's browser frame deadline keeps its reason when a pending launcher rejects", { skip: !browserAvailable && "No browser here: browser boundaries run only in Linux containers" }, async (t) => {
  const fixture = await mediaFixture(t)
  await writeFile(path.join(fixture.root, "input.mp4"), MP4)
  const browser = { label: "inert pending fixture", launch: async (_flags, { signal }) => new Promise((resolve, reject) => {
    const stop = () => reject(new Error("The fixture launcher was interrupted"))
    signal.addEventListener("abort", stop, { once: true })
    if (signal.aborted) stop()
  }) }
  await assert.rejects(browserFrames({ file: path.join(fixture.root, "input.mp4"), count: 2, browser, deadline: Date.now() + 200 }), { name: "TimeoutError" })
})

test("video's loopback frame server answers 416 to a range it cannot serve", { timeout: 15000 }, async (t) => {
  const fixture = await mediaFixture(t)
  await writeFile(path.join(fixture.root, "input.mp4"), MP4)
  const statuses = []
  // The launcher asks the loopback server itself and refuses, so no browser starts.
  const browser = { label: "range fixture", launch: async (_flags, { url }) => {
    for (const range of ["bytes=100-50", `bytes=${MP4.length}-`, `bytes=${MP4.length + 10}-${MP4.length + 20}`, "bytes=0-1"])
      statuses.push((await fetch(new URL("video.mp4", url), { headers: { range } })).status)
    throw new Error("The range fixture does not open a page")
  } }
  await assert.rejects(browserFrames({ file: path.join(fixture.root, "input.mp4"), count: 2, browser }), /range fixture does not open/)
  assert.deepEqual(statuses, [416, 416, 416, 206])
})
