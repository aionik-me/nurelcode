import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { access, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { gitBinary } from "./git-binary.js"

// How long starting a program takes on this machine. macOS assesses each start of a program Apple
// did not sign (syspolicyd, one request at a time): under load a Homebrew git or Node.js start
// costs 0.2-2 s, and a project whose test suite starts git thousands of times took hours per
// pre-merge run. Apple's own git starts in about 10 ms. A few short starts at launch tell whether
// this machine pays that cost; a program whose median start takes longer than SLOW_START_MS is slow.
export const SLOW_START_MS = 150

// The programs timed: the git NurelCode runs (gitBinary), the git on the user's PATH when it is
// another one, and the Node.js running NurelCode.
export async function startTargets(env = process.env) {
  const own = gitBinary()
  const found = await onPath("git", env)
  const same = found && own !== "git" && await realpath(found).catch(() => found) === await realpath(own).catch(() => own)
  // git's and Node.js's own flag: each prints its version and exits.
  const args = ["--version"]
  return [
    { name: "NurelCode's git", file: own === "git" ? found ?? "git" : own, args },
    ...(found && own !== "git" && !same ? [{ name: "the git on your PATH", file: found, args }] : []),
    { name: "Node.js", file: process.execPath, args },
  ]
}

// Each program is started once, then again in up to `rounds` rounds while the time spent stays
// under budgetMs, so a healthy machine spends about 0.1 s and a slow one stops after about a
// second. time(target) resolves to one start's milliseconds; a program that cannot start is
// reported with its error and not tried again.
export async function measureStarts(targets, { time = timeStart, budgetMs = 1000, rounds = 3, now = Date.now } = {}) {
  const order = Array.from({ length: rounds }, () => targets.map((_, index) => index)).flat()
  const samples = await order.reduce(async (done, index, step) => {
    const list = await done
    if (list.some((item) => item.index === index && item.error)) return list
    if (step >= targets.length && list.reduce((sum, item) => sum + (item.ms ?? 0), 0) >= budgetMs) return list
    return [...list, await time(targets[index]).then((ms) => ({ index, ms }), (error) => ({ index, error: String(error?.message ?? error) }))]
  }, Promise.resolve([]))
  return { version: 1, at: now(), slowMs: SLOW_START_MS, targets: targets.map((target, index) => {
    const own = samples.filter((item) => item.index === index)
    const times = own.filter((item) => item.ms !== undefined).map((item) => item.ms)
    return times.length ? { ...target, ms: median(times), runs: times.length } : { ...target, error: own[0]?.error ?? "not started" }
  }) }
}

// What the user reads when starts are slow: what, how long, what NurelCode already does and what
// the user can do. Nothing here changes a system setting.
export function startCostWarning(measurement, platform = process.platform) {
  const slow = slowStarts(measurement)
  if (!slow.length) return undefined
  const own = measurement.targets.find((target) => target.name === "NurelCode's git")
  const appleFirst = own?.file === "/usr/bin/git"
  const list = slow.map((target) => `${target.name} (${target.file}) ${milliseconds(target.ms)}`).join(", ")
  return [`Starting programs is slow on this machine: ${list} per start, where under 50 ms is usual.`,
    "Every process your agents and pre-merge tests start pays this, so a test suite that starts many processes can take hours instead of minutes.",
    ...(platform === "darwin" ? [
      "macOS checks each start of a program Apple did not sign.",
      appleFirst && !slow.includes(own) ? `NurelCode already puts Apple's git (${own.file}, ${milliseconds(own.ms)}) first on the PATH of everything it runs.`
        : appleFirst ? "Even Apple's git starts slowly, so macOS is checking every program this terminal starts." : "",
      "To stop the checks, add your terminal app under System Settings > Privacy & Security > Developer Tools, then restart the terminal and nurelcode.",
    ] : ["The machine may be heavily loaded, or a security scanner may be inspecting every program start."])].filter(Boolean).join(" ")
}

export function slowStarts(measurement) {
  return (measurement?.targets ?? []).filter((target) => Number.isFinite(target.ms) && target.ms > (measurement.slowMs ?? SLOW_START_MS))
}

// One line for reports: each program's start, then whether that is slow.
export function startCostLine(measurement) {
  const timed = measurement.targets.map((target) => `${target.name} ${Number.isFinite(target.ms) ? milliseconds(target.ms) : `not started (${target.error})`}`)
  return `${timed.join(", ")}${slowStarts(measurement).length ? ` (slow: over ${measurement.slowMs ?? SLOW_START_MS} ms)` : ""}`
}

// The last measurement is kept beside the registry, as the context limits are, for the team's
// gate watch and the reports to read.
export function startCostFile(registry) {
  return path.join(path.dirname(registry), "start-cost.json")
}

export async function saveStartCost(file, measurement) {
  const temporary = `${file}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(measurement)}\n`, { mode: 0o600 })
  await rename(temporary, file).catch(async (error) => { await rm(temporary, { force: true }); throw error })
}

// Undefined when there is none or it cannot be read.
export async function readStartCost(file) {
  const value = await readFile(file, "utf8").then(JSON.parse).catch(() => undefined)
  return value?.version === 1 && Number.isSafeInteger(value.at) && Array.isArray(value.targets)
    && value.targets.every((target) => typeof target?.name === "string" && typeof target.file === "string") ? value : undefined
}

export function milliseconds(ms) {
  return ms >= 1000 ? `${Math.round(ms / 100) / 10} s` : `${Math.round(ms)} ms`
}

// One start until the program exits; one that has not exited in 10 s counts as 10 s.
function timeStart(target) {
  const started = performance.now()
  return new Promise((resolve, reject) => execFile(target.file, target.args, { timeout: 10000, maxBuffer: 1024 * 1024 }, (error) => {
    if (error?.code === "ENOENT" || error?.code === "EACCES") reject(error)
    else resolve(Math.round(performance.now() - started))
  }))
}

async function onPath(name, env) {
  const found = await Promise.all((env.PATH ?? "").split(path.delimiter).filter((folder) => path.isAbsolute(folder))
    .map((folder) => access(path.join(folder, name), constants.X_OK).then(() => path.join(folder, name), () => undefined)))
  return found.find(Boolean)
}

function median(values) {
  const sorted = values.toSorted((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2)
}
