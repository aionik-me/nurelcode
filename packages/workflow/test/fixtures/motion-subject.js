// A deterministic motion subject for the collector and coder-path tests (design/motion-evidence.md
// §15 test group 14): an aileron that follows the roll control at 100 °/s, a flap that the F key
// lowers, and a gear lock the page cannot report (null). With owned, window.__motion also offers the
// owned clock (pause, step, render, resume); stepTime "wrong" makes step(ms) report a clock that runs
// at half speed. Nothing here depends on wall time in owned mode.

export function motionPage({ owned = true, stepTime = "right", subject = true } = {}) {
  const clock = owned ? `pause() { sim.paused = true }, step(ms) { advance(ms); return ${stepTime === "wrong" ? "sim.t / 2" : "sim.t"} }, render() {}, resume() { sim.paused = false; sim.last = performance.now() },` : ""
  return `<!doctype html><title>Motion fixture</title><body><p id="flap">flap up</p>
<script>
const sim = { t: 0, roll: 0, aileron: 0, flap: false, paused: false, last: performance.now() }
const advance = (ms) => { const target = 20 * sim.roll; const most = 0.1 * ms; const left = target - sim.aileron; sim.aileron += Math.abs(left) <= most ? left : Math.sign(left) * most; sim.t += ms }
const loop = (now) => { if (!sim.paused) advance(Math.min(now - sim.last, 50)); sim.last = now; requestAnimationFrame(loop) }
requestAnimationFrame(loop)
addEventListener("keydown", (event) => { if (event.key === "f") { sim.flap = true; document.getElementById("flap").textContent = "flap down" } })
${subject ? `window.__motion = {
  state() { return { aileron: Math.round(sim.aileron * 1000) / 1000, "input.roll": sim.roll, "flap.down": sim.flap, "gear.locked": null } },
  set(name, value) { if (name === "roll") sim.roll = value },
  ${clock}
}` : ""}
</script>`
}

// The spec the page satisfies, with what each test adds: aileron-snappy (C1) cannot reach 90% of the
// command in 100 ms, so it fails; gear-locks (C2) reads a signal the page reports as null, so it is unknown.
export function motionSpec({ failing = false, unknown = false } = {}) {
  return {
    version: 1,
    signals: { aileron: { unit: "deg", resolution: 0.1 }, "input.roll": { unit: "", resolution: 0.01 }, "flap.down": { type: "boolean" }, "gear.locked": { type: "boolean" } },
    controls: { roll: { range: [-1, 1] } },
    scenarios: { sweep: { steps: [{ at: 200, set: { roll: 1 }, name: "full-right" }, { at: 400, press: "f", name: "flap" }, { at: 700, set: { roll: 0 }, name: "center" }], horizon: 300 } },
    expectations: [
      { id: "aileron-range", scenario: "sweep", kind: "range", signal: "aileron", min: -20, max: 20 },
      { id: "aileron-follows", scenario: "sweep", kind: "reaches", signal: "aileron", after: "full-right", value: { control: "roll", gain: 20 }, fraction: 0.9, within: 300, criterion: "C1" },
      { id: "flap-holds", scenario: "sweep", kind: "holds", signal: "flap.down", value: true, from: { after: "flap", plus: 0 } },
      ...failing ? [{ id: "aileron-snappy", scenario: "sweep", kind: "reaches", signal: "aileron", after: "full-right", value: { control: "roll", gain: 20 }, fraction: 0.9, within: 100, maxGap: 20, criterion: "C1" }] : [],
      ...unknown ? [{ id: "gear-locks", scenario: "sweep", kind: "holds", signal: "gear.locked", value: true, from: { after: "center", plus: 0 }, criterion: "C2" }] : [],
    ],
  }
}

// A static server for a checkout: index.html on PORT, as a project's serve command would run it.
export const STATIC_SERVER = `import http from "node:http"
import { readFile } from "node:fs/promises"
http.createServer(async (request, response) => {
  if (new URL(request.url, "http://local").pathname !== "/") { response.statusCode = 404; return response.end("missing") }
  response.setHeader("content-type", "text/html")
  response.end(await readFile(\`\${import.meta.dirname}/index.html\`))
}).listen(Number(process.env.PORT), "127.0.0.1")
`
