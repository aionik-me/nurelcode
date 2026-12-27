// How a motion record's frames are placed in time, in the words every reader shows them
// (design/motion-evidence.md §12): the view tools' summary and describer prompt (src/app-shot.js)
// and the review gallery's captions (src/gallery-page.js). An exact or unbound frame is its tick's
// time; a bracketed (real-time) frame is its request time and the interval it was captured in, and
// it is never placed before an input that interval crosses.

/** The scenario's applied inputs, { label, at } in order, from a record's trace field. */
export function traceInputs(trace) {
  return trace ? trace.scenario.steps.flatMap((step, index) => step.applied && Number.isFinite(step.appliedMs) ? [{ label: step.name ?? `step ${index + 1}`, at: step.appliedMs }] : []) : []
}

/**
 * Where a moment (from = to) or an interval lies against the inputs: across one applied inside it
 * (it may then show the state before or after it), before the first, or at an offset (a range for
 * an interval) after the latest. shown formats a time.
 */
export function againstInputs(steps, from, to, shown) {
  const inside = steps.filter((step) => step.at > from + 1e-6 && step.at <= to + 1e-6)
  if (inside.length) return `across ${inside.map((step) => `${step.label} (at ${shown(step.at)})`).join(" and ")}: it may show the state before or after ${inside.length > 1 ? "them" : "it"}`
  const latest = steps.filter((step) => step.at <= from + 1e-6).at(-1)
  if (!latest) return "before the first input"
  const first = Math.round(from - latest.at)
  const last = Math.round(to - latest.at)
  if (first !== last) return `${first} to ${last} ms after ${latest.label}`
  return first ? `${first} ms after ${latest.label}` : `at ${latest.label}`
}

/**
 * When a record's frame shows: an exact or unbound frame at its tick's time and offset; a bracketed
 * one at its request time, between its bracketing ticks (their times, `times` tick → ms, when known),
 * placed against the inputs (traceInputs) over that whole span, never before one it crosses.
 */
export function frameTime(frame, times, steps) {
  if (!Array.isArray(frame.bracket)) return `${frame.atMs} ms${frame.after ? `, ${frame.after.ms} ms after ${frame.after.step}` : ""}`
  const end = times?.get(frame.bracket[1])
  const span = Number.isFinite(times?.get(frame.bracket[0])) && Number.isFinite(end) ? ` (${Number(times.get(frame.bracket[0]).toFixed(1))}–${Number(end.toFixed(1))} ms)` : ""
  return `asked at ${frame.atMs} ms, shown between ticks ${frame.bracket[0]} and ${frame.bracket[1]}${span}${Number.isFinite(end) ? `, ${againstInputs(steps, frame.atMs, end, (ms) => `${Math.round(ms)} ms`)}` : ""}`
}

/** How a record's frame is bound to its tick: exact, bracketed or unbound, with the reason and latency. */
export function frameBinding(frame) {
  return `binding ${frame.binding}${frame.bindingReason ? ` (${frame.bindingReason}${frame.latencyMs === undefined ? "" : `, latency ${frame.latencyMs} ms`})` : ""}`
}
