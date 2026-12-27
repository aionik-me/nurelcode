import http from "node:http"
import { once } from "node:events"
import { buildMotionRecord, planMotion, validateMotionSpec } from "../../src/motion.js"
import { runMotion } from "../../src/motion-run.js"

// Unlike browser fixtures for the motion collector (design/motion-evidence.md §15, groups 10-15):
// each page exposes window.__motion as an app would, and each spec is written as a project would
// write it. No page or spec names anything the kernel branches on.

// The owned clock (§5.3): the page's own loop advances only while not paused; step(ms) advances the
// simulation by exactly ms and returns its time; render() draws it; resume() logs, so a test sees it ran.
// A frame's timestamp can come before the performance.now() the loop started at: time never runs back.
const OWNED = `
const loop = { paused: false, last: performance.now() }
function frame(now) { if (!loop.paused) { advance(Math.max(0, Math.min(50, now - loop.last))); draw() } loop.last = now; requestAnimationFrame(frame) }
requestAnimationFrame(frame)
const clock = { pause() { loop.paused = true }, step(ms) { advance(ms); return sim.time }, render() { draw() },
  resume() { loop.paused = false; loop.last = performance.now(); console.warn("resumed") } }`

/** (A) A canvas joint and a lagging body with an owned clock: the flap follows its control at 400°/s, the body lags it. */
export const jointPage = `<!doctype html><title>Flap</title><body style="margin:0;background:#123">
<canvas id="c" width="640" height="400"></canvas>
<script>
const g = document.getElementById("c").getContext("2d")
const sim = { time: 0, flap: 0, joint: 0, body: 0 }
function advance(ms) {
  const dt = ms / 1000, rate = 400 * dt
  sim.joint += Math.max(-rate, Math.min(rate, sim.flap * 40 - sim.joint))
  sim.body += (sim.joint - sim.body) * Math.min(1, dt / 0.25)
  sim.time += ms
}
function draw() {
  g.fillStyle = "#123"; g.fillRect(0, 0, 640, 400); g.save(); g.translate(320, 200); g.rotate(sim.body * Math.PI / 180)
  g.fillStyle = "#ddd"; g.fillRect(-150, -20, 300, 40); g.translate(150, 0); g.rotate(sim.joint * Math.PI / 180); g.fillStyle = "#e33"; g.fillRect(0, -10, 80, 20); g.restore()
}
${OWNED}
window.__motion = { ready: true, ...clock,
  state: () => ({ joint: sim.joint, body: sim.body, "input.flap": sim.flap }),
  set(name, value) { if (name !== "flap") throw new Error("no control " + name); sim.flap = value } }
</script>`

export const jointSpec = {
  version: 1,
  web: { ready: "window.__motion?.ready === true" },
  signals: { joint: { unit: "deg", resolution: 0.1 }, body: { unit: "deg", resolution: 0.1 }, "input.flap": { unit: "", resolution: 0.01 } },
  controls: { flap: { range: [0, 1] } },
  scenarios: { deflect: { steps: [{ at: 300, set: { flap: 1 }, name: "down" }, { at: 900, set: { flap: 0 }, name: "up" }], horizon: 600 } },
  expectations: [
    { id: "joint-range", scenario: "deflect", kind: "range", signal: "joint", min: 0, max: 40 },
    { id: "joint-reaches", scenario: "deflect", kind: "reaches", signal: "joint", after: "down", value: { control: "flap", gain: 40 }, fraction: 0.9, within: 300,
      look: "Which way does the red flap point?" },
    { id: "body-responds", scenario: "deflect", kind: "responds", signal: "body", after: "down", direction: "increase", within: 400, look: "Is the grey body tilted?" },
  ],
}

/** (B) A DOM spring panel in real time: no owned clock; an underdamped spring overshoots its target by about 60 px. */
export const springPage = `<!doctype html><title>Spring</title><body style="margin:0;background:#fff">
<div id="panel" style="position:absolute;left:0;top:100px;width:200px;height:120px;background:#3a7"></div>
<script>
const panel = document.getElementById("panel")
const s = { x: 0, v: 0, target: 0, last: performance.now() }
function frame(now) {
  const ms = Math.min(50, now - s.last)
  s.last = now
  for (let i = 0; i < Math.round(ms); i++) { s.v += (200 * (s.target - s.x) - 10 * s.v) / 1000; s.x += s.v / 1000 }
  panel.style.transform = "translateX(" + s.x + "px)"
  requestAnimationFrame(frame)
}
requestAnimationFrame(frame)
window.__motion = { ready: true, state: () => ({ x: s.x }), set(name, value) { s.target = value * 200 } }
</script>`

export const springSpec = (overshoot) => ({
  version: 1,
  signals: { x: { unit: "px", resolution: 0.5 } },
  controls: { open: { values: [0, 1] } },
  scenarios: { open: { steps: [{ at: 300, set: { open: 1 }, name: "open" }], horizon: 200 } },
  // Real time on a busy test machine draws fewer frames: 150 ms between samples is enough to judge the settle.
  expectations: [{ id: "panel-settles", scenario: "open", kind: "settles", signal: "x", after: "open", target: 200, band: 2, within: 1200, hold: 300, overshoot, maxGap: 150 }],
})

/**
 * (C) A Worker that moves state only while a key is held: the arm turns while F is held (the owned
 * clock), and a Worker started by the key nudges drift on its own, outside step().
 */
export const workerPage = `<!doctype html><title>Leak</title><body style="margin:0;background:#222">
<canvas id="c" width="640" height="400"></canvas>
<script>
const g = document.getElementById("c").getContext("2d")
const sim = { time: 0, held: false, arm: 0, drift: 0 }
const worker = new Worker(URL.createObjectURL(new Blob(["let timer; onmessage = (event) => { clearInterval(timer); if (event.data === 'go') timer = setInterval(() => postMessage(1), 4) }"])))
worker.onmessage = () => { sim.drift += 0.5 }
addEventListener("keydown", (event) => { if (event.key === "f" && !sim.held) { sim.held = true; worker.postMessage("go") } })
addEventListener("keyup", (event) => { if (event.key === "f") { sim.held = false; worker.postMessage("stop") } })
function advance(ms) { if (sim.held) sim.arm += 90 * ms / 1000; sim.time += ms }
function draw() { g.fillStyle = "#222"; g.fillRect(0, 0, 640, 400); g.save(); g.translate(320, 200); g.rotate(sim.arm * Math.PI / 180); g.fillStyle = "#fc3"; g.fillRect(0, -8, 150, 16); g.restore() }
${OWNED}
window.__motion = { ready: true, ...clock, state: () => ({ arm: sim.arm, drift: sim.drift }) }
</script>`

export const workerSpec = {
  version: 1,
  signals: { arm: { unit: "deg", resolution: 0.1 }, drift: { unit: "", resolution: 0.1 } },
  scenarios: { hold: { steps: [{ at: 200, down: "f", name: "press" }, { at: 600, up: "f", name: "release" }], horizon: 300 } },
  expectations: [{ id: "arm-range", scenario: "hold", kind: "range", signal: "arm", min: 0, max: 60 }],
}

/**
 * (D) and (D′) A CSS animation outside state(): a canvas scene in 0,0 640×400 and a spinning bar,
 * inside the scene (?spin=scene) or in a HUD strip below it, from y 440 on (?spin=hud; a 600 px viewport). The scene's own wheel turns
 * only with the owned clock.
 */
export const cssPage = `<!doctype html><title>CSS</title><style>@keyframes spin { to { transform: rotate(360deg) } }
#bar { position: absolute; width: 120px; height: 16px; background: #0cf; animation: spin 1s linear infinite }</style><body style="margin:0;background:#000">
<canvas id="c" width="640" height="400" style="position:absolute;left:0;top:0"></canvas><div id="bar"></div>
<script>
const bar = document.getElementById("bar")
const hud = location.search.includes("spin=hud")
bar.style.left = hud ? "40px" : "400px"; bar.style.top = hud ? "500px" : "120px"
const g = document.getElementById("c").getContext("2d")
const sim = { time: 0, speed: 0, angle: 0 }
function advance(ms) { sim.angle += sim.speed * ms / 1000; sim.time += ms }
function draw() { g.fillStyle = "#333"; g.fillRect(0, 0, 640, 400); g.save(); g.translate(200, 200); g.rotate(sim.angle * Math.PI / 180); g.fillStyle = "#f60"; g.fillRect(-90, -10, 180, 20); g.restore() }
${OWNED}
window.__motion = { ready: true, ...clock, state: () => ({ angle: sim.angle }), set(name, value) { sim.speed = value * 90 } }
</script>`

export const cssSpec = {
  version: 1,
  signals: { angle: { unit: "deg", resolution: 0.1 } },
  controls: { spin: { range: [0, 1] } },
  scenarios: { turn: { steps: [{ at: 200, set: { spin: 1 }, name: "turn" }], horizon: 300 } },
  expectations: [{ id: "angle-range", scenario: "turn", kind: "range", signal: "angle", min: 0, max: 90 }],
}

/**
 * Bounded completion (§15 group 15) on one owned page: ?state=throw throws from state(), ?state=slow
 * takes 60 ms in it, ?step=wrong moves the simulation 1 ms too far from the fifth step on. A held
 * key's release is logged.
 */
export const boundedPage = `<!doctype html><title>Bounded</title><body style="margin:0">
<canvas id="c" width="320" height="200"></canvas>
<script>
const query = location.search
const sim = { time: 0, steps: 0, level: 0, target: 0 }
function advance(ms) { sim.level += (sim.target - sim.level) * Math.min(1, ms / 100); sim.time += ms }
function draw() {}
${OWNED}
addEventListener("keyup", (event) => console.warn("keyup " + event.key))
window.__motion = { ready: true, ...clock,
  step(ms) { sim.steps += 1; advance(ms); return sim.time + (query.includes("step=wrong") && sim.steps >= 5 ? sim.steps - 4 : 0) },
  state() {
    if (query.includes("state=throw")) throw new Error("state is broken")
    if (query.includes("state=slow")) { const end = performance.now() + 60; while (performance.now() < end) {} }
    return { level: sim.level }
  },
  set(name, value) { sim.target = value } }
</script>`

export const boundedSpec = (horizon = 300) => ({
  version: 1,
  signals: { level: { unit: "", resolution: 0.01 } },
  controls: { level: { range: [0, 1] } },
  scenarios: { rise: { steps: [{ at: 100, down: "k", name: "hold" }, { at: 200, set: { level: 1 }, name: "rise" }], horizon } },
  expectations: [{ id: "level-range", scenario: "rise", kind: "range", signal: "level", min: 0, max: 1 }],
})

/**
 * Real mode (§15 group 13) on a page without an owned clock: after go, pulse is 1 for 60 ms at 250 ms,
 * and with ?work the page then works for 120 ms (so a capture cannot start in time); level starts
 * rising 400 ms after go (a delayed response). early is 10 from 100 to 200 ms after the first state()
 * call (the scenario's start) and late from 900 to 1000 ms. ?stall stalls the page for 200 ms while
 * Node takes its first capture (early's violation, at 100 ms), standing in for a renderer that
 * stalls under capture, whatever the renderer.
 */
export const realPage = `<!doctype html><title>Real</title><body style="margin:0;background:#fff">
<div id="dot" style="position:absolute;left:10px;top:10px;width:40px;height:40px;background:#c33"></div>
<script>
// ?slowload holds the page's load event back until the server's slow image answers.
if (location.search.includes("slowload")) document.write('<img src="/slow.png" alt="">')
const dot = document.getElementById("dot")
const s = { start: undefined, go: undefined, worked: !location.search.includes("work") }
const busy = (ms) => { const end = performance.now() + ms; while (performance.now() < end) {} }
const since = () => s.go === undefined ? -1 : performance.now() - s.go
function frame() { dot.style.transform = "translateX(" + level() * 300 + "px)"; requestAnimationFrame(frame) }
requestAnimationFrame(frame)
const pulse = () => { const t = since(); const on = t >= 250 && t < 310; if (on && !s.worked) { s.worked = true; setTimeout(() => busy(120), 0) } return on ? 1 : 0 }
const level = () => Math.max(0, Math.min(1, (since() - 400) / 300))
const window10 = (from, to) => { s.start ??= performance.now(); const t = performance.now() - s.start; return t >= from && t < to ? 10 : 0 }
if (location.search.includes("stall")) {
  const timer = setInterval(() => {
    const collector = window.__nurelcodeMotion
    if (!collector) return
    clearInterval(timer)
    const now = collector.now
    // The runner brackets a screenshot with two page clock reads. Stall before answering
    // the second, so a fast renderer cannot finish the capture before the stall starts.
    let reads = 0
    collector.now = () => {
      reads += 1
      if (reads === 2) busy(200)
      return now()
    }
  }, 2)
}
window.__motion = { ready: true,
  state: () => ({ pulse: pulse(), level: level(), early: window10(100, 200), late: window10(900, 1000) }),
  set(name, value) { if (value) s.go = performance.now() } }
</script>`

export const realSpec = {
  version: 1,
  signals: { pulse: { unit: "", resolution: 0.01 }, level: { unit: "", resolution: 0.01 }, early: { unit: "", resolution: 0.1 }, late: { unit: "", resolution: 0.1 } },
  controls: { go: { values: [0, 1] } },
  scenarios: {
    pulse: { steps: [{ at: 300, set: { go: 1 }, name: "go" }], horizon: 900 },
    push: { steps: [{ at: 600, set: { go: 1 }, name: "push" }], horizon: 600 },
  },
  // Real time on a busy test machine draws fewer frames and answers captures later: the expectations
  // whose windows a test needs judged give it room (maxGap), so the tests check the rules, not the load.
  expectations: [
    { id: "pulse-onset", scenario: "pulse", kind: "responds", signal: "pulse", after: "go", direction: "increase", within: 300, maxGap: 100 },
    // The page's own 120 ms of work falls in this window; 150 ms between samples is enough here.
    { id: "level-responds", scenario: "pulse", kind: "responds", signal: "level", after: "go", direction: "increase", within: 800, maxGap: 150 },
    { id: "push-responds", scenario: "push", kind: "responds", signal: "level", after: "push", direction: "increase", within: 600, maxGap: 150 },
    { id: "early-bound", scenario: "push", kind: "range", signal: "early", max: 5, maxGap: 200 },
    { id: "late-bound", scenario: "push", kind: "range", signal: "late", max: 5 },
  ],
}

/**
 * A local server for test t that serves html at / (and at any query of it), and /slow.png after
 * slowMs (a page that loads it loads that long); anything else is 404.
 */
export async function servePage(t, html, { slowMs = 0 } = {}) {
  const server = http.createServer((request, response) => {
    const where = new URL(request.url, "http://localhost").pathname
    if (where === "/slow.png") return setTimeout(() => { response.statusCode = 404; response.end() }, slowMs)
    if (where !== "/") {
      response.statusCode = 404
      return response.end("missing")
    }
    response.setHeader("content-type", "text/html")
    response.end(html)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => { server.closeAllConnections(); server.close() })
  return `http://127.0.0.1:${server.address().port}/`
}

/**
 * One motion run of spec's scenario (call: planMotion's, 6 frames by default) at url with the
 * collector's captures (src/motion-run.js runMotion, numbersOnly false), and its record as a view
 * builds it. limits replaces the plan's sample budget; view adds viewApp options; the rest goes to
 * runMotion. trace and shots are attempt 1's.
 */
export async function recordRun({ url, spec, call = {}, limits, view, ...options }) {
  const checked = validateMotionSpec(spec)
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  const planned = planMotion(checked.spec, { frames: 6, ...call })
  if (!planned.ok) throw new Error(planned.errors.join("; "))
  const plan = limits ? { ...planned.plan, limits: { ...planned.plan.limits, ...limits } } : planned.plan
  const ran = await runMotion({ url, plan, web: checked.spec.web, numbersOnly: false, view: { waitMs: 300, width: 640, height: 480, ...view }, ...options })
  const built = ran.mode === "none" ? undefined : buildMotionRecord({ id: "view-1-0123abcd", plan, spec: { file: "test/motion.json", sha256: "a".repeat(64) }, mode: ran.mode,
    attempts: ran.attempts.map((attempt) => ({ ...attempt, shots: attempt.shots.map((shot) => Object.fromEntries(Object.entries(shot).filter((entry) => entry[0] !== "png"))) })),
    budget: ran.budget, stability: ran.stability, ...ran.renderer ? { renderer: ran.renderer } : {} })
  return { plan, ran, built, trace: ran.attempts[0]?.trace, shots: ran.attempts[0]?.shots ?? [] }
}
