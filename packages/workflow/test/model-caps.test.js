import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn, execFileSync } from "node:child_process"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { servers, metadataTransport } from "./fixtures/server-metadata.js"
import { discover, doctor } from "../src/endpoints.js"
import { outputBudget, recordReasoning, thinkingEvidence, thinks } from "../src/output-budget.js"
import { detectModelChanges, applyModelChanges } from "../src/model-sync.js"
import { addEndpoint, newRegistry } from "../src/endpoint-setup.js"
import { generationReport } from "../src/generation.js"
import { DEFAULT_EFFORT_CAP, connectModels } from "../src/nurel-connect.js"
import { effortLabel, effortLevel, effortProfile } from "../src/effort-policy.js"
import { nodeOptionsHealth, safeNodeOptions } from "../src/node-options.js"
import { continuationArgs, continueRun, limitRun, openRecord, runArgs, runLimits, runOutcomes, runRecord } from "../src/headless-run.js"
import { once } from "node:events"
import { OUTAGE_CONTINUE } from "../src/model-outage.js"
import { CONTEXT_NUDGE, CUT_OFF_NUDGE } from "../src/cut-off.js"
import { loadRegistry, saveRegistry, validateRegistry } from "../src/registry.js"
import { updateEffort } from "../src/effort.js"
import { generationFetch } from "../src/generation-runtime.js"
import { sample, changed, provider as gatewayProvider } from "./fixtures/nurel-gateway.js"
import { removeLast } from "./fixtures/remove-last.js"

const root = fileURLToPath(new URL("../../../", import.meta.url))
const provider = (host) => ({ kind: "openai-compatible", baseURL: `http://${host}/v1`, models: {} })

test("llama.cpp's context is read per slot from /props, or /slots, never from n_ctx_train", async () => {
  const requests = []
  const [ornith] = await discover({ ...provider("ornith.invalid"), contextSource: "llama.cpp" }, {}, metadataTransport(requests))
  // -c 819200 -np 4: each slot holds 204,800, which is what one request gets.
  assert.deepEqual(ornith, { id: "/models/ornith/Ornith-35B-Q8_0.gguf", name: "/models/ornith/Ornith-35B-Q8_0.gguf", context: 204800,
    contextFrom: "llama.cpp /props (per slot)", server: "llama.cpp", reasoning: "llama.cpp chat template", served: { identity: "/models/ornith/Ornith-35B-Q8_0.gguf#db2a70e7341223f5", thinks: true, vision: false } })
  assert.ok(requests.includes("ornith.invalid/props") && !requests.includes("ornith.invalid/slots"), "props answer: slots are not asked")
  // -c 196608 -np 2 on a build whose /props omits the slot context: its slots say 98,304.
  const [m3] = await discover(provider("m3.invalid"), {}, metadataTransport())
  assert.deepEqual([m3.context, m3.contextFrom, m3.reasoning], [98304, "llama.cpp /slots (per slot)", undefined])
  // A server that answers neither still lists its model, with no context to record.
  const silent = await discover(provider("ornith.invalid"), {}, async (url) => new URL(url).pathname === "/v1/models" ? Response.json(servers["ornith.invalid"]["/v1/models"]) : new Response("", { status: 500 }))
  assert.equal(silent[0].context, undefined)
  // Model sync records the per-slot context, with where it was read, over the 32,768 an earlier add saved.
  const registry = validateRegistry({ ...(await newRegistry()), main: "llama/ornith", providers: { llama: { kind: "openai-compatible", baseURL: "http://ornith.invalid/v1", contextSource: "llama.cpp",
    models: { ornith: { id: "/models/ornith/Ornith-35B-Q8_0.gguf", tools: true, context: 32768, outputMode: "server" } } } } })
  const found = detectModelChanges(registry, { llama: { ok: true, models: [ornith] } })
  const synced = applyModelChanges(registry, found.updates)
  assert.deepEqual([synced.providers.llama.models.ornith.context, synced.providers.llama.models.ornith.contextFrom], [204800, "llama.cpp /props (per slot)"])
  assert.deepEqual(generationReport(synced).context, { tokens: 204800, source: "llama.cpp /props (per slot)" })
  assert.equal(generationReport(synced).budgets.coordinator.maxTokens, "65536 (the thinking it may do and the largest file an agent writes in one call, below the model's room)")
  // Adding the server records it the same way.
  const added = addEndpoint(await newRegistry(), { provider: { ...provider("ornith.invalid"), contextSource: "llama.cpp" }, models: [ornith] }).registry
  assert.deepEqual(Object.values(added.providers.ornith.models).map((model) => [model.context, model.contextFrom]), [[204800, "llama.cpp /props (per slot)"]])
})

test("SGLang's context is its KV pool where that is smaller than --context-length, and its key is never kept", async () => {
  const [mimo] = await discover(provider("mimo.invalid"), {}, metadataTransport())
  assert.deepEqual(mimo, { id: "XiaomiMiMo/MiMo-V2-Flash", name: "XiaomiMiMo/MiMo-V2-Flash", context: 322581, contextFrom: "SGLang KV pool (max_total_num_tokens)",
    root: "/models/MiMo-V2-Flash", server: "sglang", reasoning: "SGLang reasoning parser", served: { identity: "/models/MiMo-V2-Flash" } })
  // A pool larger than the context leaves the context; SGLang 0.4 answers /get_server_info.
  const requests = []
  const [pennyroyal] = await discover(provider("pennyroyal.invalid"), {}, metadataTransport(requests))
  assert.deepEqual([pennyroyal.context, pennyroyal.contextFrom, pennyroyal.reasoning], [524288, "sglang /v1/models", undefined])
  assert.ok(requests.includes("pennyroyal.invalid/get_server_info"))
  const [radiance] = await discover(provider("radiance.invalid"), {}, metadataTransport())
  assert.deepEqual([radiance.context, radiance.reasoning], [262144, "Radiance capabilities"])
  assert.doesNotMatch(JSON.stringify([mimo, pennyroyal, radiance]), /sk-sglang-fixture-secret/)
})

test("a model thinks by the registry's word, a gateway's caps, its server, a reply or its effort levels; nothing else guesses", async () => {
  const lan = { kind: "openai-compatible", baseURL: "http://lan.invalid/v1", models: {} }
  const model = { id: "flashnext", tools: true, context: 262144, outputMode: "server" }
  assert.equal(thinks(model, lan), undefined, "an unknown name says nothing")
  assert.equal(thinks({ ...model, reasoning: true }, lan), true)
  assert.equal(thinks({ ...model, reasoning: false, reasoningDetected: { source: "probe reply" }, effort: { levels: ["low", "high"] } }, lan), false, "the registry's reasoning: false wins")
  assert.equal(thinks({ ...model, effort: { levels: ["low", "high"] } }, lan), true)
  assert.equal(thinkingEvidence({ ...model, effort: { levels: ["low", "high"] } }, lan), "named effort levels")
  // A gateway's connect v1 caps.reasoning.default.
  const doc = changed({ qwen27b: { state: "ready", caps: { tools: true, vision: true, embeddings: false, reasoning: { default: true } } } }, { ...sample.roles, main: ["qwen27b"] })
  const main = connectModels(doc).find((entry) => entry.model.id === "@main").model
  assert.deepEqual([main.gateway.reasoning, thinks(main, gatewayProvider()), thinkingEvidence(main, gatewayProvider())], [true, true, "Nurel Connect caps.reasoning"])
  assert.equal(connectModels(sample).find((entry) => entry.model.id === "@main").model.gateway.reasoning, undefined)
  // The servers: a llama.cpp chat template, SGLang's reasoning parser, Radiance's capabilities.
  const registry = validateRegistry({ ...(await newRegistry()), main: "ornith/model", providers: Object.fromEntries(["ornith", "mimo", "radiance", "m3"].map((name) => [name,
    { kind: "openai-compatible", baseURL: `http://${name}.invalid/v1`, ...(["ornith", "m3"].includes(name) ? { contextSource: "llama.cpp" } : {}),
      models: { model: { id: servers[`${name}.invalid`]["/v1/models"].data[0].id, tools: true, outputMode: "server" } } }])),
    specialists: Object.fromEntries(["mimo", "radiance", "m3"].map((name) => [`${name}-review`, { kind: "agent", enabled: true, model: `${name}/model`, description: "Review" }])) })
  const results = await doctor(registry, false, {}, metadataTransport())
  const shown = Object.fromEntries(results.filter((item) => item.reasoning).map((item) => [item.model, item.reasoning.source]))
  assert.deepEqual(shown, { "ornith/model": "llama.cpp chat template", "mimo/model": "SGLang reasoning parser", "radiance/model": "Radiance capabilities" })
  const recorded = recordReasoning(registry, results.filter((item) => item.reasoning))
  assert.deepEqual(recorded.providers.ornith.models.model.reasoningDetected, { source: "llama.cpp chat template" })
  assert.equal(thinks(recorded.providers.m3.models.model, recorded.providers.m3), undefined, "a plain template says nothing")
  assert.deepEqual((await doctor(recorded, false, {}, metadataTransport())).filter((item) => item.reasoning), [], "read again unchanged: nothing to record")
  // What showed it belonged to that model on that server: another server's or model's evidence never lands.
  assert.equal(recordReasoning(registry, [{ model: "m3/model", reasoning: { source: "probe reply", observed: { baseURL: "http://elsewhere.invalid/v1", id: "M3" } } }]).providers.m3.models.model.reasoningDetected, undefined)
  const moved = applyModelChanges(recorded, [{ provider: "ornith", alias: "model", from: recorded.providers.ornith.models.model.id, to: "successor.gguf", name: "Successor", context: 204800, references: [] }])
  assert.equal(moved.providers.ornith.models.model.reasoningDetected, undefined, "a new model is read again")
})

test("a probe's reply with reasoning, or a session's, shows the model thinks", async () => {
  const sse = (events) => new Response(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  const transport = async (url, init) => {
    const target = new URL(url)
    if (target.pathname === "/v1/models") return Response.json({ data: [{ id: "flashnext", owned_by: "vllm", max_model_len: 131072 }] })
    const body = JSON.parse(init.body)
    const marker = /marker: (\S+)/.exec(body.messages[0].content)?.[1] ?? ""
    return sse([{ choices: [{ index: 0, delta: { reasoning: "The user wants the marker." } }] }, { choices: [{ index: 0, delta: { content: marker }, finish_reason: "stop" }] }])
  }
  const registry = validateRegistry({ ...(await newRegistry()), main: "vllm/flashnext", providers: { vllm: { kind: "openai-compatible", baseURL: "http://vllm.invalid/v1", models: { flashnext: { id: "flashnext", tools: true, outputMode: "server", context: 131072 } } } } })
  // The probe under test is the plain one: a registry is refused a main that calls no tools, so the
  // model is marked as one only for that check.
  delete registry.providers.vllm.models.flashnext.tools
  const [result] = await doctor(registry, true, {}, transport)
  assert.deepEqual(result.reasoning, { source: "probe reply", observed: { baseURL: "http://vllm.invalid/v1", id: "flashnext" } })
  // A session's reply: the request path marks a stream with reasoning, which the generation plugin records.
  const records = []
  const wrapped = generationFetch(async () => sse([{ choices: [{ index: 0, delta: { reasoning_content: "Thinking" } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 5, completion_tokens_details: { reasoning_tokens: 4 } } }]), { "vllm/flashnext": { context: 131072 } }, { onTiming: (record) => records.push(record) })
  await (await wrapped("http://vllm.invalid/v1/chat/completions", { method: "POST", headers: { "x-nurel-generation": "vllm/flashnext", "x-nurel-agent": "nurel", "x-session-affinity": "ses_reply" },
    body: JSON.stringify({ model: "flashnext", stream: true, messages: [{ role: "user", content: "Plan" }] }) })).text()
  assert.equal(records.at(-1).reasoned, true)
})

test("the generation plugin records a reply's reasoning for a model nothing said thinks", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-learn-"))
  removeLast(t, folder)
  const filename = path.join(folder, "workflow.json")
  await writeFile(filename, JSON.stringify(validateRegistry({ ...(await newRegistry()), main: "vllm/flashnext",
    providers: { vllm: { kind: "openai-compatible", baseURL: "http://vllm.invalid/v1", models: { flashnext: { id: "flashnext", tools: true, outputMode: "server", context: 131072 } } } } })))
  const { default: generationPlugin } = await import("../src/generation-plugin.js")
  const hooks = await generationPlugin({ directory: folder, client: {} }, { workspace: folder, registry: filename, providers: ["vllm"], roles: { nurel: "coordinator" },
    models: { "vllm/flashnext": { context: 131072, learnsThinking: true } } })
  const config = { provider: { vllm: { models: { flashnext: { id: "flashnext" } }, options: { fetch: async () => new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "Thinking" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } }) } } } }
  await hooks.config(config)
  await (await config.provider.vllm.options.fetch("http://vllm.invalid/v1/chat/completions", { method: "POST", headers: { "x-nurel-generation": "vllm/flashnext", "x-nurel-agent": "nurel", "x-session-affinity": "ses_learn" },
    body: JSON.stringify({ model: "flashnext", stream: true, messages: [{ role: "user", content: "Plan" }] }) })).text()
  const saved = async () => JSON.parse(await readFile(filename, "utf8")).providers.vllm.models.flashnext.reasoningDetected
  for (let waited = 0; !await saved() && waited < 50; waited++) await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(await saved(), { source: "reasoning in a reply" })
})

test("Main uses low for routine work while the direct model keeps its advertised default", async (t) => {
  const doc = changed({ qwen27b: { state: "ready", context: { window: 524288, max_output: 524288 },
    caps: { tools: true, vision: true, embeddings: false, reasoning: { default: true, efforts: ["low", "medium", "high", "max"], [DEFAULT_EFFORT_CAP]: "high" } } } }, { ...sample.roles, main: ["qwen27b"] })
  const entries = connectModels(doc)
  const alias = entries.find((entry) => entry.model.id === "qwen27b").model
  assert.deepEqual(alias.effort, { levels: ["low", "medium", "high", "max"], recommended: "high" })
  assert.equal(DEFAULT_EFFORT_CAP, "defaultEffort")
  const profile = effortProfile(gatewayProvider(), entries.find((entry) => entry.model.id === "@main").model)
  assert.deepEqual([profile.levels, profile.recommended], [["low", "medium", "high", "max"], "low"])
  assert.equal(effortLevel(profile, undefined), "low", "routine Main coordination")
  assert.equal(effortLevel(profile, "max"), "max", "the user's effort set wins")
  assert.equal(effortLevel(profile, "unknown"), "low")
  assert.equal(effortLabel(profile), "default (asks for low)")
  // Levels in the earlier shape still apply; a default effort that is not one of them is ignored.
  assert.deepEqual(connectModels(changed({ qwen36: { caps: { tools: true, reasoning: { levels: ["off", "high"], default: "high" } } } })).find((entry) => entry.model.id === "qwen36").model.effort, { levels: ["off", "high"], default: "high" })
  assert.deepEqual(connectModels(changed({ qwen36: { caps: { tools: true, reasoning: { efforts: ["low", "high"], defaultEffort: "max" } } } })).find((entry) => entry.model.id === "qwen36").model.effort, { levels: ["low", "high"] })
  // The effort plugin asks for it, and for the user's level once set.
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-effort-default-"))
  removeLast(t, folder)
  const filename = path.join(folder, "workflow.json")
  await saveRegistry(filename, { version: 1, main: "nurel/main", specialists: {},
    providers: { nurel: gatewayProvider({ models: { main: entries.find((entry) => entry.model.id === "@main").model } }) } })
  const { default: effortPlugin } = await import("../src/effort-plugin.js")
  const hooks = await effortPlugin({ directory: folder }, { workspace: folder, registry: filename, profiles: { "nurel/main": profile } })
  const sampled = async () => {
    const output = { options: {} }
    await hooks["chat.params"]({ model: { providerID: "nurel", id: "main" }, agent: "nurel" }, output)
    return output.options.reasoningEffort
  }
  assert.equal(await sampled(), "low")
  await updateEffort(filename, { workspace: folder }, "nurel", "max")
  assert.equal(await sampled(), "max")
  assert.equal((await loadRegistry(filename)).effort?.nurel, undefined, "the project's choice keeps the shared default")
})

test("NODE_OPTIONS loses the flags that break fetch, in the launcher script and in Node", async (t) => {
  assert.deepEqual(safeNodeOptions("--jitless"), { value: undefined, removed: ["--jitless"] })
  assert.deepEqual(safeNodeOptions("--max-old-space-size=4096 --jitless --no-expose-wasm --inspect"), { value: "--max-old-space-size=4096 --inspect", removed: ["--jitless", "--no-expose-wasm"] })
  assert.deepEqual(safeNodeOptions("--no-warnings --jitless-ish"), { value: "--no-warnings --jitless-ish", removed: [] })
  assert.deepEqual(safeNodeOptions(undefined), { value: undefined, removed: [] })
  assert.match(nodeOptionsHealth({ NURELCODE_NODE_OPTIONS_REMOVED: "--jitless" }), /^NODE_OPTIONS: --jitless leaves WebAssembly undefined/)
  assert.equal(nodeOptionsHealth({ NODE_OPTIONS: "--no-warnings" }), "")
  // bin/nurelcode, with a stand-in node that prints what it was given.
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-node-options-"))
  removeLast(t, folder)
  await writeFile(path.join(folder, "node"), "#!/bin/sh\nprintf '%s|%s\\n' \"${NODE_OPTIONS-unset}\" \"${NURELCODE_NODE_OPTIONS_REMOVED-unset}\"\n")
  await chmod(path.join(folder, "node"), 0o755)
  const launch = (options) => {
    const result = { stdout: "", stderr: "" }
    const child = spawn("/bin/sh", [path.join(root, "bin", "nurelcode"), "version"], { env: { PATH: `${folder}:/usr/bin:/bin`, ...(options === undefined ? {} : { NODE_OPTIONS: options }) } })
    child.stdout.on("data", (chunk) => { result.stdout += chunk })
    child.stderr.on("data", (chunk) => { result.stderr += chunk })
    return new Promise((resolve) => child.once("close", () => resolve(result)))
  }
  const mixed = await launch("--max-old-space-size=4096 --jitless")
  assert.equal(mixed.stdout, "--max-old-space-size=4096|--jitless\n")
  assert.equal(mixed.stderr.trim().split("\n").length, 1, "one line on stderr")
  assert.match(mixed.stderr, /removed --jitless from NODE_OPTIONS .*WebAssembly undefined, so Node's fetch fails/)
  assert.equal((await launch("--jitless")).stdout, "unset|--jitless\n", "nothing else left: the variable goes")
  assert.deepEqual(await launch("--no-warnings"), { stdout: "--no-warnings|unset\n", stderr: "" })
  // A start that skipped the script: Node itself started without WebAssembly, so NurelCode starts again.
  const direct = execFileSync(process.execPath, [path.join(root, "packages", "workflow", "src", "entry.js"), "--registry", path.join(folder, "none.json"), "version"],
    { env: { ...process.env, NODE_OPTIONS: "--jitless" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
  assert.match(direct, /^NurelCode /)
})

test("a headless run shows reasoning unless asked not to, and its continuation keeps the run's choices", () => {
  assert.deepEqual(runArgs(["run", "--format", "json", "Build it"], true), ["run", "--thinking", "--format", "json", "Build it"])
  assert.deepEqual(runArgs(["run", "--no-thinking", "Build it"], true), ["run", "--no-thinking", "Build it"])
  assert.deepEqual(runArgs(["run", "--thinking=false", "Build it"], true), ["run", "--thinking=false", "Build it"])
  assert.deepEqual(runArgs(["run", "Build it"], false), ["run", "Build it"], "a runtime without the flag gets none")
  const outcome = { sessionID: "ses_run", agent: "nurel", providerID: "llama", modelID: "ornith", cut: "output", continue: true }
  assert.deepEqual(continuationArgs(["run", "--thinking", "--format", "json", "--agent", "nurel", "-f", "spec.md", "--title", "Orrery", "--variant=high", "--dir", "sub", "--auto", "Build the orrery"], outcome),
    ["run", "--agent", "nurel", "--session", "ses_run", "--model", "llama/ornith", "--thinking", "--format", "json", "--variant=high", "--dir", "sub", "--auto", CUT_OFF_NUDGE])
  assert.equal(continuationArgs(["run", "x"], { ...outcome, cut: "context" }).at(-1), CONTEXT_NUDGE)
})

test("a run's cut-off turn is continued once in a run of its own, and a second cut-off ends the launch with code 3", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-continue-"))
  removeLast(t, folder)
  const file = path.join(folder, "outcome.jsonl")
  const note = (id, extra) => ({ sessionID: "ses_run", messageID: id, agent: "nurel", providerID: "llama", modelID: "ornith", finish: "length",
    tokens: { input: 13000, output: 16384, reasoning: 0, cache: { read: 0, write: 0 } }, cut: "output", continue: true, ...extra })
  // A runtime stand-in: it notes the reply it was told to and exits.
  const started = []
  const runtime = (notes) => (args, input) => {
    started.push({ args, input })
    return spawn(process.execPath, ["-e", "require('fs').appendFileSync(process.env.OUTCOME, process.env.NOTE + '\\n')"],
      { stdio: "ignore", env: { ...process.env, OUTCOME: file, NOTE: JSON.stringify(notes.shift()) } })
  }
  const lines = []
  const args = ["run", "--thinking", "--format", "json", "Build the orrery"]
  await writeFile(file, `${JSON.stringify(note("msg_cut"))}\n`)
  const finished = await continueRun({ code: 0, signal: null }, { runtime: runtime([note("msg_done", { finish: "stop", cut: undefined, continue: false })]), outcome: file, args, log: (line) => lines.push(line) })
  assert.deepEqual(started, [{ args: continuationArgs(args, note("msg_cut")), input: "ignore" }])
  assert.deepEqual([finished.code, finished.continued, finished.replies.map((reply) => reply.messageID)], [0, true, ["msg_cut", "msg_done"]])
  assert.match(lines[0], /^NurelCode: Main's reply hit its output limit while still thinking and did nothing; continuing it once\.$/)
  // Cut off again: the run ends there, with a message and code 3.
  await writeFile(file, `${JSON.stringify(note("msg_cut"))}\n`)
  const again = await continueRun({ code: 0, signal: null }, { runtime: runtime([note("msg_again")]), outcome: file, args, log: (line) => lines.push(line) })
  assert.deepEqual([again.code, again.continued], [3, true])
  assert.match(lines.at(-1), /ran out of output again while thinking after its one continuation, so the run stops here \(exit code 3\)/)
  // Nothing to continue: a reply that ended normally, a failed run, or no note at all.
  started.length = 0
  await writeFile(file, `${JSON.stringify(note("msg_done", { finish: "stop", continue: false }))}\n`)
  assert.deepEqual((await continueRun({ code: 0, signal: null }, { runtime: runtime([]), outcome: file, args })).continued, false)
  await writeFile(file, `${JSON.stringify(note("msg_cut"))}\n`)
  assert.equal((await continueRun({ code: 1, signal: null }, { runtime: runtime([]), outcome: file, args })).code, 1)
  assert.deepEqual(await runOutcomes(path.join(folder, "missing.jsonl")), [])
  assert.deepEqual(started, [])
})

test("a run's turn a model outage ended is continued in runs of its own after growing waits, as often as the outage takes, then ends as any turn", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-outage-run-"))
  removeLast(t, folder)
  const file = path.join(folder, "outcome.jsonl")
  const note = (id, extra) => ({ sessionID: "ses_run", messageID: id, agent: "nurel", providerID: "gw", modelID: "main", finish: null, tokens: null, continue: false, ...extra })
  const started = []
  const runtime = (notes) => (args, input) => {
    started.push({ args, input })
    return spawn(process.execPath, ["-e", "require('fs').appendFileSync(process.env.OUTCOME, process.env.NOTE + '\\n')"],
      { stdio: "ignore", env: { ...process.env, OUTCOME: file, NOTE: JSON.stringify(notes.shift()) } })
  }
  const waits = []
  const lines = []
  const args = ["run", "--format", "json", "Build the hangar"]
  await writeFile(file, `${JSON.stringify(note("msg_lost", { outage: { kind: "broken" } }))}\n`)
  // The runtime's run exits non-zero on the failed turn; the next try fails in the engine; the one after answers.
  const finished = await continueRun({ code: 1, signal: null }, { runtime: runtime([note("msg_failed", { outage: { kind: "engine", code: "upstream_error" } }), note("msg_done", { finish: "stop" })]),
    outcome: file, args, log: (line) => lines.push(line), wait: async (ms) => { waits.push(ms) } })
  assert.deepEqual(waits, [5000, 10000], "the wait grows while the model stays down")
  assert.deepEqual(started.map((run) => run.args.at(-1)), [OUTAGE_CONTINUE, OUTAGE_CONTINUE])
  assert.deepEqual(started[0].args.slice(0, 5), ["run", "--agent", "nurel", "--session", "ses_run"])
  assert.deepEqual([finished.code, finished.continued, finished.replies.map((reply) => reply.messageID)], [0, true, ["msg_lost", "msg_failed", "msg_done"]])
  assert.equal(lines[0], "NurelCode: the model failed main's reply (broken); continuing the run in 5 s, for as long as it is down (try 1 of 30).")
  assert.match(lines[1], /\(upstream_error\); continuing the run in 10 s, for as long as it is down \(try 2 of 30\)\.$/)
  // A continuation whose runtime noted nothing (it did not start) ends the launch with its own result.
  started.length = 0
  await writeFile(file, `${JSON.stringify(note("msg_lost", { outage: { kind: "broken" } }))}\n`)
  const silent = (args, input) => { started.push({ args, input }); return spawn(process.execPath, ["-e", "process.exit(7)"], { stdio: "ignore" }) }
  const dead = await continueRun({ code: 1, signal: null }, { runtime: silent, outcome: file, args, wait: async () => {} })
  assert.deepEqual([dead.code, started.length], [7, 1])
  // A run its user stopped (a signal) is never continued.
  started.length = 0
  await writeFile(file, `${JSON.stringify(note("msg_lost", { outage: { kind: "broken" } }))}\n`)
  assert.equal((await continueRun({ code: null, signal: "SIGINT" }, { runtime: runtime([]), outcome: file, args, wait: async () => {} })).signal, "SIGINT")
  assert.deepEqual(started, [])
})

test("a headless run has a ceiling: an outage is continued at most its tries, no continuation passes its wall-clock end, and a run at that end is stopped", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-run-limits-"))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const file = path.join(folder, "outcome.jsonl")
  const note = (id, extra) => ({ sessionID: "ses_run", messageID: id, agent: "nurel", providerID: "gw", modelID: "main", finish: null, tokens: null, continue: false, ...extra })
  const down = (id) => note(id, { outage: { kind: "engine", code: "upstream_error" } })
  const started = []
  const runtime = (args) => {
    started.push(args)
    return spawn(process.execPath, ["-e", "require('fs').appendFileSync(process.env.OUTCOME, process.env.NOTE + '\\n')"],
      { stdio: "ignore", env: { ...process.env, OUTCOME: file, NOTE: JSON.stringify(down(`msg_${started.length}`)) } })
  }
  const args = ["run", "--format", "json", "Build the hangar"]
  // A model that never comes back: two continuations, then the run ends with code 3.
  const lines = []
  await writeFile(file, `${JSON.stringify(down("msg_lost"))}\n`)
  const capped = await continueRun({ code: 1, signal: null }, { runtime, outcome: file, args, log: (line) => lines.push(line), wait: async () => {}, limits: runLimits({ outageTries: "2" }) })
  assert.deepEqual([capped.code, capped.continued, started.length], [3, true, 2])
  assert.match(lines.at(-1), /^NurelCode: the run continued 2 times through one model outage \(upstream_error\) and the model is still down, so it stops here \(exit code 3\)\. Raise the limit with nurelcode run --run-minutes or --outage-tries/)
  // A wait that would pass the run's end is not begun; nor is a cut-off continuation past it.
  started.length = 0
  await writeFile(file, `${JSON.stringify(down("msg_lost"))}\n`)
  const late = await continueRun({ code: 1, signal: null }, { runtime, outcome: file, args, log: (line) => lines.push(line), wait: async () => {}, limits: { ...runLimits({ minutes: "1" }), until: Date.now() + 1000 } })
  assert.deepEqual([late.code, started.length], [3, 0])
  assert.match(lines.at(-1), /would pass its 1-minute limit waiting for the model/)
  await writeFile(file, `${JSON.stringify(note("msg_cut", { cut: "output", continue: true }))}\n`)
  assert.deepEqual([(await continueRun({ code: 0, signal: null }, { runtime, outcome: file, args, log: (line) => lines.push(line), limits: { ...runLimits(), until: Date.now() - 1 } })).code, started.length], [3, 0])
  // The run's own runtime process ended at the limit: code 3 and why, never a continuation.
  assert.equal((await continueRun({ code: null, signal: "SIGTERM", limited: true }, { runtime, outcome: file, args, log: (line) => lines.push(line), limits: runLimits({ minutes: "5" }) })).code, 3)
  assert.match(lines.at(-1), /reached its 5-minute limit/)
  // A runtime still running at the end is stopped there.
  const hung = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
  t.after(() => hung.kill("SIGKILL"))
  limitRun(hung, Date.now() + 200)
  const [, signal] = await once(hung, "close")
  assert.deepEqual([signal, hung.limited], ["SIGTERM", true])
  assert.throws(() => runLimits({ minutes: "0" }), /Invalid --run-minutes/)
  assert.throws(() => runLimits({ outageTries: "many" }), /Invalid --outage-tries/)
})

test("a run's record keeps what makes runs comparable and nothing secret", async (t) => {
  const registry = validateRegistry({ ...(await newRegistry()), main: "llama/ornith", effort: { nurel: "high" }, providers: {
    llama: { kind: "openai-compatible", baseURL: "http://ornith.invalid/v1", contextSource: "llama.cpp", apiKeyEnv: "ORNITH_KEY",
      models: { ornith: { id: "/models/ornith/Ornith-35B-Q8_0.gguf", tools: true, context: 204800, contextFrom: "llama.cpp /props (per slot)", outputMode: "server",
        reasoningDetected: { source: "llama.cpp chat template" }, body: { api_key: "sk-body-secret", chat_template_kwargs: { enable_thinking: true } },
        effort: { levels: ["low", "high"] } } } } } })
  const replies = [{ sessionID: "ses_run", messageID: "msg_cut", agent: "nurel", providerID: "llama", modelID: "ornith", finish: "length", tokens: { input: 13000, output: 16384 }, cut: "output", continue: true },
    { sessionID: "ses_run", messageID: "msg_done", agent: "nurel", providerID: "llama", modelID: "ornith", finish: "stop", tokens: { input: 30000, output: 900 }, continue: false }]
  const record = runRecord({ registry, versions: { nurelcode: "0.7.0", runtime: "1.19.4" }, args: ["run", "--thinking", "Build it"],
    checks: [{ model: "llama/ornith", ok: true }], limits: [{ model: "llama/ornith", context: 204800, source: "llama.cpp /slots (per slot)" }], replies, continued: true, exitCode: 0, at: new Date(0) })
  const text = JSON.stringify(record)
  assert.doesNotMatch(text, /sk-body-secret/)
  assert.equal(record.registry.providers.llama.apiKeyEnv, "ORNITH_KEY", "a key is named by its variable")
  assert.equal(record.registry.providers.llama.models.ornith.body.api_key, "[removed]")
  assert.deepEqual(record.versions, { nurelcode: "0.7.0", runtime: "1.19.4" })
  assert.equal(record.generation.model, "llama/ornith")
  assert.deepEqual(record.servers, [{ model: "llama/ornith", upstream: "/models/ornith/Ornith-35B-Q8_0.gguf", kind: "openai-compatible", host: "ornith.invalid",
    context: { tokens: 204800, source: "llama.cpp /slots (per slot)" }, serverOutput: null, thinking: { thinks: true, from: "llama.cpp chat template", cap: null, dialect: "unverified" },
    effort: { levels: ["low", "high"] }, check: { ok: true } }])
  assert.deepEqual(record.outcome.last, { finish: "stop", tokens: { input: 30000, output: 900 } })
  assert.deepEqual([record.outcome.exitCode, record.outcome.continued, record.outcome.replies.length], [0, true, 2])
  // Saved beside the transcript, as the run printed it.
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-record-"))
  removeLast(t, folder)
  const recording = await openRecord(path.join(folder, "run-1"), ["run", "--format", "json", "Build it"])
  recording.transcript.write('{"type":"text"}\n')
  await recording.save(record)
  assert.equal(await readFile(path.join(folder, "run-1", "transcript.jsonl"), "utf8"), '{"type":"text"}\n')
  assert.deepEqual(JSON.parse(await readFile(path.join(folder, "run-1", "record.json"), "utf8")), record)
})

test("generation show says where each number comes from", async () => {
  const registry = validateRegistry({ ...(await newRegistry()), main: "llama/ornith", providers: {
    llama: { kind: "openai-compatible", baseURL: "http://ornith.invalid/v1", contextSource: "llama.cpp",
      models: { ornith: { id: "ornith.gguf", tools: true, context: 204800, contextFrom: "llama.cpp /props (per slot)", outputMode: "server", serverOutput: 65536 } } } } })
  const report = generationReport(registry)
  assert.deepEqual(report.context, { tokens: 204800, source: "llama.cpp /props (per slot)" })
  assert.deepEqual(report.serverOutput, { tokens: 65536, source: "llama.cpp /props n_predict" })
  assert.deepEqual(report.thinks, { value: "unknown", source: "nothing says; budgeted as generously as a thinking model" })
  assert.deepEqual(report.room, { tokens: 65536, reserve: 4096, note: "less each request's prompt" })
  assert.equal(report.budgets.coder.maxTokens, "49152 (the thinking it may do and the largest file an agent writes in one call, below the model's room)")
  assert.equal(report.budgets.reviewer.maxTokens, "up to the model's room (65536 tokens now)")
  assert.equal(outputBudget(registry.providers.llama.models.ornith, "coder", registry.providers.llama).maxTokens, 49152)
})
