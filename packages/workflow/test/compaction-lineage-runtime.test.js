import { test } from "node:test"
import assert from "node:assert/strict"
import { access, mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { gatewayThinkingPolicy, thinkingWatch } from "../src/generation.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"
import { CAPABILITIES, transcript } from "../src/engine/index.js"

const executable = process.env.NURELCODE_TEST_OPENCODE
const runtimeTest = (name, options, check) => test(name, options, (t) => withRuntimeFixture({ name, timeout: options.timeout, signal: t.signal, runtime: executable }, (fixture) => check(t, fixture)))

// An overflow replay copies the turn's user only when an earlier real user exists, so
// that scenario runs a plain first turn before the overflowing one.
async function compacted(directory, runChild, scenario = "single") {
  const project = path.join(directory, "project")
  for (const folder of ["config", "data/opencode", "state", "cache", "home", "project/.opencode"]) await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }), { mode: 0o600 })
  await writeFile(path.join(project, "notes.txt"), "fixture notes\n")
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  registry.providers.lan.baseURL = "http://fixture.invalid/v1"
  Object.assign(registry.providers.lan.models.glm, { id: "fixture-compaction", context: 65536, contextMode: "manual" })
  if (scenario === "overflow") {
    registry.providers.lan.models.glm.reasoning = false
    assert.equal(thinkingWatch(registry.providers.lan, registry.providers.lan.models.glm), undefined)
    assert.equal(gatewayThinkingPolicy(registry.providers.lan, registry.providers.lan.models.glm), undefined)
  }
  if (scenario === "emergency") Object.assign(registry.providers.lan.models.glm, {
    context: 50000, reasoning: true, generation: { reasoningRetention: "all", repetitionGuard: false },
  })
  registry.compaction = { auto: true, prune: true }
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  const trace = path.join(directory, `${scenario}.jsonl`)
  const environment = (phase) => {
    const config = buildConfig(registry, filename, project)
    // Title generation runs beside the turn and would be misread as it (see the evidence notes).
    config.agent.title = { disable: true }
    config.plugin.unshift([new URL("./fixtures/compaction-lineage-provider.js", import.meta.url).href, { trace, scenario: phase, file: path.join(project, "notes.txt"), inferenceOff: scenario === "overflow" }])
    return { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }
  }
  const env = environment(scenario)
  const run = async (phase, args) => {
    const result = await runChild(executable, ["run", "--format", "json", "--agent", "nurel", ...args], { cwd: project, stdio: ["ignore", "pipe", "pipe"], env: environment(phase) },
      { name: `compaction-${phase}`, timeout: 30000, anyExit: phase === "overflow" && CAPABILITIES.runErrorExit })
    assert.equal(result.code, phase === "overflow" && CAPABILITIES.runErrorExit ? 1 : 0)
    const errors = result.stdout.trim().split("\n").map(JSON.parse).filter((event) => event.type === "error")
    assert.equal(errors.length, phase === "overflow" ? 1 : 0)
    if (phase === "overflow") assert.equal(transcript.failure({ role: "assistant", error: errors[0].error })?.kind, "overflow")
    return result.stdout
  }
  const first = ["overflow", "emergency"].includes(scenario) ? await run("warmup", ["--", "Hello"]) : await run(scenario, ["--", "Read notes.txt"])
  const sessionID = first.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((event) => event.sessionID)?.sessionID
  if (scenario === "overflow") await run(scenario, ["--session", sessionID, "--", "Read notes.txt"])
  if (scenario === "emergency") {
    // Earlier complete turns, then a turn whose 100,000 characters of current reasoning overfill the
    // cached conversation, so its cache-reuse form cannot fit.
    for (const turn of [1, 2, 3]) await run("warmup", ["--session", sessionID, "--", `Continue warming the session ${turn}`])
    await run(scenario, ["--session", sessionID, "--", "Read notes.txt"])
  }
  // A file, not a pipe: the runtime can exit before a large piped export is flushed.
  const file = path.join(directory, "export.json")
  await runChild("/bin/sh", ["-c", 'exec "$0" export "$1" > "$2"', executable, sessionID, file], { cwd: project, stdio: ["ignore", "pipe", "pipe"], env }, { name: "export", timeout: 15000 })
  const exported = await readFile(file, "utf8")
  const session = JSON.parse(exported.slice(exported.indexOf("{")))
  // The stored summaries the lineage recognizer relies on: finished "stop" with visible text.
  for (const summary of session.messages.filter((message) => message.info.role === "assistant" && message.info.summary === true)) {
    assert.equal(summary.info.finish, "stop")
    assert.ok(summary.parts.some((part) => part.type === "text" && part.text.trim()), "a summary stores visible text")
  }
  const messages = session.messages.map((message) => ({ id: message.info.id, role: message.info.role, parentID: message.info.parentID ?? null, agent: message.info.agent ?? null, mode: message.info.mode ?? null, summary: message.info.summary ?? null, system: Boolean(message.info.system), error: Boolean(message.info.error), parts: message.parts.map((part) => [part.type, part.synthetic ?? false, part.auto ?? null, part.overflow ?? null]) }))
  const events = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  // Diagnostics stay in this run's own fixture directory.
  await writeFile(path.join(directory, `lineage-${scenario}.json`), JSON.stringify({ messages, events }, null, 2))
  return { messages, events, session, project, sessionID }
}

// A frozen system in the agent's prompt reaches every request natively: the compaction guard replays
// the cached prefix into the summary request, and the synthetic continuation turn after it, which
// has no system of its own (its shape below), keeps the agent's prompt.
runtimeTest("installed runtime: a frozen system in the agent's prompt reaches the admitted turn, its summary and its continued turn alike", { skip: !executable, timeout: 90000 }, async (t, { directory, run: runChild }) => {
  const observed = await compacted(path.join(directory, "single"), runChild)
  const fetches = observed.events.filter((event) => event.hook === "fetch")
  assert.deepEqual(fetches.map((event) => [event.summary, event.markerCount]), [[false, 1], [true, 1], [false, 1]], JSON.stringify(observed, null, 1).slice(0, 4000))
  assert.equal(fetches[2].systemHash, fetches[0].systemHash, "the continued turn's system is byte-identical to the admitted turn's")
  assert.deepEqual(observed.events.filter((event) => event.hook === "chat.params").map((event) => event.userSystem), [false, false, false], "no turn user carries a system of its own")
  assert.deepEqual(observed.messages.map((message) => [message.role, message.agent, message.summary === true, message.system, message.parts.filter(([type]) => type !== "step-start" && type !== "step-finish").map(([type, synthetic, auto]) => [type, synthetic, auto])]),
    [["user", "nurel", false, false, [["text", false, null]]], ["assistant", "nurel", false, false, [["tool", false, null]]],
      ["user", "nurel", false, false, [["compaction", false, true]]], ["assistant", "compaction", true, false, [["text", false, null]]],
      ["user", "nurel", false, false, [["text", true, null]]], ["assistant", "nurel", false, false, [["text", false, null]]]])
  const order = observed.events.filter((event) => event.hook !== "chat.message").map((event) => event.hook)
  assert.deepEqual(order, ["system.transform", "chat.params", "fetch", "system.transform", "chat.params", "fetch", "system.transform", "chat.params", "fetch"], "system.transform runs before chat.params for every request")
})

const shape = (messages) => messages.map((message) => [message.role, message.agent, message.summary === true, message.system,
  message.parts.filter(([type]) => type !== "step-start" && type !== "step-finish").map(([type, synthetic, auto]) => `${type}${synthetic ? ":synthetic" : ""}${auto === true ? ":auto" : ""}`).join(",")])

runtimeTest("installed runtime: repeated auto-compactions chain under one admitted user, and each continued turn keeps its system", { skip: !executable, timeout: 120000 }, async (t, { directory, run: runChild }) => {
  const observed = await compacted(path.join(directory, "repeated"), runChild, "repeated")
  assert.deepEqual(shape(observed.messages), [
    ["user", "nurel", false, false, "text"], ["assistant", "nurel", false, false, "tool"],
    ["user", "nurel", false, false, "compaction:auto"], ["assistant", "compaction", true, false, "text"], ["user", "nurel", false, false, "text:synthetic"],
    ["assistant", "nurel", false, false, "tool"], ["assistant", "nurel", false, false, "tool"],
    ["user", "nurel", false, false, "compaction:auto"], ["assistant", "compaction", true, false, "text"], ["user", "nurel", false, false, "text:synthetic"],
    ["assistant", "nurel", false, false, "text"]], JSON.stringify(observed.messages, null, 1).slice(0, 3000))
  const fetches = observed.events.filter((event) => event.hook === "fetch")
  assert.deepEqual(fetches.map((event) => [event.summary, event.markerCount]), [[false, 1], [true, 1], [false, 1], [false, 1], [true, 1], [false, 1]])
  const admitted = fetches[0].systemHash
  assert.deepEqual(fetches.filter((event) => !event.summary).map((event) => event.systemHash), [admitted, admitted, admitted, admitted], "every continued turn carries the admitted turn's exact system")
})

runtimeTest("installed runtime: a provider overflow refusal compacts and replays the turn's user exactly", { skip: !executable, timeout: 120000 }, async (t, { directory, run: runChild }) => {
  const observed = await compacted(path.join(directory, "overflow"), runChild, "overflow")
  const fetches = observed.events.filter((event) => event.hook === "fetch" && event.index !== undefined)
  assert.ok(fetches.length > 0 && fetches.every((event) => event.inferenceHeaders?.thinking === null && event.inferenceHeaders?.tokens === null))
  const responses = observed.events.filter((event) => event.hook === "response")
  assert.ok(responses.some((event) => event.status === 400) && responses.some((event) => event.status === 200))
  assert.ok(responses.every((event) => event.inferenceHeaders.thinking === null && event.inferenceHeaders.tokens === null))
  t.diagnostic(JSON.stringify({ gate: "G9", scenario: "overflow", effectiveInferencePolicyOff: true,
    requests: fetches.map((event) => event.inferenceHeaders), responses: responses.map((event) => ({ status: event.status, headers: event.inferenceHeaders })) }))
  await writeFile(path.join(directory, "overflow-shape.json"), JSON.stringify({ shape: shape(observed.messages), messages: observed.messages, fetches }, null, 2))
  const users = observed.messages.filter((message) => message.role === "user")
  const compaction = users.find((message) => message.parts.some(([type]) => type === "compaction"))
  assert.deepEqual(compaction.parts.map(([type, , auto, overflow]) => [type, auto, overflow]), [["compaction", true, true]], JSON.stringify(shape(observed.messages)))
  const replay = users.at(-1)
  assert.deepEqual([replay.system, replay.parts.map(([type, synthetic]) => [type, synthetic])], [false, [["text", false]]], "the replay copies the turn's real user, which has no system of its own")
  assert.equal(fetches.at(-1).markerCount, 1)
  const final = observed.session.messages.findLast((message) => message.info.role === "assistant")
  assert.equal(transcript.isFinished(final.info), true, "the expected overflow is followed by an actual completed normal assistant")
  assert.ok(final.parts.some((part) => part.type === "text" && part.text === "Done."))
})

runtimeTest("installed runtime: a summary whose cache-reuse form cannot fit goes as the runtime's plain request, writes no reasoning cutoff and completes", { skip: !executable, timeout: 90000 }, async (t, { directory, run: runChild }) => {
  const observed = await compacted(path.join(directory, "emergency"), runChild, "emergency")
  const fetches = observed.events.filter((event) => event.hook === "fetch").slice(-3)
  assert.deepEqual(fetches.map((event) => event.summary), [false, true, false])
  const summary = fetches[1]
  assert.equal(summary.tools, 0, "no carried tools")
  assert.notEqual(summary.systemHash, fetches[0].systemHash, "no carried system prompt")
  assert.equal(summary.marker, false)
  assert.deepEqual(summary.shape.filter((message) => message.role !== "system").map((message) => message.role), ["user"], "the runtime's serialized request")
  assert.equal(summary.reasoning, 0)
  assert.ok(summary.shape.reduce((sum, message) => sum + message.content, 0) < 100000, "the plain request is fitted: the current reasoning does not go whole")
  await assert.rejects(access(path.join(observed.project, ".nurel/reasoning-cutoffs", `${observed.sessionID}.json`)), { code: "ENOENT" }, "no reasoning cutoff is written")
  const stored = observed.session.messages.find((message) => message.info.summary === true)
  assert.ok(stored.parts.some((part) => part.type === "text" && part.text.startsWith("SUMMARY: read the file")), "the summary completes")
  assert.ok(observed.session.messages.some((message) => message.parts.some((part) => part.type === "reasoning" && part.text.length === 100000)), "the original reasoning stays in the native session")
  assert.ok(observed.session.messages.some((message) => message.parts.some((part) => part.type === "text" && part.text === "Done.")), "the native session continues after the summary")
})
