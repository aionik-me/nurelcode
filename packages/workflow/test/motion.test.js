import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import { performance } from "node:perf_hooks"
import vm from "node:vm"
import { MOTION_LIMITS, buildMotionRecord, captureBudget, judgeTrace, motionMonitors, planMotion, readMotionRecord, readSampleBatch, selectFrames,
  specChanges, suspectedInterference, validateMotionSpec } from "../src/motion.js"

// The design's own example spec (design/motion-evidence.md §5.2).
const EXAMPLE = {
  version: 1,
  web: { subject: "window.__motion", ready: "window.__motion?.ready === true", stepMs: 16.667 },
  signals: {
    "aileron.left": { unit: "deg", resolution: 0.1 },
    bank: { unit: "deg", resolution: 0.2, wrap: 360 },
    rollRate: { unit: "deg/s", resolution: 1 },
    "input.roll": { unit: "", resolution: 0.01 },
    "gear.locked": { type: "boolean" },
  },
  controls: { roll: { range: [-1, 1] }, gear: { values: [0, 1] } },
  scenarios: {
    "aileron-sweep": { steps: [{ at: 300, set: { roll: 1 }, name: "full-right" }, { at: 900, set: { roll: -1 }, name: "full-left" }, { at: 1500, set: { roll: 0 } }], horizon: 600 },
    "roll-in-flight": { steps: [{ at: 1000, set: { roll: 1 }, name: "roll-in", echo: { signal: "input.roll", value: 1 } }, { at: 1600, set: { roll: 0 }, name: "roll-out" }], horizon: 3000 },
    "gear-down": { steps: [{ at: 300, set: { gear: 1 }, name: "lower" }], horizon: 4000 },
  },
  expectations: [
    { id: "aileron-range", scenario: "aileron-sweep", kind: "range", signal: "aileron.left", min: -20, max: 20, maxGap: 34 },
    { id: "aileron-follows", scenario: "aileron-sweep", kind: "reaches", signal: "aileron.left", after: "full-right", value: { control: "roll", gain: 20 }, fraction: 0.9, within: 300,
      look: "Which way does the left aileron's trailing edge point?" },
    { id: "roll-response", scenario: "roll-in-flight", kind: "responds", signal: "bank", after: "roll-in", direction: "decrease", within: 600, criterion: "C3", look: "Which way is the aircraft banking?" },
    { id: "roll-recovers", scenario: "roll-in-flight", kind: "settles", signal: "rollRate", after: "roll-out", target: 0, band: 2, within: 3000, hold: 300, overshoot: 30 },
    { id: "gear-locks", scenario: "gear-down", kind: "holds", signal: "gear.locked", value: true, from: { after: "lower", plus: 2500 } },
  ],
  godot: { scene: "res://main.tscn", signals: { bank: "Plane:rotation_degrees:z" }, controls: { roll: { positive: "roll_right", negative: "roll_left" } } },
  blender: { model: "public/models/plane.glb", joints: { "aileron.left": { node: "Aileron_L", rotate: "x", range: [-20, 20], unit: "deg" } } },
}
const example = () => structuredClone(EXAMPLE)
const HASH = "a".repeat(64)

function planOf(spec, call = {}) {
  const valid = validateMotionSpec(spec)
  assert.equal(valid.ok, true, JSON.stringify(valid.errors))
  const planned = planMotion(valid.spec, call)
  assert.equal(planned.ok, true, JSON.stringify(planned.errors))
  return planned.plan
}

// A small spec of one scenario: signals, steps and expectations as given.
function small({ signals = { x: { unit: "deg", resolution: 0.1 } }, steps = [{ at: 300, press: "f", name: "go" }], horizon = 1000, expectations = [], controls, stepMs } = {}) {
  return { version: 1, ...(stepMs ? { web: { stepMs } } : {}), signals, ...(controls ? { controls } : {}), scenarios: { run: { steps, horizon } },
    expectations: expectations.map((expectation) => ({ scenario: "run", ...expectation })) }
}

// An owned collector over a model subject: per tick it applies the due steps, types state() and
// pushes the sample, until the monitors' horizon. subject(t, inputs) gives state(); inputs maps a
// step's index to { t, applied }. skip(t) leaves a tick unsampled (a gap) unless a step is due.
function collect(plan, subject, { sampleMs = plan.scenario.stepMs, stopMs = Infinity, skip = () => false, applied = () => true, monitors = motionMonitors(plan) } = {}) {
  const inputs = new Map()
  const samples = []
  const pushes = []
  for (let k = 0; k < MOTION_LIMITS.samples; k++) {
    const t = k * sampleMs
    if (t > stopMs) break
    const due = monitors.due(t)
    due.forEach((index) => inputs.set(index, { t, applied: applied(index) }))
    const steps = due.map((index) => ({ index, applied: inputs.get(index).applied }))
    if (!skip(t) || steps.length) {
      const sample = { tick: k, t, cells: monitors.type(subject(t, inputs)), ...(steps.length ? { steps } : {}) }
      samples.push(sample)
      pushes.push({ tick: k, ...monitors.push(sample) })
    }
    if (t >= monitors.until()) break
  }
  return { samples, pushes, judgement: judgeTrace(plan, { samples }) }
}

const since = (inputs, index, t) => inputs.get(index)?.applied ? t - inputs.get(index).t : undefined
const verdict = (judgement, id) => judgement.verdicts.find((item) => item.id === id)

// 1. Spec validation

test("the design's example spec validates, with each scenario planned through its windows", () => {
  const valid = validateMotionSpec(example())
  assert.equal(valid.ok, true, JSON.stringify(valid.errors))
  assert.deepEqual(Object.fromEntries(Object.entries(valid.spec.scenarios).map(([name, scenario]) => [name, scenario.endMs])),
    { "aileron-sweep": 2100, "roll-in-flight": 4900, "gear-down": 4300 })
  const follows = valid.spec.expectations.find((expectation) => expectation.id === "aileron-follows")
  assert.deepEqual([follows.tolerance, follows.maxGap], [0.1, 30], "tolerance defaults to the resolution, maxGap to min(within / 10, 100)")
  assert.equal(valid.spec.expectations.find((expectation) => expectation.id === "roll-recovers").maxGap, 60, "settles: min(hold / 5, 100)")
  assert.equal(valid.spec.expectations.find((expectation) => expectation.id === "gear-locks").maxGap, 50)
})

test("every malformed spec gets an actionable message naming its place", () => {
  const cases = [
    [(spec) => { spec.version = 2 }, /^version: must be 1 \(got 2\)/],
    [(spec) => { delete spec.signals }, /^signals: must be an object naming 1-32 signals/],
    [(spec) => { spec.signals = {} }, /name 1-32 signals \(got 0\)/],
    [(spec) => { spec.signals = Object.fromEntries(Array.from({ length: 33 }, (_, index) => [`s${index}`, { unit: "", resolution: 1 }])) }, /name 1-32 signals \(got 33\)/],
    [(spec) => { spec.signals["1bad"] = { unit: "", resolution: 1 } }, /^signals\.1bad: a signal's name starts with a letter/],
    [(spec) => { delete spec.signals.bank.unit }, /^signals\.bank\.unit: must be text of at most 16 characters/],
    [(spec) => { spec.signals.bank.resolution = 0 }, /^signals\.bank\.resolution: must be a number > 0/],
    [(spec) => { spec.signals["gear.locked"].wrap = 2 }, /^signals\.gear\.locked\.wrap: a boolean signal has no wrap/],
    [(spec) => { spec.signals.bank.type = "string" }, /^signals\.bank\.type: must be "number"/],
    [(spec) => { spec.controls.roll.values = [0, 1] }, /^controls\.roll: give exactly one of range or values/],
    [(spec) => { spec.controls.roll.range = [1, -1] }, /^controls\.roll\.range: must be \[low, high\]/],
    [(spec) => { spec.scenarios["aileron-sweep"].steps[1].at = 100 }, /steps\[1\]\.at: steps never go back in time \(100 after 300\)/],
    [(spec) => { spec.scenarios["gear-down"].steps[0].press = "g" }, /steps\[0\]: give exactly one of set, down, up, press, click \(got set, press\)/],
    [(spec) => { delete spec.scenarios["gear-down"].steps[0].set }, /\(got none\)/],
    [(spec) => { spec.scenarios["aileron-sweep"].steps[1].name = "full-right" }, /the step name "full-right" is used twice/],
    [(spec) => { spec.scenarios["roll-in-flight"].steps[0].echo.signal = "nope" }, /steps\[0\]\.echo\.signal: must name a declared signal/],
    [(spec) => { spec.scenarios["gear-down"].steps[0].set = { flaps: 1 } }, /set\.flaps: not a declared control \(roll, gear\)/],
    [(spec) => { spec.scenarios["aileron-sweep"].steps[0].set.roll = 2 }, /set\.roll: 2 is outside the control's range \[-1, 1\]/],
    [(spec) => { spec.scenarios["gear-down"].steps[0].click = { x: 1.5, y: 2 }; delete spec.scenarios["gear-down"].steps[0].set }, /click: must be \{ "x": pixels, "y": pixels \}/],
    [(spec) => { spec.expectations[0].kind = "monotonic" }, /kind: "monotonic" is not supported yet/],
    [(spec) => { spec.expectations[0].kind = "wobble" }, /kind: must be range, rate, reaches, responds, settles, holds or sequence \(got "wobble"\)/],
    [(spec) => { spec.expectations[0].signal = "pitch" }, /\(aileron-range\)\.signal: must name a declared signal/],
    [(spec) => { spec.expectations[4].signal = "bank" }, /holds needs a boolean signal; bank is a number/],
    [(spec) => { spec.expectations[0].signal = "gear.locked" }, /range needs a number signal; gear\.locked is a boolean/],
    [(spec) => { spec.expectations[1].within = 0 }, /\(aileron-follows\)\.within: must be milliseconds > 0/],
    [(spec) => { spec.expectations[3].hold = -1 }, /\(roll-recovers\)\.hold: must be milliseconds > 0/],
    [(spec) => { spec.expectations[2].after = "roll-up" }, /\(roll-response\)\.after: must name a step of the scenario \(roll-in, roll-out\)/],
    [(spec) => { spec.expectations[1].id = "aileron-range" }, /the id "aileron-range" is used twice; ids are unique/],
    [(spec) => { spec.expectations[0].id = "Bad_ID" }, /expectations\[0\]\.id: must be 1-48 lowercase/],
    [(spec) => { spec.expectations[2].look = "?".repeat(301) }, /look: must be a neutral question of at most 300 characters/],
    [(spec) => { spec.expectations[3].within = 59000 }, /\(roll-recovers\): its window ends at 60900 ms, past the 60 s scenario cap/],
    [(spec) => { spec.extra = true }, /^spec\.extra: not a key here; use \$schema, version/],
    [(spec) => { spec.expectations[0].tolerence = 1 }, /\(aileron-range\)\.tolerence: not a key here/],
    [(spec) => { spec.web.stepMs = 0.5 }, /^web\.stepMs: must be milliseconds from 1 to 100/],
    [(spec) => { spec.expectations[1].value.control = "gear" }, /the step "full-right" must set "gear" for the target to follow it/],
    [(spec) => { spec.expectations[2].direction = "up" }, /direction: must be "increase" or "decrease"; signs are never inferred from names/],
    [(spec) => { delete spec.expectations[3].target }, /\(roll-recovers\)\.target: give the value it settles at/],
    [(spec) => { delete spec.expectations[0].min; delete spec.expectations[0].max }, /\(aileron-range\): give min, max or both/],
    [(spec) => { spec.expectations[4].to = { after: "lower", plus: 100 } }, /\(gear-locks\): its window ends before it starts/],
    [(spec) => { spec.scenarios["gear-down"].steps = [] }, /scenarios\.gear-down\.steps: must be a list of 1-64 steps/],
  ]
  for (const [change, message] of cases) {
    const spec = example()
    change(spec)
    const result = validateMotionSpec(spec)
    assert.equal(result.ok, false, String(message))
    assert.ok(result.errors.some((error) => message.test(error)), `${message} not in ${JSON.stringify(result.errors)}`)
  }
})

test("null, or any wrong type, in any field is refused with a message and never throws past the boundary", () => {
  const paths = (value, at = []) => value !== null && typeof value === "object"
    ? [...at.length ? [at] : [], ...Object.keys(value).flatMap((key) => paths(value[key], [...at, Array.isArray(value) ? Number(key) : key]))] : [at]
  const set = (spec, at, value) => { at.slice(0, -1).reduce((object, key) => object[key], spec)[at.at(-1)] = value }
  // Blender and Godot bindings belong to slices 4 and 5, which validate their contents.
  const checked = paths(EXAMPLE).filter((at) => !["godot", "blender"].includes(at[0]) || at.length === 1)
  assert.ok(checked.length > 80, `walked ${checked.length} fields`)
  for (const at of checked) {
    for (const value of [null, undefined, Number.NaN, Infinity, "x", [], {}, true, -1]) {
      const spec = example()
      set(spec, at, value)
      const result = validateMotionSpec(spec)
      assert.ok(result.ok === true || (Array.isArray(result.errors) && result.errors.length && result.errors.every((error) => typeof error === "string")), at.join("."))
      if (value === null) assert.equal(result.ok, false, `null at ${at.join(".")} must be refused`)
    }
  }
  for (const input of [null, undefined, [], "spec", 42, true, Object.create(null)]) {
    const result = validateMotionSpec(input)
    assert.equal(result.ok, false)
    assert.ok(result.errors.length)
  }
})

test("the plan comes from the spec and the call: refusals are actionable, earlier failures come first", () => {
  const spec = validateMotionSpec(example()).spec
  for (const [call, message] of [[{ scenario: "takeoff" }, /scenario: must name a scenario/], [{ expectations: ["nope"] }, /"nope" is not in the motion spec/],
    [{ expectations: ["roll-response", "gear-locks"] }, /different scenarios/], [{ frames: 9 }, /frames: must be a whole number from 1 to 8/], [{ frames: null }, /frames/],
    [{}, /scenario: name one of the motion spec's scenarios/], [null, /must be an object/], [{ scenario: "gear-down", expectations: ["roll-response"] }, /belong to the scenario roll-in-flight/]]) {
    const planned = planMotion(spec, call)
    assert.equal(planned.ok, false)
    assert.ok(planned.errors.some((error) => message.test(error)), `${message} in ${JSON.stringify(planned.errors)}`)
  }
  assert.equal(planMotion(null, {}).ok, false)
  const plan = planOf(example(), { expectations: ["roll-recovers"], previous: { verdicts: [{ id: "roll-recovers", result: "fail" }, null, 7] } })
  assert.equal(plan.scenario.name, "roll-in-flight", "named expectations pick their scenario")
  assert.deepEqual(plan.expectations.map((expectation) => [expectation.id, expectation.requested]), [["roll-recovers", true], ["roll-response", false]])
  assert.equal(plan.level, "response")
  assert.deepEqual(plan.budget.reserved.slice(0, 3), ["reference", "input:1", "roll-recovers:witness"])
  assert.equal(planOf(example(), { scenario: "aileron-sweep" }).level, "scenario", "three inputs")
  assert.equal(planOf(example(), { scenario: "aileron-sweep" }).expectations.find((expectation) => expectation.id === "aileron-follows").target, 20, "gain × the step's control value")
  assert.deepEqual(JSON.parse(JSON.stringify(plan)), plan, "a plan is plain JSON for the page")
})

// 2. Samples

test("state() values are typed known or unknown with a reason; 0 and false are known and nothing is coerced", () => {
  const monitors = motionMonitors(planOf(example(), { scenario: "gear-down" }))
  const all = (reason) => Array(5).fill(reason)
  assert.deepEqual(monitors.type(undefined), all("missing"))
  assert.deepEqual(monitors.type(null), all("null"))
  assert.deepEqual(monitors.type("12"), all("type"))
  assert.deepEqual(monitors.type([1, 2]), all("type"))
  assert.deepEqual(monitors.type(undefined, true), all("threw"))
  assert.deepEqual(monitors.type({ get bank() { throw new Error("boom") } }), all("threw"), "a getter that throws")
  const cycle = { bank: 1 }
  cycle.self = cycle
  assert.deepEqual(monitors.type(cycle), all("threw"), "JSON cannot hold a cycle")
  assert.deepEqual(monitors.type({ "aileron.left": Number.NaN, bank: Infinity, rollRate: -Infinity, "input.roll": "1", "gear.locked": 1 }),
    ["non-finite", "non-finite", "non-finite", "type", "type"])
  assert.deepEqual(monitors.type({ "aileron.left": { value: 1 }, bank: [1], rollRate: null, "input.roll": 0, "gear.locked": false }), ["type", "type", "null", 0, false])
  assert.deepEqual(monitors.type({ "aileron.left": true, "gear.locked": 0 }), ["type", "missing", "missing", "missing", "type"], "a boolean is never a number, nor a number a boolean")
  assert.deepEqual(monitors.type({ "aileron.left": 1, bank: 2, rollRate: 3, "input.roll": 4, "gear.locked": true }), [1, 2, 3, 4, true])
  assert.deepEqual(monitors.type({ "aileron.left": 1, rollRate: 3, "input.roll": 4, "gear.locked": true }), [1, "missing", 3, 4, true], "a key that disappears")
  assert.deepEqual(monitors.type({ bank: 1, note: "x".repeat(5000) }), all("too-large"))
  assert.deepEqual(monitors.type({ bank: 1, note: "é".repeat(2100) }), all("too-large"), "4 KB of UTF-8, not of characters")
  assert.deepEqual(monitors.type({ bank: 1, note: "é".repeat(1500) })[1], 1)
  monitors.type({ bank: 1, fuel: 2, wind: 3 })
  monitors.type({ bank: 1, fuel: 2 })
  assert.deepEqual(monitors.finish().undeclared, ["note", "fuel", "wind"], "undeclared keys are named once")
})

test("a page batch is typed at the boundary: malformed samples, cells and steps become unknowns, never crashes", () => {
  const plan = planOf(example(), { scenario: "gear-down" })
  for (const batch of [null, undefined, 7, {}, { samples: "x" }]) assert.deepEqual(readSampleBatch(plan, batch), { samples: [], problems: ["the batch has no samples list"] })
  assert.match(readSampleBatch({ version: 2 }, { samples: [] }).problems[0], /malformed plan/)
  const read = readSampleBatch(plan, { samples: [null, { tick: "1", t: 16, cells: [1] }, { tick: 2, t: 33, cells: [{}, "bogus", Number.NaN, "gap", true], steps: [{ index: 0, applied: true }, { index: "0" }] }] })
  assert.deepEqual(read.samples[0], { tick: Number.NaN, t: Number.NaN, cells: Array(5).fill("missing") })
  assert.deepEqual(read.samples[1].cells, Array(5).fill("missing"))
  assert.ok(Number.isNaN(read.samples[1].tick))
  assert.deepEqual(read.samples[2], { tick: 2, t: 33, cells: ["type", "type", "non-finite", "gap", true], steps: [{ index: 0, applied: true }] })
  assert.equal(read.problems.length, 3)
  const judged = judgeTrace(plan, { samples: read.samples })
  assert.equal(judged.ok, true)
  assert.match(judged.problems.join(" "), /does not move forward; its values are unknown\(clock\)/)
  assert.equal(judgeTrace(plan, null).verdicts[0].reason, "empty")
  assert.equal(judgeTrace({ version: 1 }, { samples: [] }).ok, false)
})

// 3. Monitors on synthetic traces

test("range: a 2-tick spike fails at its first sample with the worst excursion, even among unknown samples", () => {
  const plan = planOf(small({ expectations: [{ id: "limit", kind: "range", signal: "x", min: -10, max: 10 }] }))
  const run = collect(plan, (t) => {
    const tick = Math.round(t / plan.scenario.stepMs)
    if (tick === 10) return { x: null }
    return { x: tick === 30 ? 15 : tick === 31 ? 12 : 0 }
  })
  const result = verdict(run.judgement, "limit")
  assert.equal(result.result, "fail")
  assert.deepEqual([result.tick, result.value, result.witness.key], [30, 15, "limit:first-violation"])
  assert.ok(Math.abs(result.detail.peak.deviation - 4.9) < 1e-9)
  assert.ok(run.pushes.find((push) => push.tick === 30).requests.some((item) => item.key === "limit:first-violation"), "requested at the violation's own tick")
  const clean = collect(plan, (t) => ({ x: Math.round(t) === 167 ? null : 0 }))
  assert.equal(verdict(clean.judgement, "limit").result, "unknown", "no violation and an unknown sample: unknown, never pass")
  assert.equal(verdict(clean.judgement, "limit").reason, "null")
  assert.equal(verdict(collect(plan, () => ({ x: 9 })).judgement, "limit").result, "pass")
})

test("responds: a correct response passes at its onset, a reversed one fails, a missing one fails at the deadline", () => {
  const plan = planOf(small({ expectations: [{ id: "turns", kind: "responds", signal: "x", after: "go", direction: "increase", within: 400 }] }))
  const moving = (rate) => (t, inputs) => ({ x: since(inputs, 0, t) === undefined ? 0 : rate * since(inputs, 0, t) / 16.667 })
  const correct = collect(plan, moving(0.25))
  const passed = verdict(correct.judgement, "turns")
  assert.equal(passed.result, "pass")
  assert.equal(passed.witness.key, "turns:onset")
  assert.equal(passed.tick, 18 + 2, "the input applies at tick 18; 0.25 per tick first passes 3 × resolution (0.3) two ticks later")
  assert.deepEqual(passed.precision, { requiredMaxGapMs: 40, achievedMaxGapMs: passed.precision.achievedMaxGapMs })
  const reversed = verdict(collect(plan, moving(-0.25)).judgement, "turns")
  assert.equal(reversed.result, "fail")
  assert.equal(reversed.detail.wrongWay, true)
  const missing = collect(plan, moving(0))
  const late = verdict(missing.judgement, "turns")
  assert.equal(late.result, "fail")
  assert.equal(late.detail.noDeparture, true)
  assert.equal(late.witness.key, "turns:deadline")
  assert.ok(late.witness.atMs <= 300.006 + 400 && late.witness.atMs > 300 + 400 - 16.667)
  assert.equal(missing.pushes.find((push) => push.tick === late.tick).requests.find((item) => item.role === "deadline")?.key, "turns:deadline", "the deadline is requested at its tick")
})

test("responds: a moving or unknown baseline is unknown, and truncation before the onset is unknown", () => {
  const plan = planOf(small({ expectations: [{ id: "turns", kind: "responds", signal: "x", after: "go", direction: "increase", within: 400 }] }))
  const drifting = verdict(collect(plan, (t) => ({ x: t / 50 })).judgement, "turns")
  assert.deepEqual([drifting.result, drifting.reason, drifting.detail.baseline], ["unknown", "baseline", "moving"])
  const blind = verdict(collect(plan, (t) => ({ x: Math.abs(t - 250) < 9 ? null : 0 })).judgement, "turns")
  assert.deepEqual([blind.result, blind.reason, blind.detail.baseline], ["unknown", "baseline", "null"])
  const cut = verdict(collect(plan, () => ({ x: 0 }), { stopMs: 500 }).judgement, "turns")
  assert.deepEqual([cut.result, cut.reason], ["unknown", "truncated"])
  const run = collect(plan, () => ({ x: 0 }), { stopMs: 500 })
  assert.equal(verdict(judgeTrace(plan, { samples: run.samples, truncated: "budget" }), "turns").reason, "budget", "a run the budget stopped says so")
})

test("responds judges the input tick against the samples before it, and an unobserved baseline is unknown (partner 4933)", () => {
  const plan = planOf(small({ steps: [{ at: 300, press: "f", name: "go" }],
    expectations: [{ id: "turns", kind: "responds", signal: "x", after: "go", direction: "increase", within: 200, baseline: 200, maxGap: 50, threshold: 0.5 }] }))
  const at = (fn) => (t, inputs) => ({ x: fn(since(inputs, 0, t)) })
  const immediate = verdict(collect(plan, at((after) => after === undefined ? 0 : 10)).judgement, "turns")
  assert.deepEqual([immediate.result, immediate.tick, immediate.value], ["pass", 18, 10], "a response on the input tick itself is the response, not a moving baseline")
  const next = verdict(collect(plan, at((after) => after === undefined || after === 0 ? 0 : 10)).judgement, "turns")
  assert.deepEqual([next.result, next.tick], ["pass", 19])
  const run = collect(plan, at((after) => after === undefined || after < 50 ? 0 : 10))
  const late = run.samples.filter((sample) => sample.t >= 300 - 1e-6)
  const unobserved = verdict(judgeTrace(plan, { samples: late }), "turns")
  assert.deepEqual([unobserved.result, unobserved.reason, unobserved.detail.baseline], ["unknown", "baseline", "unobserved"], "no sample showed the 200 ms before the input")
  const partial = verdict(judgeTrace(plan, { samples: run.samples.filter((sample) => sample.t >= 150) }), "turns")
  assert.deepEqual([partial.result, partial.detail.baseline], ["unknown", "unobserved"], "only 150 ms of the 200 ms baseline was observed")
  const moving = verdict(collect(plan, at((after) => after === undefined ? 0 : 10), { skip: () => false }).judgement, "turns")
  assert.equal(moving.result, "pass")
  const drifting = verdict(collect(plan, (t, inputs) => ({ x: since(inputs, 0, t) === undefined ? t / 50 : 20 })).judgement, "turns")
  assert.deepEqual([drifting.reason, drifting.detail.baseline], ["baseline", "moving"])
  const blind = verdict(collect(plan, (t, inputs) => ({ x: Math.abs(t - 250) < 9 ? null : since(inputs, 0, t) === undefined ? 0 : 10 })).judgement, "turns")
  assert.deepEqual([blind.reason, blind.detail.baseline], ["baseline", "null"])
  const refused = validateMotionSpec(small({ steps: [{ at: 100, press: "f", name: "go" }], expectations: [{ id: "turns", kind: "responds", signal: "x", after: "go", direction: "increase", within: 200 }] }))
  assert.match(refused.errors.join(" "), /\(turns\)\.baseline: the step "go" at 100 ms leaves less than the 200 ms baseline before it/)
})

test("reaches measures its step from the value before the input tick, so a jump on the input tick counts", () => {
  const plan = planOf(small({ steps: [{ at: 300, press: "f", name: "go" }], expectations: [{ id: "deploys", kind: "reaches", signal: "x", after: "go", value: 10, fraction: 0.5, within: 200 }] }))
  const jump = verdict(collect(plan, (t, inputs) => ({ x: since(inputs, 0, t) === undefined ? 0 : 8 })).judgement, "deploys")
  assert.deepEqual([jump.result, jump.tick], ["pass", 18], "from 0 to 8 is past half the step to 10")
  const refused = validateMotionSpec(small({ steps: [{ at: 0, press: "f", name: "go" }], expectations: [{ id: "deploys", kind: "reaches", signal: "x", after: "go", value: 10, within: 200 }] }))
  assert.match(refused.errors.join(" "), /\(deploys\)\.after: the step "go" is at 0 ms, so nothing before it shows the baseline/)
})

test("reaches: a late crossing fails at the deadline and is reported; a step that never applied is unknown(not-applied)", () => {
  const plan = planOf(small({ controls: { flap: { range: [0, 1] } }, steps: [{ at: 300, set: { flap: 1 }, name: "go" }],
    expectations: [{ id: "deploys", kind: "reaches", signal: "x", after: "go", value: { control: "flap", gain: 40 }, within: 300 }] }))
  const ramp = (perTick) => (t, inputs) => ({ x: since(inputs, 0, t) === undefined ? 0 : Math.min(40, perTick * since(inputs, 0, t) / 16.667) })
  const quick = verdict(collect(plan, ramp(4)).judgement, "deploys")
  assert.equal(quick.result, "pass")
  assert.equal(quick.witness.key, "deploys:crossing")
  const slow = verdict(collect(plan, ramp(1.5)).judgement, "deploys")
  assert.equal(slow.result, "fail")
  assert.equal(slow.witness.key, "deploys:deadline")
  assert.ok(slow.detail.lateCrossing.atMs > 600, "the crossing after the deadline is reported, not counted")
  const refused = verdict(collect(plan, ramp(4), { applied: () => false }).judgement, "deploys")
  assert.deepEqual([refused.result, refused.reason], ["unknown", "not-applied"])
  const run = collect(plan, ramp(4))
  const unreported = run.samples.map((sample) => ({ tick: sample.tick, t: sample.t, cells: sample.cells }))
  assert.equal(verdict(judgeTrace(plan, { samples: unreported }), "deploys").reason, "not-applied", "the run passed the step's time without applying it")
  assert.equal(verdict(judgeTrace(plan, { samples: unreported.filter((sample) => sample.t < 200) }), "deploys").reason, "truncated")
})

test("settles: explicit target, within, hold and overshoot; never an early pass; drift and no-crossing handled", () => {
  const spec = (overshoot) => small({ signals: { rate: { unit: "deg/s", resolution: 1 } }, steps: [{ at: 300, press: "x", name: "out" }], horizon: 2500,
    expectations: [{ id: "recovers", kind: "settles", signal: "rate", after: "out", target: 0, band: 2, within: 1000, hold: 300, ...(overshoot === undefined ? {} : { overshoot }) }] })
  const decay = (shape) => (t, inputs) => ({ rate: since(inputs, 0, t) === undefined ? 30 : shape(since(inputs, 0, t) / 1000) })
  const ringing = decay((s) => 30 * Math.exp(-s * 4) * Math.cos(s * 9))
  const passed = verdict(collect(planOf(spec(15)), ringing).judgement, "recovers")
  assert.equal(passed.result, "pass")
  assert.ok(passed.detail.overshoot > 5 && passed.detail.overshoot < 15)
  assert.equal(passed.detail.noCrossing, false)
  const tight = verdict(collect(planOf(spec(5)), ringing).judgement, "recovers")
  assert.equal(tight.result, "fail")
  assert.equal(tight.witness.key, "recovers:overshoot")
  const drift = verdict(collect(planOf(spec()), decay((s) => s < 0.6 ? 30 * (1 - s / 0.6) : (s - 0.6) * 3)).judgement, "recovers")
  assert.equal(drift.result, "fail", "drifting out of the band during the hold")
  assert.equal(drift.witness.key, "recovers:violation")
  const early = collect(planOf(spec()), decay((s) => s < 0.5 ? 30 - 60 * s : s < 1.05 ? 0 : 5))
  assert.ok(early.judgement.events.some((event) => event.key === "recovers:band-entry" && event.t < 800), "it entered the band early")
  assert.equal(verdict(early.judgement, "recovers").result, "fail", "entering the band before t0 never passes early")
  const approach = verdict(collect(planOf(spec(10)), decay((s) => 1 + 29 * Math.exp(-s * 6))).judgement, "recovers")
  assert.equal(approach.result, "pass")
  assert.deepEqual([approach.detail.noCrossing, approach.detail.overshoot], [true, 0])
  const gap = verdict(collect(planOf(spec()), decay(() => 0), { skip: (t) => t > 1400 && t < 1500 }).judgement, "recovers")
  assert.deepEqual([gap.result, gap.reason], ["unknown", "gap"], "the hold window must be covered")
})

test("holds on booleans: covered and equal passes, the first difference fails, an unknown sample is unknown", () => {
  const plan = planOf(example(), { scenario: "gear-down" })
  const gear = (lockedAt, unlockedAt = Infinity, hole = -1) => (t) => ({ "aileron.left": 0, bank: 0, rollRate: 0, "input.roll": 0,
    "gear.locked": Math.abs(t - hole) < 9 ? null : t >= lockedAt && t < unlockedAt })
  assert.equal(verdict(collect(plan, gear(2700)).judgement, "gear-locks").result, "pass")
  const lost = verdict(collect(plan, gear(2700, 3500)).judgement, "gear-locks")
  assert.equal(lost.result, "fail")
  assert.ok(lost.atMs >= 3500 && lost.atMs < 3517)
  const blind = verdict(collect(plan, gear(2700, Infinity, 4000)).judgement, "gear-locks")
  assert.deepEqual([blind.result, blind.reason], ["unknown", "null"])
})

test("wrapped signals use the shortest signed difference across ±180°", () => {
  const plan = planOf(small({ signals: { bank: { unit: "deg", resolution: 0.2, wrap: 360 } }, horizon: 2000,
    expectations: [{ id: "rolls-right", kind: "responds", signal: "bank", after: "go", direction: "increase", within: 600 },
      { id: "level", kind: "range", signal: "bank", min: 150, max: 210 }] }))
  const wrapped = (degrees) => ((degrees + 180) % 360 + 360) % 360 - 180
  const run = collect(plan, (t, inputs) => ({ bank: wrapped(170 + (since(inputs, 0, t) ?? 0) / 50) }))
  assert.ok(run.samples.some((sample) => sample.cells[0] < -170), "the readings cross from +180 to -180")
  assert.equal(verdict(run.judgement, "rolls-right").result, "pass")
  assert.equal(verdict(run.judgement, "level").result, "pass", "-175 is 185, inside 150..210")
})

test("gaps, non-monotonic ticks and an empty trace are unknown, never a pass", () => {
  const plan = planOf(small({ expectations: [{ id: "limit", kind: "range", signal: "x", min: -10, max: 10 }] }))
  const gap = verdict(collect(plan, () => ({ x: 0 }), { skip: (t) => t > 400 && t < 600 }).judgement, "limit")
  assert.deepEqual([gap.result, gap.reason], ["unknown", "gap"])
  assert.ok(Math.abs(gap.precision.achievedMaxGapMs - 200) < 1e-6)
  const run = collect(plan, () => ({ x: 0 }))
  const repeated = run.samples.map((sample, index) => index === 40 ? { ...sample, tick: 39 } : sample)
  assert.deepEqual([verdict(judgeTrace(plan, { samples: repeated }), "limit").result, verdict(judgeTrace(plan, { samples: repeated }), "limit").reason], ["unknown", "clock"])
  const backwards = run.samples.map((sample, index) => index === 40 ? { ...sample, t: 10 } : sample)
  assert.equal(verdict(judgeTrace(plan, { samples: backwards }), "limit").reason, "clock")
  const empty = judgeTrace(plan, { samples: [] })
  assert.deepEqual(empty.verdicts.map((item) => [item.result, item.reason]), [["unknown", "empty"]])
})

// 4. Required precision

test("regular 500 ms sampling against a 50 ms required gap is unknown(precision) while the 2× median rule stays silent", () => {
  const spec = (maxGap) => small({ controls: { flap: { range: [0, 1] } }, steps: [{ at: 500, set: { flap: 1 }, name: "go" }], horizon: 1500,
    expectations: [{ id: "deploys", kind: "reaches", signal: "x", after: "go", value: 10, within: 500, ...(maxGap ? { maxGap } : {}) }] })
  const subject = (t, inputs) => ({ x: since(inputs, 0, t) === undefined ? 0 : Math.min(10, since(inputs, 0, t) / 20) })
  const coarse = collect(planOf(spec()), subject, { sampleMs: 500 })
  const result = verdict(coarse.judgement, "deploys")
  assert.deepEqual([result.result, result.reason], ["unknown", "precision"])
  assert.deepEqual(result.precision, { requiredMaxGapMs: 50, achievedMaxGapMs: 500 })
  const everything = [{ tick: 0, keys: [], pageMs: [0, 1e6] }]
  assert.deepEqual(suspectedInterference({ samples: coarse.samples }, everything), [], "no gap is twice the median")
  const declared = verdict(collect(planOf(spec(600)), subject, { sampleMs: 500 }).judgement, "deploys")
  assert.equal(declared.result, "pass", "a declared maxGap replaces the default")
  assert.deepEqual(declared.precision, { requiredMaxGapMs: 600, achievedMaxGapMs: 500 })
  const changes = specChanges(validateMotionSpec(spec()).spec, validateMotionSpec(spec(600)).spec)
  assert.deepEqual(changes, [{ path: "expectations.deploys", id: "deploys", field: "maxGap", change: "weakened", before: 50, after: 600 }], "loosening is an acceptance change")
  assert.equal(specChanges(validateMotionSpec(spec(600)).spec, validateMotionSpec(spec(20)).spec)[0].change, "tightened")
})

test("acceptance changes name added, removed and weakened expectations, changed units and scenarios", () => {
  const before = validateMotionSpec(example()).spec
  const changed = example()
  changed.expectations[0].max = 25
  changed.expectations[2].direction = "increase"
  changed.expectations[1].within = 400
  changed.expectations.pop()
  changed.expectations.push({ id: "gear-holds", scenario: "gear-down", kind: "holds", signal: "gear.locked", value: true })
  changed.signals.bank.unit = "rad"
  changed.scenarios["gear-down"].horizon = 5000
  const kinds = specChanges(before, validateMotionSpec(changed).spec).map((change) => `${change.path}${change.field ? `.${change.field}` : ""} ${change.change}`)
  for (const expected of ["expectations.aileron-range.max weakened", "expectations.roll-response.direction weakened", "expectations.aileron-follows.within weakened",
    "expectations.aileron-follows.maxGap weakened", "expectations.gear-locks removed", "expectations.gear-holds added", "signals.bank.unit changed", "scenarios.gear-down changed"])
    assert.ok(kinds.includes(expected), `${expected} in ${kinds.join("; ")}`)
})

test("the interference rule makes a dependent expectation perturbed and keeps a failure seen before it", () => {
  const plan = planOf(small({ horizon: 2000, expectations: [{ id: "turns", kind: "responds", signal: "x", after: "go", direction: "increase", within: 400 },
    { id: "limit", kind: "range", signal: "x", max: 5, from: { plus: 0 }, to: { after: "go", plus: 1500 } }] }))
  const run = collect(plan, (t, inputs) => ({ x: Math.round(t) === 50 ? 9 : (since(inputs, 0, t) ?? 0) / 100 }))
  assert.equal(verdict(run.judgement, "turns").result, "pass")
  const stalled = judgeTrace(plan, { samples: run.samples }, { interference: [{ fromMs: 250, toMs: 280 }] })
  assert.deepEqual([verdict(stalled, "turns").result, verdict(stalled, "turns").reason], ["unknown", "perturbed"], "a stall before the response window counts")
  assert.equal(verdict(stalled, "limit").result, "fail", "the violation at 50 ms had a clean prior interval")
  const before = judgeTrace(plan, { samples: run.samples }, { interference: [{ fromMs: 20, toMs: 40 }] })
  assert.deepEqual([verdict(before, "limit").result, verdict(before, "limit").observed], ["unknown", "under-suspected-interference"])
})

test("a gap that is itself suspected capture interference perturbs the window it breaks, so it gets the numbers-only attempt; a natural stall stays unknown(gap)", () => {
  const plan = planOf(small({ horizon: 1000, expectations: [{ id: "turns", kind: "responds", signal: "x", after: "go", direction: "increase", within: 400 }] }))
  // The page draws no frame from 320 to 520 ms, inside the response window that opens at the 300 ms input.
  const run = collect(plan, (t, inputs) => ({ x: Math.max(0, (since(inputs, 0, t) ?? 0) - 250) / 10 }), { skip: (t) => t > 320 && t < 520 })
  assert.deepEqual([verdict(run.judgement, "turns").result, verdict(run.judgement, "turns").reason], ["unknown", "gap"])
  // A capture taken across that stall makes it suspected interference: the window is perturbed, not merely uncovered.
  const interference = suspectedInterference({ samples: run.samples }, [{ tick: 19, keys: ["input:0"], pageMs: [316, 540] }])
  assert.equal(interference.length, 1)
  const perturbed = verdict(judgeTrace(plan, { samples: run.samples }, { interference }), "turns")
  assert.deepEqual([perturbed.result, perturbed.reason], ["unknown", "perturbed"])
  // The same stall with no capture across it is the page's own: it stays unknown(gap), with no second attempt.
  const natural = suspectedInterference({ samples: run.samples }, [{ tick: 40, keys: ["last"], pageMs: [700, 760] }])
  assert.deepEqual(natural, [])
  assert.equal(verdict(judgeTrace(plan, { samples: run.samples }, { interference: natural }), "turns").reason, "gap")
})

// 5. Selection

// Every tick captured, so selection alone decides.
const everyTick = (judgement) => judgement.trace.ticks.map((tick) => ({ tick, keys: [] }))

test("selection goes round-robin under the frame budget, and omissions carry follow-up calls", () => {
  const plan = planOf(small({ steps: [{ at: 300, press: "a", name: "one" }, { at: 600, press: "b", name: "two" }, { at: 900, press: "c", name: "three" }], horizon: 1000,
    signals: { a: { unit: "", resolution: 0.1 }, b: { unit: "", resolution: 0.1 }, c: { unit: "", resolution: 0.1 } },
    expectations: ["a", "b", "c"].map((name, index) => ({ id: `moves-${name}`, kind: "responds", signal: name, after: ["one", "two", "three"][index], direction: "increase", within: 300 })) }), { frames: 3 })
  const run = collect(plan, (t, inputs) => Object.fromEntries(["a", "b", "c"].map((name, index) => [name, (since(inputs, index, t) ?? 0) / 20])))
  const selection = selectFrames(plan, run.judgement, everyTick(run.judgement))
  assert.deepEqual(selection.frames.map((frame) => frame.events.map((event) => event.key)), [["input:0"], ["input:1"], ["input:2"]], "each expectation gets its first before any gets a second")
  const onsets = selection.omitted.filter((item) => item.role === "onset")
  assert.deepEqual(onsets.map((item) => [item.id, item.reason, item.next]), ["a", "b", "c"].map((name) => [`moves-${name}`, "frame-budget", { scenario: "run", expectations: [`moves-${name}`] }]))
  assert.ok(selection.omitted.some((item) => item.key === "reference" && item.reason === "frame-budget"))
})

test("selection puts failures first, keeps ticks 59 and 60 apart across an input, and is deterministic", () => {
  const plan = planOf(small({ steps: [{ at: 1000, press: "a", name: "go" }], horizon: 1500, stepMs: 16.667,
    expectations: [{ id: "turns", kind: "responds", signal: "x", after: "go", direction: "increase", within: 400 }, { id: "limit", kind: "range", signal: "x", max: 15 }] }), { frames: 6 })
  const run = collect(plan, (t, inputs) => ({ x: (since(inputs, 0, t) ?? 0) / 20 }))
  const shots = everyTick(run.judgement)
  const selection = selectFrames(plan, run.judgement, shots)
  assert.equal(verdict(run.judgement, "limit").result, "fail")
  assert.equal(selection.frames.find((frame) => frame.why === "fail").tick, verdict(run.judgement, "limit").tick, "the late failure takes a frame before any critical tick")
  const ticks = selection.frames.map((frame) => frame.tick)
  assert.ok(ticks.includes(59) && ticks.includes(60), `the reference (59) and the input (60) are separate frames: ${ticks}`)
  assert.equal(selection.frames.find((frame) => frame.tick === 59).why, "reference")
  assert.deepEqual(selectFrames(plan, run.judgement, [...shots].reverse()), selection)
  assert.deepEqual(selectFrames(plan, run.judgement, shots), selection)
  assert.equal(selectFrames(plan, { ok: false }, shots).problem, "not a judgement from judgeTrace")
})

test("activity fill zooms: dense in a fast swing, sparse in a slow response, empty in steady state", () => {
  // A boolean that holds throughout gives no events, so activity alone places the frames.
  const plan = planOf(small({ steps: [{ at: 100, press: "a", name: "go" }], horizon: 3900, signals: { x: { unit: "deg", resolution: 1 }, ok: { type: "boolean" } },
    expectations: [{ id: "steady", kind: "holds", signal: "ok", value: true }] }), { frames: 8 })
  assert.deepEqual(plan.activity.signals, [0])
  // As much change in the 100 ms swing as in the 2.4 s response after it.
  const shape = (t) => t < 500 ? 0 : t < 600 ? t - 500 : t < 3000 ? 100 + (t - 600) / 24 : 200
  const run = collect(plan, (t) => ({ x: shape(t), ok: true }))
  const activity = selectFrames(plan, run.judgement, everyTick(run.judgement)).frames.filter((frame) => frame.why === "activity")
  const within = (from, to) => activity.filter((frame) => frame.atMs >= from && frame.atMs < to).length
  assert.equal(activity.length, 6, "reference, input, then activity")
  assert.ok(within(500, 610) >= 3, `fast swing: ${activity.map((frame) => Math.round(frame.atMs))}`)
  assert.ok(within(610, 3000) >= 1)
  assert.ok(within(500, 610) / 110 > 10 * within(610, 3000) / 2390, "far denser per millisecond in the swing")
  assert.equal(within(3020, 4000) + within(0, 480), 0, "nothing in steady state")
  const still = collect(plan, () => ({ x: 3, ok: true }))
  assert.deepEqual(selectFrames(plan, still.judgement, everyTick(still.judgement)).frames.filter((frame) => frame.why === "activity"), [])
})

// 6. Capture budget

test("with n = 6 a busy run spends at most 16 attempts, pixel checks included, reserved witnesses first", () => {
  const plan = planOf(example(), { scenario: "roll-in-flight", frames: 6 })
  assert.equal(plan.budget.limit, 16)
  const budget = captureBudget(plan)
  const run = rollInFlight(plan)
  const judged = judgeTrace(plan, { samples: run.samples }, { budget })
  ;["check:reference", "check:input:0", "check:input:1", "check:last", "check:extra-1", "check:extra-2", "check:extra-3"].forEach((key, index) => budget.check(key, index))
  const summary = budget.summary()
  assert.ok(summary.attempts.used <= 16, `used ${summary.attempts.used}`)
  assert.equal(summary.attempts.used, 16)
  for (const key of ["reference", "roll-response:onset", "roll-recovers:band-entry", "input:1", "echo:0"])
    assert.ok(judged.captures.some((capture) => capture.keys.includes(key)), `${key} was funded`)
  assert.equal(judged.captures.length, 12, "5 reserved captures and the 7 provisional ones; the 4 reserved pixel checks make 16")
  assert.ok(summary.skippedChecks.length > 0 && summary.skippedChecks.every((entry) => entry.reason === "capture-budget"), "unfunded checks are listed as skipped")
})

test("the ledger funds reserved witnesses before provisional captures and pays one attempt per screenshot", () => {
  const plan = planOf(small({ expectations: [{ id: "turns", kind: "responds", signal: "x", after: "go", direction: "increase", within: 400 }] }), { frames: 2 })
  assert.deepEqual([plan.budget.limit, plan.budget.reserved.length, plan.budget.provisional], [8, 6, 2])
  const budget = captureBudget(plan)
  assert.equal(budget.fund([{ key: "activity:1", tick: 1 }]), true)
  assert.equal(budget.fund([{ key: "activity:2", tick: 2 }]), true)
  assert.equal(budget.fund([{ key: "activity:3", tick: 3 }]), false, "the remaining funds are reserved")
  assert.equal(budget.fund([{ key: "input:0", tick: 18, reserve: "input:0" }, { key: "activity:3", tick: 18 }]), true, "one screenshot serves both")
  assert.equal(budget.fund([{ key: "turns:onset", tick: 20, reserve: "turns:witness" }]), true)
  assert.equal(budget.fund([]), false)
  assert.equal(budget.summary().attempts.used, 4)
  budget.release(["reference", "check:reference"])
  assert.equal(budget.remaining(), 2, "released reserves become provisional funds")
  const bytes = captureBudget(plan, { bytes: 10 })
  bytes.charge(10)
  assert.equal(bytes.fund([{ key: "input:0", reserve: "input:0", tick: 18 }]), false)
  assert.equal(bytes.summary().refused[0].reason, "bytes")
})

test("a growing extremum from 1 to 4096 stops at the funds, and the peak's visual witness is reported absent", () => {
  const plan = planOf(small({ steps: [{ at: 0, press: "a", name: "go" }], horizon: 4000, signals: { x: { unit: "", resolution: 1 } },
    expectations: [{ id: "limit", kind: "range", signal: "x", max: 0, tolerance: 0 }] }), { frames: 6 })
  const budget = captureBudget(plan)
  const run = collect(plan, (t) => ({ x: 2 ** Math.min(12, t / 300) }))
  const judged = judgeTrace(plan, { samples: run.samples }, { budget })
  const worst = judged.events.filter((event) => event.role === "worst")
  assert.ok(worst.length >= 1 && worst.length < 33, `${worst.length} provisional levels, far from the 33 an unbounded trigger takes`)
  assert.ok(worst.every((event, index) => !index || event.deviation >= 1.25 * worst[index - 1].deviation))
  assert.ok(budget.summary().attempts.used <= plan.budget.limit)
  const selection = selectFrames(plan, judged, judged.captures, { refused: budget.summary().refused })
  const absent = selection.omitted.find((item) => item.role === "worst")
  assert.deepEqual([absent.reason, absent.note, absent.tick], ["capture-budget", "visual witness absent", verdict(judged, "limit").detail.peak.tick])
  const shown = selection.frames.flatMap((frame) => frame.events).filter((event) => event.role === "worst")
  assert.ok(shown.length && shown.every((event) => event.ofPeak > 0 && event.ofPeak < 1), "each provisional frame states its share of the peak")
  const unlimited = judgeTrace(plan, { samples: run.samples })
  assert.ok(unlimited.events.filter((event) => event.role === "worst").length >= 30, "without a budget the levels follow log1.25 of the range")
})

test("a later band entry is never an exact witness, and a zero deviation never funds a capture", () => {
  const plan = planOf(small({ signals: { rate: { unit: "", resolution: 1 } }, steps: [{ at: 0, press: "x", name: "out" }], horizon: 2000,
    expectations: [{ id: "recovers", kind: "settles", signal: "rate", after: "out", target: 0, band: 2, within: 1500, hold: 300 }] }))
  const run = collect(plan, (t) => ({ rate: Math.floor(t / 200) % 2 ? 1 : 5 }))
  const entries = run.judgement.events.filter((event) => event.role === "band-entry")
  assert.ok(entries.length >= 3)
  assert.deepEqual(entries.map((event) => event.eligible), [true, ...Array(entries.length - 1).fill(false)], "the same displacement, yet only the first is eligible")
  const flat = planOf(small({ expectations: [{ id: "limit", kind: "range", signal: "x", max: 10 }, { id: "turns", kind: "responds", signal: "x", after: "go", direction: "increase", within: 400 }] }))
  const still = collect(flat, () => ({ x: 10.1 }))
  assert.deepEqual(still.judgement.events.filter((event) => !["input", "reference", "last"].includes(event.role)).map((event) => event.key), ["turns:deadline"],
    "at the bound plus tolerance, and with no departure, nothing grows")
})

// 7. One source

test("motionMonitors evaluated from its source text in a fresh VM context matches the imported module", () => {
  const context = vm.createContext({})
  assert.equal(vm.runInContext("typeof require + typeof process + typeof Buffer + typeof fetch", context), "undefinedundefinedundefinedundefined")
  const fresh = vm.runInContext(`(${motionMonitors.toString()})`, context)
  const fixtures = [
    [planOf(example(), { scenario: "roll-in-flight" }), (plan) => rollInFlight(plan).samples],
    [planOf(example(), { scenario: "gear-down" }), (plan) => collect(plan, (t) => ({ "gear.locked": t > 2900 && t < 3900, bank: t % 7, "input.roll": null })).samples],
    [planOf(example(), { scenario: "aileron-sweep" }), (plan) => collect(plan, (t, inputs) => ({ "aileron.left": inputs.has(1) ? -19 : inputs.has(0) ? 25 : 0 })).samples],
    [planOf(small({ horizon: 1200 })), (plan) => collect(plan, (t, inputs) => ({ x: (since(inputs, 0, t) ?? 0) / 30 })).samples],
  ]
  for (const [plan, make] of fixtures) {
    // The page receives the plan as JSON, as the collector hands it over.
    const page = fresh(JSON.parse(JSON.stringify(plan)))
    const node = motionMonitors(plan)
    const samples = make(plan)
    const pushes = samples.map((sample) => [JSON.stringify(page.push(sample)), JSON.stringify(node.push(sample))])
    pushes.forEach(([inPage, inNode]) => assert.equal(inPage, inNode))
    assert.equal(JSON.stringify(page.finish()), JSON.stringify(node.finish()))
    assert.equal(JSON.stringify(page.type({ bank: "x", "gear.locked": null })), JSON.stringify(node.type({ bank: "x", "gear.locked": null })))
  }
})

test("a page batch never passes a requested tick: every eligible event is requested at its own tick, as Node judges it", () => {
  const plan = planOf(example(), { scenario: "roll-in-flight" })
  const page = vm.runInContext(`(${motionMonitors.toString()})`, vm.createContext({}))(JSON.parse(JSON.stringify(plan)))
  const run = rollInFlight(plan, page)
  // An owned page batch steps until a push returns a request, then stops for the capture.
  const stops = run.pushes.filter((push) => push.requests.length)
  stops.forEach((push) => assert.ok(push.requests.every((item) => item.tick === push.tick)))
  const eligible = judgeTrace(plan, { samples: run.samples }).events.filter((event) => event.eligible)
  assert.ok(eligible.length >= 5)
  eligible.forEach((event) => assert.ok(stops.some((push) => push.tick === event.tick && push.requests.some((item) => item.key === event.key)), `${event.key} at ${event.tick}`))
})

// 8. Record and sidecar

function bigFixture() {
  const signals = Object.fromEntries(Array.from({ length: 32 }, (_, index) => [`s${index}`, { unit: "deg", resolution: 0.001 }]))
  const steps = [{ at: 1000, press: "a", name: "go" }, { at: 30000, press: "b", name: "back" }]
  const expectations = Array.from({ length: 16 }, (_, index) => [
    { id: `r${index}`, kind: "range", signal: `s${index}`, min: -200, max: 200 },
    { id: `a${index}`, kind: "reaches", signal: `s${index}`, after: "go", value: 0.5, within: 2000 },
    { id: `p${index}`, kind: "responds", signal: `s${index}`, after: "go", direction: "increase", within: 2000 },
    { id: `q${index}`, kind: "settles", signal: `s${index}`, after: "back", target: 0, band: 400, within: 5000, hold: 1000 },
  ][index % 4])
  const plan = planOf(small({ signals, steps, horizon: 38000, expectations }), { frames: 8 })
  const samples = Array.from({ length: 4096 }, (_, tick) => {
    const t = tick * 16.667
    return { tick, t, cells: Array.from({ length: 32 }, (_, index) => tick === 2000 && index === 5 ? 9999.123
      : (t > 1000 ? Math.sin(tick * 0.0137 * (index + 1)) * 100 * Math.SQRT2 + (t - 1000) / 1e4 : Math.PI / (index + 1))),
    ...(tick === 60 ? { steps: [{ index: 0, applied: true }] } : tick === 1800 ? { steps: [{ index: 1, applied: true }] } : {}) }
  })
  return { plan, samples }
}

function recordInput(plan, samples, extra = {}) {
  const budget = captureBudget(plan)
  const judged = judgeTrace(plan, { samples }, { budget })
  const shots = judged.captures.map((capture, index) => ({ ...capture, file: `view-1-abcdef01-${index}.png`, capturedMs: [index, index + 1], check: { matched: true } }))
  return { id: "view-1-abcdef01", plan, spec: { file: "test/motion.json", sha256: HASH }, mode: "owned", budget: budget.summary(), renderer: "ANGLE (test)",
    attempts: [{ n: 1, captures: true, reset: "page-load", candidate: "tree-1", trace: { samples }, shots }], cost: { wallMs: 1234.4 }, ...extra }
}

test("4096 × 32 samples keep the record within 256 KB and the sidecar within 2 MB; the envelope keeps a one-tick spike", () => {
  const { plan, samples } = bigFixture()
  const built = buildMotionRecord(recordInput(plan, samples))
  assert.equal(built.ok, true, built.reason)
  const bytes = Buffer.byteLength(JSON.stringify(built.trace))
  assert.ok(bytes <= 256 * 1024, `record ${bytes} bytes`)
  assert.ok(built.sidecar.bytes <= 2 * 1024 * 1024, `sidecar ${built.sidecar.bytes} bytes`)
  assert.equal(built.trace.raw.samples, 4096)
  assert.equal(built.trace.raw.sha256, built.sidecar.sha256)
  assert.equal(built.sidecar.file, "view-1-abcdef01.trace.json")
  assert.ok(built.trace.signals.s5.envelope.length <= MOTION_LIMITS.buckets)
  assert.ok(built.trace.signals.s5.envelope.some((bucket) => bucket[2] === 9999.123), "the spike's bucket keeps its maximum")
  assert.equal(built.trace.claims.clock, "app-owned")
  assert.deepEqual(built.trace.claims.assumptions, ["step-only-time-source", "render-draws-stepped-state"])
  assert.equal(built.trace.claims.observation.boundary, "observation-tick")
  assert.ok(built.trace.frames.length >= 1 && built.trace.frames.length <= 8 && built.trace.frames.every((frame) => frame.binding === "exact" && frame.attempt === 1))
})

test("re-running motionMonitors on the sidecar reproduces every verdict; a hash mismatch or a malformed trace is unknown", () => {
  const plan = planOf(example(), { scenario: "roll-in-flight" })
  const run = rollInFlight(plan)
  const samples = run.samples.map((sample, index) => index === 100 ? { ...sample, cells: sample.cells.map((cell, k) => k === 2 ? "null" : cell) } : sample)
  const built = buildMotionRecord(recordInput(plan, samples, { stability: { pause: { checked: 2, failed: 0, ticks: [0, 294] }, failures: [{ kind: "numeric", tick: 120, signals: ["bank"] }] } }))
  assert.equal(built.ok, true, built.reason)
  assert.ok(built.trace.verdicts.length === 2 && built.trace.verdicts.every((item) => item.attempt === 1))
  const read = readMotionRecord(built.trace, built.sidecar.text)
  assert.deepEqual({ ...read, tickTimes: undefined }, { ok: true, overall: built.trace.overall, verdicts: built.trace.verdicts, rejudged: true, tickTimes: undefined })
  assert.ok(built.trace.frames.every((frame) => Math.abs(read.tickTimes.get(frame.tick) - frame.atMs) < 1e-3), "the raw trace's tick times place the frames")
  assert.ok(built.trace.frames.filter((frame) => frame.tick >= 120).every((frame) => frame.binding === "bracketed" && /stability failure \(numeric\) at tick 120/.test(frame.bindingReason)))
  assert.ok(built.trace.frames.some((frame) => frame.tick < 120 && frame.binding === "exact"))
  assert.deepEqual(built.trace.signals.rollRate.unknown, [[samples[100].t, samples[100].t, "null"].map((value) => typeof value === "number" ? Number(value.toFixed(3)) : value)])
  const tampered = built.sidecar.text.replace(/"n":1/, "\"n\":2")
  assert.deepEqual(readMotionRecord(built.trace, tampered), { ok: false, reason: "the raw trace's sha256 does not match the record",
    line: "motion: unknown (malformed: the raw trace's sha256 does not match the record)" })
  const forged = JSON.parse(built.sidecar.text)
  forged.plan.expectations[0].within = 1
  const forgedText = JSON.stringify(forged)
  const rehashed = { ...built.trace, raw: { ...built.trace.raw, sha256: createHashOf(forgedText) } }
  assert.equal(readMotionRecord(rehashed, forgedText).line, "motion: unknown (tampered or inconsistent: verdicts[0].result)")
  for (const [trace, reason] of [[null, /not an object/], [{ ...built.trace, version: 2 }, /version 2 is not 1/], [{ ...built.trace, overall: "pass", verdicts: [] }, /does not follow/],
    [{ ...built.trace, verdicts: [{ ...built.trace.verdicts[0], result: "maybe" }] }, /a verdict is malformed/], [{ ...built.trace, raw: { file: "x" } }, /sha256/],
    [{ ...built.trace, claims: { clock: "deterministic" } }, /no clock/], [{ ...built.trace, frames: [{ tick: 1, binding: "certain" }] }, /frames are malformed/]]) {
    const read = readMotionRecord(trace)
    assert.equal(read.ok, false)
    assert.match(read.reason, reason)
    assert.equal(read.line, `motion: unknown (malformed: ${read.reason})`)
  }
  assert.equal(readMotionRecord(built.trace, 42).reason, "the raw trace is not text")
})

test("the reader recomputes precision, coverage and claims from the raw trace: altered or null fields never pass (partner 4932)", () => {
  const plan = planOf(small({ expectations: [{ id: "limit", kind: "range", signal: "x", min: -10, max: 10, maxGap: 100 }] }))
  const built = buildMotionRecord(recordInput(plan, collect(plan, () => ({ x: 0 })).samples))
  assert.equal(built.ok, true, built.reason)
  assert.equal(built.trace.verdicts[0].result, "pass")
  assert.equal(readMotionRecord(built.trace, built.sidecar.text).rejudged, true)
  const altered = (change) => {
    const trace = structuredClone(built.trace)
    change(trace)
    return trace
  }
  const tightened = altered((trace) => { trace.verdicts[0].precision = { requiredMaxGapMs: 0.1, achievedMaxGapMs: 0.01 } })
  assert.equal(readMotionRecord(tightened).ok, true, "well typed and self-consistent, so only the raw trace can refute it")
  assert.deepEqual(readMotionRecord(tightened, built.sidecar.text), { ok: false, reason: "tampered or inconsistent: verdicts[0].precision.requiredMaxGapMs differs from re-judging the raw trace",
    line: "motion: unknown (tampered or inconsistent: verdicts[0].precision.requiredMaxGapMs)" })
  for (const [change, path] of [[(trace) => { trace.verdicts[0].precision.achievedMaxGapMs = 1 }, "verdicts[0].precision.achievedMaxGapMs"],
    [(trace) => { trace.verdicts[0].window.toMs = 5 }, "verdicts[0].window.toMs"], [(trace) => { trace.claims.renderer = "SwiftShader" }, "claims.renderer"],
    [(trace) => { trace.claims.observation.gapMs.max = 1 }, "claims.observation.gapMs.max"], [(trace) => { trace.claims.stability.pause.checked = 9 }, "claims.stability.pause.checked"],
    [(trace) => { trace.frames[0].binding = "bracketed" }, "frames[0].binding"], [(trace) => { trace.level = "zoom" }, "level"], [(trace) => { trace.extra = 1 }, "extra"]]) {
    const read = readMotionRecord(altered(change), built.sidecar.text)
    assert.equal(read.ok, false, path)
    assert.equal(read.line, `motion: unknown (tampered or inconsistent: ${path})`)
  }
  for (const [change, reason] of [[(trace) => { trace.verdicts[0].precision = null }, /a verdict is malformed \(limit\)/],
    [(trace) => { delete trace.verdicts[0].precision }, /a verdict is malformed/], [(trace) => { trace.verdicts[0].precision.achievedMaxGapMs = null }, /a verdict is malformed/],
    [(trace) => { trace.verdicts[0].precision.achievedMaxGapMs = 500 }, /a verdict is malformed/], [(trace) => { trace.verdicts[0].precision.requiredMaxGapMs = 0 }, /a verdict is malformed/],
    [(trace) => { trace.verdicts[0].window = null }, /a verdict is malformed/], [(trace) => { trace.claims.observation = null }, /the claims are malformed/],
    [(trace) => { trace.claims.replay = { status: "deterministic" } }, /the claims are malformed/], [(trace) => { trace.frames[0].atMs = null }, /the frames are malformed/]]) {
    for (const sidecar of [undefined, built.sidecar.text]) {
      const read = readMotionRecord(altered(change), sidecar)
      assert.equal(read.ok, false)
      assert.match(read.reason, reason)
      assert.equal(read.line, `motion: unknown (malformed: ${read.reason})`)
    }
  }
})

test("a malformed record input is refused with a reason, never a crash", () => {
  const plan = planOf(example(), { scenario: "gear-down" })
  const good = recordInput(plan, collect(plan, () => ({})).samples)
  for (const [change, reason] of [[(input) => { input.plan = { version: 1 } }, /malformed plan/], [(input) => { input.mode = "virtual" }, /not owned or real/],
    [(input) => { input.spec.sha256 = "x" }, /sha256/], [(input) => { input.attempts = [] }, /one or two attempts/], [(input) => { input.attempts[0].trace = null }, /attempt is malformed/],
    [(input) => { input.attempts[0].shots = [{ tick: "1" }] }, /a shot is malformed/], [(input) => { input.budget = {} }, /capture budget's summary/],
    [(input) => { input.stability = { pause: { checked: -1 } } }, /stability checks are malformed/], [(input) => { input.replay = { status: "deterministic" } }, /replay status/],
    [(input) => { input.attempts.push({ n: 2, captures: true, reset: "page-load", trace: { samples: [] }, shots: [] }) }, /numbers only/], [(input) => { input.id = "../x" }, /shot id/]]) {
    const input = structuredClone(good)
    change(input)
    const built = buildMotionRecord(input)
    assert.equal(built.ok, false)
    assert.match(built.reason, reason)
  }
  assert.equal(buildMotionRecord(null).ok, false)
})

test("a numbers-only second attempt judges only the perturbed expectations; frames stay with attempt 1", () => {
  const plan = planOf(example(), { scenario: "roll-in-flight" })
  const run = rollInFlight(plan)
  const input = recordInput(plan, run.samples)
  input.attempts[0].interference = [{ fromMs: 500, toMs: 600 }]
  input.attempts.push({ n: 2, captures: false, reset: "page-load", trace: { samples: run.samples }, shots: [] })
  const built = buildMotionRecord(input)
  assert.equal(built.ok, true, built.reason)
  assert.deepEqual(built.trace.verdicts.map((item) => [item.id, item.attempt, item.result, item.reason ?? null]),
    [["roll-response", 1, "unknown", "perturbed"], ["roll-recovers", 1, "unknown", "perturbed"], ["roll-response", 2, "pass", null], ["roll-recovers", 2, "pass", null]])
  assert.equal(built.trace.overall, "pass")
  assert.ok(built.trace.frames.every((frame) => frame.attempt === 1))
  assert.equal(readMotionRecord(built.trace, built.sidecar.text).rejudged, true)
})

// 9. Kernel performance

test("the kernel judges 4096 × 32 samples with 16 monitors in under 100 ms", () => {
  const { plan, samples } = bigFixture()
  assert.equal(plan.expectations.length, 16)
  // The budget is the kernel's own work: the first run compiles it, and the scheduler only adds to a
  // run's time, so the fastest of five later runs is what the kernel costs here.
  assert.equal(judgeTrace(plan, { samples }).samples, 4096)
  const times = Array.from({ length: 5 }, () => {
    const started = performance.now()
    const judged = judgeTrace(plan, { samples })
    const elapsed = performance.now() - started
    assert.equal(judged.samples, 4096)
    return elapsed
  })
  const fastest = Math.min(...times)
  console.log(`# kernel: 4096 × 32 samples, 16 monitors: ${times.map((time) => time.toFixed(1)).join(", ")} ms`)
  assert.ok(fastest < 100, `fastest ${fastest.toFixed(1)} ms of ${times.map((time) => time.toFixed(1)).join(", ")}`)
})

// 16. No model calls

test("the kernel makes no model or network call: it imports only hashing, and its monitors run with no host at all", async () => {
  const source = await readFile(new URL("../src/motion.js", import.meta.url), "utf8")
  assert.deepEqual([...source.matchAll(/^import .* from "([^"]+)"/gm)].map((match) => match[1]), ["node:crypto"])
  assert.doesNotMatch(source, /\bfetch\(|XMLHttpRequest|WebSocket|\bimport\(|node:(?:http|https|net|child_process|dgram)/)
  const plan = planOf(example(), { scenario: "roll-in-flight" })
  const judged = judgeTrace(plan, { samples: rollInFlight(plan).samples })
  assert.equal(judged.captures, undefined, "a numbers-only judgement funds and requests no capture")
})

// The roll-in-flight subject: the aileron follows the roll input, the bank rate responds and recovers after roll-out.
function rollInFlight(plan, monitors) {
  const model = { roll: 0, aileron: 0, rate: 0, bank: 0, at: -1 }
  return collect(plan, (t, inputs) => {
    if (model.at !== t) {
      model.at = t
      model.roll = inputs.has(1) ? 0 : inputs.has(0) ? 1 : 0
      const dt = plan.scenario.stepMs / 1000
      model.aileron += (20 * model.roll - model.aileron) * Math.min(1, dt * 15)
      model.rate += ((-model.roll * 60 - model.rate) * 4 - model.rate * 0.5) * dt
      model.bank += model.rate * dt
    }
    return { "aileron.left": model.aileron, bank: ((model.bank + 180) % 360 + 360) % 360 - 180, rollRate: model.rate, "input.roll": model.roll, "gear.locked": false }
  }, monitors ? { monitors } : {})
}

function createHashOf(text) {
  return createHash("sha256").update(text).digest("hex")
}

test("rate bounds detect a mid-flight impulse despite matching endpoints and preserve both samples", () => {
  const plan = planOf(small({ stepMs: 20, signals: { vy: { unit: "m/s", resolution: 0.001 } }, expectations: [
    { id: "gravity", kind: "rate", signal: "vy", min: -9.9, max: -9.7, from: { after: "go" }, to: { after: "go", plus: 200 } },
  ] }))
  const drop = (t) => t < 300 || t > 500 ? 0 : -9.81 * (t - 300) / 1000
  assert.equal(verdict(collect(plan, (t) => ({ vy: drop(t) })).judgement, "gravity").result, "pass")
  const run = collect(plan, (t) => ({ vy: drop(t) + (t === 400 ? 1 : 0) }))
  const result = verdict(run.judgement, "gravity")
  assert.equal(result.result, "fail")
  assert.deepEqual([result.witness.pair.from.atMs, result.witness.pair.to.atMs], [380, 400])
  assert.ok(Math.abs(result.value - 40.19) < 1e-8)
  assert.ok(run.pushes.find((push) => push.tick === 20).requests.some((item) => item.key === "gravity:first-violation"))
  const built = buildMotionRecord(recordInput(plan, run.samples))
  assert.equal(built.ok, true, built.reason)
  assert.equal(readMotionRecord(built.trace, built.sidecar.text).ok, true)
})

test("signed rate checks handle angle wrap and never bridge gaps, unknowns or ambiguous half-turns", () => {
  const rotation = { id: "hinge", kind: "rate", signal: "x", min: 49, max: 51, maxGap: 25 }
  const spec = (override) => small({ stepMs: 20, signals: { x: { unit: "deg", resolution: 0.1, wrap: 360 } }, expectations: [{ ...rotation, ...override }] })
  const run = (fn, options, override) => verdict(collect(planOf(spec(override)), (t) => ({ x: fn(t) }), options).judgement, "hinge")
  const angle = (t) => (355 + t / 20) % 360
  assert.equal(run(angle).result, "pass")
  assert.equal(run((t) => -angle(t)).result, "fail")
  assert.equal(run((t) => angle(t) + (t < 200 ? 0 : 20), { skip: (t) => t === 180 }).result, "unknown")
  assert.equal(run((t) => t === 180 ? null : angle(t) + (t < 200 ? 0 : 20)).reason, "null")
  assert.equal(run((t) => t === 0 ? 0 : 179 + t / 20).reason, "ambiguous-wrap")
  assert.equal(run(angle, {}, { to: { plus: 10 } }).result, "unknown")
  for (const invalid of [{ tolerance: -1 }, { max: 48 }, { min: null }, { after: "go" }])
    assert.equal(validateMotionSpec(spec(invalid)).ok, false)
})

test("sequence demands both observed states in strict order within the requested phase", () => {
  const spec = small({ stepMs: 20, signals: { button: { type: "boolean" }, unlocked: { type: "boolean" }, floor: { unit: "", resolution: 1 } },
    expectations: [{ id: "access", kind: "sequence", first: "button", signal: "unlocked", from: { after: "go" }, to: { after: "go", plus: 200 } }] })
  const plan = planOf(spec)
  const run = (button, unlocked, missing, options) => collect(plan, (t) => ({ button: t === missing ? null : t === button, unlocked: t >= unlocked, floor: 0 }), options)
  const result = (...args) => verdict(run(...args).judgement, "access")
  assert.equal(result(300, 400).result, "pass")
  assert.equal(result(200, 400).reason, "out-of-order", "an event before the phase does not count")
  assert.equal(result(400, 400).reason, "same-tick")
  assert.equal(result(300, 520).reason, "effect-absent")
  assert.equal(result(400, 380, 360).result, "unknown")
  assert.equal(result(300, 400, undefined, { skip: (t) => t === 340 || t === 360 }).result, "unknown")
  assert.deepEqual(result(400, 380).detail, { first: "button", firstMs: 400, signal: "unlocked", signalMs: 380 })
  const built = buildMotionRecord(recordInput(plan, run(400, 380).samples))
  assert.equal(built.ok, true, built.reason)
  assert.equal(readMotionRecord(built.trace, built.sidecar.text).ok, true)
  for (const first of ["unlocked", "floor", "unknown", undefined]) {
    const bad = { ...spec, expectations: [{ ...spec.expectations[0], first }] }
    assert.equal(validateMotionSpec(bad).ok, false)
  }
})
