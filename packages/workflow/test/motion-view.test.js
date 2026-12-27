import { test } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { once } from "node:events"
import { mkdir, mkdtemp, readFile, realpath, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { testBrowser } from "./fixtures/browser.js"
import { viewApp } from "../src/app-view.js"
import { shootApp } from "../src/app-shot.js"
import { buildConfig } from "../src/config.js"
import { planMotion, readMotionRecord } from "../src/motion.js"
import { runMotion } from "../src/motion-run.js"
import { saveRegistry } from "../src/registry.js"
import { listShots } from "../src/screenshots.js"
import { readMotionSpec, setTestingKey } from "../src/test-tiers.js"
import viewPlugin from "../src/view-plugin.js"
import { jointPage, jointSpec, servePage } from "./fixtures/motion-pages.js"
import { measuredOnGrid, privateStateHome } from "./fixtures/vision-frames.js"
import { removeLast } from "./fixtures/remove-last.js"

// The motion evidence in the view tools (design/motion-evidence.md §13; §15 groups 16 and 17): the
// scenario and expectations arguments, the record with its trace and raw-trace sidecar, and the one
// describer call per shot.
const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
await privateStateHome()
const browser = await testBrowser()
const noBrowser = !browser && "no Chrome or Chromium on this machine"

async function workspace(t) {
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-motion-view-")))
  removeLast(t, folder)
  return folder
}

test("the view tool records a scenario: frames at its events, the trace and its hashed sidecar, and one describer call told inputs and times only", { skip: noBrowser, timeout: 90000 }, async (t) => {
  const project = await workspace(t)
  const asked = []
  // The stand-in describer answers the shot's one question; every other request fails.
  const vision = http.createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const content = JSON.parse(Buffer.concat(chunks).toString()).messages.at(-1).content
    asked.push(content)
    if (asked.length > 1) {
      response.statusCode = 500
      return response.end("only one describer call per shot")
    }
    response.setHeader("content-type", "application/json")
    response.end(JSON.stringify({ choices: [{ message: { content: "Subject: visible\nThe red flap swings down and the grey body tilts after it." } }] }))
  })
  vision.listen(0, "127.0.0.1")
  await once(vision, "listening")
  t.after(() => vision.close())
  const registry = structuredClone(example)
  registry.providers.lan.models.glm.id = "glm"
  registry.providers.ollama.baseURL = `http://127.0.0.1:${vision.address().port}/v1`
  registry.providers.ollama.models.eyes = { id: "eyes:latest", vision: true }
  registry.specialists["image-to-text"] = { ...registry.specialists["image-to-text"], enabled: true, model: "ollama/eyes" }
  await measuredOnGrid(registry.providers.ollama, registry.providers.ollama.models.eyes)
  const filename = path.join(project, "workflow.json")
  await saveRegistry(filename, registry)
  const options = buildConfig(registry, filename, project, process.env, new Set(), {}, ["browser"]).plugin.find((item) => Array.isArray(item) && String(item[0]).endsWith("view-plugin.js"))[1]
  const hooks = await viewPlugin({ directory: project }, options)
  const url = await servePage(t, jointPage)
  const view = { url, wait_ms: 300, width: 640, height: 400, question: "Which way does the flap point?" }

  // Without a spec the view is today's, and the result says what to fix (no dead end).
  const plain = JSON.parse(await hooks.tool.workflow_app_view.execute({ ...view, scenario: "deflect" }, { agent: "nurel" }))
  assert.equal(plain.frames, undefined, "one frame, as without a scenario")
  assert.match(plain.trace.note, /^This project names no motion spec, so this view is at fixed times and judged nothing: .*testing\.motion/)
  assert.equal(asked.length, 1)
  asked.length = 0

  await setTestingKey(project, "motion", "test/motion.json")
  await mkdir(path.join(project, "test"))
  await writeFile(path.join(project, "test", "motion.json"), JSON.stringify(jointSpec))
  const started = Date.now()
  const result = JSON.parse(await hooks.tool.workflow_app_view.execute({ ...view, scenario: "deflect" }, { agent: "nurel" }))
  t.diagnostic(`the motion view took ${Date.now() - started} ms`)
  assert.equal(asked.length, 1, "one describer call for the shot, none while sampling")
  const prompt = asked[0][0].text
  assert.match(prompt, /These are \d frames of the motion scenario "deflect" in order: Frame 1: 0\.28 s exactly, before the first input; Frame 2: 0\.30 s exactly, at down; /)
  assert.match(prompt, /Which way does the red flap point\?/)
  assert.match(prompt, /Is the grey body tilted\?/)
  // Inputs and times only: no event names and none of the trace's numbers.
  assert.doesNotMatch(prompt, /crossing|onset|extremum|joint-reaches|body-responds|deg/)
  assert.equal(result.trace.overall, "pass")
  assert.deepEqual(result.trace.verdicts.map((line) => line.split(":")[0]), ["joint-range (range)", "joint-reaches (reaches)", "body-responds (responds)"])
  assert.match(result.trace.claims, /^clock app-owned; observed at the observation-tick every 16\.667 ms .*pause 2 checked, 0 failed/)
  assert.match(result.trace.frames[0], /^view-\d+-[0-9a-f]{8}\.png: 283\.333 ms; numeric events: reference; binding exact$/)
  assert.equal(result.frames.length, result.trace.frames.length)
  const shots = await listShots(project)
  const shot = shots.find((item) => item.trace)
  assert.deepEqual(shot.trace.frames.map((frame) => frame.frame), shot.frames.map((frame) => frame.name))
  assert.deepEqual(shot.times, shot.trace.frames.map((frame) => Math.round(frame.atMs)))
  const sidecar = await readFile(path.join(project, ".nurel", "screenshots", `${shot.id}.trace.json`), "utf8")
  assert.deepEqual({ ...readMotionRecord(shot.trace, sidecar), tickTimes: undefined }, { ok: true, overall: "pass", verdicts: shot.trace.verdicts, rejudged: true, tickTimes: undefined })
  assert.equal(shot.trace.spec.file, "test/motion.json")
  assert.ok((await stat(path.join(project, shot.frames[0].file.slice(project.length + 1)))).size > 0)

  // A numbers-only run takes no picture and makes no model call.
  const spec = (await readMotionSpec("test/motion.json", { checkout: project })).spec
  const plan = planMotion(spec, { scenario: "deflect" }).plan
  const numbers = await runMotion({ url, plan, web: spec.web, browser })
  assert.deepEqual([numbers.mode, numbers.attempts[0].captures, numbers.attempts[0].shots.length, asked.length], ["owned", false, 0, 1])
  assert.equal(numbers.attempts[0].trace.samples.length, 91)
})

test("without a scenario a view adds no collector and no binding to the page", { skip: noBrowser, timeout: 30000 }, async (t) => {
  const url = await servePage(t, jointPage)
  const view = await viewApp(url, { browser, waitMs: 200, width: 320, height: 200, probe: "Object.keys(window).filter((key) => /nurel/i.test(key)).join() || \"none\"" })
  assert.deepEqual(view.probe, { value: "none" })
  assert.equal(view.motion, undefined)
  assert.equal(view.frames.length, 1)
})

test("a review view judges the candidate's own motion pointer and spec, not main's", { skip: noBrowser, timeout: 90000 }, async (t) => {
  // Main's workspace and the candidate's checkout, each with its own .nurel/testing.json.
  const main = await workspace(t)
  const checkout = await workspace(t)
  const url = await servePage(t, jointPage)
  const loose = JSON.stringify(jointSpec)
  // The tight spec's flap cannot reach 40° within 30 ms: it fails where the loose one passes.
  const tight = JSON.stringify({ ...jointSpec, expectations: jointSpec.expectations.map((item) => item.id === "joint-reaches" ? { ...item, within: 30, maxGap: 20 } : item) })
  const project = async (folder, settings, files) => {
    await mkdir(path.join(folder, ".nurel"), { recursive: true })
    await writeFile(path.join(folder, ".nurel", "testing.json"), JSON.stringify(settings))
    await mkdir(path.join(folder, "test"), { recursive: true })
    for (const [name, text] of Object.entries(files)) await writeFile(path.join(folder, "test", name), text)
  }
  // A caller whose own model reads images: no describer is asked.
  const view = () => shootApp({ workspace: main, registry: path.join(main, "workflow.json"), context: {}, url, checkout, native: true,
    args: { scenario: "deflect", wait_ms: 200, width: 640, height: 400, overlays: "as-is" } })
  await project(main, { motion: "test/motion.json" }, { "motion.json": loose })
  // 1. The candidate points at a tight spec and keeps the old file.
  await project(checkout, { motion: "test/tight.json" }, { "motion.json": loose, "tight.json": tight })
  const switched = await view()
  assert.equal(switched.fields.trace.spec.file, "test/tight.json")
  assert.equal(switched.result.trace.overall, "fail")
  // 2. The candidate turns motion off: no spec runs, whatever main names.
  await project(checkout, { motion: null }, { "motion.json": loose })
  const off = await view()
  assert.equal(off.fields.trace, undefined)
  assert.match(off.result.trace.note, /names no motion spec/)
  // 3. Main names none, the candidate names its own: the candidate's runs.
  await project(main, { motion: null }, {})
  await project(checkout, { motion: "test/motion.json" }, { "motion.json": loose })
  const enabled = await view()
  assert.equal(enabled.fields.trace.spec.file, "test/motion.json")
  assert.equal(enabled.result.trace.overall, "pass")
})
