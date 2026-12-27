import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { buildConfig } from "../src/config.js"
import { saveRegistry } from "../src/registry.js"
import { privateEnvironment } from "../src/privacy.js"
import { CAPABILITIES, transcript } from "../src/engine/index.js"
import { prefixState } from "../src/prefix-trace.js"
import { freePort, seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

test("installed runtime: serialized compaction selects its head, retains the recent turn and carries the prior summary incrementally", { skip: !executable, timeout: 90000 }, (t) =>
  withCompactionSession(t, async ({ project, session, trace, native, turn }) => {
    await turn("Retain this recent evidence.")
    await turn("Compact this session.", true)
    await turn("Newest evidence after compaction.")
    await turn("Compact this session again.", true)
    const inputs = (await readFile(native, "utf8")).trim().split("\n").map(JSON.parse)
    assert.ok(inputs.every((event) => event.directory === project))
    const generations = inputs.filter((event) => event.hook === "generation")
    assert.deepEqual(generations.map((event) => event.agent), ["nurel", "nurel", transcript.summaryAgent, "nurel", transcript.summaryAgent])
    for (const event of generations) {
      assert.equal(transcript.isRunning(event.assistant), true, "the observed native assistant is running at its own header hook")
      assert.equal(event.assistant.parentID, event.messageID)
      assert.equal(event.assistant.sessionID, event.sessionID)
      assert.equal(event.assistant.agent, event.agent)
      assert.equal(event.assistant.providerID, event.model.providerID)
      assert.equal(event.assistant.modelID, event.model.id)
      assert.equal(event.assistant.path.cwd, project)
      assert.equal(transcript.isSummary(event.assistant), event.agent === transcript.summaryAgent)
    }
    const heads = inputs.flatMap((event, index) => event.hook === "compacting" ? [inputs[index + 1]] : [])
    assert.equal(heads.length, 2)
    assert.ok(heads.every((event) => event.hook === "messages"))
    assert.ok(heads.every((event) => event.messages.every((message) => message.info.sessionID === session
      && message.parts.every((part) => part.sessionID === session && part.messageID === message.info.id))))
    assert.deepEqual(heads.map((event) => event.messages.map((message) => message.info.role)), [["user", "assistant"], ["user", "assistant"]])
    assert.equal(heads[0].messages[0].info.id, generations[0].messageID)
    assert.equal(heads[1].messages[0].info.id, generations[1].messageID, "the next head contains the previously retained turn, not the already summarized turn")
    const after = inputs.filter((event) => event.hook === "messages")[3].messages
    assert.ok(after.some((message) => message.info.id === generations[1].messageID), "the recent user remains in the next normal native history")
    assert.ok(after.some((message) => transcript.isSummary(message.info)), "the completed native summary remains distinct from recent evidence")
    assert.ok(!after.some((message) => message.info.id === generations[0].messageID), "the summarized head is retired only after success")
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)
    assert.equal(requests.length, 5, "manual compaction emits one request and adds no synthetic continuation")
    assert.match(JSON.stringify(requests[3].messages), /Retain this recent evidence/)
    // The summarized user message is retired; only the summary's anchor block quotes the user's words.
    const anchored = requests[3].messages.filter((message) => message.role === "assistant" && String(message.content).includes("[NurelCode anchors:"))
    assert.equal(anchored.length, 1, "the completed summary carries one anchor block")
    assert.match(anchored[0].content, /\nUser messages:\n- "Oldest verified finding\."$/)
    assert.doesNotMatch(JSON.stringify(requests[3].messages.filter((message) => !anchored.includes(message))), /Oldest verified finding/)
    assert.match(JSON.stringify(requests[4].messages), /<prior-summary>.*The review is in progress\. Continue from the preserved findings/s,
      "incremental compaction receives the actual completed previous summary")
  }))

// Twenty-nine runtime launches (version + 28 turns), each within its own 15 s limit below: the whole is bounded for a machine that takes 6-7 s a launch under parallel load.
test("installed runtime: instruction notes stay cached at their limit, a revision beyond it goes as the runtime built it, and Native compaction follows", { skip: !executable, timeout: 370000 }, (t) =>
  withCompactionSession(t, async ({ project, session, trace, turn }) => {
    for (const revision of Array.from({ length: 24 }, (_, index) => index + 1))
      await turn(`Continue revision ${revision}.`, false, { system: `Instruction revision ${revision}: preserve the verified findings.` })
    const before = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)
    assert.equal(before.length, 25)
    for (const [index, body] of before.slice(1).entries())
      assert.equal(JSON.stringify(body.messages.slice(0, before[index].messages.length)), JSON.stringify(before[index].messages),
        "each instruction revision extends the completed cached prefix")
    assert.equal((await prefixState(project).loadStability(session)).notes.length, 24)
    const latest = "Instruction revision 25: preserve the verified findings."
    await turn("Apply the latest instruction revision.", false, { system: latest })
    const beyond = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)
    assert.equal(beyond.length, 26, "the revision beyond the limit reaches the provider instead of being refused")
    assert.match(JSON.stringify(beyond.at(-1).messages.filter((message) => message.role === "system")), /Instruction revision 25/)
    assert.deepEqual((await prefixState(project).loadStability(session)).notes, [], "its prompt is frozen anew")
    await turn("Compact the completed history.", true, { system: latest })
    await turn("Continue with the latest instructions.", false, { system: latest })
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)
    assert.equal(requests.length, 28, "the actual Native summary and the resumed normal turn each dispatch once")
    assert.match(JSON.stringify(requests.at(-1).messages), /Instruction revision 25/)
  }, { system: "Instruction revision 0: preserve the verified findings.", timeout: 360000 }))

test("installed runtime: a retained recent turn cannot restore older reasoning omitted from the completed cached prefix", { skip: !executable, timeout: 90000 }, (t) =>
  withCompactionSession(t, async ({ trace, native, turn }) => {
    await turn("Retain this recent evidence.")
    const normal = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)[1]
    assert.ok(normal.messages.every((message) => !message.reasoning_content), "the completed later normal turn omits earlier reasoning")
    await turn("Compact this session.", true)
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)
    assert.equal(requests.length, 3)
    assert.equal(JSON.stringify(requests[2].messages.slice(0, -1)), JSON.stringify(normal.messages.slice(0, -1)),
      "the summary preserves the completed prefix through the selected head, excluding the retained recent user")
    assert.ok(requests[2].messages.every((message) => !message.reasoning_content), "old reasoning never reappears on the provider wire")
    const events = (await readFile(native, "utf8")).trim().split("\n").map(JSON.parse)
    const head = events[events.findIndex((event) => event.hook === "compacting") + 1]
    assert.ok(head.messages.some((message) => message.parts.some((part) => part.type === "reasoning" && part.text === "Original native reasoning remains stored.")),
      "the actual selected native source still retains its original reasoning")
  }, { retention: "current-turn", reasoning: "Original native reasoning remains stored." }))

test("installed runtime: an assistant-only retained tail survives both compactions and preserves the completed prefix", { skip: !executable, timeout: 90000 }, (t) =>
  withCompactionSession(t, async ({ trace, native, turn }) => {
    await turn("Compact the oversized first turn.", true)
    await turn("Keep this recent user turn after the split.")
    await turn("Compact the assistant-only selected head.", true)
    await turn("Continue after both split-tail summaries.")
    const observations = (await readFile(native, "utf8")).trim().split("\n").map(JSON.parse)
    const generations = observations.filter((event) => event.hook === "generation")
    const heads = observations.flatMap((event, index) => event.hook === "compacting" ? [observations[index + 1].messages] : [])
    assert.deepEqual(heads.map((head) => head.map((message) => message.info.role)), [["user"], ["assistant"]],
      "Native splits the first turn and the next head consists only of its retained assistant")
    assert.equal(heads[1][0].info.id, generations[0].assistant.id)
    const normal = observations.filter((event) => event.hook === "messages")[2].messages
    assert.ok(normal.some((message) => message.info.id === generations[0].assistant.id), "the original assistant remains active after the first summary")
    assert.ok(normal.some((message) => message.parts.some((part) => part.type === "compaction" && part.tail_start_id === generations[0].assistant.id)),
      "Native persisted the actual assistant tail boundary")
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)
    assert.equal(requests.length, 5)
    assert.equal(JSON.stringify(requests[1].messages.slice(0, -1)), JSON.stringify(requests[0].messages))
    assert.equal(JSON.stringify(requests[3].messages.slice(0, -1)), JSON.stringify(requests[2].messages.slice(0, -1)))
    assert.match(JSON.stringify(requests[4].messages), /Keep this recent user turn after the split/)
    // The first turn is gone but for what the summary's anchor block quotes of it (src/compaction-anchor.js):
    // its opening words under "Earlier user messages", a fraction of its 16,000 characters.
    const last = JSON.stringify(requests[4].messages)
    assert.equal(last.split("Long initial evidence:").length - 1, 1, "quoted once, in the anchor block")
    assert.match(last, /Earlier user messages \(carried from earlier summaries, oldest first\):\\n- \\\"Long initial evidence:/)
    assert.ok(!last.includes("x".repeat(2000)), "never the turn itself")
  }, { initial: `Long initial evidence: ${"x".repeat(16000)}`, tailBudget: 512 }))

for (const provider of ["lan", "openrouter"]) test(`installed runtime: ${provider} custom compaction retains its exact instruction and Native's incremental context policy`, { skip: !executable, timeout: 90000 }, (t) =>
  withCompactionSession(t, async ({ trace, native, turn }) => {
    await turn("Compact with the custom policy.", true)
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)
    const prompt = "Preserve exact findings, open questions and the next action. Private custom summary policy."
    assert.equal(requests.length, 2)
    assert.match(JSON.stringify(requests[1].messages), /Private custom summary policy/)
    const images = (body) => body.messages.flatMap((message) => Array.isArray(message.content) ? message.content.filter((part) => part.type === "image_url") : [])
    assert.deepEqual(images(requests[1]), images(requests[0]))
    if (provider === "lan") {
      assert.equal(JSON.stringify(requests[1].messages.slice(0, requests[0].messages.length)), JSON.stringify(requests[0].messages))
      assert.equal(requests[1].messages.at(-1).content, prompt, "the first proved custom summary preserves its exact directive after the structured history")
    }
    await turn("New finding for the next custom summary.")
    await turn("Compact with the custom policy again.", true)
    const final = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)
    assert.equal(final.length, 4)
    assert.match(JSON.stringify(final.at(-1).messages), /Private custom summary policy/)
    assert.match(JSON.stringify(final.at(-1).messages), /New finding for the next custom summary/)
    assert.doesNotMatch(JSON.stringify(final.at(-1).messages), /The review is in progress\. Continue from the preserved findings/,
      "Native's custom prompt omits the prior summary; retaining an old pair would change its requested input")
    const observations = (await readFile(native, "utf8")).trim().split("\n").map(JSON.parse)
    assert.equal(observations.filter((event) => event.hook === "compacting").length, 2)
  }, { provider, image: true, prompt: "Preserve exact findings, open questions and the next action. Private custom summary policy." }))

test("installed runtime: custom compaction with a prior summary and a mismatching completed prefix keeps Native's own request", { skip: !executable, timeout: 90000 }, (t) =>
  withCompactionSession(t, async ({ project, trace, turn }) => {
    await turn("Create the first custom summary.", true)
    await turn("Preserve the next completed normal prefix.")
    const folder = path.join(project, ".nurel/summary-prefixes")
    const filename = path.join(folder, (await readdir(folder))[0])
    const saved = JSON.parse(await readFile(filename, "utf8"))
    assert.ok(saved.entry.historyProof?.prior, "the completed normal binds the actual previous Native summary pair")
    saved.entry.historyProof.messages[1] = "0".repeat(64)
    await writeFile(filename, JSON.stringify(saved), { mode: 0o600 })
    const compacted = await turn("Summarize despite a corrupt custom summary prefix.", true)
    assert.deepEqual(compacted.stdout.trim().split("\n").map(JSON.parse).filter((event) => event.type === "error"), [])
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)
    assert.equal(requests.length, 4, "the summary reaches the provider once")
    const conversation = requests.at(-1).messages.filter((message) => message.role !== "system")
    assert.equal(conversation.length, 1, "an unproven prefix goes as Native's own serialized request")
    const text = typeof conversation[0].content === "string" ? conversation[0].content : conversation[0].content.find((part) => part.type === "text").text
    assert.match(text, /Preserve the exact custom findings and next action\./, "with its custom instruction")
    assert.match(text, /The following is the conversation history:/)
  }, { image: true, prompt: "Preserve the exact custom findings and next action." }))

test("installed runtime: a freshly completed metadata-only assistant does not add an empty summary row beyond the cached prefix", { skip: !executable, timeout: 90000 }, (t) =>
  withCompactionSession(t, async ({ trace, native, turn }) => {
    await turn("Compact this session.", true)
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)
    assert.equal(requests.length, 2)
    assert.equal(JSON.stringify(requests[1].messages.slice(0, -1)), JSON.stringify(requests[0].messages),
      "the uncovered metadata-only assistant adds no provider message")
    const events = (await readFile(native, "utf8")).trim().split("\n").map(JSON.parse)
    const head = events[events.findIndex((event) => event.hook === "compacting") + 1]
    const assistant = head.messages.find((message) => message.info.role === "assistant")
    assert.ok(assistant, "the actual native selected head contains the just-completed assistant")
    assert.ok(assistant.parts.every((part) => ["step-start", "step-finish", "patch", "snapshot", "retry"].includes(part.type)))
  }, { empty: true }))

test("installed runtime: attached text evidence retains its actual normal prefix during serialized compaction", { skip: !executable, timeout: 90000 }, (t) =>
  withCompactionSession(t, async ({ trace, native, turn }) => {
    await turn("Compact this session.", true)
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)
    assert.equal(requests.length, 2)
    assert.match(JSON.stringify(requests[0].messages), /Private attached text evidence/)
    assert.equal(JSON.stringify(requests[1].messages.slice(0, requests[0].messages.length)), JSON.stringify(requests[0].messages),
      "the native text/file expansion is identical to the completed normal provider prefix")
    const events = (await readFile(native, "utf8")).trim().split("\n").map(JSON.parse)
    assert.ok(events.some((event) => event.hook === "messages" && event.messages.some((message) =>
      message.parts.some((part) => part.type === "file" && part.mime === "text/plain"))), "the actual native source includes its non-rendering file marker")
  }, { file: true }))

test("installed runtime: a switched model compacts the actual native rendering of the previous model's reasoning", { skip: !executable, timeout: 90000 }, (t) =>
  withCompactionSession(t, async ({ trace, native, turn }) => {
    await turn("Continue with the selected model.", false, { model: "lan/continuation" })
    const normal = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)[1]
    assert.ok(normal.messages.some((message) => message.role === "assistant" && typeof message.content === "string"
      && message.content.includes("Original cross-model reasoning.")), "Native renders earlier-model reasoning as visible text")
    await turn("Compact with the selected model.", true, { model: "lan/continuation" })
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)
    assert.equal(requests.length, 3)
    assert.equal(JSON.stringify(requests[2].messages.slice(0, -1)), JSON.stringify(normal.messages.slice(0, -1)),
      "the selected head retains the actual switched-model prefix, without appending the retained user")
    const generations = (await readFile(native, "utf8")).trim().split("\n").map(JSON.parse).filter((event) => event.hook === "generation")
    assert.deepEqual(generations.map((event) => event.model.id), ["glm", "continuation", "continuation"])
  }, { switchModel: true, reasoning: "Original cross-model reasoning." }))

test("installed runtime: OpenRouter compaction preserves Native's own history, images and incremental instruction without inventing wire parity", { skip: !executable, timeout: 90000 }, (t) =>
  withCompactionSession(t, async ({ project, trace, native, turn }) => {
    await turn("Compact the OpenRouter evidence.", true)
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)
    assert.equal(requests.length, 2)
    // No completed-wire proof on this codec, so the summary is the runtime's own request: without the session's tools.
    assert.equal(requests[1].tools, undefined)
    assert.equal(requests[1].messages.filter((message) => message.role !== "system").length, 1)
    assert.match(JSON.stringify(requests[1].messages), /Original OpenRouter reasoning/)
    const images = (body) => body.messages.flatMap((message) => Array.isArray(message.content) ? message.content.filter((part) => part.type === "image_url") : [])
    assert.equal(images(requests[0]).length, 1)
    assert.deepEqual(images(requests[1]), images(requests[0]), "Native's selected image retains its actual original bytes")
    await turn("Continue the OpenRouter evidence.")
    const folder = path.join(project, ".nurel/summary-prefixes")
    assert.equal(JSON.parse(await readFile(path.join(folder, (await readdir(folder))[0]), "utf8")).entry.historyProof, undefined,
      "an unsupported structured codec never publishes invented completed-wire proof")
    await turn("Compact the OpenRouter evidence again.", true)
    const final = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)
    assert.equal(final.length, 4)
    assert.match(JSON.stringify(final.at(-1).messages), /<prior-summary>.*The review is in progress\. Continue from the preserved findings/s)
    const observations = (await readFile(native, "utf8")).trim().split("\n").map(JSON.parse)
    assert.ok(observations.some((event) => event.hook === "messages" && event.messages.some((message) => message.parts.some((part) =>
      part.type === "reasoning" && part.text === "Original OpenRouter reasoning."))), "the actual Native SDK stored the OpenRouter reasoning")
    const generations = observations.filter((event) => event.hook === "generation")
    assert.ok(generations.every((event) => event.model.api.npm === "@openrouter/ai-sdk-provider"))
    assert.deepEqual(generations.map((event) => event.agent), ["nurel", transcript.summaryAgent, "nurel", transcript.summaryAgent])
  }, { provider: "openrouter", image: true, reasoning: "Original OpenRouter reasoning." }))

for (const failure of ["api", "abort", "crash"]) test(`installed runtime: recovered ${failure} history compacts with the actual completed normal prefix`, { skip: !executable, timeout: 90000 }, (t) =>
  withCompactionSession(t, async ({ trace, native, turn, first }) => {
    const errors = first.stdout.trim().split("\n").filter(Boolean).map(JSON.parse).filter((event) => event.type === "error")
    if (failure === "api") assert.equal(transcript.failure({ role: "assistant", error: errors[0]?.error })?.kind, "api")
    if (failure === "crash") assert.equal(first.code, 23, "only the private fixture process exits at the real Native tool boundary")
    await turn("Recover and continue from the preserved evidence.")
    const normal = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)[1]
    if (failure === "api") assert.ok(normal.messages.every((message) => message.role !== "assistant"), "Native omits its failed API assistant")
    if (failure === "abort") assert.ok(normal.messages.some((message) => message.role === "assistant"
      && message.content === "Partial visible evidence before cancellation." && message.reasoning_content === "Partial native reasoning."),
    "Native preserves visible partial work and reasoning from the aborted assistant")
    // Native's own recovery result for the unfinished tool ("[Tool execution was interrupted]") reaches the model as of unknown
    // outcome (src/resume-plugin.js), in this normal turn and in the summary's prefix alike.
    if (failure === "crash") assert.ok(normal.messages.some((message) => message.role === "tool" && message.tool_call_id === "call_private_crash"
      && /^\[NurelCode\] This call was interrupted before it reported a result, so its outcome is unknown/.test(message.content)),
    "the real unfinished tool's recovery result says its outcome is unknown")
    await turn("Compact the recovered history.", true)
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)
    assert.equal(requests.length, 3)
    assert.equal(JSON.stringify(requests[2].messages.slice(0, -1)), JSON.stringify(normal.messages.slice(0, -1)))
    const messages = (await readFile(native, "utf8")).trim().split("\n").map(JSON.parse).filter((event) => event.hook === "messages")[1].messages
    if (failure !== "crash") assert.ok(messages.some((message) => transcript.failure(message.info)?.kind === (failure === "api" ? "api" : "aborted")),
      "the actual stored Native error determines the rendering, not fixture prompt words")
    // Recorded after every content hook: the stored running tool, never finished (no end time, no completed result), as NurelCode marks it.
    if (failure === "crash") assert.ok(messages.some((message) => message.parts.some((part) => part.type === "tool" && part.callID === "call_private_crash"
      && part.state.status === "error" && part.state.time?.start > 0 && part.state.time.end === undefined && /outcome is unknown/.test(part.state.error))),
    "the source is an actual unfinished Native tool, not an invented completed result")
  }, { failure }))

test("installed runtime: a mismatched cached prefix falls back to Native's own summary request and the session continues", { skip: !executable, timeout: 90000 }, (t) =>
  withCompactionSession(t, async ({ project, trace, turn }) => {
    const folder = path.join(project, ".nurel/summary-prefixes")
    const files = await readdir(folder)
    assert.equal(files.length, 1)
    const filename = path.join(folder, files[0])
    const proof = JSON.parse(await readFile(filename, "utf8"))
    assert.ok(proof.entry.historyProof?.messages.length > 1, "a completed normal request must publish parity evidence")
    proof.entry.historyProof.messages[1] = "0".repeat(64)
    await writeFile(filename, JSON.stringify(proof), { mode: 0o600 })
    const compacted = await turn("Compact this session.", true)
    assert.deepEqual(compacted.stdout.trim().split("\n").map(JSON.parse).filter((event) => event.type === "error"), [], "an unproven prefix is no reason to refuse")
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)
    assert.equal(requests.length, 2, "the summary reaches the provider once")
    const conversation = requests[1].messages.filter((message) => message.role !== "system")
    assert.equal(conversation.length, 1, "Native's own serialized request, not a reconstructed prefix")
    assert.match(conversation[0].content, /<conversation>\n\[User\]: "?Oldest verified finding\./)
    await turn("Continue from the summarized history.")
    const after = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)
    assert.equal(after.length, 3)
    assert.match(JSON.stringify(after[2].messages), /The review is in progress\. Continue from the preserved findings\./, "the next turn continues from the summary")
    assert.match(JSON.stringify(after[2].messages), /Continue from the summarized history/)
  }))

async function withCompactionSession(t, work, options = {}) {
  return withRuntimeFixture({ name: t.name, timeout: options.timeout ?? 85000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    if (CAPABILITIES.compactionInput !== "serialized") { t.skip("The active runtime uses structured full-history compaction"); return }
    for (const folder of ["config", "data", "state", "cache", "home", "project/.opencode"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    const provider = options.provider ?? "lan"
    const attachment = options.file ? "evidence.txt" : options.image ? "evidence.png" : undefined
    if (options.file) await writeFile(path.join(project, "evidence.txt"), "Private attached text evidence.\n")
    if (options.image) await writeFile(path.join(project, "evidence.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64"))
    const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
    registry.specialists = {}
    registry.main = `${provider}/glm`
    registry.providers[provider].baseURL = "http://fixture.invalid/v1"
    registry.compaction = { auto: false, prune: false }
    registry.providers[provider].models.glm = { ...registry.providers.lan.models.glm, id: "fixture-compaction-tail", context: 524288, contextMode: "manual",
      ...(provider === "openrouter" ? { outputMode: "manual", output: 4096 } : {}),
      ...(options.image ? { vision: true } : {}), generation: { reasoningRetention: options.retention ?? "all", repetitionGuard: false } }
    if (options.switchModel) registry.providers.lan.models.continuation = { ...structuredClone(registry.providers.lan.models.glm), offered: true }
    const filename = path.join(directory, "registry.json")
    await saveRegistry(filename, registry)
    const trace = path.join(directory, "requests.jsonl")
    const native = path.join(directory, "native-input.jsonl")
    const credentials = provider === "openrouter" ? { OPENROUTER_API_KEY: "fixture-not-a-real-key" } : undefined
    const environment = (compact, first = false, system = options.system) => {
      const config = buildConfig(registry, filename, project, credentials)
      config.agent.title = { disable: true }
      config.agent.summary = { disable: true }
      config.compaction.tail_turns = 1
      if (options.tailBudget) config.compaction.preserve_recent_tokens = options.tailBudget
      config.plugin.unshift([new URL("./fixtures/summary-cache-provider.js", import.meta.url).href, { trace, compact, provider, reasoning: options.reasoning, empty: options.empty,
        prompt: options.prompt, system,
        ...(first ? { failure: options.failure } : {}) }])
      config.plugin.push([new URL("./fixtures/compaction-input.js", import.meta.url).href, { trace: native }])
      return { ...privateEnvironment(), ...credentials, HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
        XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
        OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }
    }
    const first = await run(executable, ["run", "--format", "json", "--agent", "nurel", ...(attachment ? ["-f", attachment, "--"] : []), options.initial ?? "Oldest verified finding."], { cwd: project, env: environment(false, true) }, { name: "first turn", timeout: 15000, anyExit: Boolean(options.failure) })
    const session = first.stdout.trim().split("\n").filter(Boolean).map(JSON.parse).find((event) => event.sessionID)?.sessionID
      ?? (options.failure === "crash" ? JSON.parse(await readFile(`${trace}.crash`, "utf8")).sessionID : undefined)
    assert.ok(session)
    const turn = (text, compact = false, { model, system, ...execution } = {}) => run(executable, ["run", "--format", "json", "--agent", "nurel", "--session", session, ...(model ? ["--model", model] : []), text],
      { cwd: project, env: environment(compact, false, system) }, { name: compact ? "manual compaction" : "recent turn", timeout: 15000, ...execution })
    const undo = async (messageID) => {
      // Use the same native API as /undo, outside a model turn. Only this private
      // server's child is stopped; the next CLI prompt performs native cleanup.
      const port = await freePort()
      const stop = new AbortController()
      const server = run(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(port)],
        { cwd: project, env: environment(false) }, { name: "native undo server", stop: stop.signal, timeout: 15000 })
        .then((result) => ({ result }), (error) => ({ error }))
      const url = `http://127.0.0.1:${port}/session/${session}?directory=${encodeURIComponent(project)}`
      try {
        const deadline = performance.now() + 7000
        while (!(await fetch(url, { signal: AbortSignal.timeout(500) }).then((response) => response.ok, () => false))) {
          assert.ok(performance.now() < deadline, "the private undo server must become ready")
          await setTimeout(25, undefined, { signal: t.signal })
        }
        const response = await fetch(url.replace("?", "/revert?"), { method: "POST", signal: AbortSignal.timeout(3000),
          headers: { "content-type": "application/json" }, body: JSON.stringify({ messageID }) })
        assert.equal(response.status, 200)
        assert.equal((await response.json()).revert.messageID, messageID)
      } finally {
        stop.abort()
        const ended = await server
        if (ended.error) throw ended.error
      }
    }
    return work({ directory, project, session, trace, native, turn, undo, first })
  })
}
