import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { describeShot, shootApp, visionReader } from "../src/app-shot.js"
import { encodePNG } from "../src/png.js"
import { saveRegistry } from "../src/registry.js"
import { FRAME_QUESTION, framesFile, measureFrame, recordFrame } from "../src/vision-frame.js"
import { testBrowser } from "./fixtures/browser.js"

const browserAvailable = process.platform === "linux" && await testBrowser()

// Saved owned PNGs and the actual image request transport only. No page capture, browser discovery
// or browser launcher is involved in describing these frames or sharing their calibration.
async function shotFixture(t, { warm = false, body = false, failCalibration = false } = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-shot-cancel-")))
  const env = { ...process.env, XDG_STATE_HOME: path.join(root, "state") }
  const cache = framesFile(env)
  const arrived = Promise.withResolvers()
  const released = Promise.withResolvers()
  const closed = Promise.withResolvers()
  const requests = []
  const pending = []
  const server = createServer(async (request, response) => {
    if (request.method === "GET") return response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Owned shot fixture</title><p>A private fixture page.</p>")
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const question = JSON.parse(Buffer.concat(chunks).toString()).messages.at(-1).content[0].text
    const kind = question === FRAME_QUESTION ? "calibration" : "description"
    const held = kind === (warm ? "description" : "calibration") && !requests.some((entry) => entry.kind === kind)
    requests.push({ kind, question })
    if (held) {
      response.once("close", () => closed.resolve(true))
      if (body) {
        response.writeHead(200, { "content-type": "application/json" })
        response.write('{"choices":[')
      }
      arrived.resolve()
      await released.promise
    }
    if (response.destroyed) return
    if (kind === "calibration" && failCalibration) return response.writeHead(503).end("fixture unavailable")
    const text = kind === "calibration" ? "Red disc: (250, 700). Blue square: (800, 200)." : "A fixture image at (250, 700)."
    const answer = JSON.stringify({ choices: [{ message: { content: text } }] })
    if (held && body) return response.end(answer.slice(12))
    response.setHeader("content-type", "application/json")
    response.end(answer)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(async () => {
    released.resolve()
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
  const filename = path.join(root, "workflow.json")
  const picture = path.join(root, "shot.png")
  await saveRegistry(filename, registry)
  await writeFile(picture, encodePNG({ width: 400, height: 300, data: Buffer.alloc(400 * 300 * 4, 200) }))
  const reader = await visionReader({ registry: filename, workspace: root, env })
  if (warm) await recordFrame({ identity: reader.identity, frame: "grid", kx: 1, ky: 1, cx: 0, cy: 0, swapped: false,
    width: 400, height: 300, checkedAt: new Date().toISOString(), sample: "Owned known calibration" }, cache)
  return { root, env, cache, reader, requests, pending, page: `http://127.0.0.1:${server.address().port}/`, arrived: arrived.promise, closed: closed.promise, reply: () => released.resolve(),
    describe: (options = {}) => describeShot({ workspace: root, registry: filename, files: [picture], question: "What is visible?", view: { width: 400, height: 300 }, env, ...options }),
    measure: (signal) => measureFrame({ workspace: root, identity: reader.identity, size: { width: 400, height: 300 }, file: cache, signal,
      ask: (prompt, picture, signal) => reader.ask(prompt, [picture], fetch, signal) }) }
}

const settle = (pending) => pending.then((value) => ({ value }), (error) => ({ error }))

async function within(pending, ms) {
  const timer = new AbortController()
  return Promise.race([pending, setTimeout(ms, { pending: true }, { signal: timer.signal })]).finally(() => timer.abort())
}

for (const warm of [false, true])
  for (const end of ["abort", "deadline"])
    test(`${warm ? "cached" : "uncalibrated"} screenshot description stops at ${end}`, { timeout: 12000 }, async (t) => {
      const fixture = await shotFixture(t, { warm, body: end === "deadline" })
      const caller = new AbortController()
      const reason = new Error("The fixture screenshot call was stopped")
      const deadline = end === "deadline" ? Date.now() + 2000 : Infinity
      const pending = settle(fixture.describe({ signal: caller.signal, deadline }))
      fixture.pending.push(pending)
      assert.equal(await within(Promise.race([fixture.arrived.then(() => "arrived"), pending]), 1000), "arrived")
      if (end === "abort") caller.abort(reason)
      const outcome = await within(pending, end === "abort" ? 1500 : Math.max(1, deadline - Date.now() + 1500))
      const socket = await within(fixture.closed, 500)
      fixture.reply()
      await pending
      assert.equal(outcome.pending, undefined, "a stopped shot must not wait for its held model answer")
      if (end === "abort") assert.equal(outcome.error, reason)
      if (end === "deadline") assert.equal(outcome.error?.name, "TimeoutError")
      assert.equal(socket, true, "the stopped request closes before the fixture replies")
      if (!warm) {
        assert.equal(fixture.requests.filter((entry) => entry.kind === "description").length, 0)
        assert.equal(await readFile(fixture.cache).then(() => true, () => false), false, "cancellation does not create an unknown calibration")
      }
    })

for (const end of ["abort", "deadline"])
  test(`a screenshot already at ${end} sends no model request`, async (t) => {
    const fixture = await shotFixture(t)
    const reason = new Error("Already stopped")
    fixture.reply()
    await assert.rejects(fixture.describe(end === "abort" ? { signal: AbortSignal.abort(reason) } : { deadline: Date.now() - 1 }),
      end === "abort" ? (error) => error === reason : { name: "TimeoutError" })
    assert.equal(fixture.requests.length, 0)
  })

test("one caller leaving a shared calibration does not stop the caller still waiting", async (t) => {
  const fixture = await shotFixture(t)
  const first = new AbortController()
  const reason = new Error("Only the first caller stopped")
  const a = settle(fixture.measure(first.signal))
  fixture.pending.push(a)
  await fixture.arrived
  const b = settle(fixture.measure())
  fixture.pending.push(b)
  first.abort(reason)
  const stopped = await within(a, 1500)
  const stillOpen = await within(fixture.closed, 100)
  fixture.reply()
  const finished = await b
  await a
  assert.equal(stopped.pending, undefined, "the stopped caller leaves without waiting for calibration")
  assert.equal(stopped.error, reason)
  assert.equal(stillOpen.pending, true, "another caller still owns the shared request")
  assert.equal(finished.value?.frame, "grid")
  assert.equal(fixture.requests.length, 1, "the continuing caller uses the same calibration")
})

test("the last calibration caller leaving closes the request and a later caller retries cleanly", async (t) => {
  const fixture = await shotFixture(t, { body: true })
  const first = new AbortController()
  const second = new AbortController()
  const reasons = [new Error("First stopped"), new Error("Last stopped")]
  const a = settle(fixture.measure(first.signal))
  fixture.pending.push(a)
  await fixture.arrived
  const b = settle(fixture.measure(second.signal))
  fixture.pending.push(b)
  first.abort(reasons[0])
  second.abort(reasons[1])
  const stopped = await within(Promise.all([a, b]), 1500)
  const socket = await within(fixture.closed, 500)
  fixture.reply()
  await Promise.all([a, b])
  assert.equal(stopped.pending, undefined, "both callers leave without a model reply")
  assert.deepEqual(stopped.map((entry) => entry.error), reasons)
  assert.equal(socket, true)
  assert.equal(await readFile(fixture.cache).then(() => true, () => false), false)
  const retry = await fixture.measure()
  assert.equal(retry.frame, "grid")
  assert.equal(fixture.requests.length, 2, "a cancelled flight is not reused")
  assert.equal(JSON.parse(await readFile(fixture.cache, "utf8"))[fixture.reader.identity].frame, "grid")
})

test("a normal screenshot calibrates once and reuses the frame for the next description", async (t) => {
  const fixture = await shotFixture(t)
  fixture.reply()
  assert.equal((await fixture.describe()).positions.frame, "grid")
  assert.equal((await fixture.describe()).positions.frame, "grid")
  assert.deepEqual(fixture.requests.map((entry) => entry.kind), ["calibration", "description", "description"])
})

test("an ordinary calibration failure still describes the shot with an unverified frame", async (t) => {
  const fixture = await shotFixture(t, { failCalibration: true })
  fixture.reply()
  const shot = await fixture.describe()
  assert.equal(shot.positions.frame, "unknown")
  assert.match(shot.description, /A fixture image/)
  assert.match(JSON.parse(await readFile(fixture.cache, "utf8"))[fixture.reader.identity].error, /HTTP 503/)
})

test("an expired shot budget starts no description before its timer callback runs", async (t) => {
  const fixture = await shotFixture(t)
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  const pending = settle(fixture.describe({ deadline: Date.now() + 10000 }))
  fixture.pending.push(pending)
  assert.equal(await within(Promise.race([fixture.arrived.then(() => "arrived"), pending]), 1000), "arrived")
  // Only Date moves: production timeout-signal.js keeps its real timer. Finishing calibration
  // after the task's wall-clock deadline must not issue another model request in that interval.
  t.mock.timers.tick(20000)
  fixture.reply()
  const outcome = await within(pending, 1000)
  assert.equal(outcome.error?.name, "TimeoutError")
  assert.equal(fixture.requests.filter((entry) => entry.kind === "description").length, 0)
})

test("a captured screenshot passes caller cancellation to its waiting describer", { timeout: 20000, skip: !browserAvailable && "No browser here: capture wiring runs only in Linux containers" }, async (t) => {
  const fixture = await shotFixture(t)
  const caller = new AbortController()
  const reason = new Error("Stopped after capture, during calibration")
  const pending = settle(shootApp({ workspace: fixture.root, registry: path.join(fixture.root, "workflow.json"), context: { abort: caller.signal },
    url: fixture.page, args: { wait_ms: 10, width: 400, height: 300, lens: "look" } }))
  fixture.pending.push(pending)
  assert.equal(await within(Promise.race([fixture.arrived.then(() => "arrived"), pending]), 10000), "arrived")
  caller.abort(reason)
  const stopped = await within(pending, 1500)
  const socket = await within(fixture.closed, 500)
  fixture.reply()
  await pending
  assert.equal(stopped.pending, undefined)
  assert.equal(stopped.error, reason)
  assert.equal(socket, true)
})
