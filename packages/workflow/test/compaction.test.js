import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { compactionReport, compactionTrigger, sessionPrefixWarning, turnCompactionPoint, TURN_ROOM } from "../src/compaction.js"
import { summaryOutputTokens } from "../src/compaction-cache.js"
import { buildConfig } from "../src/config.js"
import { saveRegistry, loadRegistry, validateRegistry } from "../src/registry.js"
import { RUNTIME } from "../src/engine/index.js"
import { removeLast } from "./fixtures/remove-last.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
const cli = new URL("../src/cli.js", import.meta.url).pathname
const execute = promisify(execFile)
const source = () => {
  const registry = structuredClone(example)
  Object.assign(registry.providers.lan.models.glm, { id: "fixture", context: 524288, contextMode: "manual" })
  registry.providers.ollama.models.review = { id: "review", context: 32768, contextMode: "manual", tools: true, outputMode: "server" }
  Object.assign(registry.specialists["code-review"], { enabled: true, model: "ollama/review" })
  return registry
}

test("each model's generation policy names the prompt size at which the runtime compacts it, which pruning works against", () => {
  const registry = source()
  registry.providers.lan.models.plain = { id: "plain", context: 65536, contextMode: "manual", output: 8192, tools: true }
  registry.specialists.plain = { kind: "agent", enabled: true, model: "lan/plain", description: "Plain" }
  const trigger = (data, reference) => buildConfig(data, "/tmp/registry.json", "/tmp").plugin.find(([url]) => url.endsWith("/generation-plugin.js"))[1].models[reference].trigger
  const config = buildConfig(registry, "/tmp/registry.json", "/tmp")
  assert.equal(trigger(registry, "lan/glm"), config.provider.lan.models.glm.limit.input, "a server-output model compacts at its input budget")
  assert.equal(trigger(registry, "ollama/review"), 26214, "a small context keeps a fifth free: the summary's 16,000-token room would take half of it")
  assert.equal(trigger(registry, "lan/plain"), 65536 - 13108, "a manual-output model keeps the larger of its 8,192-token output and a fifth free")
  assert.equal(trigger(registry, "lan/plain"), config.provider.lan.models.plain.limit.input, "and the runtime is given it as its input budget")
  const unknown = structuredClone(registry)
  delete unknown.providers.lan.models.glm.contextMode
  assert.equal(trigger(unknown, "lan/glm"), undefined, "a context not yet read from its server")
  registry.compaction.auto = false
  assert.equal(trigger(registry, "lan/glm"), undefined, "nothing to prune ahead of when compaction is off")
})

test("main's sessions are compacted between turns a turn's room below where the runtime compacts them mid-turn: a quarter of the way, at most 64,000 tokens", () => {
  const registry = source()
  registry.providers.lan.models.plain = { id: "plain", context: 65536, contextMode: "manual", output: 8192, tools: true }
  registry.providers.lan.models.main = { id: "main", context: 262144, contextMode: "manual", outputMode: "server", serverOutput: 262144, tools: true }
  registry.specialists.plain = { kind: "agent", enabled: true, model: "lan/plain", description: "Plain" }
  registry.specialists.f1 = { kind: "agent", enabled: true, model: "lan/main", description: "F1" }
  const options = (data) => buildConfig(data, "/tmp/registry.json", "/tmp").plugin.find(([url]) => url.endsWith("/cut-off-plugin.js"))[1].models
  const trigger = (data, reference) => buildConfig(data, "/tmp/registry.json", "/tmp").plugin.find(([url]) => url.endsWith("/generation-plugin.js"))[1].models[reference].trigger
  assert.equal(turnCompactionPoint(compactionTrigger(registry, registry.providers.lan.models.main, registry.providers.lan, false)), 157286,
    "209,715 is where the runtime compacts it, past the 202,027 main stopped at")
  assert.equal(options(registry)["lan/main"].compactAt, 157286)
  for (const reference of ["lan/glm", "ollama/review", "lan/plain", "lan/main"])
    assert.equal(options(registry)[reference].compactAt, turnCompactionPoint(trigger(registry, reference)), reference)
  assert.equal(options(registry)["lan/glm"].compactAt, 355430, "the 524,288-token model: 419,430 less one turn's room")
  assert.equal(options(registry)["lan/plain"].compactAt, Math.floor((65536 - 13108) * 3 / 4), "a manual-output model keeps a fifth free")
  const reserved = structuredClone(registry)
  reserved.compaction.reserved = 16384
  assert.equal(options(reserved)["lan/main"].compactAt, Math.floor((262144 - 16384) * 3 / 4), "a reserve the user set moves both points")
  const unknown = structuredClone(registry)
  delete unknown.providers.lan.models.glm.contextMode
  assert.equal(Object.hasOwn(options(unknown)["lan/glm"], "compactAt"), false, "a context not yet read from its server")
  registry.compaction.auto = false
  assert.equal(Object.hasOwn(options(registry)["lan/main"], "compactAt"), false, "automatic compaction off: never compacted between turns either")
  assert.equal(turnCompactionPoint(undefined), undefined)
  // A large model keeps a fixed room for one turn, not a quarter of its context: the 524,288-token gateway
  // main compacted between turns at 314,572, with 104,858 tokens kept for a turn that adds about 10,000.
  assert.equal(TURN_ROOM, 64000)
  assert.deepEqual([419430, 256000, 256001, 300000, 838860].map(turnCompactionPoint), [355430, 192000, 192001, 236000, 774860])
  // At and below a 256,000-token trigger the quarter is the smaller room, so those models compact where they did.
  for (const trigger of [1, 2, 3, 39321, 52428, 160000, 209715, 256000]) assert.equal(turnCompactionPoint(trigger), Math.floor(trigger * 3 / 4), String(trigger))
})

test("compaction reserves leave a separate per-model input budget without changing physical context or output policy", () => {
  const registry = source()
  const config = buildConfig(registry, "/tmp/registry.json", "/tmp")
  assert.equal(config.compaction.reserved, 0, "native must not subtract the reserve twice")
  assert.equal(config.provider.lan.models.glm.limit.context, 524288)
  assert.equal(config.provider.lan.models.glm.limit.input, 419430)
  assert.equal(config.provider.ollama.models.review.limit.context, 32768)
  assert.equal(config.provider.ollama.models.review.limit.input, 26214)
  assert.equal(config.provider.lan.models.glm.limit.output, 524288)
  assert.equal(config.compaction.auto, true)
  const unset = structuredClone(registry)
  delete unset.compaction
  assert.equal(buildConfig(unset, "/tmp/registry.json", "/tmp").compaction.auto, true, "a session that fills its slot must compact rather than stop on a cut-off reply")
  assert.equal(registry.compaction.reserved, undefined, "dynamic defaults must not rewrite the registry")
  registry.compaction.reserved = 20000
  const explicit = buildConfig(registry, "/tmp/registry.json", "/tmp")
  assert.equal(explicit.provider.lan.models.glm.limit.input, 504288)
  assert.equal(explicit.provider.ollama.models.review.limit.input, 12768)
})

test("explicit compaction reserve is validated against active native models, including after context/activation changes", () => {
  for (const reserved of [-1, 1.5, "1000", null, Number.MAX_SAFE_INTEGER + 1, 32768]) {
    const registry = source()
    registry.compaction.reserved = reserved
    assert.throws(() => validateRegistry(registry), /compaction.reserved/)
  }
  const registry = source()
  registry.specialists["code-review"].enabled = false
  registry.compaction.reserved = 104858
  assert.doesNotThrow(() => validateRegistry(registry), "unused aliases must not restrict the active model")
  registry.specialists["code-review"].enabled = true
  assert.throws(() => validateRegistry(registry), /compaction.reserved/)
  registry.compaction.reserved = 0
  const zero = buildConfig(registry, "/tmp/registry.json", "/tmp")
  assert.equal(zero.provider.ollama.models.review.limit.input, 32768)
  registry.compaction = []
  assert.throws(() => validateRegistry(registry), /compaction/)
})

test("manual output models compact where the summary's cache-reuse form still fits, unless an explicit compaction reserve is selected", () => {
  const registry = source()
  registry.providers.ollama.models.review.outputMode = "manual"
  registry.providers.ollama.models.review.output = 4096
  const config = buildConfig(registry, "/tmp/registry.json", "/tmp")
  assert.equal(config.provider.ollama.models.review.limit.input, 26214, "a fifth, more than its 4,096-token output")
  assert.equal(config.provider.ollama.models.review.limit.output, 4096)
  // The audit's cases: a 131K model imported with an 8,192-token output compacted at 122,880, past the
  // 104,857 where the cache-reuse form fits; at 1M it compacted at 1,040,384.
  for (const [context, trigger] of [[131072, 104857], [1048576, 1015808]]) {
    registry.providers.lan.models.glm = { id: "fixture", context, contextMode: "manual", output: 8192, tools: true }
    const model = buildConfig(registry, "/tmp/registry.json", "/tmp").provider.lan.models.glm
    assert.equal(model.limit.input, trigger, `${context}-token context`)
    assert.equal(model.limit.input, context - summaryOutputTokens(context), "the summary's own reply room stays free")
    assert.equal(model.limit.output, 8192)
  }
  // A large output limit keeps its own room, as the runtime does, up to 32,000 tokens.
  registry.providers.lan.models.glm = { id: "fixture", context: 1048576, contextMode: "manual", output: 65536, tools: true }
  assert.equal(compactionTrigger(registry, registry.providers.lan.models.glm, registry.providers.lan), 1048576 - 32768)
  registry.compaction.reserved = 8192
  assert.equal(buildConfig(registry, "/tmp/registry.json", "/tmp").provider.ollama.models.review.limit.input, 24576)
})

// The audit's case: a new main session's prompt was measured at 29,721 tokens, past the 18,432 where a
// 32,768-token main compacts between turns, so every turn compacted and nothing said why.
test("a launch warns, naming main's model, when a new session's prompt alone reaches where it compacts between turns", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-compaction-prefix-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const registry = source()
  registry.providers.lan.models.small = { id: "small", context: 32768, contextMode: "manual", output: 4096, tools: true }
  registry.main = "lan/small"
  const estimated = await sessionPrefixWarning(registry, directory)
  assert.equal(estimated.text, "Main's model lan/small has a 32,768-token context, and a new session's prompt alone takes about 30,000 tokens (estimated): past 19,660, where NurelCode compacts between turns, so every turn would be compacted and no summary can make room.")
  assert.match(estimated.fix, /\/models/)
  delete registry.providers.lan.models.small.context
  assert.match((await sessionPrefixWarning(registry, directory)).text, /has a 32,768-token context \(not set, so assumed\), /)
  // A 65,536-token model compacts between turns at 39,321: past the estimate, short of a measured prompt.
  registry.providers.lan.models.small.context = 65536
  assert.equal(await sessionPrefixWarning(registry, directory), undefined)
  await mkdir(path.join(directory, ".nurel"))
  const entry = (reference, total, cause = "new-session") => JSON.stringify({ v: 1, at: Date.now() - 1000, session: "ses_1", agent: "nurel", reference, total, reused: 0, cause })
  await writeFile(path.join(directory, ".nurel", "cache-log.jsonl"), `${[entry("lan/small", 41000), entry("lan/small", 52000, "prefix"), entry("lan/glm", 90000)].join("\n")}\n`)
  assert.match((await sessionPrefixWarning(registry, directory)).text, /prompt alone takes 41,000 tokens \(measured\): past 39,321/)
  registry.main = "lan/glm"
  assert.equal(await sessionPrefixWarning(registry, directory), undefined, "a large context is not read for")
  registry.compaction.auto = false
  registry.main = "lan/small"
  assert.equal(await sessionPrefixWarning(registry, directory), undefined, "nothing compacts between turns")
  assert.equal(await sessionPrefixWarning({ providers: {} }, directory), undefined, "no main model")
})

test("compaction.cap holds every model's trigger at or below an absolute count, for metered providers", () => {
  const registry = source()
  registry.compaction.cap = 200000
  const config = buildConfig(registry, "/tmp/registry.json", "/tmp")
  assert.equal(config.provider.lan.models.glm.limit.input, 200000, "a 524,288-token model compacts at the cap")
  assert.equal(config.provider.ollama.models.review.limit.input, 26214, "a smaller trigger stays as it is")
  assert.equal(compactionReport(registry).cap, 200000)
  assert.equal(compactionReport(registry).models.find((model) => model.model === "lan/glm").input, 200000)
  registry.compaction.reserved = 20000
  assert.equal(buildConfig(registry, "/tmp/registry.json", "/tmp").provider.lan.models.glm.limit.input, 200000, "a reserve the user set is capped too")
  for (const cap of [0, -1, 1.5, "1000", null]) assert.throws(() => validateRegistry({ ...source(), compaction: { cap } }), /compaction.cap/)
})

test("discovered allocations remain unknown until verified; stale fallback context cannot reject a valid reserve or trigger early compaction", () => {
  const registry = source()
  delete registry.providers.lan.models.glm.contextMode
  delete registry.providers.ollama.models.review.contextMode
  registry.providers.lan.models.glm.context = 32768
  registry.compaction.reserved = 100000
  assert.doesNotThrow(() => validateRegistry(registry))
  const unknown = buildConfig(registry, "/tmp/registry.json", "/tmp")
  assert.equal(unknown.provider.lan.models.glm.limit.context, 0, "zero disables native threshold compaction until allocation is verified")
  assert.equal(unknown.provider.lan.models.glm.limit.input, undefined)
  registry.providers.lan.models.glm.context = 524288
  registry.providers.ollama.models.review.context = 262144
  const known = buildConfig(registry, "/tmp/registry.json", "/tmp", {}, new Set(["lan/glm", "ollama/review"]))
  assert.equal(known.provider.lan.models.glm.limit.context, 524288)
  assert.equal(known.provider.lan.models.glm.limit.input, 424288)
  registry.providers.ollama.models.review.context = 32768
  assert.throws(() => buildConfig(registry, "/tmp/registry.json", "/tmp", {}, new Set(["lan/glm", "ollama/review"])), /compaction.reserved/)
})

test("compaction CLI reports effective budgets and updates them transactionally without losing pruning settings", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-compaction-cli-"))
  removeLast(t, directory)
  const filename = path.join(directory, "registry.json")
  const registry = source()
  registry.compaction.prune = false
  await saveRegistry(filename, registry)
  const run = (args) => execute(process.execPath, [cli, "--registry", filename, ...args])
  const changed = await run(["compaction", "set", "--auto", "on", "--reserve", "20000"])
  assert.match(changed.stdout, /A running NurelCode applies it once nothing runs/)
  assert.deepEqual((await loadRegistry(filename)).compaction, { auto: true, prune: false, reserved: 20000 })
  const show = JSON.parse((await run(["compaction", "show"])).stdout)
  assert.equal(show.models.find((model) => model.model === "lan/glm").input, 504288)
  assert.equal(show.models.find((model) => model.model === "ollama/review").input, 12768)
  const previous = await readFile(filename, "utf8")
  for (const args of [
    ["compaction", "set", "--auto", "maybe"], ["compaction", "set", "--reserve", "32768"],
    ["compaction", "set", "--reserve", "1e3"], ["compaction", "set"],
    ["compaction", "set", "unexpected", "--auto", "on"], ["generation", "set", "main", "--auto", "off"],
  ]) {
    await assert.rejects(run(args))
    assert.equal(await readFile(filename, "utf8"), previous, `rejected ${args.join(" ")} must preserve exact file bytes`)
  }
  await run(["compaction", "set", "--auto", "off", "--reserve", "default"])
  assert.deepEqual((await loadRegistry(filename)).compaction, { auto: false, prune: false })
})

test("compaction help works without a registry and describes examples and emergency overflow", async () => {
  for (const topic of [[], ["show"], ["set"]]) {
    const help = await execute(process.execPath, [cli, "--registry", "/nonexistent/registry.json", "compaction", ...topic, "-h"])
    assert.match(help.stdout, /Examples:/)
    assert.match(help.stdout, /--reserve/)
    assert.match(help.stdout, /overflow/i)
  }
})

test("CLI accepts a reserve before discovery, labels unknown budgets, and skip-checks cannot turn a fallback into a verified limit", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-compaction-unknown-"))
  removeLast(t, directory)
  const filename = path.join(directory, "registry.json")
  const registry = source()
  delete registry.providers.lan.models.glm.contextMode
  delete registry.providers.ollama.models.review.contextMode
  registry.providers.lan.models.glm.context = 32768
  registry.compaction.auto = true
  await saveRegistry(filename, registry)
  const run = (args) => execute(process.execPath, [cli, "--registry", filename, "--workspace", directory, ...args])
  await run(["compaction", "set", "--reserve", "100000"])
  const show = JSON.parse((await run(["compaction", "show"])).stdout)
  assert.ok(show.models.every((model) => model.context === "discovered at launch"))
  const config = JSON.parse((await run(["config"])).stdout)
  assert.equal(config.provider.lan.models.glm.limit.context, 0)
  assert.equal(config.provider.lan.models.glm.limit.input, undefined)
  const recorded = path.join(directory, "launched.json")
  const executable = path.join(directory, "runtime.cjs")
  // A stand-in for the pinned runtime: a launch refuses a runtime of another generation.
  await writeFile(executable, `#!${process.execPath}
if (process.argv.includes("--version")) { console.log(${JSON.stringify(RUNTIME.version)}); process.exit(0) }
require("node:fs").writeFileSync(${JSON.stringify(recorded)}, process.env.OPENCODE_CONFIG_CONTENT)`, { mode: 0o700 })
  await run(["run", "--skip-checks", "--opencode", executable])
  const launched = JSON.parse(await readFile(recorded, "utf8"))
  assert.equal(launched.provider.ollama.models.review.limit.context, 0)
  assert.equal(launched.provider.ollama.models.review.limit.input, undefined)
})

test("compaction show distinguishes Main's end-of-turn point from the runtime input trigger", () => {
  const registry = source()
  const report = () => compactionReport(registry).models.find(item => item.model === "lan/glm")
  for (const context of [32768, 131072, 200000, 262144, 524288]) {
    registry.providers.lan.models.glm.context = context
    const config = buildConfig(registry, "/tmp/registry.json", "/tmp")
    const cutoff = config.plugin.find(([url]) => url.endsWith("/cut-off-plugin.js"))[1]
    assert.equal(report().midTurnAt, config.provider.lan.models.glm.limit.input)
    assert.equal(report().betweenTurnsAt, cutoff.models["lan/glm"].compactAt)
  }
  assert.equal(report().betweenTurnsAt, 355430)
  registry.compaction = { reserved: 8192, cap: 100000 }
  assert.equal(report().midTurnAt, 100000)
  assert.equal(report().betweenTurnsAt, 75000)
  registry.compaction.auto = false
  assert.equal(report().input, 100000)
  assert.equal(report().midTurnAt, null)
  assert.equal(report().betweenTurnsAt, null)
  registry.compaction.auto = true
  delete registry.providers.lan.models.glm.contextMode
  registry.providers.lan.contextSource = "llama.cpp"
  assert.equal(report().context, "discovered at launch")
  assert.equal(report().midTurnAt, null)
  assert.equal(report().betweenTurnsAt, null)
})
