import { createHash } from "node:crypto"

/**
 * The motion evidence kernel (design/motion-evidence.md §4): one pure module judges motion traces
 * and chooses frames for every backend; collectors (src/motion-page.js in a page, later Blender and
 * Godot) only record. Nothing here throws on malformed data: a missing, null or malformed value
 * becomes unknown with its reason, and a malformed input is refused with a reason.
 *
 * The typed API (the shapes are the typedefs below):
 * - validateMotionSpec(json) → { ok: true, spec } | { ok: false, errors: string[] }
 *   The repo's motion spec (§5.2) against closed keys, every refusal actionable. The spec comes back
 *   normalised: signals as a list, defaults filled in, each scenario's endMs computed.
 * - planMotion(spec, call) → { ok: true, plan } | { ok: false, errors: string[] }
 *   call: { scenario?, expectations?: string[] (≤ 16), frames?: 1-8, sceneOnly?: boolean, previous?: record trace }.
 *   The scenario, its judged expectations and the requested ones (earlier failures first), each one's
 *   required precision, the horizon, the frames and the capture budget with its reserved witnesses.
 *   A plan is plain JSON, handed to the page as it is.
 * - motionMonitors(plan) → Monitors, the collector's interface and the only detector code. Its
 *   source text runs in the page, so it has no imports and no outer references; Node runs the same
 *   function to re-judge the whole trace. Per tick the collector applies due(t), reads state(),
 *   types it with type(state, threw) and calls push({ tick, t, cells, steps }), which answers the
 *   capture requests at that tick and the reserved funds no longer needed. funds(n) tells it how
 *   many unreserved captures remain; the run goes on while t < until(); finish() gives the judgement.
 * - readSampleBatch(plan, batch) → { samples: Sample[], problems: string[] }: a page batch checked.
 * - captureBudget(plan, { bytes }) → Budget: pays for every screenshot before it is taken.
 *   fund(requests) for one capture serving requests at one tick, check(key, tick) for a pixel check,
 *   charge(bytes), release(keys), remaining(), summary().
 * - judgeTrace(plan, trace, { budget, interference }) → { ok: true, ...Judgement } | { ok: false, reason }
 *   trace: { samples: Sample[], truncated?: "budget" }. With a budget the captures are funded as a
 *   collector would (numbers-only runs pass none); interference is suspectedInterference's list.
 * - suspectedInterference(trace, shots) → [{ fromMs, toMs }]: frame gaps over twice the median that
 *   overlap a capture's page interval (Shot.pageMs), §6.4.
 * - selectFrames(plan, judgement, shots, { refused }) → { frames, omitted }: §8.2, deterministic.
 * - buildMotionRecord(input) → { ok: true, trace, sidecar: { file, text, sha256, bytes } } | { ok: false, reason }
 *   input: { id, plan, spec: { file, sha256 }, mode: "owned" | "real", attempts: Attempt[], budget
 *   (Budget.summary()), stability?, replay?: { status }, renderer?, cost?: { wallMs }, key? }.
 *   Attempt: { n, captures: boolean, reset, candidate?, trace, shots: Shot[], interference? }.
 * - readMotionRecord(trace, sidecarText) → { ok: true, overall, verdicts, rejudged, tickTimes? } | { ok: false, reason, line }
 *   A record's trace field checked on read; with the sidecar's text its hash is verified and every
 *   verdict re-judged, and tickTimes (tick → ms of attempt 1, from the raw trace) places its frames'
 *   brackets (src/motion-captions.js). line is what a reader shows: "motion: unknown (malformed: reason)".
 * - specChanges(before, after) → [{ path, change, id?, field?, before?, after? }]: the acceptance
 *   changes between two validated specs (§5.1); change is added, removed, weakened, tightened or changed.
 */

/**
 * @typedef {"missing" | "null" | "non-finite" | "type" | "threw" | "too-large" | "gap" | "clock"} UnknownReason
 * @typedef {number | boolean | UnknownReason} Cell One signal's value in a sample: known when it is a
 *   finite number or a boolean (as the signal declares), unknown when it is the reason's text.
 * @typedef {{ index: number, applied: boolean }} StepApplied
 * @typedef {{ tick: number, t: number, cells: Cell[], steps?: StepApplied[] }} Sample t is milliseconds
 *   since the scenario started; cells follow plan.signals; steps were applied before this state was read.
 * @typedef {{ key: string, role: string, tick: number, t: number, eligible: boolean, id?: string, step?: number,
 *   signal?: string, reserve?: string, value?: number | boolean, deviation?: number }} CaptureRequest
 *   eligible requests are witnesses an owned capture binds to their tick; the rest are best effort.
 * @typedef {{ id: string, kind: string, result: "pass" | "fail" | "unknown", reason?: string, attempt?: number,
 *   atMs?: number, tick?: number, value?: number | boolean, witness?: object, detail?: object, observed?: string,
 *   criterion?: string, window: { fromMs: number | null, toMs: number | null },
 *   precision: { requiredMaxGapMs: number, achievedMaxGapMs: number | null } }} Verdict
 * @typedef {{ verdicts: Verdict[], events: CaptureRequest[], steps: object[], samples: number,
 *   gaps: { median: number | null, p95: number | null, max: number | null }, undeclared: string[], problems: string[],
 *   trace: { ticks: number[], times: number[], rows: Cell[][], arc: number[], broken: boolean[] } }} Judgement
 * @typedef {{ tick: number, view?: string, keys: string[], file?: string, capturedMs?: number[], pageMs?: number[],
 *   bytes?: number, check?: { matched: boolean, signals?: string[] }, bracket?: { before: number, after: number, latencyMs: number } }} Shot
 *   One screenshot as the collector took it: the requests it served, its page interval and its binding evidence.
 * @typedef {{ due: (t: number) => number[], type: (state: unknown, threw?: boolean) => Cell[], cells: (values: unknown) => Cell[],
 *   push: (sample: Sample) => { requests: CaptureRequest[], released: string[] }, funds: (n: number) => void, until: () => number,
 *   finish: (context?: { truncated?: "budget", interference?: { fromMs: number, toMs: number }[] }) => Judgement }} Monitors
 *   due(t): the steps to apply before this tick's state() is read. funds(n): unreserved captures left (anything but a
 *   finite count is 0); best-effort requests stop at 0. until(): the time the run goes on to, every window included.
 * @typedef {{ fund: (requests: CaptureRequest[]) => boolean, check: (key: string, tick: number) => boolean, charge: (bytes: number) => void,
 *   release: (keys: string[]) => void, remaining: () => number, summary: () => { attempts: { used: number, limit: number },
 *   bytes: { used: number, limit: number }, skippedChecks: object[], refused: object[] } }} Budget
 *   fund pays one attempt for one screenshot serving requests at one tick; check pays a pixel check by its key
 *   (check:reference, check:input:<i>, check:last). A refused capture or check is listed, never summarized as passed.
 */

export const MOTION_LIMITS = Object.freeze({
  signals: 32, controls: 16, scenarios: 16, steps: 64, expectations: 64, named: 16, samples: 4096, scenarioMs: 60000,
  stateBytes: 4096, frames: 8, attempts: 64, bytes: 24 * 1024 * 1024, maxBytes: 48 * 1024 * 1024,
  // The trace field leaves room within the shot record's 256 KB for the fields the view already writes.
  recordBytes: 224 * 1024, sidecarBytes: 2 * 1024 * 1024, buckets: 240,
})

const NAME = /^[A-Za-z][\w.-]{0,63}$/
const ID = /^[a-z0-9][a-z0-9-]{0,47}$/
const HASH = /^[0-9a-f]{64}$/
const REASONS = ["missing", "null", "non-finite", "type", "threw", "too-large", "gap", "clock"]
const KIND_TYPES = { range: "number", rate: "number", reaches: "number", responds: "number", settles: "number", holds: "boolean", sequence: "boolean" }
const COMMON_KEYS = ["id", "scenario", "kind", "signal", "maxGap", "look", "criterion"]
const KIND_KEYS = {
  rate: ["min", "max", "tolerance", "from", "to"],
  range: ["min", "max", "tolerance", "from", "to"],
  reaches: ["after", "value", "fraction", "tolerance", "within"],
  responds: ["after", "direction", "threshold", "within", "baseline"],
  settles: ["after", "target", "band", "within", "hold", "overshoot"],
  sequence: ["first", "from", "to"],
  holds: ["value", "from", "to"],
}
const LATER_KINDS = ["monotonic", "periodic"]
const ACTIONS = ["set", "down", "up", "press", "click"]
const MODES = { owned: "app-owned", real: "real", virtual: "page-controlled" }
const RESULTS = ["pass", "fail", "unknown"]
const OVERALL = ["pass", "fail", "unknown", "observed"]
const REPLAY = ["not-attempted", "verified", "diverged"]
const OWNED_ASSUMPTIONS = ["step-only-time-source", "render-draws-stepped-state"]
const SIDECAR_KIND = "nurelcode-motion-trace"

/** Validates a motion spec (§5.2) once per run. */
export function validateMotionSpec(input) {
  const errors = []
  const spec = readSpec(input, errors)
  return errors.length || !spec ? { ok: false, errors: errors.length ? errors : ["The motion spec could not be read"] } : { ok: true, spec }
}

function readSpec(input, errors) {
  if (!plain(input)) return fail(errors, "The motion spec must be a JSON object with version 1, signals and scenarios")
  closed(input, ["$schema", "version", "web", "signals", "controls", "scenarios", "expectations", "godot", "blender"], "spec", errors)
  if (input.version !== 1) errors.push(`version: must be 1 (got ${show(input.version)})`)
  if (input.$schema !== undefined && typeof input.$schema !== "string") errors.push("$schema: must be text")
  // Blender joints and Godot bindings belong to slices 4 and 5, which validate their contents.
  ;["godot", "blender"].filter((key) => input[key] !== undefined && !plain(input[key])).forEach((key) => errors.push(`${key}: must be an object`))
  const web = readWeb(input.web, errors)
  const signals = readSignals(input.signals, errors)
  const controls = readControls(input.controls, errors)
  const scenarios = readScenarios(input.scenarios, { signals, controls }, errors)
  const expectations = readExpectations(input.expectations, { signals, controls, scenarios }, errors)
  if (errors.length) return undefined
  const ends = expectations.map((expectation) => ({ expectation, end: windowEnd(expectation, scenarios[expectation.scenario]) }))
  ends.filter((item) => item.end > MOTION_LIMITS.scenarioMs).forEach((item) => errors.push(
    `expectations (${item.expectation.id}): its window ends at ${item.end} ms, past the 60 s scenario cap; shorten within or hold, or move its step earlier`))
  expectations.filter((expectation) => expectation.to && scheduled(expectation.from, scenarios[expectation.scenario]) > scheduled(expectation.to, scenarios[expectation.scenario]))
    .forEach((expectation) => errors.push(`expectations (${expectation.id}): its window ends before it starts; "to" must come at or after "from"`))
  if (errors.length) return undefined
  const timed = Object.fromEntries(Object.entries(scenarios).map(([name, scenario]) => [name, { ...scenario,
    endMs: Math.min(MOTION_LIMITS.scenarioMs, Math.max(scenario.steps.at(-1).at + scenario.horizon, ...ends.filter((item) => item.expectation.scenario === name).map((item) => item.end))) }]))
  return { version: 1, web, signals, controls, scenarios: timed, expectations }
}

function readWeb(web, errors) {
  if (web === undefined) return { subject: "window.__motion", stepMs: 1000 / 60 }
  if (!plain(web)) return fail(errors, "web: must be an object with subject, ready and stepMs")
  closed(web, ["subject", "ready", "stepMs"], "web", errors)
  if (web.subject !== undefined && !(typeof web.subject === "string" && web.subject.trim() && web.subject.length <= 1000))
    errors.push("web.subject: must be a JavaScript expression of at most 1000 characters, such as \"window.__motion\"")
  if (web.ready !== undefined && !(typeof web.ready === "string" && web.ready.trim() && web.ready.length <= 2000))
    errors.push("web.ready: must be a JavaScript expression of at most 2000 characters, such as \"window.__motion?.ready === true\"")
  if (web.stepMs !== undefined && !(finite(web.stepMs) && web.stepMs >= 1 && web.stepMs <= 100))
    errors.push(`web.stepMs: must be milliseconds from 1 to 100 (default 1000/60; got ${show(web.stepMs)})`)
  return { subject: web.subject === undefined ? "window.__motion" : web.subject, ...(web.ready === undefined ? {} : { ready: web.ready }),
    stepMs: web.stepMs === undefined ? 1000 / 60 : web.stepMs }
}

function readSignals(input, errors) {
  if (!plain(input)) return fail(errors, "signals: must be an object naming 1-32 signals, such as { \"bank\": { \"unit\": \"deg\", \"resolution\": 0.2 } }")
  const names = Object.keys(input)
  if (names.length < 1 || names.length > MOTION_LIMITS.signals) return fail(errors, `signals: name 1-32 signals (got ${names.length})`)
  const signals = names.map((name) => readSignal(name, input[name], errors))
  return signals.every(Boolean) ? signals : undefined
}

function readSignal(name, signal, errors) {
  const where = `signals.${name}`
  const count = errors.length
  if (!NAME.test(name)) errors.push(`${where}: a signal's name starts with a letter and has at most 64 letters, digits, ".", "_" or "-"`)
  if (!plain(signal)) return fail(errors, `${where}: must be an object with unit and resolution, or { "type": "boolean" }`)
  closed(signal, ["type", "unit", "resolution", "wrap"], where, errors)
  const type = signal.type === undefined ? "number" : signal.type
  if (type !== "number" && type !== "boolean") errors.push(`${where}.type: must be "number" (the default) or "boolean"`)
  if (type === "boolean") ["unit", "resolution", "wrap"].filter((key) => signal[key] !== undefined).forEach((key) => errors.push(`${where}.${key}: a boolean signal has no ${key}`))
  if (type === "number") {
    if (!(typeof signal.unit === "string" && signal.unit.length <= 16)) errors.push(`${where}.unit: must be text of at most 16 characters, such as "deg" ("" for none)`)
    if (!(finite(signal.resolution) && signal.resolution > 0)) errors.push(`${where}.resolution: must be a number > 0, the smallest change that matters in its unit`)
    if (signal.wrap !== undefined && !(finite(signal.wrap) && signal.wrap > 0)) errors.push(`${where}.wrap: must be a number > 0, such as 360 for an angle in degrees`)
  }
  if (errors.length > count) return undefined
  return type === "boolean" ? { name, type } : { name, type, unit: signal.unit, resolution: signal.resolution, ...(signal.wrap === undefined ? {} : { wrap: signal.wrap }) }
}

function readControls(input, errors) {
  if (input === undefined) return {}
  if (!plain(input)) return fail(errors, "controls: must be an object naming 0-16 controls, such as { \"roll\": { \"range\": [-1, 1] } }")
  const names = Object.keys(input)
  if (names.length > MOTION_LIMITS.controls) return fail(errors, `controls: name at most 16 controls (got ${names.length})`)
  const controls = names.map((name) => {
    const where = `controls.${name}`
    const control = input[name]
    const count = errors.length
    if (!NAME.test(name)) errors.push(`${where}: a control's name starts with a letter and has at most 64 letters, digits, ".", "_" or "-"`)
    if (!plain(control)) return fail(errors, `${where}: must be an object with a range [low, high] or a list of values`)
    closed(control, ["range", "values"], where, errors)
    if ((control.range === undefined) === (control.values === undefined)) errors.push(`${where}: give exactly one of range or values`)
    if (control.range !== undefined && !(Array.isArray(control.range) && control.range.length === 2 && control.range.every(finite) && control.range[0] < control.range[1]))
      errors.push(`${where}.range: must be [low, high], two numbers with low < high`)
    if (control.values !== undefined && !(Array.isArray(control.values) && control.values.length >= 1 && control.values.length <= 64 && control.values.every(finite)
      && new Set(control.values).size === control.values.length)) errors.push(`${where}.values: must be a list of 1-64 distinct numbers`)
    return errors.length > count ? undefined : [name, control.range === undefined ? { values: [...control.values] } : { range: [...control.range] }]
  })
  return controls.every(Boolean) ? Object.fromEntries(controls) : undefined
}

function readScenarios(input, context, errors) {
  if (!plain(input)) return fail(errors, "scenarios: must be an object naming 1-16 scenarios, each with steps")
  const names = Object.keys(input)
  if (names.length < 1 || names.length > MOTION_LIMITS.scenarios) return fail(errors, `scenarios: name 1-16 scenarios (got ${names.length})`)
  const scenarios = names.map((name) => {
    const where = `scenarios.${name}`
    const scenario = input[name]
    const count = errors.length
    if (!NAME.test(name)) errors.push(`${where}: a scenario's name starts with a letter and has at most 64 letters, digits, ".", "_" or "-"`)
    if (!plain(scenario)) return fail(errors, `${where}: must be an object with steps (1-64) and an optional horizon`)
    closed(scenario, ["steps", "horizon"], where, errors)
    if (scenario.horizon !== undefined && !(Number.isInteger(scenario.horizon) && scenario.horizon >= 0 && scenario.horizon <= MOTION_LIMITS.scenarioMs))
      errors.push(`${where}.horizon: must be whole milliseconds from 0 to 60000 (default 1000)`)
    if (!(Array.isArray(scenario.steps) && scenario.steps.length >= 1 && scenario.steps.length <= MOTION_LIMITS.steps))
      return fail(errors, `${where}.steps: must be a list of 1-64 steps, such as [{ "at": 300, "set": { "roll": 1 }, "name": "roll-in" }]`)
    const steps = scenario.steps.map((step, index) => readStep(step, `${where}.steps[${index}]`, index ? scenario.steps[index - 1] : undefined, context, errors))
    const named = steps.filter((step) => step?.name !== undefined).map((step) => step.name)
    named.filter((stepName, index) => named.indexOf(stepName) !== index).forEach((stepName) => errors.push(`${where}: the step name "${stepName}" is used twice; step names are unique`))
    return errors.length > count ? undefined : [name, { steps, horizon: scenario.horizon === undefined ? 1000 : scenario.horizon }]
  })
  return scenarios.every(Boolean) ? Object.fromEntries(scenarios) : undefined
}

function readStep(step, where, previous, context, errors) {
  if (!plain(step)) return fail(errors, `${where}: must be an object with at and one of ${ACTIONS.join(", ")}`)
  const count = errors.length
  closed(step, ["at", "name", "echo", ...ACTIONS], where, errors)
  if (!(Number.isInteger(step.at) && step.at >= 0 && step.at <= MOTION_LIMITS.scenarioMs)) errors.push(`${where}.at: must be whole milliseconds from 0 to 60000`)
  if (plain(previous) && Number.isInteger(step.at) && Number.isInteger(previous.at) && step.at < previous.at) errors.push(`${where}.at: steps never go back in time (${step.at} after ${previous.at})`)
  const actions = ACTIONS.filter((key) => step[key] !== undefined)
  if (actions.length !== 1) errors.push(`${where}: give exactly one of ${ACTIONS.join(", ")} (got ${actions.length ? actions.join(", ") : "none"})`)
  if (step.name !== undefined && !(typeof step.name === "string" && ID.test(step.name))) errors.push(`${where}.name: must be 1-48 lowercase letters, digits or "-"`)
  const action = actions.length === 1 ? readAction(actions[0], step[actions[0]], `${where}.${actions[0]}`, context, errors) : undefined
  const echo = step.echo === undefined ? undefined : readEcho(step.echo, `${where}.echo`, context, errors)
  if (errors.length > count) return undefined
  return { at: step.at, ...(step.name === undefined ? {} : { name: step.name }), action, ...(echo ? { echo } : {}) }
}

function readAction(kind, value, where, context, errors) {
  if (kind === "set") {
    if (!(plain(value) && Object.keys(value).length >= 1 && Object.keys(value).length <= MOTION_LIMITS.controls)) return fail(errors, `${where}: must name 1-16 controls and their values, such as { "roll": 1 }`)
    const count = errors.length
    Object.entries(value).forEach(([name, setting]) => {
      const control = context.controls && Object.hasOwn(context.controls, name) ? context.controls[name] : undefined
      if (context.controls && !control) return errors.push(`${where}.${name}: not a declared control (${Object.keys(context.controls).join(", ") || "none declared"})`)
      if (!finite(setting)) return errors.push(`${where}.${name}: must be a number`)
      if (control?.range && (setting < control.range[0] || setting > control.range[1])) errors.push(`${where}.${name}: ${setting} is outside the control's range [${control.range.join(", ")}]`)
      if (control?.values && !control.values.includes(setting)) errors.push(`${where}.${name}: ${setting} is not one of the control's values (${control.values.join(", ")})`)
    })
    return errors.length > count ? undefined : { kind, values: { ...value } }
  }
  if (kind === "click") {
    if (!(plain(value) && [value.x, value.y].every((coordinate) => Number.isInteger(coordinate) && coordinate >= 0 && coordinate <= 4000) && Object.keys(value).length === 2))
      return fail(errors, `${where}: must be { "x": pixels, "y": pixels }, whole numbers from 0 to 4000`)
    return { kind, x: value.x, y: value.y }
  }
  if (!(typeof value === "string" && value.length >= 1 && value.length <= 32)) return fail(errors, `${where}: must name a key, such as "ArrowRight" or "f"`)
  return { kind, key: value }
}

function readEcho(echo, where, context, errors) {
  if (!plain(echo)) return fail(errors, `${where}: must be { "signal": name, "value": what it shows once the step applied }`)
  closed(echo, ["signal", "value"], where, errors)
  const signal = context.signals?.find((candidate) => candidate.name === echo.signal)
  if (context.signals && !signal) return fail(errors, `${where}.signal: must name a declared signal`)
  if (signal && !(signal.type === "boolean" ? typeof echo.value === "boolean" : finite(echo.value))) return fail(errors, `${where}.value: must be a ${signal.type}, as ${signal.name} is`)
  return signal ? { signal: signal.name, value: echo.value } : undefined
}

function readExpectations(input, context, errors) {
  if (input === undefined) return []
  if (!(Array.isArray(input) && input.length <= MOTION_LIMITS.expectations)) return fail(errors, "expectations: must be a list of at most 64 expectations")
  const expectations = input.map((entry, index) => readExpectation(entry, index, context, errors))
  const ids = expectations.filter(Boolean).map((expectation) => expectation.id)
  ids.filter((id, index) => ids.indexOf(id) !== index).forEach((id) => errors.push(`expectations: the id "${id}" is used twice; ids are unique`))
  return expectations.every(Boolean) ? expectations : undefined
}

function readExpectation(entry, index, context, errors) {
  const where = `expectations[${index}]`
  if (!plain(entry)) return fail(errors, `${where}: must be an object with id, scenario, kind and signal`)
  const count = errors.length
  const label = typeof entry.id === "string" ? `${where} (${entry.id.slice(0, 48)})` : where
  if (!(typeof entry.id === "string" && ID.test(entry.id))) errors.push(`${where}.id: must be 1-48 lowercase letters, digits or "-", starting with a letter or digit`)
  if (LATER_KINDS.includes(entry.kind)) return fail(errors, `${label}.kind: "${entry.kind}" is not supported yet; use range, rate, reaches, responds, settles, holds or sequence`)
  if (!(typeof entry.kind === "string" && Object.hasOwn(KIND_TYPES, entry.kind))) return fail(errors, `${label}.kind: must be range, rate, reaches, responds, settles, holds or sequence (got ${show(entry.kind)})`)
  const kind = entry.kind
  closed(entry, [...COMMON_KEYS, ...KIND_KEYS[kind]], label, errors)
  const scenario = context.scenarios && typeof entry.scenario === "string" && Object.hasOwn(context.scenarios, entry.scenario) ? context.scenarios[entry.scenario] : undefined
  if (context.scenarios && !scenario) errors.push(`${label}.scenario: must name a scenario of this spec (${Object.keys(context.scenarios).join(", ")})`)
  const signal = context.signals && typeof entry.signal === "string" ? context.signals.find((candidate) => candidate.name === entry.signal) : undefined
  if (context.signals && !signal) errors.push(`${label}.signal: must name a declared signal (${context.signals.map((candidate) => candidate.name).join(", ")})`)
  if (signal && signal.type !== KIND_TYPES[kind]) errors.push(`${label}.signal: ${kind} needs a ${KIND_TYPES[kind]} signal; ${signal.name} is a ${signal.type}`)
  if (entry.look !== undefined && !(typeof entry.look === "string" && entry.look.trim() && entry.look.length <= 300)) errors.push(`${label}.look: must be a neutral question of at most 300 characters`)
  if (entry.criterion !== undefined && !(typeof entry.criterion === "string" && entry.criterion.trim() && entry.criterion.length <= 64)) errors.push(`${label}.criterion: must be the task criterion's id, at most 64 characters`)
  if (entry.maxGap !== undefined && !(finite(entry.maxGap) && entry.maxGap > 0)) errors.push(`${label}.maxGap: must be milliseconds > 0, the largest gap between samples the verdict accepts`)
  const stepNames = scenario ? scenario.steps.filter((step) => step.name !== undefined).map((step) => step.name) : undefined
  const after = (key) => {
    if (entry[key] === undefined) return fail(errors, `${label}.${key}: name the step it follows${stepNames ? ` (${stepNames.join(", ") || "the scenario names none"})` : ""}`)
    if (!(typeof entry[key] === "string" && (!stepNames || stepNames.includes(entry[key])))) return fail(errors, `${label}.${key}: must name a step of the scenario${stepNames ? ` (${stepNames.join(", ") || "it names none"})` : ""}`)
    return entry[key]
  }
  const ref = (key) => {
    const value = entry[key]
    if (value === undefined) return undefined
    if (!plain(value)) return fail(errors, `${label}.${key}: must be { "after": step name, "plus": milliseconds }`)
    closed(value, ["after", "plus"], `${label}.${key}`, errors)
    if (value.after !== undefined && !(typeof value.after === "string" && (!stepNames || stepNames.includes(value.after)))) errors.push(`${label}.${key}.after: must name a step of the scenario`)
    if (value.plus !== undefined && !(finite(value.plus) && value.plus >= 0 && value.plus <= MOTION_LIMITS.scenarioMs)) errors.push(`${label}.${key}.plus: must be milliseconds from 0 to 60000`)
    return { ...(typeof value.after === "string" ? { after: value.after } : {}), plus: finite(value.plus) ? value.plus : 0 }
  }
  const positive = (key, fallback, message) => {
    if (entry[key] === undefined) return fallback
    if (!(finite(entry[key]) && entry[key] > 0)) return fail(errors, `${label}.${key}: ${message}`)
    return entry[key]
  }
  const resolution = signal?.resolution ?? 1
  const tolerance = () => {
    if (entry.tolerance === undefined) return kind === "rate" ? 0 : resolution
    if (kind === "rate" && !(finite(entry.tolerance) && entry.tolerance >= 0)) return fail(errors, `${label}.tolerance: must be a number >= 0 in signal units per second`)
    if (!(finite(entry.tolerance) && entry.tolerance >= 0)) return fail(errors, `${label}.tolerance: must be a number >= 0 in the signal's unit (default: its resolution)`)
    return entry.tolerance
  }
  const within = () => entry.within === undefined ? fail(errors, `${label}.within: give the milliseconds it has, a number > 0`) : positive("within", undefined, "must be milliseconds > 0")
  const common = { id: entry.id, scenario: entry.scenario, kind, signal: entry.signal,
    ...(entry.look === undefined ? {} : { look: entry.look }), ...(entry.criterion === undefined ? {} : { criterion: entry.criterion }) }
  const body = readKind(kind, entry, { label, errors, after, ref, positive, tolerance, within, resolution, scenario, context })
  if (errors.length > count || !body) return undefined
  // Required precision (§7.2): a declared maxGap replaces the default, and a looser one is an acceptance change.
  const fallback = kind === "settles" ? Math.min(body.hold / 5, 100) : kind === "reaches" || kind === "responds" ? Math.min(body.within / 10, 100) : 50
  return { ...common, ...body, maxGap: entry.maxGap === undefined ? fallback : entry.maxGap }
}

function readKind(kind, entry, tools) {
  const label = tools.label
  const errors = tools.errors
  if (KIND_KEYS[kind].includes("from")) {
    const window = { from: tools.ref("from") ?? { plus: 0 }, ...(entry.to === undefined ? {} : { to: tools.ref("to") }) }
    if (kind === "sequence") {
      if (entry.first === entry.signal || !tools.context.signals?.some((signal) => signal.name === entry.first && signal.type === "boolean"))
        return fail(errors, `${label}.first: name a different declared boolean signal that must be true earlier`)
      return { first: entry.first, ...window }
    }
    if (kind === "holds") {
      if (typeof entry.value !== "boolean") return fail(errors, `${label}.value: must be true or false, the value it holds`)
      return { value: entry.value, ...window }
    }
    const unit = kind === "rate" ? "signal units per second" : "the signal's unit"
    if (entry.min === undefined && entry.max === undefined) return fail(errors, `${label}: give min, max or both, in ${unit}`)
    ;["min", "max"].filter((key) => entry[key] !== undefined && !finite(entry[key])).forEach((key) => errors.push(`${label}.${key}: must be a number in ${unit}`))
    if (finite(entry.min) && finite(entry.max) && entry.min > entry.max) errors.push(`${label}: min ${entry.min} is above max ${entry.max}`)
    return { ...(entry.min === undefined ? {} : { min: entry.min }), ...(entry.max === undefined ? {} : { max: entry.max }), tolerance: tools.tolerance(), ...window }
  }
  const after = tools.after("after")
  const within = tools.within()
  const step = tools.scenario?.steps.find((candidate) => candidate.name === after)
  if (kind === "reaches" && step && step.at === 0) errors.push(`${label}.after: the step "${after}" is at 0 ms, so nothing before it shows the baseline; move it later`)
  if (kind === "reaches") {
    const value = entry.value
    if (plain(value)) {
      closed(value, ["control", "gain", "offset"], `${label}.value`, errors)
      if (!(typeof value.control === "string" && (!tools.context.controls || Object.hasOwn(tools.context.controls, value.control)))) errors.push(`${label}.value.control: must name a declared control`)
      if (step && !(step.action.kind === "set" && Object.hasOwn(step.action.values, value.control))) errors.push(`${label}.value.control: the step "${after}" must set ${show(value.control)} for the target to follow it`)
      ;["gain", "offset"].filter((key) => value[key] !== undefined && !finite(value[key])).forEach((key) => errors.push(`${label}.value.${key}: must be a number`))
    }
    if (!finite(value) && !plain(value)) errors.push(`${label}.value: must be a number, or { "control": name, "gain": number, "offset": number }`)
    const fraction = entry.fraction === undefined ? 1 : entry.fraction
    if (!(finite(fraction) && fraction > 0 && fraction <= 1)) errors.push(`${label}.fraction: must be a number above 0 and at most 1 (default 1)`)
    return { after, value: plain(value) ? { control: value.control, gain: value.gain === undefined ? 1 : value.gain, offset: value.offset === undefined ? 0 : value.offset } : value,
      fraction, tolerance: tools.tolerance(), within }
  }
  if (kind === "responds") {
    if (entry.direction !== "increase" && entry.direction !== "decrease") errors.push(`${label}.direction: must be "increase" or "decrease"; signs are never inferred from names`)
    const baseline = tools.positive("baseline", 200, "must be milliseconds > 0 (default 200)")
    if (step && finite(baseline) && step.at < baseline)
      errors.push(`${label}.baseline: the step "${after}" at ${step.at} ms leaves less than the ${baseline} ms baseline before it; shorten baseline or move the step later`)
    return { after, direction: entry.direction, threshold: tools.positive("threshold", 3 * tools.resolution, "must be a number > 0 in the signal's unit (default 3 × resolution)"),
      within, baseline }
  }
  if (!finite(entry.target)) errors.push(`${label}.target: give the value it settles at, a number in the signal's unit`)
  if (entry.band === undefined) errors.push(`${label}.band: give how far from the target counts as settled, a number > 0`)
  if (entry.overshoot !== undefined && !(finite(entry.overshoot) && entry.overshoot >= 0)) errors.push(`${label}.overshoot: must be a number >= 0 in the signal's unit`)
  return { after, target: entry.target, band: tools.positive("band", undefined, "must be a number > 0 in the signal's unit"), within,
    hold: tools.positive("hold", 300, "must be milliseconds > 0 (default 300)"), ...(entry.overshoot === undefined ? {} : { overshoot: entry.overshoot }) }
}

// The scheduled end of an expectation's window, its hold included: 0 for a window open to the scenario's end.
function windowEnd(expectation, scenario) {
  if (expectation.from) return expectation.to ? scheduled(expectation.to, scenario) : 0
  return scheduled({ after: expectation.after, plus: 0 }, scenario) + expectation.within + (expectation.kind === "settles" ? expectation.hold : 0)
}

function scheduled(ref, scenario) {
  return (ref.after === undefined ? 0 : scenario.steps.find((step) => step.name === ref.after).at) + ref.plus
}

/** The plan for one run: computed from the spec and the call, never written (§9.1). */
export function planMotion(spec, call = {}) {
  if (!(plain(spec) && spec.version === 1 && Array.isArray(spec.signals) && plain(spec.scenarios) && Array.isArray(spec.expectations)))
    return { ok: false, errors: ["planMotion takes a spec that validateMotionSpec accepted"] }
  const errors = []
  const request = readCall(call, spec, errors)
  if (!request) return { ok: false, errors }
  const scenario = spec.scenarios[request.scenario]
  const signalIndex = new Map(spec.signals.map((signal, index) => [signal.name, index]))
  const stepIndex = new Map(scenario.steps.flatMap((step, index) => step.name === undefined ? [] : [[step.name, index]]))
  const judged = spec.expectations.filter((expectation) => expectation.scenario === request.scenario)
  const failedBefore = previousFailures(request.previous)
  const ordered = [...judged.filter((expectation) => failedBefore.has(expectation.id)), ...judged.filter((expectation) => !failedBefore.has(expectation.id))]
  const requested = new Set(request.expectations.length ? request.expectations : judged.map((expectation) => expectation.id))
  const steps = scenario.steps.map((step, index) => ({ index, at: step.at, ...(step.name === undefined ? {} : { name: step.name }), action: step.action,
    ...(step.echo ? { echo: { signal: signalIndex.get(step.echo.signal), value: step.echo.value } } : {}) }))
  const ref = (value) => ({ step: value.after === undefined ? -1 : stepIndex.get(value.after), plus: value.plus })
  const expectations = ordered.map((expectation) => planExpectation(expectation, { requested: requested.has(expectation.id), signal: signalIndex.get(expectation.signal), signalIndex, stepIndex, ref, scenario }))
  const anchorKey = (index) => steps[index].echo ? `echo:${index}` : `input:${index}`
  const focus = expectations.filter((expectation) => expectation.requested)
  const limit = Math.min(MOTION_LIMITS.attempts, 2 * request.frames + 4)
  // Reserved at plan time (§8.1): the reference, each requested expectation's anchor and primary
  // witness, then the pixel checks. Provisional and activity captures spend only what is left.
  const wanted = [...new Set([
    ...steps.length ? ["reference"] : [],
    ...focus.flatMap((expectation) => [...expectation.anchor ? [anchorKey(expectation.anchor.step)] : [], `${expectation.id}:witness`]),
    ...judged.length ? [] : steps.map((_, index) => `departure:${index}`),
    ...steps.length ? ["check:reference"] : [], ...steps.map((_, index) => `check:input:${index}`), "check:last",
  ])]
  const reserved = wanted.slice(0, limit)
  const numeric = spec.signals.flatMap((signal, index) => signal.type === "number" ? [index] : [])
  const watched = [...new Set(focus.map((expectation) => expectation.signal))].filter((index) => numeric.includes(index))
  const provisional = limit - reserved.length
  return { ok: true, plan: {
    version: 1,
    scenario: { name: request.scenario, steps, endMs: scenario.endMs, stepMs: spec.web.stepMs },
    signals: spec.signals.map((signal) => ({ name: signal.name, type: signal.type, ...(signal.type === "number" ? { unit: signal.unit, resolution: signal.resolution } : {}),
      ...(signal.wrap === undefined ? {} : { wrap: signal.wrap }) })),
    expectations,
    activity: { signals: watched.length ? watched : numeric, theta: 4 },
    frames: request.frames,
    sceneOnly: request.sceneOnly,
    budget: { limit, bytes: MOTION_LIMITS.bytes, reserved, unfunded: wanted.slice(limit), provisional, activityShare: Math.floor(provisional / 2) },
    level: level(steps.length, scenario.endMs, focus),
    limits: { samples: MOTION_LIMITS.samples, stateBytes: MOTION_LIMITS.stateBytes, capMs: MOTION_LIMITS.scenarioMs },
  } }
}

function readCall(call, spec, errors) {
  if (!plain(call)) return fail(errors, "The view call must be an object")
  closed(call, ["scenario", "expectations", "frames", "sceneOnly", "previous"], "call", errors)
  const ids = spec.expectations.map((expectation) => expectation.id)
  const names = Object.keys(spec.scenarios)
  if (call.expectations !== undefined && !(Array.isArray(call.expectations) && call.expectations.length <= MOTION_LIMITS.named && call.expectations.every((id) => typeof id === "string")))
    return fail(errors, "expectations: must be a list of at most 16 expectation ids")
  const named = call.expectations === undefined ? [] : [...new Set(call.expectations)]
  named.filter((id) => !ids.includes(id)).forEach((id) => errors.push(`expectations: "${id.slice(0, 48)}" is not in the motion spec (${ids.join(", ") || "it has none"})`))
  if (call.scenario !== undefined && !(typeof call.scenario === "string" && names.includes(call.scenario))) errors.push(`scenario: must name a scenario of the motion spec (${names.join(", ")})`)
  if (call.frames !== undefined && !(Number.isInteger(call.frames) && call.frames >= 1 && call.frames <= MOTION_LIMITS.frames)) errors.push("frames: must be a whole number from 1 to 8")
  if (call.sceneOnly !== undefined && typeof call.sceneOnly !== "boolean") errors.push("sceneOnly: must be true or false")
  if (errors.length) return undefined
  const owners = [...new Set(named.map((id) => spec.expectations.find((expectation) => expectation.id === id).scenario))]
  const scenario = call.scenario ?? (owners.length === 1 ? owners[0] : names.length === 1 ? names[0] : undefined)
  if (!scenario) return fail(errors, owners.length > 1 ? `expectations: they belong to different scenarios (${owners.join(", ")}); name one scenario per view`
    : `scenario: name one of the motion spec's scenarios (${names.join(", ")})`)
  owners.filter((owner) => owner !== scenario).forEach((owner) => errors.push(`expectations: some belong to the scenario ${owner}, not ${scenario}`))
  if (errors.length) return undefined
  return { scenario, expectations: named, frames: call.frames ?? 6, sceneOnly: call.sceneOnly ?? false, previous: call.previous }
}

// The ids an earlier record failed, so they come first; anything that is not a record names none.
function previousFailures(previous) {
  if (!plain(previous) || !Array.isArray(previous.verdicts)) return new Set()
  return new Set(previous.verdicts.filter((verdict) => plain(verdict) && verdict.result === "fail" && typeof verdict.id === "string").map((verdict) => verdict.id))
}

function planExpectation(expectation, context) {
  const base = { id: expectation.id, kind: expectation.kind, signal: context.signal, requested: context.requested, maxGap: expectation.maxGap,
    ...(expectation.criterion === undefined ? {} : { criterion: expectation.criterion }), ...(expectation.look === undefined ? {} : { look: expectation.look }) }
  if (expectation.kind === "range" || expectation.kind === "rate") return { ...base, ...(expectation.min === undefined ? {} : { min: expectation.min }), ...(expectation.max === undefined ? {} : { max: expectation.max }),
    tolerance: expectation.tolerance, from: context.ref(expectation.from), ...(expectation.to ? { to: context.ref(expectation.to) } : {}) }
  if (expectation.kind === "sequence") return { ...base, first: context.signalIndex.get(expectation.first), from: context.ref(expectation.from), ...(expectation.to ? { to: context.ref(expectation.to) } : {}) }
  if (expectation.kind === "holds") return { ...base, value: expectation.value, from: context.ref(expectation.from), ...(expectation.to ? { to: context.ref(expectation.to) } : {}) }
  const anchor = { step: context.stepIndex.get(expectation.after), plus: 0 }
  if (expectation.kind === "reaches") {
    const step = context.scenario.steps[anchor.step]
    const target = plain(expectation.value) ? expectation.value.gain * step.action.values[expectation.value.control] + expectation.value.offset : expectation.value
    return { ...base, anchor, target, fraction: expectation.fraction, tolerance: expectation.tolerance, within: expectation.within }
  }
  if (expectation.kind === "responds") return { ...base, anchor, direction: expectation.direction, threshold: expectation.threshold, within: expectation.within, baseline: expectation.baseline }
  return { ...base, anchor, target: expectation.target, band: expectation.band, within: expectation.within, hold: expectation.hold,
    ...(expectation.overshoot === undefined ? {} : { overshoot: expectation.overshoot }) }
}

// The computed label of a run (§9.3); zoom and causal come with slice 2.
function level(inputs, endMs, focus) {
  if (inputs >= 3 || endMs >= 10000) return "scenario"
  if (!focus.length) return "observed"
  return focus.some((expectation) => expectation.kind === "responds" || expectation.kind === "settles") ? "response" : "kinematic"
}

/**
 * The monitors of a plan: every expectation as a small state machine over the samples, plus the
 * generic monitors (inputs, the reference, activity, the last tick, and departures when nothing is
 * expected). The collector calls it per tick in the page, and Node calls it over the whole trace,
 * so this function uses nothing outside itself: its source text is evaluated in the page.
 */
export function motionMonitors(plan) {
  const REASON = ["missing", "null", "non-finite", "type", "threw", "too-large", "gap", "clock"]
  // Times within a microsecond are the same time: an owned collector's tick times are sums of stepMs.
  const EPS = 1e-6
  const signals = plan.signals
  const names = new Set(signals.map((signal) => signal.name))
  const steps = plan.scenario.steps
  const stepMs = plan.scenario.stepMs
  const history = { ticks: [], times: [], rows: [], arc: [], broken: [] }
  const applications = steps.map(() => undefined)
  const anchors = steps.map(() => undefined)
  const events = []
  const problems = []
  const undeclared = []
  const state = { tick: -1, t: -Infinity, funds: Infinity, arc: 0, activityArc: 0, activity: 0, theta: plan.activity.theta, referenced: !steps.length, last: false, overflow: 0 }

  const known = (cell) => typeof cell === "number" || typeof cell === "boolean"
  // A wrapped signal's differences are the shortest signed ones.
  const delta = (signal, a, b) => {
    if (!signal.wrap) return a - b
    const turn = ((a - b) % signal.wrap + signal.wrap) % signal.wrap
    return turn > signal.wrap / 2 ? turn - signal.wrap : turn
  }
  const note = (text) => { if (problems.length < 16 && !problems.includes(text)) problems.push(text) }
  const cell = (signal, value) => {
    if (typeof value === "string" && REASON.includes(value)) return value
    if (value === undefined) return "missing"
    if (value === null) return "null"
    if (signal.type === "boolean") return typeof value === "boolean" ? value : "type"
    if (typeof value !== "number") return "type"
    return Number.isFinite(value) ? value : "non-finite"
  }
  const cells = (values) => Array.isArray(values) && values.length === signals.length ? signals.map((signal, index) => cell(signal, values[index])) : signals.map(() => "missing")
  const emit = (out, event) => {
    if (!event.eligible && !(state.funds > 0)) return false
    if (!event.eligible) state.funds -= 1
    events.push(event)
    out.requests.push(event)
    return true
  }
  // An anchor's time: the scenario start, or when its step applied (or its echo showed), plus an offset.
  const at = (ref) => {
    if (ref.step < 0) return { t: ref.plus, tick: -1 }
    const anchor = anchors[ref.step]
    if (!anchor || anchor.failed) return anchor
    return { t: anchor.t + ref.plus, tick: anchor.tick }
  }
  const pending = (ref, ctx) => ref.step >= 0 && (applications[ref.step] || ctx.lastT >= steps[ref.step].at - EPS) ? "not-applied" : ctx.truncated
  // A window [from, to] of one signal: whether samples bracket it, its largest gap and its first unknown sample.
  const span = () => ({ from: undefined, to: Infinity, last: undefined, early: false, closed: false, gap: 0, n: 0, unknown: undefined })
  const cover = (w, s, value) => {
    if (w.from === undefined || w.closed) return
    if (s.t < w.from - EPS) {
      w.last = s.t
      return
    }
    if (w.last === undefined && s.t > w.from + EPS) w.early = true
    if (w.last !== undefined) w.gap = Math.max(w.gap, s.t - w.last)
    w.last = s.t
    if (s.t <= w.to + EPS) {
      w.n += 1
      if (!known(value) && !w.unknown) w.unknown = { reason: value, tick: s.tick }
    }
    if (s.t >= w.to - EPS) w.closed = true
  }
  // Why a window is not covered at the required precision, or undefined when it is (§7.2).
  const uncovered = (w, e, ctx) => {
    if (w.early || !w.closed) return ctx.truncated
    if (w.unknown) return w.unknown.reason
    if (!w.n) return "empty"
    if (w.gap > e.maxGap + EPS) return ctx.median !== null && w.gap > 2 * ctx.median + EPS ? "gap" : "precision"
    return undefined
  }
  const verdict = (e, w, result, fields) => ({ id: e.id, kind: e.kind, result, ...fields,
    window: { fromMs: w.from === undefined ? null : w.from, toMs: Number.isFinite(w.to) ? w.to : null },
    precision: { requiredMaxGapMs: e.maxGap, achievedMaxGapMs: w.n ? w.gap : null },
    ...(e.criterion === undefined ? {} : { criterion: e.criterion }) })
  const sample = (s, e, key) => ({ ...(key ? { key } : {}), tick: s.tick, atMs: s.t, value: s.cells[e.signal] })
  const request = (s, fields) => ({ ...fields, tick: s.tick, t: s.t })
  // The best-effort trigger for a growing extremum (§8.1): the first capture needs the floor, each later one 1.25 × the last.
  const grow = (out, m, s, fields, deviation, floor) => {
    if (!(deviation >= floor && deviation >= 1.25 * m.level)) return
    m.count += 1
    if (emit(out, request(s, { ...fields, key: `${fields.key}:${m.count}`, eligible: false, deviation }))) m.level = deviation
  }

  function bounded(e) {
    const signal = signals[e.signal]
    const w = span()
    const m = { level: 0, count: 0 }
    const center = signal.type === "boolean" ? 0 : e.min !== undefined && e.max !== undefined ? (e.min + e.max) / 2 : e.min !== undefined ? e.min : e.max
    const excess = (value) => {
      if (e.kind === "holds") return value === e.value ? 0 : 1
      const seen = e.kind !== "rate" && signal.wrap ? center + delta(signal, value, center) : value
      return Math.max(e.min === undefined ? -Infinity : e.min - e.tolerance - seen, e.max === undefined ? -Infinity : seen - e.max - e.tolerance)
    }
    // Judge first observations in this window. A prerequisite observed on
    // the same tick as the effect cannot establish strict order.
    const sequence = (s, out) => {
      const first = s.cells[e.first]
      if (!known(first)) w.unknown ??= { reason: first, tick: s.tick }
      if (first === true) m.prerequisite ??= s.t
      if (m.effect || s.cells[e.signal] !== true) return
      m.effect = sample(s, e, `${e.id}:first-violation`)
      if (m.prerequisite === undefined || m.prerequisite >= s.t) {
        m.order = m.prerequisite === undefined ? "out-of-order" : "same-tick"
        emit(out, request(s, { key: m.effect.key, id: e.id, role: "first-violation", eligible: true, reserve: `${e.id}:witness`, value: true }))
      }
    }
    // A rate is signed change per second, over two consecutive samples
    // inside this window. Never differentiate through a dropout.
    const rate = (s) => {
      const previous = m.previous
      m.previous = s
      if (!previous || !known(previous.cells[e.signal]) || !known(s.cells[e.signal])) return
      const ms = s.t - previous.t
      if (ms > e.maxGap + EPS) return
      const change = delta(signal, s.cells[e.signal], previous.cells[e.signal])
      const value = change * 1000 / ms
      if (ms <= EPS || !Number.isFinite(value) || signal.wrap && Math.abs(change) === signal.wrap / 2) {
        w.unknown ??= { reason: ms <= EPS ? "clock" : Number.isFinite(value) ? "ambiguous-wrap" : "non-finite", tick: s.tick }
        return
      }
      m.start = previous
      return value
    }
    return {
      end: () => Number.isFinite(w.to) ? w.to : 0,
      push(s, out) {
        if (m.failed) return
        if (w.from === undefined) {
          const start = at(e.from)
          if (start?.failed) m.failed = start.failed
          if (start && !start.failed) w.from = start.t
        }
        // The window's end may come later than its start; until then it is open.
        if (e.to && !m.toKnown) {
          const end = at(e.to)
          if (end) m.toKnown = true
          if (end?.failed) m.toFailed = true
          if (end && !end.failed) w.to = Math.max(end.t, w.from === undefined ? end.t : w.from)
        }
        if (!e.to && !m.toKnown) {
          m.toKnown = true
          w.to = plan.scenario.endMs
        }
        if (w.from === undefined || m.failed) return
        cover(w, s, s.cells[e.signal])
        const inside = s.t >= w.from - EPS && s.t <= w.to + EPS
        if (inside && e.kind === "sequence") sequence(s, out)
        const value = inside && e.kind === "rate" ? rate(s) : s.cells[e.signal]
        if (inside && e.kind !== "sequence" && known(value)) {
          const over = excess(value)
          const violated = over > (e.kind === "rate" ? Number.EPSILON * 32 * Math.max(1, Math.abs(value)) : 0)
          if (violated && !m.first) {
            m.first = { ...sample(s, e, `${e.id}:first-violation`), value, ...m.start ? { pair: { from: sample(m.start, e), to: sample(s, e) } } : {} }
            m.level = over
            emit(out, request(s, { key: m.first.key, id: e.id, role: "first-violation", eligible: true, reserve: `${e.id}:witness`, value }))
          }
          if (violated && e.kind !== "holds" && (!m.worst || over > m.worst.deviation)) {
            m.worst = { role: "worst", ...sample(s, e), value, deviation: over }
            grow(out, m, s, { key: `${e.id}:worst`, id: e.id, role: "worst", value }, over, signal.resolution)
          }
        }
        if (w.closed && !m.first && !m.order && !m.released) {
          m.released = true
          out.released.push(`${e.id}:witness`)
        }
      },
      finish(ctx) {
        if (m.first) return verdict(e, w, "fail", { atMs: m.first.atMs, tick: m.first.tick, value: m.first.value, witness: m.first, ...(m.worst ? { detail: { peak: m.worst } } : {}) })
        const reason = m.failed ? m.failed : w.from === undefined ? pending(e.from, ctx) : m.toFailed ? "not-applied" : e.to && !m.toKnown ? pending(e.to, ctx) : uncovered(w, e, ctx) ?? (e.kind === "rate" && !m.start ? "unobserved" : undefined)
        if (reason) return verdict(e, w, "unknown", { reason })
        if (e.kind === "sequence") {
          const detail = { first: signals[e.first].name, firstMs: m.prerequisite ?? null, signal: signal.name, signalMs: m.effect?.atMs ?? null }
          if (!m.effect) return verdict(e, w, "fail", { reason: "effect-absent", detail })
          if (m.order) return verdict(e, w, "fail", { reason: m.order, detail, witness: m.effect, atMs: m.effect.atMs, tick: m.effect.tick })
          return verdict(e, w, "pass", { detail })
        }
        return verdict(e, w, "pass", {})
      },
    }
  }

  // reaches and responds share their anchor, baseline and deadline; they differ in what ends the wait.
  function anchored(e) {
    const signal = signals[e.signal]
    const w = span()
    const m = { level: 0, count: 0 }
    const sign = e.direction === "decrease" ? -1 : 1
    // The baseline is what the samples before the anchor tick show; the anchor tick itself already
    // belongs to the response (§7.3). responds needs its whole baseline window observed: a sample at
    // or before its start, every sample known and steady, every gap through the anchor within maxGap.
    const baseline = (anchorT) => {
      const before = history.times.length - 1
      const times = history.times.slice(0, before)
      const rows = history.rows.slice(0, before)
      if (!times.length) return { reason: "unobserved" }
      const base = rows[rows.length - 1][e.signal]
      if (typeof base !== "number") return { reason: known(base) ? "type" : base }
      const start = e.kind === "reaches" ? times.length - 1 : times.findLastIndex((t) => t <= anchorT - e.baseline + EPS)
      if (start < 0) return { reason: "unobserved" }
      const values = rows.slice(start).map((row) => row[e.signal])
      const seen = [...times.slice(start), anchorT]
      const unknown = values.find((value) => typeof value !== "number")
      if (unknown !== undefined) return { reason: known(unknown) ? "type" : unknown }
      const offsets = values.map((value) => delta(signal, value, base))
      if (e.kind === "responds" && Math.max(...offsets) - Math.min(...offsets) > e.threshold + EPS) return { reason: "moving" }
      const gap = Math.max(...seen.map((t, index) => index ? t - seen[index - 1] : 0))
      if (gap > e.maxGap + EPS) return { reason: "precision", gap }
      return { value: base, fromMs: seen[0] }
    }
    const reached = (value) => {
      const step = delta(signal, e.target, m.base.value)
      return Math.abs(step) <= e.tolerance || delta(signal, value, m.base.value) * Math.sign(step) >= e.fraction * Math.abs(step) - e.tolerance
    }
    const witness = e.kind === "reaches" ? "crossing" : "onset"
    // The first extremum after the onset: it grows while the departure does and is fixed once it turns back past the threshold.
    const extremum = (s, out, departure) => {
      if (m.fixed) return
      const along = departure * Math.sign(m.hit.departure)
      if (along > m.peak.deviation) {
        m.peak = { role: "extremum", ...sample(s, e), deviation: along }
        grow(out, m, s, { key: `${e.id}:extremum`, id: e.id, role: "extremum", value: s.cells[e.signal] }, along, e.threshold)
      }
      if (m.peak.deviation - along > e.threshold) m.fixed = true
    }
    return {
      end: () => m.deadline === undefined ? 0 : m.deadline,
      push(s, out) {
        if (!m.anchor) {
          const anchor = at(e.anchor)
          if (!anchor) return
          m.anchor = anchor
          if (!anchor.failed) m.base = baseline(anchor.t)
          if (anchor.failed || m.base.reason) {
            out.released.push(`${e.id}:witness`)
            return
          }
          m.deadline = anchor.t + e.within
          w.from = anchor.t
          w.to = m.deadline
        }
        if (m.anchor.failed || m.base.reason) return
        const value = s.cells[e.signal]
        cover(w, s, value)
        if (typeof value !== "number") return
        const departure = delta(signal, value, m.base.value)
        if (s.t > m.deadline + EPS) {
          if (!m.hit && !m.late && e.kind === "reaches" && reached(value)) m.late = sample(s, e)
          if (m.hit && e.kind === "responds") extremum(s, out, departure)
          return
        }
        if (!m.hit) m.last = sample(s, e)
        const hit = !m.hit && (e.kind === "reaches" ? reached(value) : Math.abs(departure) > e.threshold)
        if (hit) {
          m.hit = { ...sample(s, e, `${e.id}:${witness}`), departure }
          m.peak = { role: "extremum", ...sample(s, e), deviation: Math.abs(departure) }
          m.level = Math.abs(departure)
          w.to = s.t
          w.closed = true
          emit(out, request(s, { key: m.hit.key, id: e.id, role: witness, eligible: true, reserve: `${e.id}:witness`, value }))
          return
        }
        if (m.hit && e.kind === "responds") extremum(s, out, departure)
        // The deadline's tick is the last one at or before it: the next tick would pass it.
        if (!m.hit && !m.deadlineAsked && s.t + stepMs > m.deadline + EPS) {
          m.deadlineAsked = true
          emit(out, request(s, { key: `${e.id}:deadline`, id: e.id, role: "deadline", eligible: true, reserve: `${e.id}:witness`, value }))
        }
      },
      finish(ctx) {
        if (!m.anchor) return verdict(e, w, "unknown", { reason: pending(e.anchor, ctx) })
        if (m.anchor.failed) return verdict(e, w, "unknown", { reason: "not-applied" })
        // A baseline sampled too coarsely is the same coverage failure as a coarse window.
        if (m.base.reason === "precision") return verdict(e, { from: m.anchor.t, to: m.anchor.t + e.within, n: 1, gap: m.base.gap }, "unknown", { reason: ctx.median !== null && m.base.gap > 2 * ctx.median + EPS ? "gap" : "precision",
          detail: { baseline: "precision", baselineGapMs: m.base.gap } })
        if (m.base.reason) return verdict(e, w, "unknown", { reason: "baseline", detail: { baseline: m.base.reason } })
        const reason = uncovered(w, e, ctx)
        const detail = { ...(m.late ? { lateCrossing: m.late } : {}), ...(m.peak && e.kind === "responds" ? { peak: m.peak } : {}),
          ...(e.kind === "responds" ? { baselineFromMs: m.base.fromMs } : { target: e.target }) }
        if (m.hit && reason) return verdict(e, w, "unknown", { reason, detail })
        if (m.hit && (e.kind === "reaches" || Math.sign(m.hit.departure) === sign))
          return verdict(e, w, "pass", { atMs: m.hit.atMs, tick: m.hit.tick, value: m.hit.value, witness: m.hit, detail })
        if (m.hit) return verdict(e, w, "fail", { atMs: m.hit.atMs, tick: m.hit.tick, value: m.hit.value, witness: m.hit, detail: { ...detail, wrongWay: true } })
        if (reason) return verdict(e, w, "unknown", { reason, detail })
        const deadline = { key: `${e.id}:deadline`, ...m.last }
        return verdict(e, w, "fail", { atMs: deadline.atMs, tick: deadline.tick, value: deadline.value, witness: deadline,
          detail: { ...detail, ...(e.kind === "responds" ? { noDeparture: true } : {}) } })
      },
    }
  }

  // settles (§7.3): planned without future values, so it never passes early because the signal entered the band.
  function settles(e) {
    const signal = signals[e.signal]
    const hold = span()
    const all = span()
    const m = { level: 0, count: 0, entries: 0, inBand: false }
    const observe = (s, out) => {
      const value = s.cells[e.signal]
      if (s.t > hold.to + EPS) return
      if (typeof value !== "number") {
        m.inBand = false
        return
      }
      const error = delta(signal, value, e.target)
      if (!m.side && !m.crossing && error !== 0) m.side = Math.sign(error)
      if (m.side && !m.crossing && (error === 0 || Math.sign(error) === -m.side)) m.crossing = sample(s, e)
      const over = m.crossing ? -m.side * error : 0
      if (m.crossing && over > (m.peak ? m.peak.deviation : 0)) {
        m.peak = { role: "overshoot", ...sample(s, e), deviation: over }
        grow(out, m, s, { key: `${e.id}:overshoot`, id: e.id, role: "overshoot", value }, over, Math.max(e.band, signal.resolution))
      }
      const inBand = Math.abs(error) <= e.band + EPS
      if (inBand && !m.inBand) {
        m.entries += 1
        if (m.entries === 1) m.entry = sample(s, e, `${e.id}:band-entry`)
        // Later entries are best effort and never exact witnesses, whatever their displacement.
        emit(out, request(s, m.entries === 1 ? { key: m.entry.key, id: e.id, role: "band-entry", eligible: true, reserve: `${e.id}:witness`, value }
          : { key: `${e.id}:band-entry:${m.entries}`, id: e.id, role: "band-entry", eligible: false, value }))
      }
      m.inBand = inBand
      if (!inBand && s.t >= hold.from - EPS && !m.violation) {
        m.violation = sample(s, e, `${e.id}:violation`)
        emit(out, request(s, { key: m.violation.key, id: e.id, role: "violation", eligible: true, value }))
      }
    }
    return {
      end: () => Number.isFinite(hold.to) ? hold.to : 0,
      push(s, out) {
        if (!m.anchor) {
          const anchor = at(e.anchor)
          if (!anchor) return
          m.anchor = anchor
          if (anchor.failed) {
            out.released.push(`${e.id}:witness`)
            return
          }
          hold.from = anchor.t + e.within
          hold.to = hold.from + e.hold
          all.from = anchor.t
          all.to = hold.to
        }
        if (m.anchor.failed) return
        cover(hold, s, s.cells[e.signal])
        cover(all, s, s.cells[e.signal])
        observe(s, out)
        if (hold.closed && !m.entry && !m.released) {
          m.released = true
          out.released.push(`${e.id}:witness`)
        }
      },
      finish(ctx) {
        const shown = { from: all.from, to: hold.to, n: hold.n, gap: e.overshoot === undefined ? hold.gap : Math.max(hold.gap, all.gap) }
        if (!m.anchor) return verdict(e, shown, "unknown", { reason: pending(e.anchor, ctx) })
        if (m.anchor.failed) return verdict(e, shown, "unknown", { reason: "not-applied" })
        const detail = { overshoot: m.peak ? m.peak.deviation : 0, noCrossing: !m.crossing, ...(m.entry ? { firstEntryMs: m.entry.atMs } : {}), ...(m.peak ? { peak: m.peak } : {}) }
        const overshot = e.overshoot !== undefined && m.peak && m.peak.deviation > e.overshoot + EPS ? { ...m.peak, key: `${e.id}:overshoot` } : undefined
        const failure = [m.violation, overshot].filter(Boolean).sort((a, b) => a.tick - b.tick)[0]
        if (failure) return verdict(e, shown, "fail", { atMs: failure.atMs, tick: failure.tick, value: failure.value, witness: failure, detail })
        const reason = uncovered(hold, e, ctx) ?? (e.overshoot === undefined ? undefined : uncovered(all, e, ctx))
        return verdict(e, shown, reason ? "unknown" : "pass", reason ? { reason, detail } : { atMs: hold.from, detail })
      },
    }
  }

  // With no expectations: the first signal to depart after each step, its onset and first extremum (§7.3).
  function departure(index) {
    const m = { level: 0, count: 0 }
    const departs = (signal, value, base) => known(value) && known(base) && (signal.type === "boolean" ? value !== base : Math.abs(delta(signal, value, base)) > 3 * signal.resolution)
    return {
      end: () => 0,
      push(s, out) {
        const applied = applications[index]
        if (!applied || !applied.applied || m.done) return
        if (!m.base) {
          m.base = s.cells
          return
        }
        const next = applications[index + 1]
        if (next && next.t <= s.t + EPS && !m.onset) {
          m.done = true
          return
        }
        if (!m.onset) {
          const found = signals.findIndex((signal, k) => departs(signal, s.cells[k], m.base[k]))
          if (found < 0) return
          const signal = signals[found]
          m.onset = { signal: found, departure: signal.type === "boolean" ? 0 : delta(signal, s.cells[found], m.base[found]) }
          m.level = Math.abs(m.onset.departure)
          m.peak = m.level
          emit(out, request(s, { key: `departure:${index}`, role: "onset", step: index, signal: signal.name, eligible: true, reserve: `departure:${index}`, value: s.cells[found] }))
          return
        }
        const signal = signals[m.onset.signal]
        const value = s.cells[m.onset.signal]
        if (signal.type === "boolean" || typeof value !== "number" || (next && next.t <= s.t + EPS)) {
          m.done = true
          return
        }
        const along = delta(signal, value, m.base[m.onset.signal]) * Math.sign(m.onset.departure)
        if (along > m.peak) {
          m.peak = along
          grow(out, m, s, { key: `departure:${index}:extremum`, role: "extremum", step: index, signal: signal.name, value }, along, 3 * signal.resolution)
        }
        if (m.peak - along > 3 * signal.resolution) m.done = true
      },
      finish: () => undefined,
    }
  }

  const monitors = [
    ...plan.expectations.map((e) => e.from ? bounded(e) : e.kind === "settles" ? settles(e) : anchored(e)),
    ...plan.expectations.length ? [] : steps.map((_, index) => departure(index)),
  ]
  const until = () => Math.min(plan.limits.capMs, monitors.reduce((end, monitor) => Math.max(end, monitor.end()), plan.scenario.endMs))

  // The sample as judged: a tick or time that does not move forward is a clock break, whose values
  // are all unknown(clock) at the last good time, so no window that contains it can pass.
  function normal(input) {
    const ok = input !== null && typeof input === "object"
    const valid = ok && Number.isInteger(input.tick) && input.tick > state.tick && Number.isFinite(input.t) && input.t >= 0 && input.t > state.t
    if (!valid) note(ok ? "a sample's tick or time does not move forward; its values are unknown(clock)" : "a sample is not an object; its values are unknown(clock)")
    return valid ? { tick: input.tick, t: input.t, cells: cells(input.cells), broken: false }
      : { tick: Math.max(state.tick, 0), t: Number.isFinite(state.t) ? state.t : 0, cells: signals.map(() => "clock"), broken: true }
  }

  function applySteps(s, input, out) {
    const list = input !== null && typeof input === "object" && Array.isArray(input.steps) ? input.steps : []
    list.forEach((entry) => {
      const index = entry !== null && typeof entry === "object" ? entry.index : undefined
      if (!(Number.isInteger(index) && index >= 0 && index < steps.length) || applications[index] || typeof entry.applied !== "boolean")
        return note("a step entry is not { index, applied } of a step not applied before; it was ignored")
      applications[index] = { tick: s.tick, t: s.t, applied: entry.applied }
      if (!entry.applied) anchors[index] = { failed: "not-applied" }
      if (!entry.applied) return
      emit(out, request(s, { key: `input:${index}`, role: "input", step: index, eligible: true, reserve: `input:${index}` }))
      if (!steps[index].echo) anchors[index] = { t: s.t, tick: s.tick }
    })
    // With an echo, the anchor is the first tick at which the echo signal shows the value (§7.2).
    steps.forEach((step, index) => {
      if (!step.echo || anchors[index] || !applications[index]) return
      const signal = signals[step.echo.signal]
      const value = s.cells[step.echo.signal]
      const shows = signal.type === "boolean" ? value === step.echo.value : typeof value === "number" && Math.abs(delta(signal, value, step.echo.value)) <= signal.resolution / 2 + EPS
      if (!shows) return
      anchors[index] = { t: s.t, tick: s.tick }
      emit(out, request(s, { key: `echo:${index}`, role: "anchor", step: index, eligible: true, reserve: `echo:${index}` }))
    })
  }

  // Activity (§8.3): a(t) = Σ |Δs| / resolution over the watched numeric signals; an unknown sample breaks the sum.
  function measure(s) {
    const n = history.rows.length
    const previous = n > 1 && !history.broken[n - 2] && !s.broken ? history.rows[n - 2] : undefined
    const step = previous ? plan.activity.signals.reduce((sum, k) => typeof s.cells[k] === "number" && typeof previous[k] === "number"
      ? sum + Math.abs(delta(signals[k], s.cells[k], previous[k])) / signals[k].resolution : sum, 0) : 0
    state.arc += step
    history.arc.push(state.arc)
  }

  function generic(s, out) {
    if (!state.referenced && !s.broken) {
      const first = steps[0].at
      if (s.t >= first - EPS) out.released.push("reference")
      if (s.t < first - EPS && s.t + stepMs >= first - EPS) emit(out, request(s, { key: "reference", role: "reference", step: 0, eligible: true, reserve: "reference" }))
      state.referenced = s.t + stepMs >= first - EPS
    }
    // Online θ thinning within the activity share: the total is unknown ahead, so θ doubles after
    // every activity capture, and the share spans the run's dynamic range rather than its first ticks.
    if (plan.activity.signals.length && !s.broken && state.activity < plan.budget.activityShare && state.arc - state.activityArc >= state.theta
      && emit(out, request(s, { key: `activity:${state.activity + 1}`, role: "activity", eligible: false }))) {
      state.activity += 1
      state.activityArc = state.arc
      state.theta = plan.activity.theta * 2 ** state.activity
    }
    if (!state.last && !s.broken && s.t >= until() - EPS) {
      state.last = true
      emit(out, request(s, { key: "last", role: "last", eligible: false }))
    }
  }

  function push(input) {
    const out = { requests: [], released: [] }
    if (history.ticks.length >= plan.limits.samples) {
      state.overflow += 1
      return out
    }
    const s = normal(input)
    history.ticks.push(s.tick)
    history.times.push(s.t)
    history.rows.push(s.cells)
    history.broken.push(s.broken)
    if (!s.broken) {
      state.tick = s.tick
      state.t = s.t
    }
    applySteps(s, input, out)
    measure(s)
    monitors.forEach((monitor) => monitor.push(s, out))
    generic(s, out)
    return out
  }

  // The state() result typed against the declared signals (§5.4). Undeclared keys are named once.
  function type(raw, threw) {
    const all = (reason) => signals.map(() => reason)
    if (threw) return all("threw")
    if (raw === undefined) return all("missing")
    if (raw === null) return all("null")
    if (typeof raw !== "object" || Array.isArray(raw)) return all("type")
    try {
      const text = JSON.stringify(raw)
      // A UTF-16 unit is at most 3 bytes of UTF-8, so short text needs no count.
      const bytes = text.length * 3 <= plan.limits.stateBytes ? text.length
        : [...text].reduce((sum, char) => sum + (char.codePointAt(0) < 0x80 ? 1 : char.codePointAt(0) < 0x800 ? 2 : char.codePointAt(0) < 0x10000 ? 3 : 4), 0)
      if (bytes > plan.limits.stateBytes) return all("too-large")
      Object.keys(raw).filter((key) => !names.has(key) && !undeclared.includes(key)).slice(0, 32 - undeclared.length).forEach((key) => undeclared.push(key))
      return signals.map((signal) => cell(signal, Object.hasOwn(raw, signal.name) ? raw[signal.name] : undefined))
    } catch {
      // A getter that throws, or a value JSON cannot hold, such as a cycle.
      return all("threw")
    }
  }

  function finish(context) {
    const given = context !== null && typeof context === "object" ? context : {}
    const valid = history.times.filter((_, index) => !history.broken[index])
    const gaps = valid.slice(1).map((t, index) => t - valid[index]).sort((a, b) => a - b)
    const stats = { median: gaps.length ? gaps[Math.floor((gaps.length - 1) / 2)] : null, p95: gaps.length ? gaps[Math.ceil(gaps.length * 0.95) - 1] : null, max: gaps.length ? gaps[gaps.length - 1] : null }
    const ctx = { truncated: !history.ticks.length ? "empty" : given.truncated === "budget" || state.overflow ? "budget" : "truncated", lastT: state.t, median: stats.median }
    const interference = (Array.isArray(given.interference) ? given.interference : []).filter((item) => item !== null && typeof item === "object" && Number.isFinite(item.fromMs) && Number.isFinite(item.toMs))
    // The interference rule (§6.4): an expectation whose dependency interval, from the attempt's start
    // to its window's end, holds suspected interference is perturbed, unless it failed before it.
    // A window left unknown(gap) by a gap that is itself suspected interference is perturbed too: the
    // capture, not the app, broke its coverage, so the numbers-only attempt is its remedy.
    const brokenByCapture = (v, end) => v.reason === "gap" && v.window.fromMs !== null && interference.some((item) =>
      item.toMs - item.fromMs > v.precision.requiredMaxGapMs + EPS && item.fromMs < end + EPS && item.toMs > v.window.fromMs - EPS)
    const perturb = (v) => {
      const end = v.window.toMs === null ? state.t : v.window.toMs
      const hits = interference.filter((item) => item.fromMs <= end + EPS)
      if (!hits.length) return v
      if (v.result === "unknown") return brokenByCapture(v, end) ? { ...v, reason: "perturbed" } : v
      if (v.result === "fail" && v.witness && v.witness.atMs < Math.min(...hits.map((item) => item.fromMs)) - EPS) return v
      return { ...v, result: "unknown", reason: "perturbed", ...(v.result === "fail" ? { observed: "under-suspected-interference" } : {}) }
    }
    return {
      verdicts: monitors.map((monitor) => monitor.finish(ctx)).filter(Boolean).map(perturb),
      events: [...events],
      steps: steps.map((step, index) => ({ index, ...(step.name === undefined ? {} : { name: step.name }), atMs: step.at, applied: applications[index] ? applications[index].applied : false,
        ...(applications[index] ? { tick: applications[index].tick, appliedMs: applications[index].t } : {}),
        ...(anchors[index] && !anchors[index].failed ? { anchorMs: anchors[index].t } : {}) })),
      samples: history.ticks.length,
      gaps: stats,
      undeclared: [...undeclared],
      problems: [...problems, ...state.overflow ? [`${state.overflow} samples past the ${plan.limits.samples}-sample cap were not judged`] : []],
      trace: history,
    }
  }

  return {
    due: (t) => Number.isFinite(t) ? steps.flatMap((step, index) => !applications[index] && step.at <= t + EPS ? [index] : []) : [],
    type,
    cells,
    push,
    funds: (n) => { state.funds = Number.isFinite(n) && n >= 0 ? n : 0 },
    until,
    finish,
  }
}

/** A page batch checked at the boundary: every cell typed, every tick and time a number (NaN when not). */
export function readSampleBatch(plan, batch) {
  const problem = planProblem(plan)
  if (problem) return { samples: [], problems: [`malformed plan: ${problem}`] }
  if (!plain(batch) || !Array.isArray(batch.samples)) return { samples: [], problems: ["the batch has no samples list"] }
  const monitors = motionMonitors(plan)
  const problems = []
  const samples = batch.samples.slice(0, MOTION_LIMITS.samples).map((sample, index) => {
    if (!plain(sample)) problems.push(`sample ${index} is not an object`)
    if (plain(sample) && !(Array.isArray(sample.cells) && sample.cells.length === plan.signals.length)) problems.push(`sample ${index} has no cell for each of the ${plan.signals.length} signals`)
    const given = plain(sample) ? sample : {}
    const steps = Array.isArray(given.steps) ? given.steps.filter((step) => plain(step) && Number.isInteger(step.index) && typeof step.applied === "boolean").map((step) => ({ index: step.index, applied: step.applied })) : []
    if (Array.isArray(given.steps) && steps.length !== given.steps.length) problems.push(`sample ${index} has a malformed step entry`)
    return { tick: typeof given.tick === "number" ? given.tick : NaN, t: typeof given.t === "number" ? given.t : NaN, cells: monitors.cells(given.cells), ...(steps.length ? { steps } : {}) }
  })
  if (batch.samples.length > MOTION_LIMITS.samples) problems.push(`${batch.samples.length - MOTION_LIMITS.samples} samples past the 4096-sample cap were dropped`)
  return { samples, problems: problems.slice(0, 16) }
}

/**
 * The capture budget (§8.1): 2n + 4 attempts by default, 64 at most, for every screenshot, pixel
 * checks included, each paid for before it is taken. Reserved witnesses keep their funds until
 * they are captured or released; anything else spends only what is left.
 */
export function captureBudget(plan, options = {}) {
  const bytes = plain(options) && Number.isInteger(options.bytes) && options.bytes > 0 ? Math.min(options.bytes, MOTION_LIMITS.maxBytes) : plan.budget.bytes
  const open = new Set(plan.budget.reserved)
  const ledger = { used: 0, bytes: 0, skipped: [], refused: [] }
  const refuse = (list, entry) => {
    if (list.length < 64) list.push(entry)
    return false
  }
  const pay = (reserves) => {
    const held = reserves.filter((key) => open.has(key))
    if (!held.length && ledger.used + open.size >= plan.budget.limit) return false
    held.forEach((key) => open.delete(key))
    ledger.used += 1
    return true
  }
  return {
    fund(requests) {
      const list = (Array.isArray(requests) ? requests : [requests]).filter(plain)
      if (!list.length) return false
      const keys = list.map((item) => typeof item.key === "string" ? item.key : "unnamed")
      const tick = list.find((item) => Number.isInteger(item.tick))?.tick ?? null
      if (ledger.bytes >= bytes) return refuse(ledger.refused, { keys, tick, reason: "bytes" })
      return pay(list.flatMap((item) => typeof item.reserve === "string" ? [item.reserve] : [])) || refuse(ledger.refused, { keys, tick, reason: "capture-budget" })
    },
    check(key, tick) {
      const entry = { key: typeof key === "string" ? key : "unnamed", tick: Number.isInteger(tick) ? tick : null }
      if (ledger.bytes >= bytes) return refuse(ledger.skipped, { ...entry, reason: "bytes" })
      return pay([entry.key]) || refuse(ledger.skipped, { ...entry, reason: "capture-budget" })
    },
    charge(size) {
      if (Number.isInteger(size) && size >= 0) ledger.bytes += size
    },
    release(keys) {
      (Array.isArray(keys) ? keys : []).forEach((key) => open.delete(key))
    },
    remaining: () => Math.max(0, plan.budget.limit - ledger.used - open.size),
    summary: () => ({ attempts: { used: ledger.used, limit: plan.budget.limit }, bytes: { used: ledger.bytes, limit: bytes },
      skippedChecks: [...ledger.skipped], refused: [...ledger.refused] }),
  }
}

/** Judges one attempt's trace with the same monitors the page ran. */
export function judgeTrace(plan, trace, options = {}) {
  const problem = planProblem(plan)
  if (problem) return { ok: false, reason: `malformed plan: ${problem}` }
  const monitors = motionMonitors(plan)
  const samples = plain(trace) && Array.isArray(trace.samples) ? trace.samples : []
  const budget = plain(options) ? options.budget : undefined
  const captures = []
  samples.forEach((sample) => {
    const result = monitors.push(sample)
    if (!budget) return
    budget.release(result.released)
    if (result.requests.length && budget.fund(result.requests)) captures.push({ tick: result.requests[0].tick, view: "page", keys: result.requests.map((item) => item.key) })
    monitors.funds(budget.remaining())
  })
  const judgement = monitors.finish({ truncated: plain(trace) ? trace.truncated : undefined, interference: plain(options) ? options.interference : undefined })
  return { ok: true, ...judgement, ...(budget ? { captures } : {}), ...(plain(trace) && Array.isArray(trace.samples) ? {} : { problems: [...judgement.problems, "the trace has no samples list"] }) }
}

/**
 * Suspected capture interference (§6.4): a gap between samples over twice the median that overlaps
 * a capture's page interval. It only adds unknowns; it never certifies that a run was unperturbed.
 */
export function suspectedInterference(trace, shots) {
  const times = (plain(trace) && Array.isArray(trace.samples) ? trace.samples : []).map((sample) => plain(sample) ? sample.t : NaN)
    .filter((t, index, list) => Number.isFinite(t) && (!index || t > list[index - 1]))
  const gaps = times.slice(1).map((t, index) => ({ fromMs: times[index], toMs: t }))
  const sorted = gaps.map((gap) => gap.toMs - gap.fromMs).sort((a, b) => a - b)
  const median = sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : 0
  const busy = (Array.isArray(shots) ? shots : []).filter((shot) => plain(shot) && Array.isArray(shot.pageMs) && shot.pageMs.length === 2 && shot.pageMs.every(finite))
  return gaps.filter((gap) => gap.toMs - gap.fromMs > 2 * median && busy.some((shot) => shot.pageMs[0] < gap.toMs && shot.pageMs[1] > gap.fromMs))
}

/**
 * Chooses at most n frames from the captured ticks (§8.2): fail witnesses earliest first; then
 * each requested expectation's critical ticks round-robin, then the inputs and departures; the
 * reference when n ≥ 3; then activity fill, greedy farthest point in arc length, ties earliest.
 * Frames merge only within one tick and view. Every uncovered obligation is listed with its reason
 * and a follow-up call.
 */
export function selectFrames(plan, judgement, shots, options = {}) {
  const problem = planProblem(plan) ?? (plain(judgement) && judgement.ok === true && Array.isArray(judgement.events) && Array.isArray(judgement.verdicts) && plain(judgement.trace)
    ? undefined : "not a judgement from judgeTrace")
  if (problem) return { frames: [], omitted: [], problem }
  const slots = Math.max(1, plan.frames - (plan.sceneOnly ? 1 : 0))
  const captured = new Map()
  ;(Array.isArray(shots) ? shots : []).filter((shot) => plain(shot) && Number.isInteger(shot.tick) && (shot.view === undefined || shot.view === "page"))
    .forEach((shot) => { if (!captured.has(shot.tick)) captured.set(shot.tick, shot) })
  const refused = new Set((plain(options) && Array.isArray(options.refused) ? options.refused : []).flatMap((entry) => plain(entry) && Array.isArray(entry.keys) ? entry.keys : []))
  const events = judgement.events
  const byKey = new Map(events.map((event) => [event.key, event]))
  const times = new Map(judgement.trace.ticks.map((tick, index) => [tick, judgement.trace.times[index]]))
  const arc = new Map(judgement.trace.ticks.map((tick, index) => [tick, judgement.trace.arc[index]]))
  const frames = new Map()
  const omitted = []
  const next = (id) => ({ scenario: plan.scenario.name, ...(id ? { expectations: [id] } : {}) })
  const tag = (event) => ({ key: event.key, ...(event.id ? { id: event.id } : {}), role: event.role, eligible: event.eligible })
  const take = (event, why) => {
    if (!captured.has(event.tick)) return "absent"
    const frame = frames.get(event.tick)
    if (frame && !frame.events.some((item) => item.key === event.key)) frame.events.push(tag(event))
    if (frame) return "shown"
    if (frames.size >= slots) return "full"
    frames.set(event.tick, { tick: event.tick, atMs: times.get(event.tick) ?? event.t, why, events: [tag(event)] })
    return "shown"
  }
  // Alternatives are one obligation: the strongest captured one, or one already shown when no slot is left.
  const takeAny = (alternatives, why) => {
    const best = alternatives.find((event) => captured.has(event.tick))
    if (!best) return "absent"
    const outcome = take(best, why)
    const shown = alternatives.find((event) => frames.has(event.tick))
    if (outcome !== "full" || !shown) return outcome
    return take(shown, why)
  }
  const omit = (event, outcome) => {
    if (!event.eligible || outcome === "shown") return
    omitted.push({ key: event.key, ...(event.id ? { id: event.id } : {}), role: event.role, tick: event.tick,
      reason: outcome === "full" ? "frame-budget" : refused.has(event.key) ? "capture-budget" : "not-captured",
      ...(outcome === "full" ? {} : { note: "visual witness absent" }), next: next(event.id) })
  }
  judgement.verdicts.filter((verdict) => verdict.result === "fail" && verdict.witness).sort((a, b) => a.witness.tick - b.witness.tick || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).forEach((verdict) => {
    const event = byKey.get(verdict.witness.key) ?? { key: verdict.witness.key, id: verdict.id, role: "fail", tick: verdict.witness.tick, t: verdict.witness.atMs, eligible: true }
    omit(event, take(event, "fail"))
  })
  const queues = [
    ...plan.expectations.filter((expectation) => expectation.requested).map((expectation) => critical(expectation, plan, events, byKey)),
    events.filter((event) => event.role === "input").map((event) => [event]),
    ...plan.scenario.steps.map((_, index) => groups(events.filter((event) => event.step === index && (event.role === "onset" || event.role === "extremum")))),
  ].filter((queue) => queue.length)
  while (queues.some((queue) => queue.length)) queues.forEach((queue) => {
    while (queue.length) {
      const alternatives = queue.shift()
      const outcome = takeAny(alternatives, "critical")
      alternatives.filter((event) => event.eligible).forEach((event) => omit(event, outcome))
      if (outcome === "shown") break
    }
  })
  if (slots >= 3 && byKey.has("reference")) omit(byKey.get("reference"), take(byKey.get("reference"), "reference"))
  const total = judgement.trace.arc.length ? judgement.trace.arc[judgement.trace.arc.length - 1] : 0
  const pool = [...captured.keys()].filter((tick) => !frames.has(tick) && arc.has(tick)).sort((a, b) => a - b)
  while (frames.size < slots && pool.length) {
    const marks = [0, total, ...[...frames.keys()].map((tick) => arc.get(tick) ?? 0)]
    const scored = pool.map((tick) => ({ tick, distance: Math.min(...marks.map((mark) => Math.abs(arc.get(tick) - mark))) }))
    const best = scored.reduce((winner, item) => item.distance > winner.distance ? item : winner)
    if (!(best.distance > 0)) break
    frames.set(best.tick, { tick: best.tick, atMs: times.get(best.tick), why: "activity", events: events.filter((event) => event.tick === best.tick).map(tag) })
    pool.splice(pool.indexOf(best.tick), 1)
  }
  // The numeric peak stays exact; a frame that is not at its tick states how far it is from the peak (ofPeak),
  // and the peak's own visual witness is listed as absent.
  judgement.verdicts.filter((verdict) => verdict.detail?.peak && plan.expectations.some((expectation) => expectation.id === verdict.id && expectation.requested)).forEach((verdict) => {
    const peak = verdict.detail.peak
    if (frames.has(peak.tick)) return
    ;[...frames.values()].flatMap((frame) => frame.events.filter((item) => item.id === verdict.id && item.role === peak.role)).forEach((item) => {
      const event = byKey.get(item.key)
      if (event && finite(event.deviation) && peak.deviation > 0) item.ofPeak = Number((event.deviation / peak.deviation).toPrecision(2))
    })
    omitted.push({ key: `${verdict.id}:${peak.role}`, id: verdict.id, role: peak.role, tick: peak.tick, reason: captured.has(peak.tick) ? "frame-budget" : "capture-budget",
      note: "visual witness absent", next: next(verdict.id) })
  })
  return { frames: [...frames.values()].sort((a, b) => a.tick - b.tick), omitted }
}

// An expectation's critical ticks in order: its anchor, its eligible witnesses, then its best-effort ones.
function critical(expectation, plan, events, byKey) {
  const anchor = expectation.anchor && byKey.get(plan.scenario.steps[expectation.anchor.step].echo ? `echo:${expectation.anchor.step}` : `input:${expectation.anchor.step}`)
  const own = events.filter((event) => event.id === expectation.id)
  return [...anchor ? [[anchor]] : [], ...own.filter((event) => event.eligible).map((event) => [event]), ...groups(own.filter((event) => !event.eligible))]
}

// Best-effort events grouped by role, strongest (latest) first: one obligation per role.
function groups(list) {
  return [...new Set(list.map((event) => event.role))].flatMap((role) => {
    const group = list.filter((event) => event.role === role)
    return group[0].eligible ? group.map((event) => [event]) : [group.reverse()]
  })
}

/**
 * The record's trace field (§12) and its raw-trace sidecar. Every attempt is judged here from its
 * own samples; frames come from attempt 1 only and never meet another attempt's trace.
 */
export function buildMotionRecord(input) {
  const problem = recordInputProblem(input)
  if (problem) return { ok: false, reason: problem }
  // The record follows from the input's JSON form, which the sidecar keeps, so a reader rebuilds this very record.
  const context = jsonCopy({ id: input.id, spec: input.spec, mode: input.mode, budget: input.budget, stability: input.stability, replay: input.replay,
    renderer: input.renderer, cost: input.cost, key: input.key, attempts: input.attempts.map((attempt) => ({ n: attempt.n, captures: attempt.captures, reset: attempt.reset,
      candidate: attempt.candidate, shots: attempt.shots, interference: attempt.interference })) })
  const plan = jsonCopy(input.plan)
  if (!context || !plan) return { ok: false, reason: "the record input holds a value JSON cannot keep" }
  return assemble(plan, context, input.attempts.map((attempt) => attempt.trace))
}

// The record from a plan, the record's context and each attempt's trace: what buildMotionRecord
// writes and readMotionRecord rebuilds from the sidecar.
function assemble(plan, context, traces) {
  const input = { ...context, plan, attempts: context.attempts.map((attempt, index) => ({ ...attempt, trace: traces[index] })) }
  const problem = recordInputProblem(input)
  if (problem) return { ok: false, reason: problem }
  const judged = judgeAttempts(plan, input.attempts)
  const first = judged[0]
  const verdicts = finalVerdicts(judged)
  const budget = input.budget
  const selection = selectFrames(plan, first.judgement, first.shots, { refused: budget.refused })
  const failures = plain(input.stability) && Array.isArray(input.stability.failures) ? input.stability.failures : []
  const firstFailure = failures.reduce((earliest, failure) => !earliest || failure.tick < earliest.tick ? failure : earliest, undefined)
  const rows = new Map(first.judgement.trace.ticks.map((tick, index) => [tick, first.judgement.trace.rows[index]]))
  const frames = selection.frames.map((frame) => {
    const shot = first.shots.find((item) => item.tick === frame.tick && (item.view === undefined || item.view === "page"))
    const step = first.judgement.steps.filter((item) => item.applied && item.tick <= frame.tick).at(-1)
    const row = rows.get(frame.tick) ?? []
    return { ...(typeof shot.file === "string" ? { frame: shot.file } : {}), tick: frame.tick, atMs: round(frame.atMs, 3), attempt: first.attempt.n,
      ...(step ? { after: { step: step.name ?? `step ${step.index + 1}`, ms: round(frame.atMs - step.appliedMs, 3) } } : {}),
      events: frame.events, state: Object.fromEntries(plan.signals.flatMap((signal, index) => typeof row[index] === "number" || typeof row[index] === "boolean" ? [[signal.name, row[index]]] : [])),
      ...binding(input.mode, shot, firstFailure), ...(Array.isArray(shot.capturedMs) ? { capturedMs: shot.capturedMs } : {}) }
  })
  const sidecar = encodeSidecar(plan, context, judged, `${input.id}.trace.json`)
  if (sidecar.bytes > MOTION_LIMITS.sidecarBytes) return { ok: false, reason: `the raw trace is ${sidecar.bytes} bytes, past its 2 MB cap` }
  const field = (buckets) => ({
    version: 1, mode: input.mode,
    claims: claims(input, plan, first.judgement, budget),
    spec: { file: input.spec.file, sha256: input.spec.sha256 },
    raw: { file: sidecar.file, sha256: sidecar.sha256, samples: judged.reduce((sum, item) => sum + item.samples.length, 0), signals: plan.signals.length },
    scenario: { name: plan.scenario.name, steps: first.judgement.steps.map((step) => ({ ...(step.name === undefined ? {} : { name: step.name }), atMs: step.atMs,
      ...(step.appliedMs === undefined ? {} : { appliedMs: round(step.appliedMs, 3), tick: step.tick }), applied: step.applied, ...(step.anchorMs === undefined ? {} : { anchorMs: round(step.anchorMs, 3) }) })),
      endMs: plan.scenario.endMs, stepMs: plan.scenario.stepMs },
    signals: envelope(plan, first.judgement.trace, buckets),
    verdicts,
    frames,
    omitted: selection.omitted,
    budget: { attempts: budget.attempts, bytes: budget.bytes, skippedChecks: budget.skippedChecks },
    attempts: judged.map((item) => ({ n: item.attempt.n, captures: item.attempt.captures, reset: item.attempt.reset, spec: input.spec.sha256,
      ...(item.attempt.candidate === undefined ? {} : { candidate: item.attempt.candidate }),
      initialState: Object.fromEntries(plan.signals.flatMap((signal, index) => { const value = item.judgement.trace.rows[0]?.[index]; return typeof value === "number" || typeof value === "boolean" ? [[signal.name, value]] : [] })),
      stepsApplied: item.judgement.steps.filter((step) => step.applied).map((step) => ({ ...(step.name === undefined ? {} : { name: step.name }), appliedMs: round(step.appliedMs, 3) })),
      interference: item.interference, ...(item.judgement.problems.length ? { problems: item.judgement.problems } : {}),
      ...(item.judgement.undeclared.length ? { undeclared: item.judgement.undeclared } : {}) })),
    overall: overall(verdicts),
    level: plan.level,
    ...(plain(input.cost) && finite(input.cost.wallMs) ? { cost: { wallMs: Math.round(input.cost.wallMs) } } : {}),
    ...(typeof input.key === "string" ? { key: input.key } : {}),
  })
  // The envelope is only for display: it shrinks until the field fits the record's bound.
  const sizes = [MOTION_LIMITS.buckets, 120, 60, 30, 15, 0]
  const trace = sizes.map((buckets) => field(buckets)).find((candidate) => Buffer.byteLength(JSON.stringify(candidate)) <= MOTION_LIMITS.recordBytes)
  if (!trace) return { ok: false, reason: "the motion record is past its 224 KB bound even without the envelope" }
  return { ok: true, trace, sidecar: { file: sidecar.file, text: sidecar.text, sha256: sidecar.sha256, bytes: sidecar.bytes } }
}

/**
 * A record's trace field checked on read (§5.4): every typed field is validated, null and missing
 * ones included. With the sidecar's text, its hash must match and the whole field is rebuilt from
 * the raw trace: every verdict with its precision and coverage, the claims, frames and omissions.
 * Any field that differs is unknown(tampered or inconsistent), never a pass.
 */
export function readMotionRecord(trace, sidecarText) {
  const problem = traceProblem(trace)
  if (problem) return malformed(problem)
  if (sidecarText === undefined) return { ok: true, overall: trace.overall, verdicts: trace.verdicts, rejudged: false }
  if (typeof sidecarText !== "string") return malformed("the raw trace is not text")
  if (sha256(sidecarText) !== trace.raw.sha256) return malformed("the raw trace's sha256 does not match the record")
  const sidecar = readSidecar(sidecarText)
  if (sidecar.problem) return malformed(sidecar.problem)
  const rebuilt = assemble(sidecar.plan, sidecar.context, sidecar.traces)
  if (!rebuilt.ok) return malformed(`the raw trace does not rebuild a record: ${rebuilt.reason}`)
  const at = difference(rebuilt.trace, jsonCopy(trace), "")
  if (at !== undefined) return { ok: false, reason: `tampered or inconsistent: ${at} differs from re-judging the raw trace`, line: `motion: unknown (tampered or inconsistent: ${at})` }
  return { ok: true, overall: trace.overall, verdicts: trace.verdicts, rejudged: true, tickTimes: new Map(sidecar.traces[0].samples.map((sample) => [sample.tick, sample.t])) }
}

// The path of the first place two JSON values differ, or undefined when they are equal.
function difference(a, b, at) {
  if (a === b) return undefined
  if (!(a !== null && b !== null && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b))) return at || "the trace field"
  return [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .reduce((found, key) => found ?? difference(a[key], b[key], Array.isArray(a) ? `${at}[${key}]` : at ? `${at}.${key}` : key), undefined)
}

/**
 * The acceptance changes between two validated specs (§5.1): added, removed or weakened
 * expectations (wider bounds, longer within, larger tolerance or maxGap, a changed direction),
 * changed units or resolutions, and changed scenarios. Review shows every one.
 */
export function specChanges(before, after) {
  const old = signalMap(before)
  const now = signalMap(after)
  const signalChanges = [...new Set([...old.keys(), ...now.keys()])].flatMap((name) => {
    if (!old.has(name) || !now.has(name)) return [{ path: `signals.${name}`, change: old.has(name) ? "removed" : "added" }]
    return ["type", "unit", "resolution", "wrap"].filter((field) => old.get(name)[field] !== now.get(name)[field])
      .map((field) => ({ path: `signals.${name}`, field, change: "changed", before: old.get(name)[field], after: now.get(name)[field] }))
  })
  const scenarios = [plain(before?.scenarios) ? before.scenarios : {}, plain(after?.scenarios) ? after.scenarios : {}]
  const scenarioChanges = [...new Set([...Object.keys(scenarios[0]), ...Object.keys(scenarios[1])])].flatMap((name) => {
    if (!Object.hasOwn(scenarios[0], name) || !Object.hasOwn(scenarios[1], name)) return [{ path: `scenarios.${name}`, change: Object.hasOwn(scenarios[0], name) ? "removed" : "added" }]
    return JSON.stringify(scenarios[0][name]) === JSON.stringify(scenarios[1][name]) ? [] : [{ path: `scenarios.${name}`, change: "changed" }]
  })
  const lists = [before, after].map((spec) => new Map((Array.isArray(spec?.expectations) ? spec.expectations : []).filter((item) => plain(item) && typeof item.id === "string").map((item) => [item.id, item])))
  const expectationChanges = [...new Set([...lists[0].keys(), ...lists[1].keys()])].flatMap((id) => {
    if (!lists[0].has(id) || !lists[1].has(id)) return [{ path: `expectations.${id}`, id, change: lists[0].has(id) ? "removed" : "added" }]
    const was = lists[0].get(id)
    const is = lists[1].get(id)
    return [...new Set([...Object.keys(was), ...Object.keys(is)])].filter((field) => JSON.stringify(was[field]) !== JSON.stringify(is[field]))
      .map((field) => ({ path: `expectations.${id}`, id, field, change: loosened(field, was[field], is[field]), before: was[field], after: is[field] }))
  })
  return [...signalChanges, ...scenarioChanges, ...expectationChanges]
}

// Whether a field's change accepts more than before. Fields with no clear direction are only "changed".
function loosened(field, before, after) {
  const larger = ["max", "tolerance", "within", "maxGap", "band", "overshoot"]
  const smaller = ["min", "fraction", "hold"]
  if (field === "direction") return "weakened"
  if ([...larger, ...smaller].includes(field) && after === undefined) return "weakened"
  if ([...larger, ...smaller].includes(field) && before === undefined) return "tightened"
  if (larger.includes(field) && finite(before) && finite(after)) return after > before ? "weakened" : "tightened"
  if (smaller.includes(field) && finite(before) && finite(after)) return after < before ? "weakened" : "tightened"
  return "changed"
}

function signalMap(spec) {
  return new Map((Array.isArray(spec?.signals) ? spec.signals : []).filter((signal) => plain(signal) && typeof signal.name === "string").map((signal) => [signal.name, signal]))
}

// Each attempt judged from its own samples. Attempts share the 4096-sample budget; samples past it are dropped and the attempt is truncated(budget).
function judgeAttempts(plan, attempts) {
  const room = { left: MOTION_LIMITS.samples }
  return attempts.map((attempt) => {
    const checked = readSampleBatch(plan, { samples: attempt.trace.samples })
    const samples = checked.samples.slice(0, room.left)
    room.left -= samples.length
    const truncated = samples.length < checked.samples.length || attempt.trace.truncated === "budget" ? "budget" : undefined
    const interference = (Array.isArray(attempt.interference) ? attempt.interference : []).filter((item) => plain(item) && finite(item.fromMs) && finite(item.toMs))
      .map((item) => ({ fromMs: item.fromMs, toMs: item.toMs }))
    const judgement = judgeTrace(plan, { samples, ...(truncated ? { truncated } : {}) }, { interference })
    return { attempt, samples, truncated, interference, shots: Array.isArray(attempt.shots) ? attempt.shots : [], judgement: { ...judgement, problems: [...checked.problems, ...judgement.problems].slice(0, 16) } }
  })
}

// Attempt 1's verdicts, plus a later numbers-only attempt's for the expectations attempt 1 left perturbed.
function finalVerdicts(judged) {
  const perturbed = new Set(judged[0].judgement.verdicts.filter((verdict) => verdict.reason === "perturbed").map((verdict) => verdict.id))
  return judged.flatMap((item, index) => item.judgement.verdicts.filter((verdict) => !index || perturbed.has(verdict.id)).map((verdict) => ({ ...verdict, attempt: item.attempt.n })))
}

function overall(verdicts) {
  const latest = [...new Map(verdicts.map((verdict) => [verdict.id, verdict])).values()]
  if (!latest.length) return "observed"
  if (latest.some((verdict) => verdict.result === "fail")) return "fail"
  return latest.some((verdict) => verdict.result === "unknown") ? "unknown" : "pass"
}


// A frame's binding (§6.1), per frame: exact only for an owned capture whose check matched before any
// stability failure; bracketed in real time or after a failure; unbound without evidence.
function binding(mode, shot, failure) {
  if (mode === "owned" && failure && shot.tick >= failure.tick) return { binding: "bracketed", bindingReason: `stability failure (${failure.kind}) at tick ${failure.tick}` }
  if (mode === "owned" && plain(shot.check) && shot.check.matched === true) return { binding: "exact" }
  if (mode === "owned" && plain(shot.check)) return { binding: "bracketed", bindingReason: "the capture check saw the state move" }
  if (mode === "owned") return { binding: "unbound", bindingReason: "no capture check" }
  if (plain(shot.bracket) && Number.isInteger(shot.bracket.before) && Number.isInteger(shot.bracket.after) && finite(shot.bracket.latencyMs))
    return { binding: "bracketed", bindingReason: "real time", bracket: [shot.bracket.before, shot.bracket.after], latencyMs: round(shot.bracket.latencyMs, 1) }
  return { binding: "unbound", bindingReason: "no bracketing samples" }
}

// The typed claims (§6.1). Unchecked scopes stay visible: a missing check counts zero, never passed.
function claims(input, plan, judgement, budget) {
  const stability = plain(input.stability) ? input.stability : {}
  // The capture budget decides which pixel checks run, so its ledger counts the skipped ones.
  const check = (value, pixels) => ({ checked: plain(value) ? value.checked : 0, failed: plain(value) ? value.failed : 0,
    ...(pixels ? { skipped: budget.skippedChecks.length } : {}),
    ticks: plain(value) && Array.isArray(value.ticks) ? value.ticks : [], ...(pixels && plain(value) && typeof value.region === "string" ? { region: value.region } : {}) })
  return {
    clock: MODES[input.mode],
    observation: { ...(input.mode === "owned" ? { stepMs: round(plan.scenario.stepMs, 3) } : {}),
      gapMs: { median: round(judgement.gaps.median, 3), p95: round(judgement.gaps.p95, 3), max: round(judgement.gaps.max, 3) },
      boundary: input.mode === "owned" ? "observation-tick" : "page-frame" },
    signals: plan.signals.map((signal) => signal.name),
    stability: { pause: check(stability.pause), capture: check(stability.capture), pixels: check(stability.pixels, true),
      failures: Array.isArray(stability.failures) ? stability.failures : [] },
    replay: { status: plain(input.replay) ? input.replay.status : "not-attempted" },
    renderer: typeof input.renderer === "string" ? input.renderer : "unknown",
    assumptions: input.mode === "owned" ? OWNED_ASSUMPTIONS : [],
  }
}

// Per signal, at most `buckets` [t, min, max] buckets over its known values, so a one-tick spike
// stays visible, and its unknown runs as [fromMs, toMs, reason]. Display only.
function envelope(plan, trace, buckets) {
  const first = trace.times[0] ?? 0
  const width = Math.max((trace.times.at(-1) ?? 0) - first, 1e-9) / Math.max(buckets, 1)
  return Object.fromEntries(plan.signals.map((signal, k) => {
    const digits = signal.type === "number" ? Math.min(6, Math.max(0, Math.ceil(-Math.log10(signal.resolution)))) : 0
    const shown = (value) => typeof value === "boolean" ? Number(value) : Number(value.toFixed(digits))
    const cells = buckets ? trace.rows.reduce((map, row, index) => {
      const value = row[k]
      if (!(typeof value === "number" || typeof value === "boolean")) return map
      const bucket = Math.min(buckets - 1, Math.floor((trace.times[index] - first) / width))
      const entry = map.get(bucket)
      map.set(bucket, entry ? [entry[0], Math.min(entry[1], shown(value)), Math.max(entry[2], shown(value))] : [Math.round(first + bucket * width), shown(value), shown(value)])
      return map
    }, new Map()) : new Map()
    const runs = trace.rows.reduce((list, row, index) => {
      const value = row[k]
      if (typeof value === "number" || typeof value === "boolean") return list
      const open = list.at(-1)
      if (open && open.reason === value && open.end === index - 1) Object.assign(open, { toMs: trace.times[index], end: index })
      if (!(open && open.end === index)) list.push({ fromMs: trace.times[index], toMs: trace.times[index], reason: value, end: index })
      return list
    }, [])
    return [signal.name, { ...(signal.type === "number" ? { unit: signal.unit } : { type: "boolean" }), envelope: [...cells.values()],
      unknown: runs.slice(0, 32).map((run) => [round(run.fromMs, 3), round(run.toMs, 3), run.reason]), ...(runs.length > 32 ? { unknownRuns: runs.length } : {}) }]
  }))
}

// The raw-trace sidecar: per attempt, typed values as little-endian float64 (NaN where unknown)
// with a byte of unknown reason per value, so 4096 × 32 values stay within 2 MB.
function encodeSidecar(plan, context, judged, file) {
  const width = plan.signals.length
  const attempts = judged.map((item) => ({
    n: item.attempt.n, samples: item.samples.length, ...(item.truncated ? { truncated: item.truncated } : {}), interference: item.interference,
    ticks: float64(item.samples.map((sample) => sample.tick)),
    times: float64(item.samples.map((sample) => sample.t)),
    values: float64(item.samples.flatMap((sample) => sample.cells.map((value) => typeof value === "number" ? value : typeof value === "boolean" ? Number(value) : NaN))),
    reasons: Buffer.from(item.samples.flatMap((sample) => sample.cells.map((value) => typeof value === "string" ? REASONS.indexOf(value) + 1 : 0))).toString("base64"),
    steps: item.samples.flatMap((sample, index) => (sample.steps ?? []).map((step) => [index, step.index, step.applied ? 1 : 0])),
  }))
  const text = JSON.stringify({ version: 1, kind: SIDECAR_KIND, signals: width, plan, context, attempts })
  return { file, text, sha256: sha256(text), bytes: Buffer.byteLength(text) }
}

function readSidecar(text) {
  const parsed = parseJSON(text)
  if (!plain(parsed) || parsed.version !== 1 || parsed.kind !== SIDECAR_KIND) return { problem: "the raw trace is not a version 1 motion trace" }
  const problem = planProblem(parsed.plan)
  if (problem) return { problem: `the raw trace's plan: ${problem}` }
  const plan = parsed.plan
  const width = plan.signals.length
  if (!(Array.isArray(parsed.attempts) && parsed.attempts.length >= 1 && parsed.attempts.length <= 2)) return { problem: "the raw trace holds no attempts" }
  const context = parsed.context
  if (!(plain(context) && Array.isArray(context.attempts) && context.attempts.length === parsed.attempts.length
    && context.attempts.every((attempt, index) => plain(attempt) && plain(parsed.attempts[index]) && attempt.n === parsed.attempts[index].n)))
    return { problem: "the raw trace's record context does not match its attempts" }
  const traces = parsed.attempts.map((entry) => {
    if (!(plain(entry) && Number.isInteger(entry.n) && Number.isInteger(entry.samples) && entry.samples >= 0 && entry.samples <= MOTION_LIMITS.samples && Array.isArray(entry.steps))) return undefined
    const ticks = unfloat64(entry.ticks, entry.samples)
    const times = unfloat64(entry.times, entry.samples)
    const values = unfloat64(entry.values, entry.samples * width)
    const reasons = typeof entry.reasons === "string" ? [...Buffer.from(entry.reasons, "base64")] : []
    if (!ticks || !times || !values || reasons.length !== entry.samples * width || reasons.some((code) => code > REASONS.length)) return undefined
    const steps = entry.steps.filter((step) => Array.isArray(step) && step.length === 3 && step.every(Number.isInteger))
    const samples = ticks.map((tick, index) => ({ tick, t: times[index], cells: plan.signals.map((signal, k) => {
      const code = reasons[index * width + k]
      if (code) return REASONS[code - 1]
      return signal.type === "boolean" ? values[index * width + k] === 1 : values[index * width + k]
    }), ...(steps.some((step) => step[0] === index) ? { steps: steps.filter((step) => step[0] === index).map((step) => ({ index: step[1], applied: step[2] === 1 })) } : {}) }))
    return { samples, ...(entry.truncated === "budget" ? { truncated: "budget" } : {}) }
  })
  return traces.every(Boolean) ? { plan, context, traces } : { problem: "the raw trace has a malformed attempt" }
}

const malformed = (reason) => ({ ok: false, reason, line: `motion: unknown (malformed: ${reason})` })

// Why a record's trace field cannot be read, or undefined when it can.
function traceProblem(trace) {
  if (!plain(trace)) return "the trace field is not an object"
  if (trace.version !== 1) return `version ${show(trace.version)} is not 1`
  if (!["owned", "real", "virtual"].includes(trace.mode)) return `mode ${show(trace.mode)} is not owned, real or virtual`
  if (!(plain(trace.claims) && Object.values(MODES).includes(trace.claims.clock))) return "the claims name no clock"
  if (!(plain(trace.raw) && typeof trace.raw.file === "string" && typeof trace.raw.sha256 === "string" && HASH.test(trace.raw.sha256)
    && Number.isInteger(trace.raw.samples) && Number.isInteger(trace.raw.signals))) return "the raw trace is not named with its sha256"
  if (!(Array.isArray(trace.verdicts) && trace.verdicts.length <= 2 * MOTION_LIMITS.expectations)) return "the verdicts are not a list"
  const bad = trace.verdicts.find((verdict) => !verdictValid(verdict))
  if (bad) return `a verdict is malformed (${plain(bad) && typeof bad.id === "string" ? bad.id.slice(0, 48) : "no id"})`
  if (!claimsValid(trace.claims)) return "the claims are malformed"
  if (!(Array.isArray(trace.frames) && trace.frames.length <= MOTION_LIMITS.frames && trace.frames.every((frame) => plain(frame) && Number.isInteger(frame.tick)
    && finite(frame.atMs) && Number.isInteger(frame.attempt) && Array.isArray(frame.events) && plain(frame.state)
    && ["exact", "bracketed", "unbound"].includes(frame.binding)))) return "the frames are malformed"
  if (!OVERALL.includes(trace.overall) || trace.overall !== overall(trace.verdicts)) return "the overall result does not follow from the verdicts"
  return undefined
}

// A verdict's typed fields: precision is evidence, so a pass needs its achieved gap within the required one.
function verdictValid(verdict) {
  if (!(plain(verdict) && typeof verdict.id === "string" && Object.hasOwn(KIND_TYPES, verdict.kind) && RESULTS.includes(verdict.result) && Number.isInteger(verdict.attempt)
    && (verdict.result !== "unknown" || typeof verdict.reason === "string") && (verdict.atMs === undefined || finite(verdict.atMs))
    && (verdict.tick === undefined || Number.isInteger(verdict.tick)) && (verdict.witness === undefined || plain(verdict.witness)))) return false
  const window = verdict.window
  const precision = verdict.precision
  const bound = (value) => value === null || finite(value)
  if (!(plain(window) && bound(window.fromMs) && bound(window.toMs) && plain(precision) && finite(precision.requiredMaxGapMs) && precision.requiredMaxGapMs > 0
    && bound(precision.achievedMaxGapMs) && (precision.achievedMaxGapMs === null || precision.achievedMaxGapMs >= 0))) return false
  return verdict.result !== "pass" || (finite(precision.achievedMaxGapMs) && precision.achievedMaxGapMs <= precision.requiredMaxGapMs + 1e-6)
}

function claimsValid(value) {
  const observation = value.observation
  const check = (item) => plain(item) && Number.isInteger(item.checked) && Number.isInteger(item.failed) && Array.isArray(item.ticks)
  return plain(observation) && plain(observation.gapMs) && ["observation-tick", "page-frame"].includes(observation.boundary)
    && Array.isArray(value.signals) && value.signals.every((name) => typeof name === "string")
    && plain(value.stability) && check(value.stability.pause) && check(value.stability.capture) && check(value.stability.pixels) && Number.isInteger(value.stability.pixels.skipped)
    && Array.isArray(value.stability.failures) && plain(value.replay) && REPLAY.includes(value.replay.status)
    && typeof value.renderer === "string" && Array.isArray(value.assumptions) && value.assumptions.every((item) => typeof item === "string")
}

// Why buildMotionRecord's input cannot make a record. The collector is NurelCode's own code, so a
// malformed input is a defect shown as unknown(malformed), never repaired here.
function recordInputProblem(input) {
  if (!plain(input)) return "the record input is not an object"
  if (!(typeof input.id === "string" && /^[\w.-]{1,80}$/.test(input.id))) return "the shot id is malformed"
  const problem = planProblem(input.plan)
  if (problem) return `malformed plan: ${problem}`
  if (!(plain(input.spec) && typeof input.spec.file === "string" && typeof input.spec.sha256 === "string" && HASH.test(input.spec.sha256))) return "the spec is not named with its sha256"
  if (!Object.hasOwn(MODES, input.mode) || input.mode === "virtual") return `mode ${show(input.mode)} is not owned or real`
  if (!(Array.isArray(input.attempts) && input.attempts.length >= 1 && input.attempts.length <= 2)) return "a record holds one or two attempts"
  const attempt = input.attempts.find((item) => !(plain(item) && Number.isInteger(item.n) && item.n >= 1 && typeof item.captures === "boolean" && typeof item.reset === "string"
    && plain(item.trace) && Array.isArray(item.trace.samples) && (item.shots === undefined || Array.isArray(item.shots))
    && (item.candidate === undefined || typeof item.candidate === "string")))
  if (attempt) return "an attempt is malformed: it needs n, captures, reset, a trace with samples and its shots"
  if (input.attempts.some((item, index) => item.n !== index + 1)) return "attempts are numbered 1 and 2 in order"
  const shot = input.attempts.flatMap((item) => item.shots ?? []).find((item) => !(plain(item) && Number.isInteger(item.tick) && Array.isArray(item.keys)
    && item.keys.every((key) => typeof key === "string") && (item.view === undefined || typeof item.view === "string")
    && (item.file === undefined || typeof item.file === "string") && (item.capturedMs === undefined || (Array.isArray(item.capturedMs) && item.capturedMs.every(finite)))))
  if (shot) return "a shot is malformed: it needs a tick and the request keys it served"
  if (input.attempts.slice(1).some((item) => item.captures || item.shots?.length)) return "a later attempt is numbers only: no captures"
  const budget = input.budget
  const count = (value) => plain(value) && Number.isInteger(value.used) && value.used >= 0 && Number.isInteger(value.limit) && value.limit >= 0
  if (!(plain(budget) && count(budget.attempts) && count(budget.bytes) && Array.isArray(budget.skippedChecks) && Array.isArray(budget.refused))) return "the budget is not a capture budget's summary"
  const stability = input.stability
  if (stability !== undefined && !stabilityValid(stability)) return "the stability checks are malformed"
  if (input.replay !== undefined && !(plain(input.replay) && REPLAY.includes(input.replay.status))) return `replay status must be ${REPLAY.join(", ")}`
  if (input.renderer !== undefined && !(typeof input.renderer === "string" && input.renderer.length <= 300)) return "the renderer must be text"
  return undefined
}

function stabilityValid(stability) {
  const ticks = (value) => Array.isArray(value) && value.length <= MOTION_LIMITS.samples && value.every(Number.isInteger)
  const count = (value) => Number.isInteger(value) && value >= 0
  const check = (value, pixels) => value === undefined || (plain(value) && count(value.checked) && count(value.failed) && ticks(value.ticks)
    && (!pixels || value.region === undefined || typeof value.region === "string"))
  const failure = (value) => plain(value) && (value.kind === "numeric" || value.kind === "visual") && Number.isInteger(value.tick)
    && (value.signals === undefined || (Array.isArray(value.signals) && value.signals.every((name) => typeof name === "string")))
    && (value.region === undefined || typeof value.region === "string")
  return plain(stability) && check(stability.pause) && check(stability.capture) && check(stability.pixels, true)
    && (stability.failures === undefined || (Array.isArray(stability.failures) && stability.failures.length <= 64 && stability.failures.every(failure)))
}

// Why a plan cannot drive the monitors, or undefined when it can: what motionMonitors reads, checked.
function planProblem(plan) {
  if (!(plain(plan) && plan.version === 1)) return "not a version 1 plan"
  const signals = plan.signals
  if (!(Array.isArray(signals) && signals.length >= 1 && signals.length <= MOTION_LIMITS.signals && signals.every((signal) => plain(signal) && typeof signal.name === "string"
    && (signal.type === "boolean" || (signal.type === "number" && finite(signal.resolution) && signal.resolution > 0 && (signal.wrap === undefined || (finite(signal.wrap) && signal.wrap > 0)))))))
    return "its signals are malformed"
  const scenario = plan.scenario
  const echo = (value) => value === undefined || (plain(value) && Number.isInteger(value.signal) && value.signal >= 0 && value.signal < signals.length
    && (signals[value.signal].type === "boolean" ? typeof value.value === "boolean" : finite(value.value)))
  if (!(plain(scenario) && typeof scenario.name === "string" && finite(scenario.endMs) && finite(scenario.stepMs) && scenario.stepMs > 0
    && Array.isArray(scenario.steps) && scenario.steps.length <= MOTION_LIMITS.steps && scenario.steps.every((step) => plain(step) && finite(step.at) && echo(step.echo))))
    return "its scenario is malformed"
  const limits = plan.limits
  if (!(plain(limits) && Number.isInteger(limits.samples) && limits.samples >= 1 && limits.samples <= MOTION_LIMITS.samples && Number.isInteger(limits.stateBytes) && finite(limits.capMs)))
    return "its limits are malformed"
  const activity = plan.activity
  if (!(plain(activity) && finite(activity.theta) && activity.theta > 0 && Array.isArray(activity.signals)
    && activity.signals.every((index) => Number.isInteger(index) && signals[index]?.type === "number"))) return "its activity is malformed"
  const budget = plan.budget
  if (!(plain(budget) && Number.isInteger(budget.limit) && budget.limit >= 1 && budget.limit <= MOTION_LIMITS.attempts && Number.isInteger(budget.bytes)
    && Array.isArray(budget.reserved) && budget.reserved.every((key) => typeof key === "string") && Number.isInteger(budget.activityShare) && budget.activityShare >= 0))
    return "its budget is malformed"
  if (!(Number.isInteger(plan.frames) && plan.frames >= 1 && plan.frames <= MOTION_LIMITS.frames && typeof plan.sceneOnly === "boolean")) return "its frames are malformed"
  if (!(Array.isArray(plan.expectations) && plan.expectations.length <= MOTION_LIMITS.expectations)) return "its expectations are not a list"
  const bad = plan.expectations.find((expectation) => !expectationValid(expectation, signals, scenario.steps))
  return bad ? `the expectation ${plain(bad) && typeof bad.id === "string" ? bad.id.slice(0, 48) : "without an id"} is malformed` : undefined
}

function expectationValid(e, signals, steps) {
  const ref = (value) => plain(value) && Number.isInteger(value.step) && value.step >= -1 && value.step < steps.length && finite(value.plus) && value.plus >= 0
  const positive = (value) => finite(value) && value > 0
  if (!(plain(e) && typeof e.id === "string" && Object.hasOwn(KIND_TYPES, e.kind) && Number.isInteger(e.signal) && signals[e.signal]?.type === KIND_TYPES[e.kind]
    && positive(e.maxGap) && typeof e.requested === "boolean" && (e.criterion === undefined || typeof e.criterion === "string"))) return false
  if (e.kind === "range" || e.kind === "rate") return (finite(e.min) || finite(e.max)) && (e.min === undefined || finite(e.min)) && (e.max === undefined || finite(e.max))
    && finite(e.tolerance) && e.tolerance >= 0 && ref(e.from) && (e.to === undefined || ref(e.to))
  if (e.kind === "sequence") return Number.isInteger(e.first) && e.first !== e.signal && signals[e.first]?.type === "boolean" && ref(e.from) && (e.to === undefined || ref(e.to))
  if (e.kind === "holds") return typeof e.value === "boolean" && ref(e.from) && (e.to === undefined || ref(e.to))
  if (!(ref(e.anchor) && e.anchor.step >= 0 && positive(e.within))) return false
  if (e.kind === "reaches") return finite(e.target) && finite(e.fraction) && e.fraction > 0 && e.fraction <= 1 && finite(e.tolerance) && e.tolerance >= 0
  if (e.kind === "responds") return (e.direction === "increase" || e.direction === "decrease") && positive(e.threshold) && positive(e.baseline)
  return finite(e.target) && positive(e.band) && positive(e.hold) && (e.overshoot === undefined || (finite(e.overshoot) && e.overshoot >= 0))
}

function float64(values) {
  const buffer = Buffer.alloc(values.length * 8)
  values.forEach((value, index) => buffer.writeDoubleLE(value, index * 8))
  return buffer.toString("base64")
}

function unfloat64(text, count) {
  if (typeof text !== "string") return undefined
  const buffer = Buffer.from(text, "base64")
  if (buffer.length !== count * 8) return undefined
  return Array.from({ length: count }, (_, index) => buffer.readDoubleLE(index * 8))
}

// A value's JSON form, or undefined when JSON cannot hold it.
function jsonCopy(value) {
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return undefined
  }
}

function parseJSON(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const sha256 = (text) => createHash("sha256").update(text).digest("hex")
const round = (value, digits) => finite(value) ? Number(value.toFixed(digits)) : null
const plain = (value) => value !== null && typeof value === "object" && !Array.isArray(value)
const finite = (value) => typeof value === "number" && Number.isFinite(value)
// A value named in a message, safely: never a property read or a conversion that can throw.
const show = (value) => value === null ? "null" : Array.isArray(value) ? "a list" : typeof value === "object" ? "an object"
  : typeof value === "string" ? JSON.stringify(value.slice(0, 40)) : typeof value === "symbol" ? "a symbol" : String(value)

function closed(object, keys, where, errors) {
  Object.keys(object).filter((key) => !keys.includes(key)).forEach((key) => errors.push(`${where}.${key.slice(0, 64)}: not a key here; use ${keys.join(", ")}`))
}

function fail(errors, message) {
  errors.push(message)
  return undefined
}
