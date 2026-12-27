import { test } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { once } from "node:events"
import { access } from "node:fs/promises"
import vm from "node:vm"
import { testBrowser } from "./fixtures/browser.js"
import { judgeTrace, motionMonitors, planMotion, validateMotionSpec } from "../src/motion.js"
import { motionCollector } from "../src/motion-page.js"
import { runMotion } from "../src/motion-run.js"
import { motionPage, motionSpec } from "./fixtures/motion-subject.js"

// The web motion collector's numbers-only path (design/motion-evidence.md §6.2, §13, §15 groups 14
// and 16) on a tiny local page with a deterministic window.__motion, in the browser the app-view
// tests use.
const browser = await testBrowser()
const skip = !browser && "no Chrome or Chromium on this machine"

async function site(t, html) {
  const server = http.createServer((request, response) => {
    if (request.url !== "/") { response.statusCode = 404; return response.end("missing") }
    response.setHeader("content-type", "text/html")
    response.end(html)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  return `http://127.0.0.1:${server.address().port}/`
}

function planned(options) {
  const checked = validateMotionSpec(motionSpec(options))
  assert.equal(checked.ok, true, checked.errors?.join("; "))
  const plan = planMotion(checked.spec, { scenario: "sweep" })
  assert.equal(plan.ok, true, plan.errors?.join("; "))
  return { spec: checked.spec, plan: plan.plan }
}

const verdicts = (plan, run) => Object.fromEntries(judgeTrace(plan, run.attempts[0].trace).verdicts.map((verdict) => [verdict.id, verdict.reason ? `${verdict.result} (${verdict.reason})` : verdict.result]))

test("the owned clock samples every tick exactly, applies set steps in the page and key steps through the browser, and judges on the whole trace without a picture", { skip }, async (t) => {
  const url = await site(t, motionPage({ owned: true }))
  const { spec, plan } = planned({ failing: true, unknown: true })
  const run = await runMotion({ url, plan, web: spec.web, browser })
  assert.equal(run.mode, "owned")
  assert.equal(run.gap, undefined)
  const attempt = run.attempts[0]
  assert.deepEqual([attempt.n, attempt.captures, attempt.reset, attempt.shots, attempt.interference], [1, false, "page-load", [], []], "numbers only: no capture, no shot")
  const samples = attempt.trace.samples
  assert.equal(samples.length, Math.round(plan.scenario.endMs / plan.scenario.stepMs) + 1)
  assert.ok(samples.every((sample, index) => sample.tick === index && sample.t === index * plan.scenario.stepMs), "every observation tick, bound to its own time")
  assert.deepEqual(samples.flatMap((sample) => (sample.steps ?? []).map((step) => [step.index, step.applied, sample.tick])), [[0, true, 12], [1, true, 24], [2, true, 42]],
    "each step applies at the first tick at or after its time, the F key through the browser while the clock waits")
  assert.deepEqual(run.stability.pause, { checked: 2, failed: 0, ticks: [0, samples.at(-1).tick] }, "the pause check runs before and after the scenario")
  assert.deepEqual(verdicts(plan, run), { "aileron-range": "pass", "aileron-follows": "pass", "flap-holds": "pass", "aileron-snappy": "fail", "gear-locks": "unknown (null)" })
  assert.deepEqual(run.problems, [], "the page's monitors and Node's name the same witnesses")
  assert.ok(run.events.some((event) => event.key === "input:1" && event.tick === 24))
})

test("without an owned clock the page is sampled on its own frames in real time, its steps applied as they come due", { skip }, async (t) => {
  const url = await site(t, motionPage({ owned: false }))
  const { spec, plan } = planned({ failing: true })
  const run = await runMotion({ url, plan, web: spec.web, browser })
  assert.equal(run.mode, "real")
  assert.deepEqual(run.stability.pause, { checked: 0, failed: 0, ticks: [] }, "real time claims no pause check")
  const samples = run.attempts[0].trace.samples
  assert.equal(samples[0].t, 0, "real time starts at the first frame sampled")
  assert.ok(samples.every((sample, index) => !index || sample.t > samples[index - 1].t))
  assert.ok(samples.at(-1).t >= plan.scenario.endMs)
  const judged = Object.fromEntries(judgeTrace(plan, run.attempts[0].trace).verdicts.map((verdict) => [verdict.id, verdict]))
  judgedAs(judged["aileron-follows"], "pass")
  judgedAs(judged["flap-holds"], "pass", "a key step is dispatched by the browser in real time too")
  judgedAs(judged["aileron-snappy"], "fail")
})

// A real-time verdict as the kernel must give it: the expected outcome when the samples in its window
// came as close together as it requires, else unknown for the gap or the precision. A busy machine
// draws fewer frames, so this checks the rule, never how loaded the machine was.
function judgedAs(verdict, outcome, message) {
  const precision = verdict.precision
  if (precision.achievedMaxGapMs !== null && precision.achievedMaxGapMs <= precision.requiredMaxGapMs) return assert.equal(verdict.result, outcome, message ?? verdict.id)
  assert.equal(verdict.result, "unknown", `${verdict.id}: samples ${precision.achievedMaxGapMs} ms apart, past the ${precision.requiredMaxGapMs} ms required`)
  assert.ok(["gap", "precision"].includes(verdict.reason) || precision.achievedMaxGapMs === null, JSON.stringify(verdict))
}

test("a missing subject or state() is a named gap; an incomplete owned clock or a pause that does not hold falls back to real time with the reason", { skip }, async (t) => {
  const { spec, plan } = planned()
  const absent = await runMotion({ url: await site(t, motionPage({ subject: false })), plan, web: spec.web, browser })
  assert.equal(absent.mode, "none")
  assert.deepEqual(absent.attempts, [])
  assert.match(absent.gap, /window\.__motion is not on the page: the app exposes it/)
  const stateless = await runMotion({ url: await site(t, "<!doctype html><script>window.__motion = { state: 3, pause() {} }</script>"), plan, web: spec.web, browser })
  assert.match(stateless.gap, /has no state\(\) function/)
  assert.deepEqual(stateless.problems, ["state is present but is not a function (number)"])
  const partial = await runMotion({ url: await site(t, motionPage({ owned: false }).replace("set(name, value)", "pause() {}, set(name, value)")), plan, web: spec.web, browser })
  assert.equal(partial.mode, "real")
  assert.ok(partial.problems.some((problem) => /owned clock needs pause, step, render and resume together \(missing step, render, resume\)/.test(problem)), partial.problems.join("; "))
  // pause() that does not stop the app's own loop: the aileron keeps moving under the pause check.
  const drifting = motionPage({ owned: true }).replace("pause() { sim.paused = true }", "pause() { sim.roll = 1 }")
  const fallback = await runMotion({ url: await site(t, drifting), plan, web: spec.web, browser })
  assert.equal(fallback.mode, "real")
  assert.ok(fallback.problems.some((problem) => /aileron moved within 300 ms after pause\(\)/.test(problem)), fallback.problems.join("; "))
})

test("a step(ms) that reports another simulation time stops the run with the reason, and what it left uncovered stays unknown", { skip }, async (t) => {
  const url = await site(t, motionPage({ owned: true, stepTime: "wrong" }))
  const { spec, plan } = planned()
  const run = await runMotion({ url, plan, web: spec.web, browser })
  assert.equal(run.mode, "owned")
  assert.ok(run.problems.some((problem) => /step\(16\.6+\d*\) returned the simulation time .*: the app's clock does not follow step\(ms\)/.test(problem)), run.problems.join("; "))
  assert.equal(run.attempts[0].trace.samples.length, 2, "the run stops at the tick whose time is wrong")
  assert.deepEqual(Object.values(verdicts(plan, run)), ["unknown (truncated)", "unknown (truncated)", "unknown (truncated)"])
})

test("the collector refuses what it cannot run before a browser starts; a run with captures opens the page as the view does", async () => {
  const { spec, plan } = planned()
  const page = { url: "http://127.0.0.1:9/", plan, web: spec.web, browser: "/nonexistent/chrome" }
  await assert.rejects(runMotion({ ...page, numbersOnly: false }), /The browser executable does not exist: \/nonexistent\/chrome/)
  await assert.rejects(runMotion({ ...page, plan: { version: 1 } }), /needs planMotion's plan: malformed plan/)
  await assert.rejects(runMotion({ ...page, web: { subject: "" } }), /needs the validated spec's web/)
  await assert.rejects(runMotion({ ...page, mode: "virtual" }), /mode must be auto or real/)
  await assert.rejects(runMotion({ ...page, browser: undefined }), /needs a browser/)
  const keyed = structuredClone(plan)
  keyed.scenario.steps[1].action.key = "NoSuchKey"
  await assert.rejects(runMotion({ ...page, plan: keyed }), /Unknown key NoSuchKey/)
})

test("cancellation interrupts navigation and readiness for numbers-only and captured motion, then removes the browser profile", { skip }, async (t) => {
  for (const phase of ["navigation", "readiness"])
    for (const numbersOnly of [true, false]) await t.test(`${phase}, ${numbersOnly ? "numbers only" : "captures"}`, { timeout: 15000 }, async (t) => {
      const controller = new AbortController()
      const reason = new DOMException("Cancelled while the page is waiting", "AbortError")
      const profiles = []
      const closed = Promise.withResolvers()
      const state = { replied: false, stopped: false }
      const server = http.createServer((request, response) => {
        if (phase === "readiness" && request.url === "/") return response.end(motionPage({ owned: true }))
        if (request.url !== (phase === "navigation" ? "/" : "/cancel")) { response.statusCode = 204; return response.end() }
        response.once("close", () => closed.resolve(!state.replied))
        // A bounded fallback lets the old implementation finish too; cancelling must beat it.
        const timer = setTimeout(() => { state.replied = true; response.end(motionPage({ owned: true })) }, 2000)
        t.after(() => clearTimeout(timer))
        controller.abort(reason)
      })
      server.listen(0, "127.0.0.1")
      await once(server, "listening")
      t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)) })
      const configured = planned()
      await assert.rejects(runMotion({ url: `http://127.0.0.1:${server.address().port}/`, plan: configured.plan,
        web: { ...configured.spec.web, ...phase === "readiness" ? { ready: "(window.cancelStarted ||= fetch('/cancel').then(() => window.cancelReady = true), Boolean(window.cancelReady))" } : {} },
        numbersOnly, signal: controller.signal, view: { waitMs: 0, width: 320, height: 200 },
        browser: { launch: async (flags) => {
          profiles.push(flags.find((flag) => flag.startsWith("--user-data-dir=")).slice("--user-data-dir=".length))
          return { command: browser, args: flags, stop: async () => { state.stopped = true } }
        } } }), (error) => error === reason)
      assert.equal(await closed.promise, true, "the browser must disconnect before the held response is sent")
      assert.equal(state.stopped, true, "launcher cleanup finishes before rejection")
      assert.equal(profiles.length, 1)
      await assert.rejects(access(profiles[0]), { code: "ENOENT" })
    })
})

test("a cancellation before launch does nothing; cancellation inside an asynchronous launcher joins its stop without starting its browser", async () => {
  const configured = planned()
  const controller = new AbortController()
  const reason = new DOMException("Cancelled before launch", "AbortError")
  controller.abort(reason)
  await assert.rejects(runMotion({ url: "http://127.0.0.1:9/", plan: configured.plan, web: configured.spec.web, signal: controller.signal,
    browser: { launch: async () => assert.fail("an already cancelled run must not launch") } }), (error) => error === reason)
  const launching = new AbortController()
  const state = { stopped: false, profile: undefined }
  await assert.rejects(runMotion({ url: "http://127.0.0.1:9/", plan: configured.plan, web: configured.spec.web, signal: launching.signal,
    browser: { launch: async (flags, options) => {
      assert.equal(options.signal, launching.signal)
      state.profile = flags.find((flag) => flag.startsWith("--user-data-dir=")).slice("--user-data-dir=".length)
      launching.abort(reason)
      await new Promise((resolve) => setTimeout(resolve, 10))
      return { command: "/nonexistent/browser-must-not-start", args: flags, stop: async () => { state.stopped = true } }
    } } }), (error) => error === reason)
  assert.equal(state.stopped, true)
  await assert.rejects(access(state.profile), { code: "ENOENT" })
})

test("the page collector is one self-contained source: evaluated from its text with the kernel's monitors, it samples a model page and stops for Node at a key step", () => {
  const { plan } = planned()
  const sim = { roll: 0, t: 0 }
  const context = vm.createContext({ performance: { now: () => 0 }, window: { setTimeout, clearTimeout, requestAnimationFrame: () => 0 },
    subject: { state: () => ({ aileron: sim.roll * 20, "input.roll": sim.roll, "flap.down": false, "gear.locked": null }), set: (name, value) => { sim.roll = value },
      pause() {}, step(ms) { sim.t += ms; return sim.t }, render() {}, resume() {} } })
  const collector = vm.runInContext(`(${motionCollector})(${motionMonitors}, ${JSON.stringify(plan)}, () => subject)`, context)
  assert.equal(collector.capabilities().owned, "complete")
  collector.start("owned")
  // The model clock never advances, so the slice runs until the key step at 400 ms, where Node takes over.
  // Values from the context's realm, compared as the page's JSON reaches Node.
  const slice = JSON.parse(JSON.stringify(collector.run(1e9)))
  assert.deepEqual(slice.waiting, [1])
  assert.equal(slice.samples.length, 24)
  assert.deepEqual(slice.samples[12].steps, [{ index: 0, applied: true }], "the roll control is set in the page")
  assert.equal(slice.samples[12].cells[0], 20)
  assert.equal(collector.applied(1, true), true)
  const rest = JSON.parse(JSON.stringify(collector.run(1e9)))
  assert.deepEqual(rest.samples[0].steps, [{ index: 1, applied: true }])
  assert.equal(rest.done, true)
})
