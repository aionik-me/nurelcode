import { availableParallelism, totalmem } from "node:os"
import { machineOf, thisMachine } from "./lock.js"

// Commands that load the whole machine: test runners, builds and installs. Each pattern is
// matched against every simple command of a Bash line (see heavyCommand in machine-pool.js).
export const HEAVY_DEFAULTS = ["npm test*", "npm run test*", "npm run build*", "npm ci*", "npm install*",
  "pnpm test*", "pnpm build*", "pnpm run test*", "pnpm run build*", "pnpm install*", "yarn test*", "yarn build*", "yarn install*", "bun test*", "bun install*",
  "node --test*", "npx vitest*", "vitest*", "npx jest*", "jest*", "pytest*", "cargo test*", "cargo build*", "go test*", "go build*",
  "docker build*", "docker compose up --build*", "make*", "npx tsc*", "tsc*"]
export const MACHINE_DEFAULTS = { nice: 10, waitMs: 900000, uploadLimitMB: 1024 }
const MACHINE_KEYS = ["heavySlots", "nice", "waitMs", "heavy", "uploadLimitMB"]

// Use stable capacity, since free RAM fluctuates as commands enter the shared pool.
// Node reports zero or undefined when it has no process memory limit.
function usableGiB(total, constrained) {
  return (constrained > 0 ? Math.min(total, constrained) : total) / 1024 ** 3
}

export function defaultHeavySlots({ cpus = availableParallelism(), total = totalmem(), constrained = process.constrainedMemory?.() } = {}) {
  return Math.max(1, Math.min(256, Math.floor(cpus / 4), Math.floor(usableGiB(total, constrained) / 4)))
}

// The machine-wide limits every NurelCode process on this host applies, from the shared registry.
export function machineSettings(registry) {
  const machine = registry.machine ?? {}
  return { heavySlots: machine.heavySlots ?? defaultHeavySlots(), nice: machine.nice ?? MACHINE_DEFAULTS.nice,
    waitMs: machine.waitMs ?? MACHINE_DEFAULTS.waitMs, heavy: machine.heavy ?? HEAVY_DEFAULTS,
    uploadLimitMB: machine.uploadLimitMB ?? MACHINE_DEFAULTS.uploadLimitMB }
}

export function validateMachine(machine) {
  if (machine === undefined) return
  if (!machine || typeof machine !== "object" || Array.isArray(machine)) throw new Error("machine must be an object")
  for (const key of Object.keys(machine)) if (!MACHINE_KEYS.includes(key)) throw new Error(`Unknown machine setting: ${key}`)
  for (const [key, low, high] of [["heavySlots", 1, 256], ["nice", 0, 19], ["waitMs", 1000, 86400000], ["uploadLimitMB", 1, Math.floor(Number.MAX_SAFE_INTEGER / 1024 ** 2)]])
    if (machine[key] !== undefined && (!Number.isSafeInteger(machine[key]) || machine[key] < low || machine[key] > high))
      throw new Error(`Invalid machine.${key}; use an integer from ${low} to ${high}`)
  if (machine.heavy !== undefined && (!Array.isArray(machine.heavy) || machine.heavy.length > 64 || new Set(machine.heavy).size !== machine.heavy.length
    || !machine.heavy.every((pattern) => typeof pattern === "string" && pattern.length >= 1 && pattern.length <= 200 && pattern.trim() === pattern && !/\p{Cc}/u.test(pattern))))
    throw new Error("Invalid machine.heavy; list at most 64 distinct command patterns of 1-200 characters, such as \"npm test*\"")
}

// "default" clears a number; --heavy default restores the built-in patterns and --heavy none
// alone marks no coder command heavy (review test runs still take a slot).
export function updateMachine(registry, options) {
  const machine = { ...(registry.machine ?? {}) }
  const numbers = [["heavy-slots", "heavySlots"], ["nice", "nice"], ["wait-ms", "waitMs"], ["upload-limit-mb", "uploadLimitMB"]].filter(([option]) => options[option] !== undefined)
  for (const [option, key] of numbers) {
    if (options[option] === "default") delete machine[key]
    else machine[key] = /^\d+$/.test(options[option]) ? Number(options[option]) : NaN
  }
  const heavy = options.heavy
  if (heavy !== undefined) {
    if (!Array.isArray(heavy) || ["default", "none"].some((word) => heavy.includes(word)) && heavy.length !== 1)
      throw new Error("Use --heavy default or --heavy none alone, or list patterns with --heavy PATTERN")
    if (heavy[0] === "default") delete machine.heavy
    else machine.heavy = heavy[0] === "none" ? [] : [...new Set(heavy)]
  }
  if (!numbers.length && heavy === undefined) throw new Error("Use machine set with --heavy-slots, --nice, --wait-ms, --upload-limit-mb or --heavy; see nurelcode machine set -h")
  const candidate = structuredClone(registry)
  if (Object.keys(machine).length) candidate.machine = machine
  else delete candidate.machine
  return candidate
}

// What machine show prints: the settings, then who holds a slot and who waits for one.
export function machineReport(registry, pool, now = Date.now()) {
  const settings = machineSettings(registry)
  const age = (since) => {
    const seconds = Math.max(0, Math.round((now - since) / 1000))
    return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`
  }
  const row = (entry) => `pid ${entry.pid}${thisMachine(entry) ? "" : ` on ${machineOf(entry)}`} · ${age(entry.startedAt ?? entry.requestedAt)} · ${entry.project ?? "?"} · ${entry.command}`
  return [
    `Heavy-command slots: ${settings.heavySlots} · ${pool.running.length} in use · ${pool.waiting.length} waiting`,
    ...registry.machine?.heavySlots === undefined ? [
      `Sizing is automatic · ${availableParallelism()} CPUs · ${usableGiB(totalmem(), process.constrainedMemory?.()).toFixed(1)} GiB usable RAM · 4 CPUs and 4 GiB per slot, minimum 1`,
    ] : [],
    `Priority of coder and council commands, setup and review checks: ${settings.nice ? `nice ${settings.nice}` : "normal (nice off)"}`,
    `A coder waits at most ${Math.round(settings.waitMs / 60000 * 10) / 10} min for a slot, then the command is refused`,
    `Files browser upload limit: ${settings.uploadLimitMB} MB per file`,
    `Heavy commands: ${settings.heavy.length ? settings.heavy.join(", ") : "none (only review test runs take a slot)"}`,
    ...(pool.running.length ? ["Running:", ...pool.running.map((entry) => `  ${row(entry)}`)] : []),
    ...(pool.waiting.length ? ["Waiting:", ...pool.waiting.map((entry, index) => `  ${index + 1}. ${row(entry)}`)] : []),
    `State: ${pool.directory}`,
    "",
  ].join("\n")
}
