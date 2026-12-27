import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { pathToFileURL } from "node:url"
import { buildConfig } from "../src/config.js"
import { saveRegistry } from "../src/registry.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { conversation, environmentBlock, model, requestBody, requestSystem, requestTools } from "./fixtures/request-path.js"

// A microbenchmark of the request path's NurelCode functions, baseline against candidate source, on
// the same inputs: main's real system prompt (buildConfig) and its real NurelCode tools (the
// model-visible golden), the runtime's tools, and fresh, long continued and image-heavy histories
// (test/fixtures/request-path.js). Each function's result is compared byte for byte between the two.
// It runs in this process, Node or Bun: it is not a runtime measurement, which profiles the runtime
// itself serving real requests.
//
//   node test/benchmark-request-path.js --baseline <workflow package of the baseline> [--candidate <package>] [--rounds 15] [--output result.json]

const hash = (value) => createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex")

export async function benchmarkRequestPath({ baseline, candidate, rounds = 15, iterations = 20 }) {
  const work = await mkdtemp(path.join(tmpdir(), "nurel-request-bench-"))
  try {
    const inputs = await realInputs(work)
    const trees = await Promise.all([baseline, candidate].map(async (root) => ({ root, ...await load(root) })))
    // Each tree works in folders of its own: both trees' packages are usually named workflow.
    const cases = Object.fromEntries(await Promise.all(Object.entries(CASES).map(async ([name, build], index) =>
      [name, await Promise.all(trees.map(async (tree, side) => build(tree, inputs, path.join(work, `${["baseline", "candidate"][side]}-${index}`))))])))
    const results = {}
    for (const [name, pair] of Object.entries(cases)) {
      const measured = pair.map(() => [])
      for (let round = 0; round < rounds; round++) {
        // Alternate which tree goes first, so drift and warm caches fall on both alike.
        for (const index of round % 2 ? [1, 0] : [0, 1]) measured[index].push(await timed(pair[index], iterations))
      }
      const outputs = [await pair[0].output(), await pair[1].output()]
      results[name] = { baseline: { wall: summary(measured[0].map((item) => item.wall)), cpu: summary(measured[0].map((item) => item.cpu)) },
        candidate: { wall: summary(measured[1].map((item) => item.wall)), cpu: summary(measured[1].map((item) => item.cpu)) },
        identical: hash(outputs[0]) === hash(outputs[1]), output: hash(outputs[1]) }
    }
    return { observedAt: new Date().toISOString(), versions: { node: process.versions.node, bun: process.versions.bun ?? null }, rounds, iterations,
      inputs: { systemChars: inputs.system.length, tools: inputs.tools.length, toolChars: JSON.stringify(inputs.tools).length,
        bodies: Object.fromEntries(Object.entries(inputs.sessions).map(([name, session]) => [name, JSON.stringify(session.body).length])) },
      results, limits: ["In-process microbenchmark of NurelCode functions on recorded-shape inputs: not the runtime's CPU, its SSE serving or its own JSON work.",
        "Microseconds per call, wall and this process's CPU: the median and the 10th and 90th percentiles of per-round means."] }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

// Each case prepares one tree's function on the shared inputs; run() is one timed call, output() the
// result compared between the trees.
const CASES = {
  "stabilize + fingerprint (a fresh session's first request)": async (tree, inputs) => {
    const session = inputs.sessions.fresh
    const identity = { reference: "lan/fixture", agent: "nurel" }
    const bodies = { list: [] }
    const request = (body) => {
      const stable = tree.stability.stabilize(body, undefined, "nurel")
      return { stable, print: tree.trace.fingerprint(stable.body, identity) }
    }
    return {
      prepare: (count) => { bodies.list = Array.from({ length: count }, () => JSON.parse(session.wire)) },
      run: () => request(bodies.list.pop()),
      output: () => JSON.stringify(request(JSON.parse(session.wire))),
    }
  },
}

// A continued session's next request, its tools and prompt as the session froze them: the prefix
// stability of its freshly parsed body, and the trace fingerprint of the body it sends.
for (const name of ["short", "continued"]) {
  CASES[`prefix-stability.stabilize (${name})`] = async (tree, inputs) => {
    const session = inputs.sessions[name]
    const state = tree.stability.stabilize(JSON.parse(session.previous), undefined, "nurel").state
    const bodies = { list: [] }
    return {
      prepare: (count) => { bodies.list = Array.from({ length: count }, () => JSON.parse(session.wire)) },
      run: () => tree.stability.stabilize(bodies.list.pop(), state, "nurel"),
      output: () => JSON.stringify(tree.stability.stabilize(JSON.parse(session.wire), state, "nurel")),
    }
  }
  CASES[`prefix-trace.fingerprint (${name})`] = async (tree, inputs) => {
    const session = inputs.sessions[name]
    const state = tree.stability.stabilize(JSON.parse(session.previous), undefined, "nurel").state
    const body = tree.stability.stabilize(JSON.parse(session.wire), state, "nurel").body
    const identity = { reference: "lan/fixture", agent: "nurel" }
    return { prepare: () => {}, run: () => tree.trace.fingerprint(body, identity), output: () => JSON.stringify(tree.trace.fingerprint(body, identity)) }
  }
}

// The summary frames of one normal request of `name`: its messages hook, its header hook and the
// proof of its completed wire, each timed on its own.
for (const name of ["short", "continued", "images"]) {
  const frames = async (tree, inputs, directory) => {
    const session = inputs.sessions[name]
    await (await tree.layouts.cacheLayoutStore(directory)).admit(session.name, inputs.block, Date.now())
    const frames = tree.frames.summaryFrames({ directory: "/fixture", worktree: "/fixture", client: {} }, directory)
    const stable = tree.stability.stabilize(JSON.parse(session.wire), undefined, "nurel")
    const hook = { sessionID: session.name, agent: "nurel", message: { id: session.history.at(-1).info.id }, model: inputs.model }
    const headers = {}
    frames.history(session.history)
    frames.headers(hook, headers)
    const context = { session: session.name, reference: `${inputs.model.providerID}/${inputs.model.id}`, stability: stable.state }
    const prepare = () => frames.prepare(headers["x-nurel-frame"], stable.body, context)
    const proof = async () => JSON.stringify(await prepare())
    return { history: { prepare: () => {}, run: () => frames.history(session.history), output: proof },
      headers: { prepare: () => {}, run: () => frames.headers(hook, headers), output: proof },
      prepare: { prepare: () => {}, run: prepare, output: proof } }
  }
  CASES[`summary-frames.history (${name})`] = async (tree, inputs, directory) => (await frames(tree, inputs, directory)).history
  CASES[`summary-frames.headers (${name})`] = async (tree, inputs, directory) => (await frames(tree, inputs, directory)).headers
  CASES[`summary-frames.prepare, normal turn (${name})`] = async (tree, inputs, directory) => (await frames(tree, inputs, directory)).prepare
}

// One main request through the team fetch, as main's Instance routes it (src/team-plugin.js): its
// pause check, its native evidence (the runtime's running assistant, from an SDK that answers at
// once), its lane admission, dispatch and finish, to the end of a provider stream that answers at
// once. Wall time includes the store's file system work; CPU is this process's.
CASES["team-transport: one main request (store lock and records)"] = async (tree, inputs, directory) => {
  await mkdir(directory, { recursive: true })
  const workspace = await realpath(directory)
  const registry = teamRegistry()
  const store = await tree.store.teamStore(workspace)
  await store.registerCoordinator({ sessionID: "ses_main", directory: workspace })
  const lane = { main: true, reference: registry.main, provider: registry.providers.lan, model: registry.providers.lan.models.glm }
  const scheduler = await tree.transport.createTeamScheduler({ workspace, configuredLanes: [lane] })
  const client = { session: { messages: async () => ({ data: [{ info: { id: "msg_assistant", role: "assistant", sessionID: "ses_main", parentID: "msg_user",
    providerID: "lan", modelID: "glm", time: { created: 1 } }, parts: [] }] }) } }
  const send = tree.transport.teamFetch(async () => new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Done." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } }), scheduler, { directory: workspace, requireNativeIdentity: true,
    nativeRequest: (request) => tree.native.nativeRequestEvidence({ store, runner: {}, client }, request), hold: (request) => store.isCouncil(request.actor.sessionID).catch(() => false) })
  const body = JSON.stringify({ ...inputs.sessions.fresh.body, model: lane.model.id, id_slot: lane.model.slot })
  const url = `${lane.provider.baseURL.replace(/\/$/, "")}/chat/completions`
  const request = async () => {
    const response = await send(url, { method: "POST", body, headers: { "x-nurel-team-session": "ses_main", "x-nurel-team-model": registry.main, "x-nurel-team-user": "msg_user" } })
    return response.text()
  }
  return { prepare: () => {}, run: request, output: async () => {
    await request()
    // The lane as its requests leave it: every lease completed, none open.
    const record = await scheduler.inspect(`${new URL(lane.provider.baseURL).host}#${lane.model.slot}`)
    return JSON.stringify({ leases: record.leases.length, queue: record.queue.length, outcomes: [...new Set(record.completed.map((entry) => entry.outcome))] })
  } }
}

async function timed(item, iterations) {
  item.prepare(iterations)
  const started = performance.now()
  const cpu = process.cpuUsage()
  for (let index = 0; index < iterations; index++) await item.run()
  const used = process.cpuUsage(cpu)
  return { wall: (performance.now() - started) * 1000 / iterations, cpu: (used.user + used.system) / iterations }
}

function summary(values) {
  const sorted = values.toSorted((left, right) => left - right)
  const at = (fraction) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))])
  return { median: at(0.5), p10: at(0.1), p90: at(0.9) }
}

async function load(root) {
  const module = (file) => import(pathToFileURL(path.join(root, "src", file)).href)
  const engine = await module("engine/index.js")
  engine.useRuntime(engine.RUNTIME.version)
  return { engine, stability: await module("prefix-stability.js"), trace: await module("prefix-trace.js"), frames: await module("summary-frames.js"),
    layouts: await module("cache-layout-store.js"), store: await module("team-store.js"), transport: await module("team-transport.js"), native: await module("team-native.js") }
}

// Main's prompt and NurelCode tools as a team launch builds them, the runtime's ten tools, and four
// sessions: a fresh one, one six turns long (about the size of the profiled continued conversation),
// one forty turns long and one with a dozen turns of images.
async function realInputs(work) {
  const filename = path.join(work, "registry.json")
  const registry = teamRegistry()
  await saveRegistry(filename, registry)
  const config = buildConfig(registry, filename, work)
  const golden = await readFile(new URL("./fixtures/model-visible/main-team.md", import.meta.url), "utf8")
  const nurel = golden.slice(golden.indexOf("## NurelCode tools")).split("\n### ").slice(1).map((block) => {
    const lines = block.trim().split("\n")
    return { type: "function", function: { name: lines[0], description: lines.slice(1, -1).join("\n").trim(), parameters: JSON.parse(lines.at(-1)) } }
  })
  const system = requestSystem({ prompt: config.agent.nurel.prompt })
  const tools = [...requestTools().slice(0, 10), ...nurel]
  const block = environmentBlock(system)
  const session = (name, turns, options) => {
    const history = conversation(name, turns, options)
    const previous = conversation(name, Math.max(0, turns - 1), options)
    const body = requestBody(history, { system, tools, block })
    return { name, history, body, wire: JSON.stringify(body), previous: JSON.stringify(requestBody(previous, { system, tools, block })) }
  }
  return { system, tools, block, model, sessions: { fresh: session("ses_fresh", 0), short: session("ses_short", 6), continued: session("ses_continued", 40),
    images: session("ses_images", 12, { images: true, imageBytes: 512 * 1024 }) } }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = parseArgs({ options: { baseline: { type: "string" }, candidate: { type: "string" }, rounds: { type: "string" }, iterations: { type: "string" }, output: { type: "string" } } }).values
  if (!args.baseline) throw new Error("Use --baseline <workflow package> [--candidate <workflow package>] [--rounds N] [--iterations N] [--output JSON]")
  const packageOf = (root) => existsSync(path.join(root, "packages/workflow/src")) ? path.join(root, "packages/workflow") : root
  const result = await benchmarkRequestPath({ baseline: packageOf(path.resolve(args.baseline)), candidate: packageOf(path.resolve(args.candidate ?? path.join(import.meta.dirname, ".."))),
    rounds: Number(args.rounds ?? 15), iterations: Number(args.iterations ?? 20) })
  if (args.output) await writeFile(args.output, `${JSON.stringify(result, null, 2)}\n`)
  process.stdout.write(`${result.versions.bun ? `Bun ${result.versions.bun}` : `Node ${result.versions.node}`}; system ${result.inputs.systemChars} chars, ${result.inputs.tools} tools (${result.inputs.toolChars} chars); bodies ${JSON.stringify(result.inputs.bodies)}\n`)
  const cell = (value) => `${String(value.median).padStart(7)} µs (${value.p10}-${value.p90})`
  process.stdout.write(`${"function (median of per-round means; p10-p90)".padEnd(62)} ${"baseline wall".padEnd(24)} ${"candidate wall".padEnd(24)} ${"baseline CPU".padEnd(24)} ${"candidate CPU".padEnd(24)} result\n`)
  for (const [name, item] of Object.entries(result.results))
    process.stdout.write(`${name.padEnd(62)} ${cell(item.baseline.wall).padEnd(24)} ${cell(item.candidate.wall).padEnd(24)} ${cell(item.baseline.cpu).padEnd(24)} ${cell(item.candidate.cpu).padEnd(24)} ${item.identical ? "identical" : "DIFFERENT"}\n`)
  if (Object.values(result.results).some((item) => !item.identical)) process.exitCode = 1
}
