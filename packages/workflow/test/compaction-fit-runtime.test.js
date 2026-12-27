import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { gatewayThinkingPolicy, thinkingWatch } from "../src/generation.js"
import { saveRegistry } from "../src/registry.js"
import { privateEnvironment } from "../src/privacy.js"
import { CAPABILITIES, transcript } from "../src/engine/index.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

for (const refuseFirstSummary of [false, true]) test(`installed runtime: automatic compaction at81percent fits a huge recent tool result${refuseFirstSummary ? " and recovers after a failed summary without undo" : " and continues the task"}`, { skip: !executable, timeout: 250000 }, (t) =>
  // Fifteen runtime launches, each within its own limit below: the whole is bounded for a machine that takes 7 s a launch.
  withRuntimeFixture({ name: t.name, timeout: 240000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    if (CAPABILITIES.compactionInput !== "serialized") { t.skip("This scenario exercises the pinned serialized-summary contract"); return }
    for (const folder of ["config", "data", "state", "cache", "home", "project/.opencode"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory, process.env.NURELCODE_TEST_PLUGIN_MODULES ? [process.env.NURELCODE_TEST_PLUGIN_MODULES] : undefined)
    const project = path.join(directory, "project")
    const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
    registry.specialists = {}
    registry.providers.lan.baseURL = "http://fixture.invalid/v1"
    registry.providers.lan.models.glm = { ...registry.providers.lan.models.glm, id: "fixture-auto-fit", context: 262144, contextMode: "manual",
      reasoning: true, generation: { reasoningRetention: "all", repetitionGuard: false, thinkingTokens: "server" } }
    assert.deepEqual(thinkingWatch(registry.providers.lan, registry.providers.lan.models.glm), {})
    assert.equal(gatewayThinkingPolicy(registry.providers.lan, registry.providers.lan.models.glm), undefined)
    registry.compaction = { auto: true, prune: false, reserved: 52429 }
    const filename = path.join(directory, "registry.json")
    const trace = path.join(directory, "requests.jsonl")
    await saveRegistry(filename, registry)
    const environment = (phase) => {
      const config = buildConfig(registry, filename, project)
      config.agent.title = { disable: true }
      config.agent.summary = { disable: true }
      if (refuseFirstSummary) {
        config.compaction.tail_turns = 1
        config.compaction.preserve_recent_tokens = 16000
      }
      config.plugin.unshift([new URL("./fixtures/compaction-fit-provider.js", import.meta.url).href, { trace, phase, refuseFirstSummary }])
      return { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
        XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
        OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config), NUREL_NATIVE_PHASE: phase }
    }
    const warm = await run(executable, ["run", "--format", "json", "--agent", "nurel", `OLDEST-VERIFIED-FINDING-126. Original evidence: ${"a".repeat(refuseFirstSummary ? 16000 : 32000)}`],
      { cwd: project, env: environment("warm") }, { name: "oldest completed turn before retained tail", timeout: 20000, stdout: "file" })
    const previous = warm && warm.stdout.trim().split("\n").filter(Boolean).map(JSON.parse).find((event) => event.sessionID)?.sessionID
    assert.ok(previous)
    const warmups = []
    if (!refuseFirstSummary) for (const turn of Array.from({ length: 11 }, (_, index) => index + 1))
      warmups.push(await run(executable, ["run", "--format", "json", "--agent", "nurel", "--session", previous, `WARM-TURN-${turn}-VERIFIED. Earlier authored evidence: ${"w".repeat(32000)}`],
        { cwd: project, env: environment("warm") }, { name: `real earlier conversation turn ${turn}`, timeout: 20000, stdout: "file" }))
    const authored = !refuseFirstSummary ? JSON.parse((await run(executable, ["export", previous], { cwd: project, env: environment("authored") },
      { name: "export original multi-turn conversation", timeout: 10000, stdout: "file" })).stdout) : undefined
    const initial = await run(executable, ["run", "--format", "json", "--agent", "nurel", ...previous ? ["--session", previous] : [], refuseFirstSummary ? "Gather the recent evidence and finish the original task." : "RECENT-USER-FIRST-CYCLE. Gather the recent evidence and finish the original task."],
      { cwd: project, env: environment("initial") }, { name: "actual automatic compaction", timeout: 30000, anyExit: true, stdout: "file" })
    const events = initial.stdout.trim().split("\n").filter(Boolean).map(JSON.parse)
    const session = events.find((event) => event.sessionID)?.sessionID
    assert.ok(session)
    const before = refuseFirstSummary ? JSON.parse((await run(executable, ["export", session], { cwd: project, env: environment("before-retry") },
      { name: "export failed automatic summary before retry", timeout: 10000, stdout: "file" })).stdout) : undefined
    const resumed = refuseFirstSummary ? await run(executable, ["run", "--format", "json", "--agent", "nurel", "--session", session, "Continue the original task and keep its oldest verified finding."],
      { cwd: project, env: environment("resume") }, { name: "retry automatic compaction without undo", timeout: 30000, anyExit: true, stdout: "file" }) : undefined
    const afterFirst = !refuseFirstSummary ? JSON.parse((await run(executable, ["export", session], { cwd: project, env: environment("after-first") },
      { name: "export first completed automatic cycle", timeout: 10000, stdout: "file" })).stdout) : undefined
    const second = !refuseFirstSummary ? await run(executable, ["run", "--format", "json", "--agent", "nurel", "--session", session,
      "RECENT-USER-SECOND-CYCLE. Continue the original task with more live evidence and the ordinary output limit."],
      { cwd: project, env: environment("second") }, { name: "second automatic compaction with default tool output", timeout: 30000, anyExit: true, stdout: "file" }) : undefined
    const exported = JSON.parse((await run(executable, ["export", session], { cwd: project, env: environment("export") }, { name: "export original Native records", timeout: 10000, stdout: "file" })).stdout)
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)
    await writeFile(path.join(directory, "observation.json"), JSON.stringify({ warm, warmups, authored, initial, before, resumed, afterFirst, second, exported, requests }, null, 2))
    const markers = exported.messages.flatMap((message) => message.parts.filter((part) => part.type === "compaction"))
    assert.ok(markers.length > 0 && markers.every((part) => part.auto === true), "Native's own automatic loop creates every marker; no hook injects one")
    const original = exported.messages.flatMap((message) => message.parts).find((part) => part.type === "tool" && part.tool === "workflow_fixture_evidence")
    assert.ok(original.state.output === `RECENT-LARGE-TOOL-EVIDENCE\n${"x".repeat(refuseFirstSummary ? 30000 : 1000000)}\nEND-OF-RECENT-EVIDENCE`, "the complete original tool result stays stored")
    assert.ok(requests.some((entry) => entry.hook === "provider" && !entry.summary && entry.promptTokens === 212600), "the real turn reports81.1percent of its256Kcontext before the tool returns")
    if (refuseFirstSummary) {
      assert.ok(markers.some((part) => part.tail_start_id), "the failed automatic summary retains a real tail, reproducing the hidden-head contract")
      assert.equal(initial.code, 1)
      assert.match(JSON.stringify(events.filter((event) => event.type === "error")), /Private first automatic summary refusal/)
      assert.equal(resumed.code, 0, resumed.stderr.slice(0, 1000))
      assert.deepEqual(resumed.stdout.trim().split("\n").filter(Boolean).map(JSON.parse).filter((event) => event.type === "error"), [])
      assert.ok(exported.messages.some((message) => transcript.isSummary(message.info) && message.info.error), "the original failed Native summary remains stored")
      for (const message of before.messages)
        assert.deepEqual(exported.messages.find((other) => other.info.id === message.info.id), message, "every original Native conversation, failed summary and marker record stays unchanged")
    }
    if (!refuseFirstSummary) {
      assert.equal(initial.code, 0, JSON.stringify(events.filter((event) => event.type === "error")))
      assert.deepEqual(events.filter((event) => event.type === "error"), [])
    }
    if (!refuseFirstSummary) {
      assert.equal(warmups.length, 11)
      assert.equal(authored.messages.filter((message) => message.info.role === "user").length, 12, "twelve actual authored turns precede compaction")
      assert.equal(markers.length, 2, "the same live conversation automatically compacts twice")
      assert.equal(second.code, 0, second.stderr.slice(0, 1000))
      assert.deepEqual(second.stdout.trim().split("\n").filter(Boolean).map(JSON.parse).filter((event) => event.type === "error"), [])
      for (const snapshot of [afterFirst, exported]) for (const message of authored.messages)
        assert.deepEqual(snapshot.messages.find((other) => other.info.id === message.info.id), message, "every earlier authored record survives both cycles unchanged")
      for (const message of afterFirst.messages)
        assert.deepEqual(exported.messages.find((other) => other.info.id === message.info.id), message, "the first cycle's original evidence and completed summary stay unchanged")
      const spilled = exported.messages.flatMap((message) => message.parts).find((part) => part.type === "tool" && part.callID === "call_large_evidence_second")
      assert.equal(spilled.state.status, "completed")
      assert.equal(spilled.state.metadata.truncated, true, "Native's ordinary default really truncates the second live megabyte")
      assert.ok(spilled.state.output.length < 1000000)
      assert.ok(path.resolve(spilled.state.metadata.outputPath).startsWith(`${directory}${path.sep}`), "the spill belongs to this private fixture")
      assert.equal(await readFile(spilled.state.metadata.outputPath, "utf8"), `RECENT-LARGE-TOOL-EVIDENCE\n${"x".repeat(1000000)}\nEND-OF-RECENT-EVIDENCE`, "the default-limit spill retains the complete emitted evidence")
      assert.ok(requests.some((entry) => entry.hook === "configuration" && entry.phase === "second" && entry.toolOutput === null), "the second cycle has no fixture tool-output override")
      for (const [phase, recent] of [["initial", "FIRST"], ["second", "SECOND"]]) {
        const turns = requests.filter((entry) => entry.hook === "provider" && entry.phase === phase)
        assert.equal(turns.filter((entry) => entry.summary).length, 1)
        const continued = turns.slice(turns.findIndex((entry) => entry.summary) + 1).find((entry) => !entry.summary)
        assert.ok(continued && JSON.stringify(continued.body.messages).includes(`RECENT-USER-${recent}-CYCLE`), "the most recent authored instruction is retained in the continued turn")
      }
    }
    assert.ok(requests.filter((entry) => ["provider", "response"].includes(entry.hook)).every((entry) => entry.inferenceHeaders.thinking === null && entry.inferenceHeaders.tokens === null))
    t.diagnostic(JSON.stringify({ gate: "G0/G2/G3", fixture: directory, refusedFirstSummary: refuseFirstSummary, warmTurns: refuseFirstSummary ? 1 : 12, automaticMarkers: markers.length }))
    const summaries = requests.filter((entry) => entry.hook === "provider" && entry.summary)
    assert.ok(summaries.length > 0)
    for (const entry of summaries) {
      assert.ok(JSON.stringify(entry.body).length < 262144 * 3, "the emitted ASCII fixture request fits the context at the uncalibrated3characters/token fallback")
      const pending = new Set()
      for (const message of entry.body.messages) {
        if (message.role === "tool") {
          assert.ok(pending.delete(message.tool_call_id), "each summary tool result keeps its preceding call")
          continue
        }
        assert.equal(pending.size, 0, "a new message never strands a previous tool call")
        for (const call of message.tool_calls ?? []) pending.add(call.id)
      }
      assert.equal(pending.size, 0)
    }
    assert.ok(summaries.every((entry) => JSON.stringify(entry.body.messages).includes("OLDEST-VERIFIED-FINDING-126")), "the oldest authored finding reaches every attempted provider summary")
    assert.ok(exported.messages.some((message) => transcript.isSummary(message.info) && !message.info.error && transcript.isComplete(message.info)))
    assert.ok(exported.messages.some((message) => message.info.role === "assistant" && !message.info.summary && message.parts.some((part) => part.type === "text" && part.text === "Done after automatic compaction.")), "the original task continues after the actual Native summary")
  }))
