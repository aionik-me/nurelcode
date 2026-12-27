import timers from "node:timers/promises"
import { act, checkActions, openPage, viewApp } from "./app-view.js"
import { captureBudget, judgeTrace, motionMonitors, suspectedInterference } from "./motion.js"
import { motionCollector } from "./motion-page.js"

/**
 * The web motion collector (design/motion-evidence.md §4, §6.2-§6.4, §8): it records, the kernel
 * (src/motion.js) decides. One function serves every caller, so a coder's numbers-only check and a
 * view's funded captures run the same sampler, the same in-page monitors (src/motion-page.js) and the
 * same mode decision.
 *
 * runMotion({ url, plan, web, mode, numbersOnly, browser, deadline, signal, wallMs, view, fixed, candidate }) → Promise<MotionRun>
 * - url: a local page (src/app-view.js localURL); plan: planMotion's plan; web: the validated spec's
 *   web ({ subject, ready?, stepMs }); mode: "auto" (owned when the subject's owned clock is complete
 *   and the pause check passes, else real) or "real"; browser: a browser path or launch, as viewApp
 *   takes; deadline: epoch ms nothing outlives; signal aborts; wallMs: the motion wall budget beyond
 *   page load (default 60 s, or the scenario plus 5 s when longer; capped at 90 s, §11), shared by
 *   every attempt.
 * - numbersOnly (the default): no screenshot and no model call. numbersOnly: false is a view's run:
 *   viewApp opens the page with view's options (hide, overlays, region, scale, probe …) and records
 *   the scenario instead of its timed frames, taking the captures the monitors ask for and the
 *   capture budget pays; fixed keeps the view's frames at its interval while the trace is judged;
 *   candidate names the tree an attempt ran on.
 * MotionRun: { mode: "owned" | "real" | "none", gap?: string, attempts: Attempt[], stability, events,
 *   problems: string[], report, wallMs } and, for a view's run, budget, renderer, missed, retry?, view.
 * - gap: why nothing was recorded (no subject, no state(), the page never got ready), a setup gap the
 *   caller names; attempts is then empty.
 * - attempts: buildMotionRecord's Attempt shape, [{ n, captures, reset: "page-load", trace: { samples,
 *   truncated? }, shots, interference }]: attempt 1, and with captures a numbers-only attempt 2 when
 *   suspected capture interference perturbed a requested expectation (§6.4). Each shot keeps its png.
 * - stability: { pause, capture, pixels, failures } (§6.3): the owned clock's pause checks before and
 *   after the scenario, each owned capture's check that state() still shows its tick, and the pixel
 *   checks; failures [{ kind: "numeric", tick, signals } | { kind: "visual", tick, region }].
 * - events: the eligible witnesses the page's monitors named, [{ key, tick }]; problems lists a
 *   disagreement with Node's own judgement of the same samples, and every contract problem once.
 * - report: what the page reported (console errors and warnings, exceptions, failed requests).
 * - budget: the capture budget's summary, planned pixel checks that never ran listed as skipped;
 *   missed: real-time captures that would have shown a later state; retry: the interference rule's outcome.
 */

// How long each in-page slice runs before Node reads its samples, and the motion wall budgets (§11).
const SLICE_MS = 250
const WALL_MS = 60000
const WALL_CAP_MS = 90000
// A page's own load, its web.ready wait, and the wait for its subject to appear after that.
const LOAD_MS = 30000
const READY_MS = 15000
const SUBJECT_MS = 5000
// What a view's run keeps of the caller's deadline for the page's load and the view's own margins.
const VIEW_MARGIN_MS = 8000
// What render() may take, and the pixel check's second screenshot after the first (§6.3).
const RENDER_MS = 2000
const PIXEL_CHECK_MS = 150
// A real-time capture request without an expectation's required precision is late past this.
const TOLERANCE_MS = 50
// The page global the collector lives in while it runs.
const GLOBAL = "__nurelcodeMotion"
const MODES = ["auto", "real"]
const ACTIONS = ["set", "down", "up", "press", "click"]
const ADVICE = "perturbed by capture; run numbers-only (workflow_task_test) or expose the owned clock"
// Two native frames paint what render() drew; a page that draws no frames waits at most 200 ms.
const PAINT = "new Promise((done) => { requestAnimationFrame(() => requestAnimationFrame(() => done(true))); setTimeout(() => done(true), 200) })"
const RENDERER = `(() => { const gl = document.createElement("canvas").getContext("webgl"); if (!gl) return "no WebGL"
  const info = gl.getExtension("WEBGL_debug_renderer_info"); const name = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER)).slice(0, 300)
  gl.getExtension("WEBGL_lose_context")?.loseContext(); return name })()`

/** Collects one scenario's trace from a page (see the module comment for the contract). */
export async function runMotion({ url, plan, web, mode = "auto", numbersOnly = true, browser, deadline = Infinity, signal, wallMs, view = {}, fixed = false, candidate }) {
  signal?.throwIfAborted()
  if (!MODES.includes(mode)) throw new Error(`mode must be ${MODES.join(" or ")}`)
  const checked = judgeTrace(plan, { samples: [] })
  if (!checked.ok) throw new Error(`runMotion needs planMotion's plan: ${checked.reason}`)
  if (!plan.scenario.steps.every((step) => ACTIONS.includes(step.action?.kind))) throw new Error("runMotion needs planMotion's plan: every step has its action")
  requireWeb(web)
  if (typeof browser !== "string" && typeof browser?.launch !== "function") throw new Error("runMotion needs a browser: a program's path or a launch")
  if (wallMs !== undefined && !(Number.isInteger(wallMs) && wallMs >= 1000)) throw new Error("wallMs must be whole milliseconds of at least 1000")
  // Keys and clicks are checked as the view checks its actions, before a browser starts.
  const inputs = new Map(plan.scenario.steps.flatMap((step, index) => step.action.kind === "set" ? [] : [[index, checkActions([pageInput(step.action)])[0]]]))
  const budget = Math.min(WALL_CAP_MS, wallMs ?? Math.max(WALL_MS, plan.scenario.endMs + 5000))
  const started = Date.now()
  const limit = Math.min(deadline, started + LOAD_MS + (web.ready ? READY_MS : 0) + SUBJECT_MS + budget + 5000)
  if (limit <= started + 1000) throw new Error("No time is left for a motion run before the deadline")
  if (numbersOnly !== true) {
    // A view's run stays within the caller's deadline: the view's own time limit is what is left,
    // and the motion budget is what is left after the page's load and the view's margins.
    const left = Number.isFinite(deadline) ? deadline - started : Infinity
    const seen = await viewApp(url, { ...view, browser, signal, ...(view.ready || !web.ready ? {} : { ready: { expression: web.ready, timeoutMs: READY_MS } }),
      ...(Number.isFinite(left) ? { timeoutMs: Math.min(view.timeoutMs ?? left, left) } : {}),
      trace: { plan, web, mode, inputs, budget: Math.max(1000, Math.min(budget, left - VIEW_MARGIN_MS)), signal, fixed, candidate } })
    return { ...seen.motion, view: seen, wallMs: Date.now() - started }
  }
  const run = await openPage(url, { browser, deadline: limit, reserveMs: SUBJECT_MS + budget, signal, ...(web.ready ? { ready: { expression: web.ready, timeoutMs: READY_MS } } : {}) },
    (session) => collect(session, { plan, web, mode, inputs, budget: Math.min(budget, limit - Date.now() - 3000), signal }))
  return { ...run, wallMs: Date.now() - started }
}

/**
 * The run inside an opened page (src/app-view.js openPage's session): the collector installed, the
 * subject awaited, the mode decided, then slices until the scenario ends, the run stops or its wall
 * budget is spent. capture (a view's run, from viewApp): { take() (one screenshot of the requested
 * view and region), region (the pixel checks' scope), fixed?: { frames, intervalMs }, candidate }.
 */
export async function collect(session, { plan, web, mode, inputs, budget, signal, capture }) {
  const report = () => ({ consoleErrors: [...session.report.consoleErrors], consoleWarnings: [...session.report.consoleWarnings],
    pageErrors: [...session.report.pageErrors], failedRequests: [...session.report.failedRequests] })
  const none = (gap, problems = []) => ({ mode: "none", gap, attempts: [], stability: unchecked(capture?.region), events: [], problems, report: report() })
  if (session.started?.failed) return none(`the page says it cannot start: ${session.started.failed}`)
  if (session.started?.timedOut) return none(`web.ready (${web.ready.slice(0, 200)}) did not become true within ${READY_MS / 1000} s of the page's load`)
  const run = { started: Date.now(), until: Date.now() + budget, plan, web, inputs, signal, capture, problems: [], missed: [], checks: new Set(), budget: captureBudget(plan),
    stability: unchecked(capture?.region) }
  const first = await attempt(session, run, { n: 1, mode, capture: Boolean(capture) && !capture.fixed, limit: plan.limits.samples })
  if (first.gap) return none(first.gap, first.problems)
  const second = first.mode === "real" && capture && !capture.fixed ? await retry(session, run, first.attempt) : undefined
  const renderer = capture ? await evaluate(session, RENDERER).catch(() => undefined) : undefined
  const summary = run.budget.summary()
  // A planned pixel check whose capture never came is unchecked, listed as skipped, never passed (§6.3).
  const unrun = [...plan.budget.reserved, ...plan.budget.unfunded].filter((key) => key.startsWith("check:") && !run.checks.has(key))
    .map((key) => ({ key, tick: null, reason: !capture ? "numbers-only" : first.mode === "real" ? "real-time" : "not-captured" }))
  return { mode: first.mode, attempts: [first.attempt, ...second?.attempt ? [second.attempt.attempt] : []], stability: run.stability,
    events: first.events, problems: [...new Set([...run.problems, ...first.problems, ...second?.attempt?.problems ?? []])].slice(0, 24), report: report(),
    ...capture ? { budget: { ...summary, skippedChecks: [...summary.skippedChecks, ...unrun].slice(0, 64) }, missed: run.missed, ...typeof renderer === "string" ? { renderer } : {},
      ...second?.retry ? { retry: second.retry } : {} } : {} }
}

// One attempt in a freshly loaded page: { mode, attempt, events, problems } or { gap, problems }.
// Attempt 1 decides the clock; a numbers-only attempt 2 runs in real time, as its attempt 1 did.
async function attempt(session, run, { n, mode, capture, limit }) {
  const plan = run.plan
  const funds = capture ? run.budget.remaining() : 0
  // A line break before the closing parenthesis ends a trailing // comment in the subject expression.
  const installed = await evaluate(session, `window.${GLOBAL} = (${motionCollector})(${motionMonitors}, ${JSON.stringify(plan)}, () => (${run.web.subject}\n), ${JSON.stringify({ capture, funds, limit })}); true`)
    .then(() => undefined, (error) => error.message)
  if (installed) return { gap: `the motion collector could not start in the page (is web.subject a JavaScript expression?): ${installed}`, problems: [] }
  const found = await subjectOf(session, run.signal)
  if (!found?.subject) return { gap: `${run.web.subject.slice(0, 200)} is not on the page: the app exposes it, such as window.__motion = { state() { … } }`, problems: [] }
  if (!found.state) return { gap: `${run.web.subject.slice(0, 200)} has no state() function: it returns the declared signals as one flat object`, problems: found.contract }
  const problems = n === 1 ? [...found.contract] : []
  const owned = mode === "auto" && found.owned === "complete" ? await evaluate(session, `window.${GLOBAL}.own()`, { awaitPromise: true }) : undefined
  if (mode === "auto" && found.owned === "incomplete") problems.push(`the owned clock needs pause, step, render and resume together (missing ${found.missing.join(", ")}), so the run used real time`)
  if (owned && !owned.owned) problems.push(`the owned clock was not used: ${owned.reason}; the run used real time`)
  if (owned && !owned.owned && Array.isArray(owned.moved)) pauseResult(run.stability, 0, owned.moved)
  const chosen = owned?.owned ? "owned" : "real"
  if (chosen === "owned") pauseResult(run.stability, 0, [])
  const collected = { samples: [], events: [], shots: [], pageProblems: [], stopped: undefined, truncated: undefined, fixed: 0 }
  const held = new Set()
  const ended = { value: undefined }
  try {
    await evaluate(session, `window.${GLOBAL}.start(${JSON.stringify(chosen)})`)
    const opened = Date.now()
    for (;;) {
      run.signal?.throwIfAborted()
      if (Date.now() >= run.until) {
        collected.truncated = "budget"
        problems.push(`the run passed its ${Math.round((run.until - run.started) / 1000)} s wall-time budget before the scenario ended`)
        break
      }
      // Fixed-time frames come due on the wall clock while the trace is recorded.
      const fixedDue = run.capture?.fixed && collected.fixed < run.capture.fixed.frames ? opened + collected.fixed * run.capture.fixed.intervalMs : Infinity
      const slice = readSlice(await evaluate(session, `window.${GLOBAL}.run(${Math.max(1, Math.min(SLICE_MS, run.until - Date.now(), fixedDue - Date.now()))})`, { awaitPromise: true }), run.inputs)
      collected.samples.push(...slice.samples)
      collected.events.push(...slice.events)
      collected.pageProblems = slice.problems
      run.budget.release(slice.released)
      for (const index of slice.waiting) {
        const dispatched = await act(session.page, run.inputs.get(index), held).then(() => true, (error) => {
          problems.push(`step ${index + 1} (${run.inputs.get(index).type}) could not be dispatched: ${error.message.slice(0, 200)}`)
          return false
        })
        await evaluate(session, `window.${GLOBAL}.applied(${index}, ${dispatched})`)
      }
      // The requests at each tick, in order: an owned slice stops at one tick, a real one may hold several.
      for (const requests of byTick(slice.requests)) {
        const sample = collected.samples.findLast((item) => item.tick === requests[0].tick)
        if (chosen === "owned") await ownedCapture(session, run, collected.shots, requests, sample)
        if (chosen === "real") await realCapture(session, run, collected.shots, requests)
      }
      if (Date.now() >= fixedDue) {
        collected.fixed += 1
        await nodeCapture(session, run, collected.shots, `fixed:${collected.fixed}`, (collected.fixed - 1) * run.capture.fixed.intervalMs)
      }
      if (slice.stopped) {
        collected.stopped = slice.stopped
        problems.push(slice.stopped.reason)
        break
      }
      if (slice.done && fixedDue === Infinity) break
    }
    const last = collected.samples.at(-1)
    // The run is over: funds kept for witnesses that never came go back, but for the last capture's pixel check.
    if (capture && last) run.budget.release(plan.budget.reserved.filter((key) => key !== "check:last"))
    // Owned, the last capture is at the final tick, with the clock still paused there, and gets its pixel
    // check like any (§6.3): taken now unless that tick was captured already, which is then rechecked.
    const final = collected.shots.at(-1)
    if (capture && last && chosen === "owned" && final?.tick !== last.tick) await ownedCapture(session, run, collected.shots, [{ key: "last", role: "last", tick: last.tick, t: last.t, eligible: false }], last)
    if (capture && last && chosen === "owned" && final?.tick === last.tick) await pixelCheck(run, "check:last", last.tick, final.png)
    // A real-time shot holds at least one picture: a run whose captures were all refused or missed shows its last tick.
    if (capture && last && chosen === "real" && !collected.shots.length) await nodeCapture(session, run, collected.shots, "still", last.t)
  } finally {
    // Keys still held are let go, and the app gets its own loop back, whatever happened.
    for (const key of held) await act(session.page, { type: "up", key }, held).catch(() => undefined)
    ended.value = await evaluate(session, `window.${GLOBAL}.end(${chosen === "owned"})`, { awaitPromise: true }).catch((error) => ({ problems: [`the collector's end failed: ${error.message}`] }))
  }
  if (chosen === "owned") pauseResult(run.stability, collected.samples.at(-1)?.tick ?? 0, Array.isArray(ended.value?.pause?.moved) ? ended.value.pause.moved.filter((name) => typeof name === "string") : undefined)
  const truncated = collected.truncated ?? collected.stopped?.truncated
  const trace = { samples: collected.samples, ...(truncated === "budget" ? { truncated } : {}) }
  const captured = capture || Boolean(run.capture?.fixed && n === 1)
  return { mode: chosen, events: collected.events,
    problems: [...problems, ...(Array.isArray(ended.value?.problems) ? ended.value.problems : collected.pageProblems), ...agreement(plan, trace, collected.events)],
    attempt: { n, captures: captured, reset: "page-load", ...(run.capture?.candidate ? { candidate: run.capture.candidate } : {}), trace, shots: collected.shots,
      interference: captured ? suspectedInterference(trace, collected.shots) : [] } }
}

// One owned capture for the requests at one tick, paid first: render the stepped state, paint,
// capture, then check that state() still shows that tick; a pixel check follows at the reference,
// an input and the last capture, within the requested region.
async function ownedCapture(session, run, shots, requests, sample) {
  const tick = requests[0].tick
  const rendered = sample && run.budget.fund(requests) && await evaluate(session, `Promise.resolve(window.${GLOBAL}.render()).then(() => true)`, { awaitPromise: true, timeout: RENDER_MS })
    .then(() => true, (error) => note(run, `render() failed at tick ${tick}, so its frame was not taken: ${error.message}`))
  if (rendered) {
    await evaluate(session, PAINT, { awaitPromise: true })
    const from = Date.now()
    const png = await run.capture.take()
    const to = Date.now()
    run.budget.charge(png.length)
    const moved = await evaluate(session, `window.${GLOBAL}.recheck()`)
    count(run.stability.capture, tick, moved.length > 0)
    if (moved.length) run.stability.failures.push({ kind: "numeric", tick, signals: moved })
    shots.push({ tick, view: "page", keys: requests.map((request) => request.key), png, bytes: png.length, capturedMs: [from - run.started, to - run.started],
      check: { matched: !moved.length, ...(moved.length ? { signals: moved } : {}) } })
    const checks = requests.flatMap((request) => request.key === "reference" ? ["check:reference"] : request.role === "input" ? [`check:input:${request.step}`] : request.key === "last" ? ["check:last"] : [])
    for (const key of checks) await pixelCheck(run, key, tick, png)
  }
  await evaluate(session, `window.${GLOBAL}.funds(${run.budget.remaining()})`)
}

// One pixel check of an owned capture, paid first and taken once per key: a second screenshot of the
// same view and region 150 ms later, with the clock paused, must be the same picture (§6.3).
async function pixelCheck(run, key, tick, png) {
  if (run.checks.has(key)) return
  run.checks.add(key)
  if (!run.budget.check(key, tick)) return
  await timers.setTimeout(PIXEL_CHECK_MS)
  const again = await run.capture.take()
  run.budget.charge(again.length)
  count(run.stability.pixels, tick, !again.equals(png))
  if (!again.equals(png)) run.stability.failures.push({ kind: "visual", tick, region: run.capture.region })
}

// One real-time capture for the requests at one tick: taken at once with the request's page time,
// the bracketing ticks and the latency, or recorded as missed when it is already older than its
// tolerance (the expectation's required precision): the frame would show a later state.
async function realCapture(session, run, shots, requests) {
  const before = await evaluate(session, `window.${GLOBAL}.now()`)
  const asked = requests[0].t
  const latency = before.t - asked
  const tolerance = Math.min(...requests.map((request) => run.plan.expectations.find((expectation) => expectation.id === request.id)?.maxGap ?? TOLERANCE_MS))
  const keys = requests.map((request) => request.key)
  if (latency > tolerance) {
    // Its reserved funds go back to the rest.
    run.budget.release(requests.flatMap((request) => typeof request.reserve === "string" ? [request.reserve] : []))
    if (run.missed.length < 64) run.missed.push({ keys, tick: requests[0].tick, atMs: round(asked), latencyMs: round(latency), toleranceMs: tolerance, reason: "the frame would show a later state" })
  }
  if (latency <= tolerance && run.budget.fund(requests)) {
    const from = Date.now()
    const png = await run.capture.take()
    const to = Date.now()
    run.budget.charge(png.length)
    const after = await evaluate(session, `window.${GLOBAL}.now()`)
    shots.push({ tick: requests[0].tick, view: "page", keys, png, bytes: png.length, capturedMs: [from - run.started, to - run.started], pageMs: [asked, after.t],
      bracket: { before: before.tick, after: after.tick, latencyMs: latency } })
  }
  await evaluate(session, `window.${GLOBAL}.funds(${run.budget.remaining()})`)
}

// A capture at a time Node chose: a fixed-time frame, or the still of a real-time run that took none.
async function nodeCapture(session, run, shots, key, scheduledMs) {
  const before = await evaluate(session, `window.${GLOBAL}.now()`)
  if (before.tick < 0 || !run.budget.fund([{ key, tick: before.tick }])) return
  const from = Date.now()
  const png = await run.capture.take()
  const to = Date.now()
  run.budget.charge(png.length)
  const after = await evaluate(session, `window.${GLOBAL}.now()`)
  shots.push({ tick: before.tick, view: "page", keys: [key], png, bytes: png.length, capturedMs: [from - run.started, to - run.started], pageMs: [before.t, after.t],
    bracket: { before: before.tick, after: after.tick, latencyMs: Math.max(0, before.t - scheduledMs) } })
}

// The interference rule (§6.4): a requested expectation perturbed by a capture gets at most one
// numbers-only attempt in a fresh page load, within what is left of the shared wall-time and sample
// budget; when none fits, the unknown says what to do instead.
async function retry(session, run, first) {
  if (!first.interference.length) return undefined
  const plan = run.plan
  const judged = judgeTrace(plan, first.trace, { interference: first.interference })
  const ids = judged.verdicts.filter((verdict) => verdict.reason === "perturbed" && plan.expectations.some((expectation) => expectation.id === verdict.id && expectation.requested)).map((verdict) => verdict.id)
  if (!ids.length) return undefined
  const room = plan.limits.samples - first.trace.samples.length
  const left = run.until - Date.now()
  if (room < 1) return { retry: { attempted: false, ids, reason: "the run's sample budget is spent", advice: ADVICE } }
  if (left < session.loadMs) return { retry: { attempted: false, ids, reason: `${Math.max(0, left)} ms of the motion budget is left, less than a page load (${session.loadMs} ms)`, advice: ADVICE } }
  const reloaded = await session.reload().then((started) => started?.failed || started?.timedOut ? "the page did not get ready again" : undefined, (error) => error.message)
  if (reloaded) return { retry: { attempted: false, ids, reason: `the page could not be loaded again: ${reloaded}`, advice: ADVICE } }
  const second = await attempt(session, run, { n: 2, mode: "real", capture: false, limit: room })
  if (second.gap) return { retry: { attempted: false, ids, reason: second.gap, advice: ADVICE } }
  return { attempt: second, retry: { attempted: true, ids, ...(second.attempt.trace.truncated ? { truncated: second.attempt.trace.truncated } : {}) } }
}

// The page's subject and what it offers, asked until it has state() or SUBJECT_MS pass: an app often
// exposes it once its modules have loaded.
async function subjectOf(session, signal) {
  const until = Date.now() + SUBJECT_MS
  for (;;) {
    signal?.throwIfAborted()
    const found = await evaluate(session, `window.${GLOBAL}.capabilities()`).catch(() => undefined)
    if ((found?.subject && found.state) || Date.now() >= until) return found
    await timers.setTimeout(100)
  }
}

// One slice as the page returned it, checked at the boundary: the kernel types every sample again.
function readSlice(value, inputs) {
  const given = value !== null && typeof value === "object" ? value : {}
  const list = (key) => Array.isArray(given[key]) ? given[key] : []
  return { samples: list("samples"), events: list("events"), released: list("released").filter((key) => typeof key === "string"),
    requests: list("requests").filter((request) => request !== null && typeof request === "object" && typeof request.key === "string" && Number.isInteger(request.tick) && Number.isFinite(request.t)),
    waiting: list("waiting").filter((index) => inputs.has(index)), done: given.done === true,
    stopped: given.stopped && typeof given.stopped.reason === "string" ? { reason: given.stopped.reason.slice(0, 300), ...(given.stopped.truncated === "budget" ? { truncated: "budget" } : {}) } : undefined,
    problems: list("problems").filter((item) => typeof item === "string").map((item) => item.slice(0, 300)) }
}

// Requests grouped by their tick, in order.
function byTick(requests) {
  return [...Map.groupBy(requests, (request) => request.tick).values()]
}

// The page's monitors and Node's must name the same witnesses at the same ticks (§7.1).
function agreement(plan, trace, events) {
  const judged = judgeTrace(plan, trace)
  if (!judged.ok) return [`the trace could not be judged: ${judged.reason}`]
  const named = (list) => list.filter((event) => event.eligible !== false).map((event) => `${event.key}@${event.tick}`).sort()
  const page = named(events)
  const node = named(judged.events)
  const differ = [...page.filter((item) => !node.includes(item)), ...node.filter((item) => !page.includes(item))]
  return differ.length ? [`the page's monitors and Node's disagree at ${differ.slice(0, 6).join(", ")}`] : []
}

// A pause check's outcome (§6.3); moved undefined means the check did not run.
function pauseResult(stability, tick, moved) {
  if (!moved) return
  count(stability.pause, tick, moved.length > 0)
  if (moved.length) stability.failures.push({ kind: "numeric", tick, signals: moved })
}

function unchecked(region) {
  const none = () => ({ checked: 0, failed: 0, ticks: [] })
  return { pause: none(), capture: none(), pixels: { ...none(), ...(region ? { region } : {}) }, failures: [] }
}

function count(check, tick, failed) {
  check.checked += 1
  if (failed) check.failed += 1
  if (check.ticks.length < 256) check.ticks.push(tick)
}

function note(run, text) {
  if (run.problems.length < 16 && !run.problems.includes(text)) run.problems.push(String(text).slice(0, 400))
  return false
}

async function evaluate(session, expression, { awaitPromise = false, timeout } = {}) {
  const result = await session.page("Runtime.evaluate", { expression, returnByValue: true, awaitPromise, ...(timeout ? { timeout } : {}) })
  if (result.exceptionDetails) throw new Error(String(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text).split("\n")[0].slice(0, 300))
  return result.result?.value
}

// A scenario step's key or click as the view's scripted input.
function pageInput(action) {
  return action.kind === "click" ? { type: "click", x: action.x, y: action.y } : { type: action.kind, key: action.key }
}

function requireWeb(web) {
  const expression = (value, max) => typeof value === "string" && value.trim() && value.length <= max
  if (!(web !== null && typeof web === "object" && expression(web.subject, 1000) && (web.ready === undefined || expression(web.ready, 2000))))
    throw new Error("runMotion needs the validated spec's web: { subject, ready?, stepMs }")
}

const round = (value) => Number.isFinite(value) ? Number(value.toFixed(3)) : null
