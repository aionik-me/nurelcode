import { createHash } from "node:crypto"
import { execFile } from "node:child_process"
import { readFile, readdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { parseArgs, promisify } from "node:util"
import { pathToFileURL } from "node:url"
import { selectTeamSessions } from "../src/team-attach.js"
import { withFileCalls } from "./fixtures/file-calls.js"

const run = promisify(execFile)
const hash = value => createHash("sha256").update(value).digest("hex")
const observation = value => hash(JSON.stringify(value instanceof Set ? [...value].sort() : value.map(task => ({
  id: task.id, state: task.state, revision: task.revision, snapshotDigest: task.snapshotDigest,
  sessionID: task.sessionID, reviewID: task.reviewID, history: task.reviewHistory, rejections: task.reviewRejections,
}))))

// This is the production selector function with a fixture's already-known root
// parent answer. Both reader implementations use the same algorithm, so this
// measures store work rather than an SDK round trip or a copied selector.
export async function benchmarkTaskReads({ baseline, candidate, workspace, rounds = 8, counter }) {
  const counts = { active: (await readdir(path.join(workspace, ".nurel/team/tasks"))).filter(name => name.endsWith(".json")).length,
    archives: (await readdir(path.join(workspace, ".nurel/team/archive"))).filter(name => name.endsWith(".json")).length,
    reviews: (await readdir(path.join(workspace, ".nurel/team/reviews"))).filter(name => name.endsWith(".json")).length }
  counts.tasks = counts.active + counts.archives
  const implementations = await Promise.all([baseline, candidate].map(async source => ({
    source, head: (await run("/usr/bin/git", ["-C", source, "rev-parse", "HEAD"])).stdout.trim(),
    storeSourceHash: hash(await readFile(path.join(source, "packages/workflow/src/team-store.js"))),
    module: await import(pathToFileURL(path.join(source, "packages/workflow/src/team-store.js")).href),
  })))
  const syscalls = async () => {
    const reply = await run(counter, [String(process.pid)])
    return Number(reply.stdout.split("\n")[0].split("\t")[3])
  }
  const controlBefore = counter ? await syscalls() : null
  const controlAfter = counter ? await syscalls() : null
  const results = []
  for (const implementation of implementations) {
    const store = await implementation.module.teamStore(workspace, { initialize: false })
    const cases = { full: () => store.tasks(), active: () => store.tasks({ activeOnly: true }),
      selector: () => selectTeamSessions(store, new Set(), async () => null) }
    const started = performance.now()
    const cpu = process.cpuUsage()
    const first = await cases.full()
    const cold = { wallMs: performance.now() - started, cpuMicros: process.cpuUsage(cpu), fingerprint: observation(first) }
    const measured = {}
    for (const [name, action] of Object.entries(cases)) {
      const samples = []
      const fingerprints = new Set()
      for (let index = 0; index < rounds; index++) {
        const at = performance.now()
        const usage = process.cpuUsage()
        const value = await action()
        samples.push({ wallMs: performance.now() - at, cpuMicros: process.cpuUsage(usage) })
        fingerprints.add(observation(value))
      }
      const fileCalls = process.versions.bun ? null : (await withFileCalls(store.directory, action)).calls
      const before = counter ? await syscalls() : null
      if (counter) await action()
      const after = counter ? await syscalls() : null
      const cpuMs = samples.map(sample => (sample.cpuMicros.user + sample.cpuMicros.system) / 1000).sort((a,b) => a-b)
      measured[name] = { samples, cpuMeanMs: cpuMs.reduce((a,b) => a+b, 0) / cpuMs.length,
        cpuMedianMs: (cpuMs[Math.floor((cpuMs.length-1)/2)] + cpuMs[Math.ceil((cpuMs.length-1)/2)]) / 2,
        wallMeanMs: samples.reduce((sum,sample) => sum+sample.wallMs,0) / samples.length,
        filesystemAPICalls: fileCalls, unixSyscallDelta: counter ? after-before : null,
        fingerprints: [...fingerprints] }
    }
    results.push({ source: implementation.source, head: implementation.head, storeSourceHash: implementation.storeSourceHash, cold, cases: measured })
  }
  const result = { observedAt: Date.now(), workspace, pid: process.pid, versions: { node: process.versions.node, bun: process.versions.bun ?? null },
    fixture: counts, rounds, benchmarkSourceHash: hash(await readFile(import.meta.filename)), selectorSourceHash: hash(await readFile(new URL("../src/team-attach.js", import.meta.url))),
    emptyCounterPairUnixCalls: counter ? controlAfter-controlBefore : null, results,
    equivalentResults: Object.keys(results[0].cases).every(name => results.every(item => item.cases[name].fingerprints.length===1
      && item.cases[name].fingerprints[0]===results[0].cases[name].fingerprints[0])),
    limits: ["Private seeded reader metadata, not live runtime CPU attribution or a complete native task pipeline.",
      "CPU samples run with unmodified filesystem builtins; real delegated filesystem API counts are separate Node-only diagnostic passes.",
      "Native Bun filesystem binding wrappers fail the earlier positive control, so native API counts are null; optional raw Unix counters include process background/transport overhead.",
      "Selector uses the unchanged production function with a known-null fixture parent, representing a warmed parent cache and excluding SDK lookup latency.",
      "Cold first full read is reported separately; repeated measurements follow cache priming. CPU includes all threads of this process, not child processes."] }
  if (!result.equivalentResults) throw new Error("Reader/selector fixture results differ between baseline and candidate")
  return result
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = parseArgs({ options: { baseline: { type: "string" }, candidate: { type: "string" }, workspace: { type: "string" },
    output: { type: "string" }, rounds: { type: "string" }, counter: { type: "string" }, keep: { type: "boolean" } } }).values
  if (!args.baseline || !args.output) throw new Error("Use --baseline REPO --candidate REPO --output JSON [--workspace PATH] [--rounds N] [--counter PROGRAM] [--keep]")
  const cleanup = []
  const fixture = args.workspace ? { workspace: args.workspace } : await (await import("./fixtures/task-read-benchmark.js")).taskReadBenchmark({ after: callback => cleanup.unshift(callback) })
  try {
    const result = await benchmarkTaskReads({ baseline: path.resolve(args.baseline), candidate: path.resolve(args.candidate ?? path.join(import.meta.dirname, "../../..")),
      workspace: fixture.workspace, rounds: Number(args.rounds ?? 8), counter: args.counter })
    result.fixtureSetup = fixture
    await writeFile(args.output, JSON.stringify(result, null, 2) + "\n")
    process.stdout.write(JSON.stringify({ output: args.output, workspace: fixture.workspace, equivalentResults: result.equivalentResults,
      versions: result.versions, results: result.results.map(item => ({ head: item.head, coldCPU: (item.cold.cpuMicros.user+item.cold.cpuMicros.system)/1000,
        cases: Object.fromEntries(Object.entries(item.cases).map(([name,value]) => [name,{ cpuMeanMs: value.cpuMeanMs, calls: value.filesystemAPICalls, unix: value.unixSyscallDelta }])) })) }) + "\n")
  } finally {
    if (!args.keep) for (const finish of cleanup) await finish()
  }
}
