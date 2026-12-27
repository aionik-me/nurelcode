import { test } from "node:test"
import assert from "node:assert/strict"
import { testBrowser } from "./fixtures/browser.js"
import { judgeTrace, planMotion, validateMotionSpec } from "../src/motion.js"
import { realPage, realSpec, recordRun, servePage, springPage, springSpec } from "./fixtures/motion-pages.js"

// The real-time collector (design/motion-evidence.md §6.4; §15 groups 10 and 13) in the headless
// browser the app-view tests use: binding-triggered captures with their brackets and latency, misses
// recorded, and the capture-interference rule with its one numbers-only attempt.
const browser = await testBrowser()
const noBrowser = !browser && "no Chrome or Chromium on this machine"

test("(B) a DOM spring panel in real time: its overshoot passes, then fails under a tightened bound, and its frames are bracketed", { skip: noBrowser, timeout: 30000 }, async (t) => {
  const run = await recordRun({ url: await servePage(t, springPage), spec: springSpec(80), browser })
  t.diagnostic(`collected in ${run.ran.wallMs} ms; ${run.ran.attempts.length} attempt(s), ${run.built.trace.budget.attempts.used} captures, ${run.ran.missed.length} missed; gaps ${JSON.stringify(run.built.trace.claims.observation.gapMs)}`)
  assert.equal(run.ran.mode, "real")
  assert.ok(run.built.ok, run.built.reason)
  // The record's verdict is the latest attempt's: the overshoot passes.
  const verdicts = run.built.trace.verdicts
  assert.equal(verdicts.at(-1).result, "pass", JSON.stringify(verdicts))
  assert.equal(run.built.trace.overall, "pass")
  assert.ok(verdicts.at(-1).detail.overshoot > 20 && verdicts.at(-1).detail.overshoot < 80, `overshoot ${verdicts.at(-1).detail.overshoot}`)
  // The interference rule (§6.4): a busy machine can stall a frame across a capture before the window
  // ends, which leaves attempt 1 unknown(perturbed); only then does a numbers-only attempt 2 judge it.
  const perturbed = verdicts[0].reason === "perturbed"
  assert.deepEqual([verdicts[0].result, verdicts[0].reason], perturbed ? ["unknown", "perturbed"] : ["pass", undefined])
  assert.deepEqual(run.ran.retry, perturbed ? { attempted: true, ids: ["panel-settles"] } : undefined)
  assert.deepEqual(run.built.trace.attempts.map((attempt) => [attempt.n, attempt.captures]), perturbed ? [[1, true], [2, false]] : [[1, true]])
  assert.deepEqual([run.built.trace.claims.clock, run.built.trace.claims.observation.boundary, run.built.trace.claims.assumptions], ["real", "page-frame", []])
  // Every frame is bracketed with its bracketing ticks and latency; none claims an exact tick.
  assert.ok(run.built.trace.frames.length > 0 && run.built.trace.frames.every((frame) => frame.binding === "bracketed" && frame.bracket.length === 2 && Number.isFinite(frame.latencyMs)))
  // Pixel checks need a frozen clock: in real time every planned one is listed unchecked.
  assert.ok(run.built.trace.budget.skippedChecks.length > 0 && run.built.trace.budget.skippedChecks.every((check) => check.reason === "real-time"))
  // The same recorded trace under the tightened spec fails: same kernel, a tighter bound.
  const tight = planMotion(validateMotionSpec(springSpec(20)).spec, { frames: 6 }).plan
  const judged = judgeTrace(tight, run.trace)
  assert.equal(judged.verdicts[0].result, "fail")
  assert.equal(judged.verdicts[0].witness.role, "overshoot")
})

test("real time: a response shorter than the capture latency is missed and recorded; a delayed response is captured with its bracket and latency", { skip: noBrowser, timeout: 30000 }, async (t) => {
  const run = await recordRun({ url: `${await servePage(t, realPage)}?work`, spec: realSpec, call: { scenario: "pulse" }, browser })
  assert.ok(run.built.ok, run.built.reason)
  const missed = run.ran.missed.find((item) => item.keys.includes("pulse-onset:onset"))
  assert.ok(missed, JSON.stringify(run.ran.missed))
  assert.equal(missed.reason, "the frame would show a later state")
  // The strictest tolerance among the requests at that tick applies: pulse-onset's required precision, or less.
  assert.ok(missed.latencyMs > missed.toleranceMs && missed.toleranceMs <= 100, JSON.stringify(missed))
  // The numbers still caught the pulse; only its picture is absent, and the record says so.
  const verdicts = Object.fromEntries(run.built.trace.verdicts.map((verdict) => [verdict.id, verdict]))
  assert.equal(verdicts["pulse-onset"].result, "pass")
  assert.ok(run.built.trace.omitted.some((item) => item.key === "pulse-onset:onset" && item.note === "visual witness absent"), JSON.stringify(run.built.trace.omitted))
  assert.equal(verdicts["level-responds"].result, "pass")
  const onset = run.shots.find((shot) => shot.keys.includes("level-responds:onset"))
  assert.ok(onset, "the delayed response's onset was captured")
  assert.ok(onset.bracket.before >= onset.tick && onset.bracket.after >= onset.bracket.before && onset.bracket.latencyMs >= 0 && onset.bracket.latencyMs <= 150)
  const frame = run.built.trace.frames.find((item) => item.tick === onset.tick)
  assert.deepEqual([frame.binding, frame.bindingReason, frame.bracket], ["bracketed", "real time", [onset.bracket.before, onset.bracket.after]])
})

test("capture interference: a stall before a dependent window perturbs it and runs one numbers-only attempt; a clean earlier violation stays a failure", { skip: noBrowser, timeout: 40000 }, async (t) => {
  const run = await recordRun({ url: `${await servePage(t, realPage)}?stall`, spec: realSpec, call: { scenario: "push" }, browser })
  t.diagnostic(`renderer ${run.ran.renderer}; interference ${JSON.stringify(run.ran.attempts[0].interference)}; ${run.ran.wallMs} ms for both attempts`)
  assert.ok(run.built.ok, run.built.reason)
  // Outcome-driven on whatever renderer this is (the GPU on a Mac): the renderer is recorded, never consulted.
  assert.equal(typeof run.built.trace.claims.renderer, "string")
  assert.ok(run.ran.attempts[0].interference.length >= 1)
  const verdict = (id, attempt) => run.built.trace.verdicts.find((item) => item.id === id && item.attempt === attempt)
  // Its violation came before any interference: still a failure. The later one is kept, not certified.
  assert.deepEqual([verdict("early-bound", 1).result, verdict("early-bound", 1).reason], ["fail", undefined])
  assert.deepEqual([verdict("late-bound", 1).result, verdict("late-bound", 1).reason, verdict("late-bound", 1).observed], ["unknown", "perturbed", "under-suspected-interference"])
  // push-responds's window opens after the stall, which perturbs it (a stall across a capture inside the
  // window perturbs it too; a busy machine's own stall there, across no capture, leaves it unknown(gap)).
  assert.ok(verdict("push-responds", 1).result === "unknown" && ["perturbed", "gap"].includes(verdict("push-responds", 1).reason), JSON.stringify(verdict("push-responds", 1)))
  // Exactly the perturbed requested expectations get attempt 2: numbers only, a fresh page load, its own trace.
  const perturbed = run.built.trace.verdicts.filter((item) => item.attempt === 1 && item.reason === "perturbed").map((item) => item.id)
  assert.deepEqual(run.ran.retry, { attempted: true, ids: perturbed })
  assert.deepEqual(run.built.trace.verdicts.filter((item) => item.attempt === 2).map((item) => item.id), perturbed)
  assert.deepEqual(run.built.trace.attempts.map((attempt) => [attempt.n, attempt.captures, attempt.reset]), [[1, true, "page-load"], [2, false, "page-load"]])
  assert.deepEqual(run.ran.attempts[1].shots, [])
  // Without captures nothing stalls the page: the late violation is a failure on attempt 2's own trace.
  assert.equal(verdict("late-bound", 2).result, "fail")
  if (perturbed.includes("push-responds")) assert.notEqual(verdict("push-responds", 2).result, "fail")
  // No mixing: every frame is attempt 1's, and attempt 1's failure and unknowns are kept beside attempt 2's verdicts.
  assert.ok(run.built.trace.frames.every((frame) => frame.attempt === 1))
  assert.equal(run.built.trace.overall, "fail")
})

test("capture interference without a bounded restart is an actionable unknown; a restart that runs out of budget is unknown(budget) with both attempts", { skip: noBrowser, timeout: 60000 }, async (t) => {
  const url = `${await servePage(t, realPage, { slowMs: 1500 })}?stall`
  // A page whose load takes longer than what is left of the wall-time budget after attempt 1: no fresh load fits.
  const cramped = await recordRun({ url: `${url}&slowload`, spec: realSpec, call: { scenario: "push" }, wallMs: 2500, browser })
  assert.equal(cramped.ran.retry.attempted, false)
  assert.match(cramped.ran.retry.reason, /^\d+ ms of the motion budget is left, less than a page load \(\d+ ms\)$/)
  assert.equal(cramped.ran.retry.advice, "perturbed by capture; run numbers-only (workflow_task_test) or expose the owned clock")
  assert.equal(cramped.built.trace.attempts.length, 1)
  assert.ok(cramped.ran.retry.ids.includes("late-bound"))
  assert.deepEqual(cramped.built.trace.verdicts.filter((verdict) => verdict.reason === "perturbed").map((verdict) => verdict.id), cramped.ran.retry.ids)
  // The shared sample budget leaves attempt 2 too few samples to reach the end of any perturbed window.
  const short = await recordRun({ url, spec: realSpec, call: { scenario: "push" }, limits: { samples: 100 }, browser })
  assert.ok(short.ran.attempts[0].trace.samples.length < 100, `attempt 1 took ${short.ran.attempts[0].trace.samples.length} samples`)
  assert.deepEqual([short.ran.retry.attempted, short.ran.retry.truncated], [true, "budget"])
  assert.ok(short.ran.retry.ids.includes("late-bound"))
  assert.equal(short.built.trace.attempts.length, 2)
  assert.deepEqual(short.built.trace.verdicts.filter((verdict) => verdict.attempt === 2).map((verdict) => [verdict.id, verdict.result, verdict.reason]),
    short.ran.retry.ids.map((id) => [id, "unknown", "budget"]))
})
