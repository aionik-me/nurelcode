// Zero removes only the chosen budget. Stalled work still pauses for direction.
export const RUN_DEFAULTS = { minutes: 120, turns: 24, tokens: 1000000, retries: 4 }
export const OVERNIGHT_DEFAULTS = { minutes: 480, turns: 96, tokens: 4000000, retries: 6 }
export const MAX_RETRIES = 12
const maximum = { minutes: 1440, turns: 200, tokens: 100000000, retries: MAX_RETRIES }

function valid(name, value) {
  return Number.isSafeInteger(value) && value >= (name === "retries" ? 1 : 0) && value <= maximum[name]
}

export function runLimits(input) {
  const defaults = input.overnight === true ? OVERNIGHT_DEFAULTS : RUN_DEFAULTS
  return Object.fromEntries(Object.entries(defaults).map(([name, fallback]) => {
    const raw = input[name] ?? fallback
    const value = typeof raw === "string" && /^(0|[1-9]\d*)$/.test(raw) ? Number(raw) : raw
    if (!valid(name, value)) throw new Error(`Choose ${name} from 1 to ${maximum[name]}${name === "retries" ? "" : " or 0 for unlimited"}`)
    return [name, value]
  }))
}

// JSON has no Infinity. A missing or damaged deadline must never grant an open-ended run.
export function runDeadline(started, minutes) {
  return minutes === 0 ? null : started + minutes * 60000
}

export function runLimitProblem(run, at) {
  if (run.research !== undefined && typeof run.research !== "boolean") return "The research mode setting is invalid."
  if (run.tokenBasis !== undefined && run.tokenBasis !== "uncached") return "The token budget setting is invalid."
  if (!Number.isSafeInteger(run.started) || !Number.isSafeInteger(at) || at < run.started || typeof run.overnight !== "boolean"
    || run.until !== null && !Number.isSafeInteger(run.until)
    || !Object.keys(maximum).every((name) => valid(name, run[name])) || run.until !== runDeadline(run.started, run.minutes))
    return "The run limits or clock are invalid."
  if (run.until !== null && at >= run.until) return "Time budget reached."
}
