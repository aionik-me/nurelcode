import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { runtimeEnv } from "../src/engine/index.js"
import { prepareTui } from "../src/tui-config.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

// An unproven cached prefix no longer refuses a summary (Native's own request goes instead;
// test/compaction-tail-runtime.test.js). A provider refusal still fails one, and /undo recovers.
test("installed runtime TUI: /undo recovers a provider compaction refusal and preserves the original conversation", { skip: !executable, timeout: 150000 }, (t) =>
  withRuntimeFixture({ name: t.name, timeout: 145000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "cache", "state", "project/.opencode"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }), { mode: 0o600 })
    const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
    registry.specialists = {}
    registry.providers = { lan: registry.providers.lan }
    registry.compaction = { auto: false, prune: false }
    registry.providers.lan.baseURL = "http://fixture.invalid/v1"
    Object.assign(registry.providers.lan.models.glm, { id: "fixture-undo", context: 524288, contextMode: "manual", vision: true })
    await writeFile(path.join(project, "evidence.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64"))
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    const trace = path.join(directory, "requests.jsonl")
    const native = path.join(directory, "native-input.jsonl")
    const events = path.join(directory, "session-events.jsonl")
    const config = buildConfig(registry, filename, project)
    config.agent.title = { disable: true }
    config.agent.summary = { disable: true }
    config.plugin.unshift([new URL("./fixtures/summary-cache-provider.js", import.meta.url).href, { trace, sessionTrace: events, failure: "summary" }])
    config.plugin.push([new URL("./fixtures/compaction-input.js", import.meta.url).href, { trace: native }])
    const tui = await prepareTui(registry, {}, true, filename)
    await writeFile(path.join(directory, "tui.json"), await readFile(tui.tuiConfig))
    await tui.cleanup()
    const env = runtimeEnv({
      ...privateEnvironment(Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OPENCODE_|NUREL_|NURELCODE_)/.test(key)))), ...tui.env,
      HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"),
      XDG_CACHE_HOME: path.join(directory, "cache"), XDG_STATE_HOME: path.join(directory, "state"), NUREL_WORKSPACE: project, TERM: "xterm-256color",
    }, { cwd: project, config, tuiConfig: path.join(directory, "tui.json"), projectConfig: false })
    const first = await run(executable, ["run", "--format", "json", "--agent", "nurel", "-f", "evidence.png", "--", "UNDO ORIGINAL EVIDENCE."], { cwd: project, env }, { name: "original conversation", timeout: 20000 })
    const session = first.stdout.trim().split("\n").map(JSON.parse).find((event) => event.sessionID)?.sessionID
    assert.ok(session)
    const original = JSON.parse((await readFile(trace, "utf8")).trim().split("\n")[0])
    assert.equal(original.messages.flatMap((message) => Array.isArray(message.content) ? message.content : []).filter((part) => part.type === "image_url").length, 1, "the actual original provider request contains the attached image")
    const driven = await run("python3", ["-I", fileURLToPath(new URL("./fixtures/compaction-undo-ui.py", import.meta.url)), directory, "provider", "--", executable, "--session", session],
      { cwd: project, env }, { name: "interactive compaction undo", timeout: 115000 })
    await writeFile(path.join(directory, "ui-steps.jsonl"), driven.stdout)
    const opening = driven.stdout.trim().split("\n").map(JSON.parse).find((entry) => entry.screen === "original conversation")
    assert.ok(opening.found && opening.lines.some((line) => line.includes("NurelCode")) && opening.lines.some((line) => line.includes("TEAM")), "the real harness UI is loaded before the commands")
    const summary = JSON.parse(await readFile(path.join(directory, "ui-result.json"), "utf8"))
    assert.equal(summary.sessionID, session)
    assert.equal(summary.revertedID, summary.failedMarkerID, "the actual /undo command reverts the failed Native compaction marker")
    assert.ok(summary.recovered)
    assert.equal(JSON.parse(await readFile(path.join(directory, "terminal-exit.json"), "utf8")).exit, 0, "the actual Native TUI exits cleanly")
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)
    // The provider refuses every summary: the cache-reuse form, then the one plain fallback, then /undo.
    assert.equal(requests.length, 4, "the refused summary is dispatched as its cache-reuse form and once plain, then the turn after /undo")
    assert.ok(requests[1].tools?.length && !requests[2].tools?.length, "the second summary attempt is the plain request, without the session's tools")
    assert.equal(JSON.stringify(requests.at(-1).messages.slice(0, original.messages.length)), JSON.stringify(original.messages), "the first actual request after interactive undo retains the exact original prefix")
    assert.ok(requests.at(-1).messages.some((message) => message.role === "assistant" && message.content === "Review in progress; ready for compaction."))
    assert.match(JSON.stringify(requests.at(-1).messages), /Continue from the original verified finding/)
    t.diagnostic(`Private interactive evidence: ${directory}`)
  }))
