import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { compactionTrigger } from "../src/compaction.js"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

// Ported from reports/compaction-contracts.test.mjs, written for runtime 1.4.3 and never part of npm
// test: the runtime's compaction, through NurelCode's plugins, keeps the history unless a complete,
// visible summary succeeds. It runs on NURELCODE_TEST_OPENCODE, else the private runtime setup
// installed, and skips without either. Deadlines are generous: these runs start the runtime two or
// three times each, and a loaded machine starts it slowly.
const PINNED = fileURLToPath(new URL("../../../.nurel/runtime/node_modules/opencode-ai/bin/opencode.exe", import.meta.url))
const executable = process.env.NURELCODE_TEST_OPENCODE ?? (existsSync(PINNED) ? PINNED : undefined)

// On 1.4.3 a provider's overflow was compacted with automatic compaction off too; 1.19.4 ends the turn
// on the overflow error instead, so that case runs once, and its history must survive for a resume.
for (const overflow of [false, true]) for (const mode of overflow ? ["stop"] : ["length", "reasoning", "empty", "stop", "error", "below", "above", "unknown"]) {
  test(overflow ? "runtime overflow with automatic compaction off: the turn ends on the overflow, nothing compacts, and a resume keeps the history"
    : `runtime automatic compaction, ${mode}: the history stays unless a complete visible summary succeeds`,
    { skip: !executable && "no runtime is installed (./setup.sh)", timeout: 240000 }, (t) =>
      withRuntimeFixture({ name: `compaction-contract-${overflow ? "overflow-" : ""}${mode}`, timeout: 235000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
        for (const folder of ["config", "data/opencode", "state", "cache", "home", "project/.opencode"]) await mkdir(path.join(directory, folder), { recursive: true })
        await seedRuntimePlugins(directory)
        const project = path.join(directory, "project")
        await writeFile(path.join(project, "evidence.txt"), "IMPORTANT_EVIDENCE_FROM_TOOL\n")
        await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
        const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
        for (const item of Object.values(registry.specialists)) item.enabled = false
        registry.compaction = { auto: !overflow, prune: false }
        registry.providers.lan.baseURL = "http://fixture.invalid/v1"
        Object.assign(registry.providers.lan.models.glm, { id: "fixture", context: 8192, contextMode: "manual", output: 1024, outputMode: "server", serverOutput: -1, generation: { repetitionGuard: false } })
        if (mode === "unknown") delete registry.providers.lan.models.glm.contextMode
        // The first step's usage: just under or over where the runtime compacts this model, or near the full context.
        const trigger = compactionTrigger({ ...registry, compaction: { auto: true } }, registry.providers.lan.models.glm, registry.providers.lan, true)
        const usage = (prompt, completion) => ({ prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion })
        const counted = mode === "below" ? usage(trigger - 600, 100) : mode === "above" ? usage(trigger + 400, 100) : usage(7500, 660)
        const config = buildConfig(registry, path.join(directory, "registry.json"), project)
        config.agent.title = { disable: true }
        config.agent.summary = { disable: true }
        const trace = path.join(directory, "requests.jsonl")
        const fixture = [new URL("./fixtures/compaction-contracts-provider.js", import.meta.url).href, { trace, project, mode, overflow, usage: counted }]
        config.plugin.unshift(fixture)
        const env = { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"),
          XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }
        const result = await run(executable, ["run", "--format", "json", "--agent", "nurel", "USER_GOAL: inspect evidence.txt, retain IMPORTANT_EVIDENCE, and finish."], { cwd: project, env },
          { name: "first run", timeout: 90000, anyExit: true, stdout: "file" })
        const entries = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
        const requests = entries.filter((entry) => entry.type === "request")
        const summaries = entries.filter((entry) => entry.type === "response" && entry.summary)
        const has = (body, text) => JSON.stringify(body?.messages ?? []).includes(text)
        if (["below", "unknown"].includes(mode)) {
          assert.equal(summaries.length, 0, "below the trigger, or with an unknown context, nothing compacts")
          assert.equal(requests.length, 2)
          assert.ok(has(requests.at(-1).body, "IMPORTANT_EVIDENCE_FROM_TOOL"))
          return
        }
        const compacted = entries.filter((entry) => entry.type === "runtime-event" && entry.event.type === "session.compacted").length
        const expectedSummaries = overflow ? 0 : ["reasoning", "empty"].includes(mode) ? 2 : 1
        assert.equal(summaries.length, expectedSummaries, overflow ? "automatic compaction off: an overflow is not compacted either"
          : expectedSummaries === 2 ? "an empty or reasoning-only summary retries once automatically before failing" : "one scripted summary")
        if (overflow) assert.ok(entries.some((entry) => entry.type === "runtime-event" && entry.event.type === "session.error"), "the turn ends on the overflow")
        const summary = requests.find((entry) => entry.index === summaries[0]?.index)
        const next = summary && requests.find((entry) => entry.index > summary.index && !entry.summary)
        if (!overflow && ["stop", "above"].includes(mode)) {
          assert.equal(compacted, 1)
          assert.ok(next, "the turn goes on after the summary")
          assert.ok(has(next.body, "COMPLETE_SUMMARY"), "on the summary")
          // NurelCode's anchor block keeps the user's own words with the summary (the run command quotes them).
          const kept = next.body.messages.find((message) => message.role === "assistant" && String(message.content).includes("NurelCode anchors"))
          assert.match(kept?.content ?? "", /\nUser messages:\n- "?USER_GOAL: inspect evidence\.txt/)
          return
        }
        assert.equal(compacted, 0, "an incomplete summary never publishes a compaction")
        const sessionID = result.stdout.trim().split("\n").flatMap((line) => line.startsWith("{") ? [JSON.parse(line)] : [])
          .find((event) => event.sessionID)?.sessionID
        assert.ok(sessionID, `the run names its session (exit ${result.code})`)
        const exported = await run(executable, ["export", sessionID], { cwd: project, env }, { name: "export", timeout: 60000, stdout: "file" })
        const session = JSON.parse(exported.stdout.slice(exported.stdout.indexOf("{")))
        const stored = session.messages.filter((message) => message.info.role === "assistant" && message.info.summary)
        assert.ok(stored.every((message) => message.info.error || !message.info.finish), "a failed summary never counts as a completed one")
        if (next) {
          assert.ok(has(next.body, "USER_GOAL: inspect"), "the turn that goes on keeps the user's goal")
          assert.ok(has(next.body, "IMPORTANT_EVIDENCE_FROM_TOOL"), "and the tool's evidence")
        }
        fixture[1].stage = "resume"
        config.compaction.auto = false
        await run(executable, ["run", "--session", sessionID, "--format", "json", "--agent", "nurel", "Resume after the compaction attempt."], { cwd: project, env: { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) } },
          { name: "resume", timeout: 90000, anyExit: true, stdout: "file" })
        const resumed = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line)).find((entry) => entry.type === "request" && entry.stage === "resume")
        assert.ok(has(resumed?.body, "USER_GOAL: inspect"), "a resume keeps the user's goal")
        assert.ok(has(resumed?.body, "IMPORTANT_EVIDENCE_FROM_TOOL"), "and the tool's evidence")
      }))
}
