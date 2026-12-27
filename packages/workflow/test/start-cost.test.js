import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { gitBinary } from "../src/git-binary.js"
import { SLOW_START_MS, measureStarts, readStartCost, saveStartCost, slowStarts, startCostFile, startCostLine, startCostWarning, startTargets } from "../src/start-cost.js"
import { removeLast } from "./fixtures/remove-last.js"

const targets = [
  { name: "NurelCode's git", file: "/usr/bin/git", args: ["--version"] },
  { name: "the git on your PATH", file: "/opt/homebrew/bin/git", args: ["--version"] },
  { name: "Node.js", file: "/usr/local/bin/node", args: ["--version"] },
]

// Each target's starts in order, as a stand-in for timing real program starts.
function timer(times) {
  const calls = []
  const queues = Object.fromEntries(Object.entries(times).map(([file, list]) => [file, [...list]]))
  return { calls, time: async (target) => {
    calls.push(target.file)
    const next = queues[target.file].shift()
    if (next instanceof Error) throw next
    return next
  } }
}

test("each program's start is its median over up to three rounds", async () => {
  const clock = timer({ "/usr/bin/git": [12, 9, 10], "/opt/homebrew/bin/git": [277, 5, 225], "/usr/local/bin/node": [186, 206, 368] })
  const measured = await measureStarts(targets, { time: clock.time, budgetMs: 5000, now: () => 1000 })
  assert.deepEqual(measured.targets.map((target) => [target.name, target.ms, target.runs]),
    [["NurelCode's git", 10, 3], ["the git on your PATH", 225, 3], ["Node.js", 206, 3]], "a single fast start does not hide a slow program")
  assert.equal(measured.at, 1000)
  assert.equal(measured.slowMs, SLOW_START_MS)
  assert.equal(clock.calls.length, 9)
})

test("the budget stops later rounds, never the first, and a program that cannot start is not tried again", async () => {
  const slow = timer({ "/usr/bin/git": [900, 900, 900], "/opt/homebrew/bin/git": [2000, 2000, 2000], "/usr/local/bin/node": [1500, 1500, 1500] })
  const measured = await measureStarts(targets, { time: slow.time, budgetMs: 1000 })
  assert.equal(slow.calls.length, 3, "every program is timed once even past the budget")
  assert.deepEqual(measured.targets.map((target) => target.ms), [900, 2000, 1500])
  const healthy = timer({ "/usr/bin/git": [10, 10, 10], "/opt/homebrew/bin/git": [Object.assign(new Error("spawn /opt/homebrew/bin/git ENOENT"), { code: "ENOENT" })], "/usr/local/bin/node": [30, 30, 30] })
  const missing = await measureStarts(targets, { time: healthy.time })
  assert.deepEqual(healthy.calls, ["/usr/bin/git", "/opt/homebrew/bin/git", "/usr/local/bin/node", "/usr/bin/git", "/usr/local/bin/node", "/usr/bin/git", "/usr/local/bin/node"])
  assert.deepEqual(missing.targets[1], { ...targets[1], error: "spawn /opt/homebrew/bin/git ENOENT" })
  assert.equal(startCostWarning(missing), undefined, "a missing program is not a slow one")
})

test("starts over 150 ms warn with what is slow, its time, what NurelCode does and what the user can do", () => {
  const measurement = (ms) => ({ version: 1, at: 1, slowMs: SLOW_START_MS, targets: targets.map((target, index) => ({ ...target, ms: ms[index] })) })
  assert.equal(startCostWarning(measurement([10, 150, 40]), "darwin"), undefined, "150 ms is not over the threshold")
  assert.deepEqual(slowStarts(measurement([10, 151, 40])).map((target) => target.name), ["the git on your PATH"])
  const warning = startCostWarning(measurement([10, 225, 1206]), "darwin")
  assert.match(warning, /Starting programs is slow on this machine: the git on your PATH \(\/opt\/homebrew\/bin\/git\) 225 ms, Node\.js \(\/usr\/local\/bin\/node\) 1\.2 s per start/)
  assert.match(warning, /NurelCode already puts Apple's git \(\/usr\/bin\/git, 10 ms\) first on the PATH of everything it runs/)
  assert.match(warning, /System Settings > Privacy & Security > Developer Tools/)
  assert.doesNotMatch(warning, /NurelCode's git/, "only slow programs are named")
  const everything = startCostWarning(measurement([400, 500, 600]), "darwin")
  assert.match(everything, /Even Apple's git starts slowly/)
  assert.doesNotMatch(everything, /already puts Apple's git/)
  const linux = startCostWarning(measurement([400, 500, 600]), "linux")
  assert.doesNotMatch(linux, /macOS|Developer Tools/)
  assert.match(linux, /heavily loaded, or a security scanner/)
  assert.equal(startCostLine(measurement([10, 225, 30])), "NurelCode's git 10 ms, the git on your PATH 225 ms, Node.js 30 ms (slow: over 150 ms)")
  assert.equal(startCostLine(measurement([10, 20, 30])), "NurelCode's git 10 ms, the git on your PATH 20 ms, Node.js 30 ms")
})

test("the programs timed are NurelCode's git, a different git on PATH and Node.js; the result is kept beside the registry", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-start-cost-"))
  removeLast(t, directory)
  await writeFile(path.join(directory, "git"), "#!/bin/sh\necho git version 0\n", { mode: 0o755 })
  const own = gitBinary()
  const timed = await startTargets({ PATH: `relative${path.delimiter}${directory}` })
  assert.deepEqual(timed.map((target) => [target.name, target.file]), [
    ["NurelCode's git", own === "git" ? path.join(directory, "git") : own],
    ...own === "git" ? [] : [["the git on your PATH", path.join(directory, "git")]],
    ["Node.js", process.execPath]])
  if (own !== "git") assert.deepEqual((await startTargets({ PATH: path.dirname(own) })).map((target) => target.name), ["NurelCode's git", "Node.js"], "the same git is timed once")
  const measured = await measureStarts(timed, { budgetMs: 0, rounds: 1 })
  assert.ok(measured.targets.every((target) => Number.isFinite(target.ms)), "real programs start")
  const file = startCostFile(path.join(directory, "workflow.json"))
  assert.equal(file, path.join(directory, "start-cost.json"))
  assert.equal(await readStartCost(file), undefined)
  await saveStartCost(file, measured)
  assert.deepEqual(await readStartCost(file), measured)
  await writeFile(file, "{")
  assert.equal(await readStartCost(file), undefined, "an unreadable file is no measurement")
})
