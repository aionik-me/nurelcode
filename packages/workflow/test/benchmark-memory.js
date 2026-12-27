import { createServer } from "node:http"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { pathToFileURL } from "node:url"
import { setImmediate as tick } from "node:timers/promises"
import v8 from "node:v8"
import vm from "node:vm"
import { conversation, requestBody, requestPath } from "./fixtures/request-path.js"

// What a long-lived process keeps in memory as it serves more and more sessions or requests: the heap
// a full collection leaves, sampled every --every units. A bounded path levels off once its bounds
// are reached; a leak keeps growing by about the same amount per unit to the end. It runs in this
// process, on Node or on the runtime's own engine: the runtime's binary runs a script as bun does with
// BUN_BE_BUN=1, and there it also counts the AbortSignal objects left alive. Never against a user's
// process; bounded by --sessions (or --requests) and by --max-mb, past which it stops.
//
// Scenarios:
//   request-path   NurelCode's request path for one Instance (test/fixtures/request-path.js): summary
//                  frames, the generation fetch, prefix state and summary prefixes, two requests per
//                  session (a continuation and its next turn), --images adds screenshots and renders.
//   abort-signals  The team transport's signal shape on the engine's own fetch: each request's signal
//                  combined with a process-lifetime one and an attempt's, a listener added and removed,
//                  a --body-kb body sent to a local server and the answer read.
//
//   node test/benchmark-memory.js [--scenario request-path] [--sessions 160] [--turns 6] [--images] [--image-kb 96] [--every 16] [--max-mb 2048] [--output result.json]
//   BUN_BE_BUN=1 .nurel/runtime/node_modules/opencode-ai/bin/opencode.exe test/benchmark-memory.js --scenario abort-signals --requests 4000

export async function benchmarkMemory(options) {
  const jsc = process.versions.bun ? await import("bun:jsc") : undefined
  const gc = jsc ? jsc.fullGC : (v8.setFlagsFromString("--expose-gc"), vm.runInNewContext("gc"))
  const samples = []
  const sample = async (units) => {
    for (let round = 0; round < 3; round++) {
      await tick()
      gc()
    }
    const memory = process.memoryUsage()
    const counts = jsc?.heapStats().objectTypeCounts
    samples.push({ units, heapMB: megabytes(memory.heapUsed), rssMB: megabytes(memory.rss), externalMB: megabytes(memory.external),
      ...counts ? { abortSignals: counts.AbortSignal ?? 0 } : {} })
    return samples.at(-1).heapMB
  }
  const work = await mkdtemp(path.join(tmpdir(), "nurel-memory-bench-"))
  try {
    await sample(0)
    await SCENARIOS[options.scenario](options, work, sample)
    const late = samples.slice(Math.floor(samples.length / 2))
    return { observedAt: new Date().toISOString(), versions: { node: process.versions.node, bun: process.versions.bun ?? null }, options, samples,
      unit: options.scenario === "request-path" ? "session" : "request",
      growthPer100: { heapMB: slope(late, "heapMB") * 100, ...jsc ? { abortSignals: slope(late, "abortSignals") * 100 } : {} },
      limits: ["The heap after full collections, in this process: what NurelCode's functions retain, not the runtime's own per-Instance or per-session state.",
        "growthPer100: the least-squares slope over the later half of the samples, per 100 units; near 0 once every bound is reached."] }
  } finally {
    await rm(work, { recursive: true, force: true, maxRetries: 5 })
  }
}

const SCENARIOS = {
  async "request-path"(options, work, sample) {
    const pathway = await requestPath(work, { vision: options.images })
    try {
      for (let index = 1; index <= options.sessions; index++) {
        const session = `ses_${String(index).padStart(6, "0")}`
        for (const turns of [options.turns - 1, options.turns]) {
          const history = conversation(session, turns, { images: options.images, imageBytes: options.imageKB * 1024 })
          await pathway.send({ session, history, body: requestBody(history) })
          // The fixture records every wire it was sent, for the parity test; this measures what NurelCode keeps.
          pathway.wires.length = 0
        }
        if (index % options.every === 0 && await sample(index) > options.maxMB) return
      }
    } finally { pathway.dispose() }
  },

  async "abort-signals"(options, _work, sample) {
    const server = createServer(async (request, response) => {
      for await (const _ of request);
      response.writeHead(200, { "content-type": "text/event-stream" })
      response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Done." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`)
    })
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    // The team's lifetime (one per workspace, for the process) and one provider fetch's (src/team-transport.js).
    const team = new AbortController()
    const provider = new AbortController()
    const body = JSON.stringify({ model: "fixture", stream: true, messages: [{ role: "user", content: "x".repeat(options.bodyKB * 1024) }] })
    try {
      for (let index = 1; index <= options.requests; index++) {
        const runtime = new AbortController()
        const outer = AbortSignal.any([runtime.signal, team.signal, provider.signal])
        const attempt = new AbortController()
        const signal = AbortSignal.any([outer, attempt.signal])
        const aborted = () => attempt.abort()
        outer.addEventListener("abort", aborted)
        const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, { method: "POST", body, signal, headers: { "content-type": "application/json" } })
        await response.text()
        outer.removeEventListener("abort", aborted)
        if (index % options.every === 0 && await sample(index) > options.maxMB) return
      }
    } finally {
      await new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.() })
    }
  },
}

const megabytes = (bytes) => Math.round(bytes / 1024 / 1024 * 10) / 10

// The least-squares slope of `field` over the samples, per unit.
function slope(samples, field) {
  const points = samples.filter((item) => Number.isFinite(item[field]))
  if (points.length < 2) return 0
  const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length
  const x = mean(points.map((item) => item.units))
  const y = mean(points.map((item) => item[field]))
  const spread = points.reduce((sum, item) => sum + (item.units - x) ** 2, 0)
  return spread ? points.reduce((sum, item) => sum + (item.units - x) * (item[field] - y), 0) / spread : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = parseArgs({ options: { scenario: { type: "string" }, sessions: { type: "string" }, requests: { type: "string" }, turns: { type: "string" }, images: { type: "boolean" },
    "image-kb": { type: "string" }, "body-kb": { type: "string" }, every: { type: "string" }, "max-mb": { type: "string" }, output: { type: "string" } } }).values
  const scenario = args.scenario ?? "request-path"
  if (!Object.hasOwn(SCENARIOS, scenario)) throw new Error(`Use --scenario ${Object.keys(SCENARIOS).join(" or ")}`)
  const result = await benchmarkMemory({ scenario, sessions: Number(args.sessions ?? 160), requests: Number(args.requests ?? 2000), turns: Math.max(1, Number(args.turns ?? 6)),
    images: Boolean(args.images), imageKB: Number(args["image-kb"] ?? 96), bodyKB: Number(args["body-kb"] ?? 256),
    every: Math.max(1, Number(args.every ?? (scenario === "request-path" ? 16 : 200))), maxMB: Number(args["max-mb"] ?? 2048) })
  if (args.output) await writeFile(args.output, `${JSON.stringify(result, null, 2)}\n`)
  process.stdout.write(`${result.versions.bun ? `Bun ${result.versions.bun}` : `Node ${result.versions.node}`}; ${scenario}\n`)
  process.stdout.write(`${result.unit.padStart(9)}s ${"heap MB".padStart(9)} ${"rss MB".padStart(9)}${result.versions.bun ? ` ${"AbortSignals".padStart(13)}` : ""}\n`)
  for (const item of result.samples)
    process.stdout.write(`${String(item.units).padStart(10)} ${String(item.heapMB).padStart(9)} ${String(item.rssMB).padStart(9)}${item.abortSignals !== undefined ? ` ${String(item.abortSignals).padStart(13)}` : ""}\n`)
  process.stdout.write(`Growth per 100 ${result.unit}s over the later half: ${result.growthPer100.heapMB.toFixed(2)} MB of heap${result.growthPer100.abortSignals !== undefined ? `, ${result.growthPer100.abortSignals.toFixed(1)} AbortSignals` : ""}\n`)
}
