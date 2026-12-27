import { createHash } from "node:crypto"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { parseArgs, promisify } from "node:util"
import { pathToFileURL } from "node:url"
import { setTimeout } from "node:timers/promises"
import { gateViewProbe } from "./fixtures/gate-view-probe.js"

export async function benchmarkGateHeartbeats({ source, directory, count = 6, spacingMs = 350 }) {
  const cleanup = []
  const workflow = path.join(source, "packages/workflow")
  const probe = await gateViewProbe({ after: callback => cleanup.unshift(callback) }, { workflow, directory })
  try {
    await setTimeout(700)
    const baselineReads = probe.readTimes.length
    for (let index = 0; index < 4; index++) { await probe.store.withStoreLock(async () => {}); await setTimeout(350) }
    const lockOnlyReads = probe.readTimes.length
    const started = performance.now()
    for (let index = 0; index < count; index++) { await probe.reserve(); await setTimeout(spacingMs) }
    await setTimeout(500)
    const heartbeatWindowMs = performance.now() - started
    const readsAfterHeartbeats = probe.readTimes.length
    const heartbeatViewDigests = new Set(probe.published.map(value => value.digest)).size
    const beforeGateChange = probe.published.length
    await probe.reserve(probe.claim, { ready: true })
    const gateUntil = Date.now() + 2000
    while (probe.published.length === beforeGateChange && Date.now() < gateUntil) await setTimeout(10)
    const gateChangeSeen = probe.published.length > beforeGateChange
    const bound = await probe.store.bindSession(probe.task.id, { revision: probe.task.revision, sessionID: "ses_gate_probe_coder" })
    await probe.store.transition(bound.id, { revision: bound.revision, state: "running", phase: "executing" })
    const taskUntil = Date.now() + 2000
    while (probe.published.at(-1)?.taskState !== "running" && Date.now() < taskUntil) await setTimeout(10)
    const files = ["src/team-store.js", "src/team-test-gates.js", "src/team-view-runtime.js"]
    return { source, head: (await promisify(execFile)("/usr/bin/git", ["-C", source, "rev-parse", "HEAD"])).stdout.trim(),
      sourceHashes: Object.fromEntries(await Promise.all(files.map(async name => [name, createHash("sha256").update(await readFile(path.join(workflow, name))).digest("hex")]))),
      versions: { node: process.versions.node, bun: process.versions.bun ?? null }, baselineReads, lockOnlyReads,
      heartbeatWrites: count, heartbeatWindowMs, readsAfterHeartbeats, extraHeartbeatReads: readsAfterHeartbeats - lockOnlyReads,
      heartbeatReadsPerSecond: 1000 * (readsAfterHeartbeats - lockOnlyReads) / heartbeatWindowMs,
      heartbeatViewDigests, gateChangeSeen, taskChangeSeen: probe.published.at(-1)?.taskState === "running", readTimes: probe.readTimes,
      limits: ["Private metadata observer and synthetic internal waiting claim; no model, command or full native task admission.",
        "This counts actual full-view reader invocations; no live UI rendering/CPU share or deployed-session reduction is claimed."] }
  } finally {
    for (const close of cleanup) await close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = parseArgs({ options: { before: { type: "string" }, after: { type: "string" }, output: { type: "string" } } }).values
  if (!args.before || !args.after || !args.output) throw new Error("Use --before REPO --after REPO --output JSON")
  const root = await mkdtemp(path.join(tmpdir(), "nurel-gate-heartbeat-benchmark-"))
  const results = []
  for (const [name, source] of [["before", args.before], ["after", args.after]]) {
    const directory = path.join(root, name)
    await mkdir(directory)
    results.push(await benchmarkGateHeartbeats({ source: path.resolve(source), directory }))
  }
  const data = { root, results, methodHash: createHash("sha256").update(await readFile(import.meta.filename)).digest("hex") }
  await writeFile(args.output, JSON.stringify(data, null, 2) + "\n")
  process.stdout.write(JSON.stringify({ root, output: args.output, results: results.map(value => ({ source: value.source,
    reads: value.extraHeartbeatReads, readsPerSecond: value.heartbeatReadsPerSecond, gateChangeSeen: value.gateChangeSeen, taskChangeSeen: value.taskChangeSeen })) }) + "\n")
}
