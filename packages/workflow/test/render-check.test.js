import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { listShots } from "../src/screenshots.js"
import { encodePNG } from "../src/png.js"
import { saveRegistry } from "../src/registry.js"
import { ffmpeg } from "../src/plugins/ffmpeg/run.js"
import { findFFmpeg } from "../src/plugins/ffmpeg/install.js"
import { compareRender, locateMarker, renderTargets } from "../src/plugins/godot/render-check.js"
import { replayPlans, replayResult } from "../src/plugins/godot/replays.js"

const red = { color: "#ff0000", center: [0.25, 0.5], tolerance: 0.03, step: "move", replay: "unseen-baseline", tick: 9, target: "Box" }
const ff = await findFFmpeg().catch(() => undefined)

async function setup(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-frame-check-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  return { workspace: root, project: root, deadline: Date.now() + 60000, env: process.env }
}

function picture(left) {
  const data = Buffer.alloc(320 * 240 * 3)
  for (let y = 100; y < 140; y++) for (let x = left; x < left + 40; x++) data[(y * 320 + x) * 3] = 255
  return encodePNG({ width: 320, height: 240, data })
}

function sequence() {
  return { steps: [{ name: "start", frame: 1 }, { name: "move", frame: 2 }], frames: [picture(220), picture(60)] }
}

test("a missing projection, wrong color or displaced image never supplies a match", () => {
  assert.throws(() => renderTargets([{ observed: [{ tick: 3, render: red }] }], { steps: [] }), /needs step move/)
  assert.match(locateMarker(picture(220), red).problem, /center differs/)
  assert.match(locateMarker(picture(60), { ...red, color: "#00ff00" }).problem, /cannot locate/)
  assert.deepEqual(locateMarker(picture(60), red), { pixels: 1600, center: [0.25, 0.5], error: 0 })
})

test("a first matching simulation cannot conceal camera drift on a repeat", () => {
  const trial = (center) => ({ failures: [], observed: [{ tick: 9, render: { ...red, center } }] })
  const result = replayResult("turn", [trial(red.center), trial([0.8, 0.5])])
  const targets = renderTargets([result], sequence())
  assert.equal(targets.length, 1)
  assert.match(locateMarker(picture(60), targets[0]).problem, /center differs/)
})

test("invalid motion and video requests fail before simulation", async (t) => {
  const { project } = await setup(t)
  await mkdir(path.join(project, "test"))
  const render = { step: "move", color: "#ff0000", tolerance: 0.03 }
  for (const expect of [{ peakSlip: [0, 0.1] }, { maxSpan: 4 }, { render: { ...render, tolerance: 0.5 } },
    { render: { ...render, video: { file: "../escape.mp4", at: 0 } } }, { render: { ...render, video: { file: "/outside.mp4", at: 0 } } }]) {
    await writeFile(path.join(project, "test/replays.json"), JSON.stringify([{ name: "move", track: ".", phases: [{ hold: "-", ticks: 8, expect }] }]))
    await assert.rejects(replayPlans(project), /wheelRadius|spanTo|render/)
  }
})

test("a real video must keep the simulated position at the specified event time", { skip: !ff }, async (t) => {
  const setupData = await setup(t)
  const cwd = setupData.project
  await writeFile(path.join(cwd, "frame0.png"), picture(60))
  await writeFile(path.join(cwd, "frame1.png"), picture(220))
  await ffmpeg(ff, ["-framerate", "1", "-i", "frame%d.png", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-r", "24", "take.mp4"], { cwd })
  const check = async (at) => {
    const run = sequence()
    await compareRender({ ...setupData, run, targets: [{ ...red, video: { file: "take.mp4", at } }] })
    return run.steps[1]
  }
  const matching = await check(0.25)
  assert.equal(matching.problem, undefined)
  assert.ok(matching.measurements[0].video.error < 0.01)
  assert.match((await check(1.25)).problem, /take.mp4 at 1.25s.*center differs/)
  const shots = await listShots(cwd)
  assert.equal(shots.length, 1)
  assert.deepEqual(shots[0].labels, ["Game · move", "Video · 1.25s"])
  assert.match((await check(3)).problem, /unverified/)
})

test("a single-image critic sees only visual evidence and cannot overturn a failed measurement", async (t) => {
  const options = await setup(t)
  const requests = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    requests.push(JSON.parse(Buffer.concat(chunks)))
    const content = JSON.stringify({ status: "defect", frames: [requests.length === 1 ? 2 : 99], detail: "Identity changed after occlusion." })
    response.setHeader("content-type", "application/json")
    response.end(JSON.stringify({ choices: [{ message: { content } }] }))
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  registry.providers.lan.models.glm.id = "glm"
  registry.providers.ollama.baseURL = `http://127.0.0.1:${server.address().port}/v1`
  registry.providers.ollama.models.eyes = { id: "eyes:latest", vision: true }
  registry.specialists["image-to-text"] = { ...registry.specialists["image-to-text"], enabled: true, model: "ollama/eyes" }
  options.registry = path.join(options.workspace, "workflow.json")
  await saveRegistry(options.registry, registry)
  const targets = [red]
  const run = sequence()
  assert.equal(await compareRender({ ...options, run, targets }), undefined)
  options.question = "Check identity after the occlusion."
  const bad = sequence()
  bad.frames[1] = picture(220)
  assert.equal(await compareRender({ ...options, run: bad, targets }), undefined)
  assert.match(bad.steps[1].problem, /center differs/)
  assert.equal(requests.length, 0)
  const finding = await compareRender({ ...options, run: sequence(), targets })
  assert.equal(finding.status, "defect", JSON.stringify(finding))
  assert.deepEqual(finding.frames, [2])
  assert.equal(requests.length, 1)
  const content = requests[0].messages.at(-1).content
  assert.equal(content.filter((part) => part.type === "image_url").length, 1)
  assert.doesNotMatch(content[0].text, /unseen-baseline|0\.25|0\.03|#ff0000/)
  const unknown = await compareRender({ ...options, run: sequence(), targets })
  assert.equal(unknown.status, "unverified")
})
