import { createHash } from "node:crypto"
import { lstat, readFile, realpath } from "node:fs/promises"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { act, checkActions, clickPoint, findBrowser, inspectControls, localURL, openPage, visibleElement } from "./app-view.js"
import { PROJECT_FILE } from "./plugins/godot/index.js"
import { managedBrowser } from "./plugins/browser/install.js"
import { startShot } from "./screenshots.js"
import { serveCheckout } from "./serve-checkout.js"
import { resolveServe } from "./test-tiers.js"

const FILE = "test/journey.json"
const object = (item) => item !== null && typeof item === "object" && !Array.isArray(item)
const text = (item) => typeof item === "string" && item.trim() && item.length <= 200
const range = (item) => Array.isArray(item) && item.length === 2 && item.every(Number.isFinite) && item[0] <= item[1]
const integer = (value, min, max) => Number.isInteger(value) && value >= min && value <= max
const stateValue = (value) => range(value) || Number.isFinite(value) || typeof value === "boolean" || value === "" || text(value)

// Only a declared journey opts a project in. A broken, empty or partial manifest
// cannot silently turn an acceptance test into an ordinary launch check.
export async function readJourney(directory) {
  const file = path.join(await realpath(directory), FILE)
  const info = await lstat(file).catch((error) => {
    if (error.code !== "ENOENT") throw error
  })
  if (!info) return
  if (!info.isFile() || info.size > 65536 || await realpath(file) !== file) throw new Error(`${FILE} must be a regular project file up to 64 KiB`)
  const content = await readFile(file, "utf8")
  const input = JSON.parse(content)
  requireKeys(input, ["version", "width", "height", "steps", "visualInputs"], FILE)
  if (input.version !== 1 || !Array.isArray(input.steps) || !integer(input.steps.length, 2, 24))
    throw new Error(`${FILE} needs version 1 and 2–24 steps, starting with a launch expectation`)
  const width = input.width ?? 1280
  const height = input.height ?? 800
  if (!integer(width, 320, 1920) || !integer(height, 240, 1200)) throw new Error(`${FILE} needs width 320–1920 and height 240–1200`)
  const { visualInputs } = input
  if (visualInputs !== undefined && (!Array.isArray(visualInputs) || !visualInputs.length || visualInputs.length > 64 ||
    visualInputs.some((file) => !text(file) || /[:*?\\\0]/.test(file) || file.split("/").some((part) => !part || [".", "..", ".git", ".nurel"].includes(part)))))
    throw new Error(`${FILE} visualInputs needs relative files or directories`)
  const { visualRegion } = await import("./visual-baseline.js")
  const names = new Set()
  const steps = input.steps.map((step, index) => {
    const label = `${FILE} step ${index + 1}`
    requireKeys(step, ["name", "actions", "expect", "withinMs", "stableMs", "visual"], label)
    if (!text(step.name) || names.has(step.name)) throw new Error(`${label} needs a unique name`)
    names.add(step.name)
    const withinMs = step.withinMs ?? 5000
    const stableMs = step.stableMs ?? 100
    if (!integer(withinMs, 100, 30000) || !integer(stableMs, 0, withinMs - 1)) throw new Error(`${label} needs withinMs 100–30000 and a shorter stableMs`)
    if (index === 0 ? step.actions !== undefined : !Array.isArray(step.actions) || !step.actions.some((item) => item?.type !== "wait"))
      throw new Error(`${label} needs a real input after launch. Omit actions on the launch step only.`)
    const actions = step.actions ?? []
    for (const action of actions) {
      const point = action?.selector === undefined ? ["x", "y"] : ["selector"]
      const keys = { click: point, tap: point, wait: ["ms", "until"], type: ["text"] }
      requireKeys(action, ["type", ...(Object.hasOwn(keys, action?.type) ? keys[action.type] : ["key"])], label)
      if (action.until !== undefined && (!object(action.until) || !integer(Object.keys(action.until).length, 1, 12)
        || !Object.entries(action.until).every(([name, value]) => text(name) && stateValue(value))
        || !integer(action.ms, 1, 5000)))
        throw new Error(`${label} wait.until needs 1–12 state measurements and a timeout ms from 1 to 5000`)
      if (["click", "tap"].includes(action.type) && (action.selector !== undefined ? !text(action.selector) : action.x >= width || action.y >= height))
        throw new Error(`${label} needs a ${action.type} selector or coordinates inside the viewport`)
    }
    const checked = checkActions(actions)
    const expect = step.expect
    requireKeys(expect, ["visible", "hidden", "state", "delta", "screen", "travel", "clearance", "clearPoint", "forbid"], label)
    for (const [key, values] of Object.entries(expect)) {
      if (key === "travel") {
        requireTravel(values, index, label)
        continue
      }
      if (key === "clearance") {
        requireKeys(values, ["samples", "range", "count"], label)
        if (!text(values.samples) || !range(values.range) || !integer(values.count, 2, 65536))
          throw new Error(`${label} clearance needs a samples signal, count 2–65536 and a range`)
        continue
      }
      if (key === "clearPoint") {
        requireKeys(values, ["point", "target", "obstacle", "margin"], label)
        const valid = values.point === undefined ? text(values.target)
          : values.target === undefined && Array.isArray(values.point) && values.point.length === 2
            && values.point.every((n, i) => Number.isFinite(n) && n >= 0 && n < (i ? height : width))
        if (!valid || !text(values.obstacle) || values.margin !== undefined && (!Number.isFinite(values.margin) || values.margin < 0))
          throw new Error(`${label} clearPoint needs a target selector or viewport point [x,y], an obstacle selector and an optional nonnegative margin`)
        continue
      }
      if (key === "screen") {
        requireKeys(values, ["color", "dx", "dy"], label)
        const axes = [values.dx, values.dy].filter((value) => value !== undefined)
        if (!index || typeof values.color !== "string" || !/^#[0-9a-f]{6}$/i.test(values.color) || !axes.length
          || !axes.every((axis) => range(axis) && axis[0] >= -1 && axis[1] <= 1))
          throw new Error(`${label} needs a screen color #rrggbb and dx or dy ranges within [-1,1] after launch`)
        continue
      }
      const valid = ["visible", "hidden"].includes(key) ? Array.isArray(values) && values.length && values.every(text)
        : object(values) && Object.keys(values).length && Object.entries(values).every(([name, value]) => text(name)
          && (key === "delta" ? index && range(value) : stateValue(value)))
      if (!valid || Object.keys(values).length > 12) throw new Error(`${label} has invalid ${key} expectations`)
    }
    if (!Object.keys(expect).some((key) => !["screen", "clearance", "clearPoint", "forbid"].includes(key)) || !index && !expect.visible && !expect.state)
      throw new Error(`${label} needs observable expectations. Launch must show a visible element or a measured state.`)
    return { name: step.name, withinMs, stableMs, expect,
      ...(step.visual !== undefined ? { visual: visualRegion(step.visual, width, height, label) } : {}), actions: checked }
  })
  // Preserve the original input budget while letting a long route assert each turn.
  if (steps.reduce((sum, step) => sum + step.actions.length, 0) > 140)
    throw new Error(`${FILE} allows up to 140 actions across all steps`)
  return { steps, width, height, ...(visualInputs ? { visualInputs } : {}), sha256: createHash("sha256").update(content).digest("hex") }
}

const directions = { left: "right", right: "right", forward: "forward", backward: "forward", up: "up", down: "up" }

function requireTravel(travel, index, label) {
  const basis = travel?.direction
  if (!index || typeof basis !== "string" || !Object.hasOwn(directions, basis)) throw new Error(`${label} needs travel direction left/right, forward/backward or up/down after input`)
  const axis = directions[basis]
  requireKeys(travel, ["position", "direction", axis, "distance", "front", "facing", "destination", "radius"], label)
  const size = travel.position?.length
  const vector = (names) => Array.isArray(names) && names.length === size && names.every(text) && new Set(names).size === size
  if (![2, 3].includes(size) || !vector(travel.position) || !vector(travel[axis]) || !range(travel.distance) || travel.distance[0] <= 0)
    throw new Error(`${label} travel needs position and ${axis} signal names (2 or 3 components each) and a positive projected distance range`)
  if ((travel.front !== undefined || travel.facing !== undefined) && (!vector(travel.front) || !["along", "opposite", "sideways"].includes(travel.facing)))
    throw new Error(`${label} needs a rendered front vector and facing along, opposite or sideways`)
  if ((travel.destination !== undefined || travel.radius !== undefined) && (!Array.isArray(travel.destination) || travel.destination.length !== size
    || !travel.destination.every(Number.isFinite) || !Number.isFinite(travel.radius) || travel.radius < 0))
    throw new Error(`${label} needs destination coordinates matching position and a nonnegative radius`)
}

function requireKeys(value, keys, label) {
  if (!object(value)) throw new Error(`${label} needs an object`)
  const unknown = Object.keys(value).find((key) => !keys.includes(key))
  if (unknown === undefined) return
  const launch = label === FILE ? " Launch uses the normal entry point. Keep gameplay rules active and use real inputs. URL, query and test-mode overrides are unsupported." : ""
  throw new Error(`${label} has an unknown field ${unknown}. Allowed fields: ${keys.join(", ")}.${launch}`)
}

// Budget the full timeout for an early start. A measured wait can succeed
// immediately, so only fixed waits and stable samples set a hard lower bound.
export function journeyTiming(steps) {
  let minimumMs = 0
  let conditionalMs = 0
  for (const step of steps) {
    minimumMs += step.stableMs
    for (const action of step.actions) {
      if (action.type !== "wait") continue
      if (action.until) conditionalMs += action.ms
      else minimumMs += action.ms
    }
  }
  return { minimumMs, reserveMs: minimumMs + conditionalMs }
}

// Both a full run and a reviewer's checkpoint follow the declared inputs and
// measurements in a fresh browser. No URL overrides or scripted state jumps.
function journeyPlayer(journey, signal, steps = journey.steps) {
  const { minimumMs, reserveMs } = journeyTiming(steps)
  // The game may choose controls at startup, before the first tap in the
  // full route. A prefix must launch in that same device mode.
  const touch = journey.steps.some((step) => step.actions.some((action) => action.type === "tap"))
  const requireTime = (end) => {
    if (end - Date.now() < minimumMs)
      throw new Error(`${FILE} needs at least ${minimumMs} ms for waits and stable observations. Increase the run deadline or shorten the journey.`)
  }
  const play = (url, browser, ready, limit, publish) => {
    signal?.throwIfAborted()
    const baseDeadline = Date.now() + 90000 + (ready?.timeoutMs ?? 0)
    const end = Math.min(limit, baseDeadline + reserveMs)
    requireTime(end)
    const timeout = AbortSignal.timeout(Math.max(0, end - Date.now()))
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout
    // Do not let a long conditional timeout consume the page's load window.
    const loadReserve = Math.max(minimumMs, end - baseDeadline)
    return openPage(localURL(url), { browser, width: journey.width, height: journey.height, touch, ready, reserveMs: loadReserve, signal: stop, deadline: end },
      (session) => perform(session, { ...journey, steps }, stop, publish))
  }
  return { minimumMs, reserveMs, requireTime, play }
}

// Only the requested frame becomes a candidate screenshot. Never publish a
// partial run as a playthrough, a baseline or an integrated acceptance result.
export async function reviewCheckpoint(directory, name, signal) {
  const plan = await readJourney(directory)
  if (!plan) throw new Error(`No ${FILE} in this candidate. Use actions or report the missing route.`)
  const index = plan.steps.findIndex((step) => step.name === name)
  if (index === -1) throw new Error(`Choose a checkpoint from ${FILE}: ${JSON.stringify(plan.steps.map((step) => step.name))}`)
  const steps = plan.steps.slice(0, index + 1)
  const player = journeyPlayer(plan, signal, steps)
  return {
    info: { name, step: steps.length, total: plan.steps.length, manifest: plan.sha256 },
    actions: steps.flatMap((step) => step.actions),
    minimumMs: player.minimumMs,
    reserveMs: player.reserveMs,
    async capture(url, browser, ready, deadline) {
      const run = await player.play(url, browser, ready, deadline)
      const last = run.steps.at(-1)
      if (last.problem) throw new Error(`Checkpoint ${last.name} failed. ${last.problem} Report the blocked route in your findings.`)
      return { url: run.url, title: run.title, width: plan.width, height: plan.height, ...run.ready ? { ready: run.ready } : {},
        frames: [run.frames.at(-1)], changes: [], at: [last.atMs], ...run.report }
    },
  }
}

export async function playJourney({ directory, workspace = directory, plan, inspect, compare, env = process.env, deadline = Infinity, signal, machine, context, staticOnly = false }) {
  const root = await realpath(directory)
  const journey = plan ?? await readJourney(root)
  if (!journey) throw new Error(`No ${FILE}. Define launch and the first interaction before claiming the app works.`)
  const player = journeyPlayer(journey, signal)
  signal?.throwIfAborted()
  player.requireTime(deadline)
  const browser = (!env.NURELCODE_BROWSER && await managedBrowser({ env })) || await findBrowser(env)
  if (!browser) throw new Error("Playthrough unverified. A working headless browser is required.")
  const godot = await lstat(path.join(root, PROJECT_FILE)).catch((error) => {
    if (error.code !== "ENOENT") throw error
  })
  const viewport = { width: journey.width, height: journey.height }
  const shots = []
  const captured = []
  // Only full runs publish as they go. Reviewer checkpoint replays use the
  // same browser path but keep all earlier frames private.
  const publish = async (step, png) => {
    if (captured.length % 8 === 0) {
      const title = context?.title ?? "Playthrough"
      const parts = Math.ceil(journey.steps.length / 8)
      shots.push(await startShot(workspace, { source: godot ? "godot" : "agent", ...context, viewport,
        title: parts === 1 ? title : `${title} · ${shots.length + 1}/${parts}`,
        journey: { manifest: journey.sha256, first: shots[0]?.id },
        labels: journey.steps.slice(captured.length, captured.length + 8).map((step) => step.name) }))
    }
    await shots.at(-1).append(png)
    captured.push(step)
  }
  const look = (url, args = {}, limit = deadline) => player.play(url, browser, args.ready, limit, publish)
  const launch = async () => {
    if (godot && staticOnly) throw new Error("Draft previews support a static index.html only. Use play after branch approval for a Godot export.")
    if (godot) {
      const { lookAtGodotBuild } = await import("./plugins/godot/run.js")
      const built = await lookAtGodotBuild({ directory: root, look, env, machine, deadline, signal, strict: true })
      return { ...built.shot, project: built.project }
    }
    const serve = await resolveServe(workspace, { checkout: root, env })
    if (serve.refusal) throw new Error(serve.refusal)
    if (staticOnly && !serve.staticIndex) throw new Error("Draft previews need a static index.html. No custom serve command will run.")
    if (!serve.command && !serve.staticIndex || serve.listener === "any") throw new Error("Playthrough needs a root index.html with inline assets or directly linked sibling scripts, styles and images or the project's own serve command and listener. See nurelcode testing show.")
    const serverDeadline = Math.min(deadline, Date.now() + 180000 + player.reserveMs)
    const result = await serveCheckout({ workspace, directory: root, serve, machine, deadline: serverDeadline, signal, env,
      advice: "check the project's serve command" }, (base) => look(`${base}/`, {}, serverDeadline))
    if (result.error) throw new Error(String(result.error))
    return { ...result.value, ...(result.warning ? { warning: result.warning } : {}) }
  }
  const { run, critique, failure, visual } = await launch().then(async (run) => {
    signal?.throwIfAborted()
    const critique = await inspect?.(run)
    signal?.throwIfAborted()
    const failure = run.steps.find((item) => item.problem)
    const visual = await compare?.(run, shots[0].id, failure)
    signal?.throwIfAborted()
    return { run, critique, failure, visual }
  }).catch(async (error) => {
    const summary = `Playthrough interrupted after ${captured.length} of ${journey.steps.length} checkpoints. Result unverified.`
    // Preserve the original error, including cancellation, if storage also failed.
    await Promise.allSettled(shots.map((shot, index) => {
      const steps = captured.slice(index * 8, index * 8 + 8)
      return shot.finish({ description: summary, warning: summary, diagnostic: true, times: steps.map((step) => step.atMs),
        journey: { first: shots[0].id, manifest: journey.sha256, passed: false, interrupted: true, summary, steps } })
    }))
    signal?.throwIfAborted()
    throw error
  })
  const cite = shots.map((shot) => `screens: ${shot.id}`).join(", ")
  const summary = failure ? `${failure.name} failed. ${failure.problem}` : `All ${run.steps.length} journey checkpoints passed.`
  const unchecked = journey.steps.slice(0, run.steps.length).filter((step) => step.expect.delta && !step.expect.travel && !step.expect.screen
    && step.actions.some((action) => ["down", "press"].includes(action.type) && /^(?:Arrow(?:Left|Right|Up|Down)|[wasd])$/i.test(action.key)))
  const layout = ["Check overlapping controls.", "Check horizontal clipping."].map((prefix) => run.report.consoleWarnings.find((item) => item.startsWith(prefix)))
  layout.push(...run.report.consoleWarnings.filter((item) => item.startsWith("Check small phone text.")).slice(0, 3))
  const warning = [run.warning, ...layout, unchecked.length && `Camera-relative movement unverified for ${unchecked.map((step) => step.name).join(", ")}. Raw deltas can pass with reversed controls. Add expect.travel or expect.screen and check both directions.`].filter(Boolean).join(" ")
  const result = { passed: !failure && !visual?.failed, summary: visual?.summary ?? summary, ...(visual ? { visual } : {}), ...(critique ? { critique } : {}), manifest: journey.sha256, viewport,
    steps: run.steps, remaining: journey.steps.slice(run.steps.length).map((item) => item.name), ...warning ? { warning } : {} }
  for (const [index, shot] of shots.entries()) {
    const steps = run.steps.slice(index * 8, index * 8 + 8)
    await shot.finish({ url: run.url, project: context?.project ?? run.project,
      description: critique ? `${summary} Visual review (${critique.status}) ${critique.detail ?? critique.reason}` : result.summary,
      warning: !result.passed ? result.summary : critique?.status === "defect" ? critique.detail : warning || undefined, diagnostic: run.diagnostic,
      journey: { ...result, first: shots[0].id, cite, steps },
      times: steps.map((step) => step.atMs), ...run.report })
  }
  return { ...result, cite, frames: shots.flatMap((shot) => shot.files.map((file) => path.relative(workspace, file))) }
}

// This function runs in the page. Read only the named signals and return
// primitives so a large game world never crosses the browser connection.
function inspectPage(window, encoded, visible) {
  const expect = JSON.parse(encoded)
  const keys = [...Object.keys(expect.state ?? {}), ...Object.keys(expect.delta ?? {}), ...Object.keys(expect.forbid ?? {})]
  if (expect.travel) for (const name of ["position", "right", "forward", "up", "front"]) keys.push(...expect.travel[name] ?? [])
  const subject = keys.length || expect.clearance ? window.__nurelPlay ?? window.__motion?.state?.() : null
  const state = Object.fromEntries(keys.map((name) => {
    const value = subject && Object.hasOwn(subject, name) ? subject[name] : undefined
    return [name, typeof value === "string" ? value.slice(0, 201) : Number.isFinite(value) || typeof value === "boolean" ? value : null]
  }))
  const selectors = [...expect.visible ?? [], ...expect.hidden ?? []]
  const result = { state, visible: selectors.filter((name) => Array.from(window.document.querySelectorAll(name)).some(visible)) }
  // Reduce a route sweep in the browser. Only the extrema and their indices
  // cross the debugging connection, even for a long route.
  if (expect.clearance) {
    const { samples, count } = expect.clearance
    const pairs = subject && Object.hasOwn(subject, samples) && subject[samples]
    if (!Array.isArray(pairs) || pairs.length !== count) return result
    const sweep = { min: Infinity, max: -Infinity, count }
    for (let i = 0; i < count; i++) {
      const pair = pairs[i]
      if (!Array.isArray(pair) || pair.length !== 2 || !Number.isFinite(pair[0]) || !Number.isFinite(pair[1]) || !Number.isFinite(pair[0] - pair[1]))
        return { error: `Invalid clearance pair at ${samples}[${i}]` }
      const gap = pair[0] - pair[1]
      if (gap < sweep.min) Object.assign(sweep, { min: gap, minIndex: i })
      if (gap > sweep.max) Object.assign(sweep, { max: gap, maxIndex: i })
    }
    result.clearance = sweep
  }
  return result
}

async function inspect(page, expect) {
  const expression = `(${inspectPage.toString()})(window,${JSON.stringify(JSON.stringify(expect))},${visibleElement})`
  const result = await page("Runtime.evaluate", { expression, returnByValue: true, timeout: 1000 })
  if (result.exceptionDetails || !result.result?.value) return { error: `Cannot observe this checkpoint. ${result.exceptionDetails?.exception?.description?.slice(0, 200) ?? "Check selectors and state signals."}` }
  return result.result.value
}

// Freeze the view basis before input. A following camera may have turned
// by the time the subject reaches the checkpoint.
function travelMismatch(travel, seen, before) {
  const axis = directions[travel.direction]
  const read = (sample, names) => names.map((name) => sample.state[name])
  const origin = read(before, travel.position)
  const end = read(seen, travel.position)
  const basis = read(before, travel[axis])
  const front = travel.front && read(seen, travel.front)
  if (![...origin, ...end, ...basis, ...front ?? []].every(Number.isFinite)) return "Missing travel measurement. Check position, camera and rendered front signals."
  const movement = end.map((value, i) => value - origin[i])
  const project = (unit) => movement.reduce((sum, value, i) => sum + value * unit[i], 0) / Math.hypot(...unit)
  const distance = project(basis) * (travel.direction === axis ? 1 : -1)
  if (!Number.isFinite(distance)) return `Invalid travel measurement or zero ${axis} axis`
  seen.travel = { distance }
  if (distance < travel.distance[0] || distance > travel.distance[1])
    return `Expected ${travel.direction} travel ${JSON.stringify(travel.distance)}, observed ${distance.toFixed(4)} along that direction. Check input and camera axes.`
  if (front) {
    const alignment = project(front) / Math.hypot(...movement)
    if (!Number.isFinite(alignment)) return "Invalid rendered front or displacement"
    seen.travel.alignment = alignment
    if (travel.facing === "along" ? alignment < 0.7 : travel.facing === "opposite" ? alignment > -0.7 : Math.abs(alignment) > 0.3)
      return `Expected facing ${travel.facing} relative to travel, observed alignment ${alignment.toFixed(4)}`
  }
  if (travel.destination) {
    const remaining = Math.hypot(...end.map((value, i) => value - travel.destination[i]))
    if (!Number.isFinite(remaining)) return "Invalid destination measurement"
    seen.travel.remaining = remaining
    if (remaining > travel.radius) return `Missed destination by ${remaining.toFixed(4)} (allowed radius ${travel.radius})`
  }
}

function contradictoryDelta(expect, before) {
  for (const [name, allowed] of Object.entries(expect.delta ?? {})) {
    const start = before.state[name]
    const wanted = expect.state?.[name]
    if (!Number.isFinite(start) || !(Number.isFinite(wanted) || Array.isArray(wanted))) continue
    const [low, high] = Array.isArray(wanted) ? wanted : [wanted, wanted]
    if (low - start > allowed[1] || high - start < allowed[0])
      return `Conflicting state and delta for ${name}. Before input ${start}, state ${JSON.stringify(wanted)} requires delta ${JSON.stringify([low - start, high - start])}, requested ${JSON.stringify(allowed)}. Correct the journey before retrying.`
  }
}

function mismatch(expect, seen, before) {
  for (const name of expect.visible ?? []) if (!seen.visible.includes(name)) return `Expected ${name} to be visible`
  for (const name of expect.hidden ?? []) if (seen.visible.includes(name)) return `Expected ${name} to disappear`
  if (expect.clearance) {
    const sweep = seen.clearance
    if (!sweep) return `Expected ${expect.clearance.count} clearance pairs in ${expect.clearance.samples}`
    const [low, high] = expect.clearance.range
    if (sweep.min < low || sweep.max > high) {
      const extreme = sweep.min < low ? "min" : "max"
      return `Expected clearance ${JSON.stringify(expect.clearance.range)}, observed ${sweep[extreme]} at ${expect.clearance.samples}[${sweep[extreme + "Index"]}]`
    }
  }
  for (const key of ["state", "delta"]) for (const [name, wanted] of Object.entries(expect[key] ?? {})) {
    const value = seen.state[name]
    const actual = key === "state" ? value : Number.isFinite(value) && Number.isFinite(before.state[name]) ? value - before.state[name] : null
    if (Array.isArray(wanted) ? !Number.isFinite(actual) || actual < wanted[0] || actual > wanted[1] : actual !== wanted)
      return `Expected ${key} ${name} = ${JSON.stringify(wanted)}, observed ${actual === null ? "no measurement" : JSON.stringify(actual)}`
  }
  if (expect.travel) return travelMismatch(expect.travel, seen, before)
}

function forbiddenState(forbid, observed) {
  if (!forbid) return
  const missing = Object.keys(forbid).find((key) => observed.state[key] === null)
  if (missing) return `Missing measurement for forbidden state: ${missing}`
  if (!mismatch({ state: forbid }, observed)) return `Reached forbidden state: ${JSON.stringify(forbid)}`
}

// Use the same read-only measurements as the final assertion. Release a
// held key on position, for example, even when the render rate fluctuates.
async function waitForState(page, action, forbid, signal) {
  const expect = { state: action.until, forbid }
  const end = Date.now() + action.ms
  for (;;) {
    signal?.throwIfAborted()
    const observed = await inspect(page, expect)
    const failure = observed.error || forbiddenState(forbid, observed)
    if (failure) return failure
    const difference = mismatch(expect, observed)
    const remaining = end - Date.now()
    if (remaining < 0 || !remaining && difference)
      return `wait.until timed out after ${action.ms} ms. ${difference ?? "The observation arrived too late."}`
    if (!difference) return
    await setTimeout(Math.min(16, remaining), undefined, { signal })
  }
}

async function perform(session, journey, signal, publish) {
  const { page, report, started } = session
  const frames = []
  const steps = []
  const held = new Set()
  let title
  const start = Date.now()
  const errors = () => report.pageErrors[0] || report.consoleErrors[0] || report.failedRequests[0]
  for (const step of journey.steps) {
    signal?.throwIfAborted()
    await session.stayed()
    const begin = Date.now()
    const record = { name: step.name, expect: step.expect }
    const marker = step.expect.screen && (await import("./screen-marker.js")).screenMarker
    let problem = started?.timedOut ? "The engine did not start in time" : started?.failed || errors()
    for (const action of step.actions) {
      if (problem) break
      // Position the target before measuring. Scrolling alone cannot prove the click.
      const point = action.selector && await clickPoint(page, action.selector)
      if (point?.error) {
        problem = point.error
        break
      }
      // A leading wait might itself reveal the expected result. Measure the
      // baseline just before the first actual input so that cannot pass.
      if (!record.before && action.type !== "wait") {
        if (marker) {
          const png = await page("Page.captureScreenshot", { format: "png" })
          const before = marker(Buffer.from(png.data, "base64"), step.expect.screen.color)
          record.screen = { before }
          if (before.problem) {
            problem = `Before input, ${before.problem}`
            break
          }
        }
        record.before = await inspect(page, step.expect)
        problem = record.before.error ?? contradictoryDelta(step.expect, record.before)
        if (!problem && !step.expect.travel && !mismatch({ ...step.expect, clearance: undefined }, record.before, record.before)) problem = "Already satisfied before input. Require an observable change."
        if (problem) break
      }
      if (action.until) problem = await waitForState(page, action, step.expect.forbid, signal)
      if (!problem && !action.until) await act(page, point ? { type: action.type, ...point } : action, held, signal)
      await session.stayed()
      problem ||= errors()
    }
    // The outcome must persist across samples. A transient loading frame or a
    // briefly correct value followed by a reset does not pass by itself.
    const until = Date.now() + step.withinMs
    let matched
    while (!problem) {
      signal?.throwIfAborted()
      const observed = await inspect(page, step.expect)
      record.observed = observed
      if (observed.error) {
        problem = observed.error
        break
      }
      // A single sampled forbidden outcome fails immediately, even if the
      // game later resets the counter or navigates to a valid result.
      problem = forbiddenState(step.expect.forbid, observed)
      if (problem) break
      const difference = mismatch(step.expect, observed, record.before)
      const now = Date.now()
      matched = difference ? undefined : matched ?? now
      if (errors()) problem = errors()
      if (matched !== undefined && now - matched >= step.stableMs && now <= until) break
      if (now >= until) problem ||= difference ?? `Did not hold for ${step.stableMs} ms`
      if (!problem) await setTimeout(Math.min(50, until - now), undefined, { signal })
    }
    title = await inspectControls(page, report)
    if (report.automation) problem ||= "Normal play is unverified. The inline play probe detects browser automation. Remove test-only behavior and use the same rules, opponents and controls for every player."
    const png = await page("Page.captureScreenshot", { format: "png" })
    await session.stayed()
    frames.push(Buffer.from(png.data, "base64"))
    problem ||= errors()
    if (!problem && step.expect.clearPoint) {
      const { measureClearPoint } = await import("./point-clearance.js")
      record.clearPoint = await measureClearPoint(page, step.expect.clearPoint, journey)
      problem = record.clearPoint.problem
    }
    if (!problem && record.screen) {
      const after = marker(frames.at(-1), step.expect.screen.color)
      record.screen.after = after
      if (after.problem) problem = `After input, ${after.problem}`
      for (const [index, key] of ["dx", "dy"].entries()) {
        if (problem) break
        const wanted = step.expect.screen[key]
        const actual = Number((after.center[index] - record.screen.before.center[index]).toFixed(12))
        record.screen[key] = actual
        if (wanted && (actual < wanted[0] || actual > wanted[1]))
          problem = `Expected screen ${key} = ${JSON.stringify(wanted)}, observed ${actual.toFixed(4)}. Check input, camera and rendered motion.`
      }
    }
    if (!problem && frames.length > 1 && frames.at(-1).equals(frames.at(-2)))
      problem = "No rendered change since the previous checkpoint. Check the visible game and input focus."
    steps.push({ ...record, atMs: Date.now() - start, elapsedMs: Date.now() - begin, frame: frames.length, ...(problem ? { problem } : {}) })
    await publish?.(steps.at(-1), frames.at(-1))
    if (problem) break
  }
  if (journey.width <= 480) report.phoneLayout = (await page("Page.getLayoutMetrics")).cssLayoutViewport.clientWidth
  return { frames, steps, report, title: String(title).slice(0, 200), ready: started, diagnostic: Boolean(started?.failed || started?.timedOut), url: await session.stayed() }
}
