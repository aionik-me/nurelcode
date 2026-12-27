import { test } from "node:test"
import assert from "node:assert/strict"
import { access } from "node:fs/promises"
import vm from "node:vm"
import { testBrowser } from "./fixtures/browser.js"
import { motionMonitors, planMotion, validateMotionSpec } from "../src/motion.js"
import { motionCollector } from "../src/motion-page.js"
import { boundedPage, boundedSpec, cssPage, cssSpec, jointPage, jointSpec, recordRun, servePage, workerPage, workerSpec } from "./fixtures/motion-pages.js"

// The motion collector (design/motion-evidence.md §15 groups 10-12 and 15): the page collector on a
// model page, then the owned clock in a real headless browser, the one the app-view tests use.
const browser = await testBrowser()
const noBrowser = !browser && "no Chrome or Chromium on this machine"

// A model page for the collector's capture side (its key steps and samples are test/motion-run.test.js's):
// a clock the test moves and frames it runs. The collector and the monitors are evaluated from source
// text in a fresh context, as the page evaluates them, so neither may reach outside itself.
function modelPage(subject, setup, plan) {
  const page = { now: 0, frames: [] }
  const context = vm.createContext({ performance: { now: () => page.now }, subject,
    window: { setTimeout: (callback) => setTimeout(callback, 0), clearTimeout, requestAnimationFrame: (callback) => page.frames.push(callback) } })
  const collector = vm.runInContext(`(${motionCollector})(${motionMonitors}, ${JSON.stringify(plan)}, () => subject, ${JSON.stringify(setup)})`, context)
  // What the page returns reaches Node as JSON.
  page.call = async (name, ...args) => JSON.parse(JSON.stringify(await collector[name](...args)))
  return page
}

function plan(spec, call) {
  const checked = validateMotionSpec(spec)
  assert.ok(checked.ok, checked.errors?.join("; "))
  return planMotion(checked.spec, call).plan
}

// A model app with an owned clock: level follows its control; step returns the simulation's time.
function ownedApp() {
  const app = { time: 0, level: 0, target: 0 }
  return Object.assign(app, {
    state: () => ({ angle: app.level }), set: (name, value) => { app.target = value }, pause() {}, render() {}, resume() {},
    step(ms) { app.level += (app.target - app.level) * 0.5; app.time += ms; return app.time },
  })
}

test("with captures the owned clock stops at each tick a monitor asks for, hands Node the requests and released funds, and rechecks state()", async () => {
  const app = ownedApp()
  const page = modelPage(app, { capture: true, funds: 10 }, plan(cssSpec, {}))
  assert.equal(await page.call("start", "owned"), true)
  // The reference capture comes at the last tick before the first step (200 ms: tick 11).
  const first = await page.call("run", 1e9)
  assert.deepEqual([first.samples.at(-1).tick, first.requests.map((request) => [request.key, request.tick, request.eligible])], [11, [["reference", 11, true]]])
  assert.deepEqual(await page.call("recheck"), [], "nothing moved since the tick's sample")
  app.level = 0.25
  assert.deepEqual(await page.call("recheck"), ["angle"], "a signal that moved past half its resolution without a step")
  app.level = 0
  // The input at 200 ms is the next request, at its own tick.
  const next = await page.call("run", 1e9)
  assert.deepEqual(next.requests.map((request) => [request.key, request.tick]), [["input:0", 12]])
  assert.deepEqual(next.samples.map((sample) => sample.tick), [12])
  // Numbers only, the clock runs to the end without a stop for a picture.
  const numbers = modelPage(ownedApp(), { capture: false }, plan(cssSpec, {}))
  await numbers.call("start", "owned")
  const all = await numbers.call("run", 1e9)
  assert.deepEqual([all.requests, all.done, all.samples.length], [[], true, 31])
})

test("with captures a real-time request wakes Node's slice at once, with the request's tick and page time", async () => {
  const page = modelPage({ state: () => ({ angle: 0 }), set() {} }, { capture: true, funds: 10 }, plan(cssSpec, {}))
  await page.call("start", "real")
  const frame = (ms) => { page.now += ms; page.frames.shift()() }
  frame(0)
  for (let index = 0; index < 11; index++) frame(17)
  // 187 ms: the last frame before the step at 200 ms asks for the reference capture; the slice is not left waiting.
  const slice = await Promise.race([page.call("run", 1e9), new Promise((resolve) => setTimeout(() => resolve("waited"), 1000))])
  assert.notEqual(slice, "waited")
  assert.deepEqual(slice.requests.map((request) => [request.key, request.tick, request.t]), [["reference", 11, 187]])
  assert.deepEqual(await page.call("now"), { t: 187, tick: 11 })
})

test("(A) a canvas joint and a lagging body under the owned clock: kinematic and response frames, every capture bound to its tick, and the same trace twice", { skip: noBrowser, timeout: 60000 }, async (t) => {
  const url = await servePage(t, jointPage)
  const started = Date.now()
  const kinematic = await recordRun({ url, spec: jointSpec, call: { expectations: ["joint-range", "joint-reaches"] }, browser })
  const response = await recordRun({ url, spec: jointSpec, call: { expectations: ["body-responds"] }, browser })
  t.diagnostic(`two owned runs took ${Date.now() - started} ms (${kinematic.ran.wallMs} and ${response.ran.wallMs} ms collecting) on ${kinematic.ran.renderer}`)
  for (const run of [kinematic, response]) {
    assert.equal(run.ran.mode, "owned")
    assert.deepEqual(run.ran.problems, [])
    assert.ok(run.built.ok, run.built.reason)
    // Owned binding (group 11): each capture's state() read after the paint matches its tick, and each frame says so.
    assert.ok(run.shots.length > 0 && run.shots.every((shot) => shot.check.matched), JSON.stringify(run.shots.map((shot) => shot.check)))
    assert.ok(run.built.trace.frames.length > 0 && run.built.trace.frames.every((frame) => frame.binding === "exact" && frame.attempt === 1))
    assert.deepEqual([run.built.trace.claims.clock, run.built.trace.claims.observation.boundary], ["app-owned", "observation-tick"])
    assert.deepEqual(run.built.trace.claims.stability.pause, { checked: 2, failed: 0, ticks: [0, 90] })
    assert.ok(run.built.trace.claims.stability.pixels.checked >= 1)
    assert.equal(run.built.trace.claims.stability.pixels.failed, 0)
    // The last capture gets its pixel check at the run's final tick, funded like the others (§6.3).
    const last = run.trace.samples.at(-1).tick
    assert.equal(run.shots.at(-1).tick, last)
    assert.ok(run.built.trace.claims.stability.pixels.ticks.includes(last), JSON.stringify(run.built.trace.claims.stability.pixels))
    assert.ok(!run.built.trace.budget.skippedChecks.some((check) => check.key === "check:last"), JSON.stringify(run.built.trace.budget.skippedChecks))
  }
  assert.deepEqual(kinematic.built.trace.verdicts.map((verdict) => [verdict.id, verdict.result]), [["joint-range", "pass"], ["joint-reaches", "pass"], ["body-responds", "pass"]])
  // Same kernel, no name branches: the expectations asked for decide the level and where the frames go.
  assert.equal(kinematic.built.trace.level, "kinematic")
  assert.equal(response.built.trace.level, "response")
  const roles = (run) => run.built.trace.frames.flatMap((frame) => frame.events.filter((event) => run.plan.expectations.some((expectation) => expectation.requested && expectation.id === event.id)).map((event) => event.role))
  assert.ok(roles(kinematic).includes("crossing"), roles(kinematic).join(", "))
  assert.ok(roles(response).includes("onset") && roles(response).includes("extremum"), roles(response).join(", "))
  assert.notDeepEqual(kinematic.built.trace.frames.map((frame) => frame.tick), response.built.trace.frames.map((frame) => frame.tick))
  // Two fresh browsers record the bit-identical trace; the record still claims no replay.
  assert.deepEqual(kinematic.trace.samples, response.trace.samples)
  assert.deepEqual(kinematic.built.trace.claims.replay, { status: "not-attempted" })
})

test("(C) a Worker that moves state only during input is caught by the capture check, and the frames from then on are bracketed", { skip: noBrowser, timeout: 30000 }, async (t) => {
  const run = await recordRun({ url: await servePage(t, workerPage), spec: workerSpec, browser })
  assert.equal(run.ran.mode, "owned")
  assert.ok(run.built.ok, run.built.reason)
  const stability = run.built.trace.claims.stability
  // The pause checks before and after see nothing: the Worker runs only while F is held.
  assert.equal(stability.pause.failed, 0)
  const press = run.built.trace.scenario.steps[0].tick
  const failure = stability.failures.find((item) => item.kind === "numeric")
  assert.deepEqual(failure, { kind: "numeric", tick: press, signals: ["drift"] })
  assert.ok(stability.capture.failed >= 1)
  const frames = run.built.trace.frames
  assert.ok(frames.some((frame) => frame.tick < press && frame.binding === "exact"), "the reference before the input stays exact")
  assert.ok(frames.filter((frame) => frame.tick >= press).every((frame) => frame.binding === "bracketed" && frame.bindingReason === `stability failure (numeric) at tick ${press}`))
})

test("(D) a CSS animation in the scene region is a visual failure of a pixel check; (D′) one in a HUD outside the region is not drift", { skip: noBrowser, timeout: 40000 }, async (t) => {
  const url = await servePage(t, cssPage)
  const region = { x: 0, y: 0, w: 640, h: 400 }
  const scene = await recordRun({ url: `${url}?spin=scene`, spec: cssSpec, view: { region, height: 600 }, browser })
  assert.equal(scene.ran.mode, "owned")
  const stability = scene.built.trace.claims.stability
  assert.ok(stability.pixels.failed >= 1)
  assert.equal(stability.pixels.region, "region 0,0 640×400")
  assert.ok(stability.failures.length >= 1 && stability.failures.every((failure) => failure.kind === "visual" && failure.region === "region 0,0 640×400"), JSON.stringify(stability.failures))
  // Visual only: the joint's own numbers held at every capture.
  assert.equal(stability.capture.failed, 0)
  const hud = await recordRun({ url: `${url}?spin=hud`, spec: cssSpec, view: { region, height: 600 }, browser })
  const quiet = hud.built.trace.claims.stability
  assert.ok(quiet.pixels.checked >= 1)
  assert.deepEqual([quiet.pixels.failed, quiet.failures], [0, []])
  assert.ok(hud.built.trace.frames.every((frame) => frame.binding === "exact"))
})

test("bounded completion: a horizon past the wall cap, a throwing or slow state(), a wrong step time; resume runs, held keys are released and the profile is removed", { skip: noBrowser, timeout: 90000 }, async (t) => {
  const url = await servePage(t, boundedPage)
  const profiles = []
  // The real browser, launched as the view launches any browser, so the test sees its profile.
  const launch = { label: "chrome", launch: async (flags) => {
    profiles.push(flags.find((flag) => flag.startsWith("--user-data-dir=")).slice("--user-data-dir=".length))
    return { command: browser, args: flags }
  } }
  const started = Date.now()
  const long = await recordRun({ url, spec: boundedSpec(20000), mode: "real", wallMs: 1500, browser: launch })
  assert.ok(Date.now() - started < 12000, `took ${Date.now() - started} ms`)
  assert.equal(long.trace.truncated, "budget")
  assert.deepEqual(long.built.trace.verdicts.map((verdict) => [verdict.result, verdict.reason]), [["unknown", "budget"]])
  assert.ok(long.ran.problems.some((problem) => /^the run passed its \d+ s wall-time budget before the scenario ended$/.test(problem)), long.ran.problems.join("; "))
  const thrown = await recordRun({ url: `${url}?state=throw`, spec: boundedSpec(), browser: launch })
  assert.equal(thrown.ran.mode, "owned")
  assert.deepEqual(thrown.built.trace.verdicts.map((verdict) => [verdict.result, verdict.reason]), [["unknown", "threw"]])
  assert.ok(thrown.ran.view.consoleWarnings.includes("resumed"))
  // The held key (down k, never up) is released once the run is over.
  assert.ok(thrown.ran.view.consoleWarnings.includes("keyup k"), thrown.ran.view.consoleWarnings.join(", "))
  const slow = await recordRun({ url: `${url}?state=slow`, spec: boundedSpec(), browser: launch })
  assert.ok(slow.ran.problems.some((problem) => /^state\(\) took \d+ ms, over the 50 ms it may take, so the run stopped there$/.test(problem)), slow.ran.problems.join("; "))
  assert.equal(slow.built.trace.verdicts[0].result, "unknown")
  const wrong = await recordRun({ url: `${url}?step=wrong`, spec: boundedSpec(), browser: launch })
  assert.ok(wrong.ran.problems.some((problem) => /^step\(16\.6+\d*\) returned the simulation time [\d.]+, not [\d.]+: the app's clock does not follow step\(ms\)$/.test(problem)), wrong.ran.problems.join("; "))
  assert.deepEqual(wrong.built.trace.verdicts.map((verdict) => [verdict.result, verdict.reason]), [["unknown", "truncated"]])
  assert.ok(wrong.ran.view.consoleWarnings.includes("resumed"), "resume runs in finally after a stop")
  assert.equal(profiles.length, 4)
  for (const profile of profiles) await assert.rejects(access(profile), { code: "ENOENT" })
})

test("a run with captures keeps the caller's deadline and abort: refused before any browser starts once they are spent, and bounded by them otherwise", { skip: noBrowser, timeout: 60000 }, async (t) => {
  const url = await servePage(t, boundedPage)
  const launched = []
  const launch = { label: "chrome", launch: async (flags) => { launched.push(flags); return { command: browser, args: flags } } }
  await assert.rejects(recordRun({ url, spec: boundedSpec(), deadline: Date.now() - 1, browser: launch }), /No time is left for a motion run before the deadline/)
  const stopped = new AbortController()
  stopped.abort(new Error("the review was cancelled"))
  await assert.rejects(recordRun({ url, spec: boundedSpec(), signal: stopped.signal, browser: launch }), /the review was cancelled/)
  assert.equal(launched.length, 0, "no browser started")
  // A 20 s scenario in real time under a 15 s deadline ends by the deadline, its trace cut short.
  const deadline = Date.now() + 15000
  const bounded = await recordRun({ url, spec: boundedSpec(20000), mode: "real", deadline, browser: launch })
  assert.ok(Date.now() <= deadline + 1000, `${Date.now() - deadline} ms past the deadline`)
  assert.equal(bounded.trace.truncated, "budget")
  assert.equal(launched.length, 1)
})
