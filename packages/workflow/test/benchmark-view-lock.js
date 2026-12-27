import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { pathToFileURL } from "node:url"

const hash = value => createHash("sha256").update(value).digest("hex")
const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length

// Actual view and runner calls on an existing private metadata fixture. The
// wrapper times the callback inside the real store lock; it never simulates it.
export async function benchmarkViewLocks({ sources, workspace, sessionID, rounds = 8 }) {
  const results = []
  const reference = { digest: null }
  for (const source of sources) {
    const { teamStore } = await import(pathToFileURL(path.join(source, "packages/workflow/src/team-store.js")).href)
    const { readTeamView } = await import(pathToFileURL(path.join(source, "packages/workflow/src/team-view.js")).href)
    const { createTaskRunner } = await import(pathToFileURL(path.join(source, "packages/workflow/src/team-runner.js")).href)
    const store = await teamStore(workspace, { initialize: false })
    const capture = { locks: [], tasks: [] }
    const observed = { ...store,
      async withStoreLock(action, context) {
        return store.withStoreLock(async (transaction) => {
          const started = performance.now()
          try { return await action(transaction) }
          finally { capture.locks.push({ operation: context?.operation ?? "unlabelled", ms: performance.now() - started }) }
        }, context)
      },
      async task(id) { capture.tasks.push(id); return store.task(id) },
    }
    const runner = createTaskRunner(observed)
    const measure = async (action) => {
      capture.locks = []
      capture.tasks = []
      const cpu = process.cpuUsage()
      const started = performance.now()
      const value = await action()
      const wallMs = performance.now() - started
      const used = process.cpuUsage(cpu)
      return { value, sample: { wallMs, cpuMs: (used.user + used.system) / 1000,
        heldMs: capture.locks.reduce((sum, lock) => sum + lock.ms, 0), locks: [...capture.locks],
        taskCalls: capture.tasks.length, distinctTasks: new Set(capture.tasks).size } }
    }
    const view = async () => {
      const result = await measure(() => readTeamView(observed, { sessionID }))
      if (result.value.unavailable || result.value.issues.length || result.value.tasks.some(task => task.issues.length))
        throw new Error("The performance fixture must produce valid view rows without refusal shortcuts")
      const digest = hash(JSON.stringify({ ...result.value, observedAt: 0 }))
      reference.digest ??= digest
      if (digest !== reference.digest) throw new Error("View observations differ between samples or implementations")
      return { ...result, sample: { ...result.sample, digest, rows: result.value.tasks.length } }
    }
    const cold = await view()
    // Prime caches and the bounded generation history before warm measurements.
    for (let index = 0; index < 8; index++) await view()
    const views = []
    const inspections = []
    for (let round = 0; round < rounds; round++) {
      views.push((await view()).sample)
      for (const task of cold.value.tasks) inspections.push((await measure(() => runner.inspect(task.id))).sample)
    }
    const summarize = samples => ({ cpuMeanMs: mean(samples.map(value => value.cpuMs)), wallMeanMs: mean(samples.map(value => value.wallMs)),
      heldMeanMs: mean(samples.map(value => value.heldMs)), taskCallsMean: mean(samples.map(value => value.taskCalls)),
      acquisitionsMean: mean(samples.map(value => value.locks.length)) })
    results.push({ source, sourceHashes: Object.fromEntries(await Promise.all(["lock.js", "team-store.js", "team-view.js", "team-runner.js"].map(async name =>
      [name, hash(await readFile(path.join(source, "packages/workflow/src", name)))]))),
    cold: cold.sample, views: { ...summarize(views), samples: views }, inspections: { ...summarize(inspections), samples: inspections } })
  }
  return { versions: { node: process.versions.node, bun: process.versions.bun ?? null }, methodHash: hash(await readFile(new URL(import.meta.url))), rounds, workspace, sessionID,
    counts: Object.fromEntries(await Promise.all(["tasks", "archive", "reviews"].map(async folder =>
      [folder, (await readdir(path.join(workspace, ".nurel/team", folder))).filter(name => name.endsWith(".json")).length]))),
    equivalentViews: true, results }
}

// Isolate diagnostics overhead on actual empty store transactions. Named and
// anonymous callers cover explicit labels and the source-location fallback.
export async function benchmarkLockOverhead({ sources, rounds = 100 }) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-lock-overhead-")))
  const results = []
  try {
    for (const [index, source] of sources.entries()) {
      const workspace = path.join(directory, String(index))
      await mkdir(workspace)
      const { teamStore } = await import(pathToFileURL(path.join(source, "packages/workflow/src/team-store.js")).href)
      const store = await teamStore(workspace)
      const cases = { named: () => store.withStoreLock(() => {}, { operation: "benchmark.empty" }), anonymous: () => store.withStoreLock(() => {}) }
      const measured = {}
      for (const [name, action] of Object.entries(cases)) {
        for (let index = 0; index < 20; index++) await action()
        const cpu = process.cpuUsage()
        const started = performance.now()
        for (let index = 0; index < rounds; index++) await action()
        const wallMs = performance.now() - started
        const used = process.cpuUsage(cpu)
        measured[name] = { cpuMeanMs: (used.user + used.system) / 1000 / rounds, wallMeanMs: wallMs / rounds }
      }
      const lockFolder = path.join(store.directory, "locks")
      const sizes = await Promise.all((await readdir(lockFolder)).filter(name => /^store\.lock\.\d+$/.test(name))
        .map(async name => Buffer.byteLength(await readFile(path.join(lockFolder, name)))))
      results.push({ source, cases: measured, maxGenerationBytes: Math.max(...sizes) })
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
  return { versions: { node: process.versions.node, bun: process.versions.bun ?? null },
    methodHash: hash(await readFile(new URL(import.meta.url))), rounds, results }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const { values } = parseArgs({ options: { baseline: { type: "string" }, candidate: { type: "string" }, workspace: { type: "string" },
    coordinator: { type: "string" }, rounds: { type: "string", default: "8" }, output: { type: "string" } } })
  if (!values.baseline || !values.candidate || !values.workspace || !values.coordinator || !values.output)
    throw new Error("Use --baseline SOURCE --candidate SOURCE --workspace PRIVATE_FIXTURE --coordinator SESSION --output FILE")
  const result = await benchmarkViewLocks({ sources: [values.baseline, values.candidate], workspace: values.workspace,
    sessionID: values.coordinator, rounds: Number(values.rounds) })
  await writeFile(values.output, JSON.stringify(result, null, 2) + "\n")
  console.log(JSON.stringify({ output: values.output, equivalentViews: result.equivalentViews,
    results: result.results.map(value => ({ source: value.source, view: value.views.heldMeanMs, inspect: value.inspections.heldMeanMs, cpu: value.views.cpuMeanMs })) }))
}
