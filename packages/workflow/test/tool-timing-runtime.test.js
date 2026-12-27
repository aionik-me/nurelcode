import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { buildConfig } from "../src/config.js"
import { configureSlots } from "../src/slots.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { freePort, seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"
import { loadToolTiming } from "../src/tool-timing.js"
import { readTiming } from "../src/timing-log.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

test("native tool timing covers metadata updates, errors, repeated IDs, permission waits, foreground tasks and child interruption", { skip: !executable, timeout: 30000 }, (t) => withRuntimeFixture({ name: "tool-timing-boundaries", timeout: 30000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
  const project = path.join(directory, "project")
  for (const folder of ["config", "data/opencode", "state", "cache", "home", "project/.opencode"]) await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }), { mode: 0o600 })
  const source = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  source.providers.lan.baseURL = "http://fixture.invalid/v1"
  Object.assign(source.providers.lan.models.glm, { id: "fixture-timing", context: 65536, contextMode: "manual" })
  const registry = configureSlots(source, "code-review", { slots: "2" })
  // Main runs code-review only in the background, so the foreground task goes to an agent on its slot that is not set up for it.
  registry.specialists["timing-check"] = { kind: "agent", enabled: true, model: registry.specialists["code-review"].model, description: "Foreground timing check" }
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  const config = buildConfig(registry, filename, project)
  const trace = path.join(directory, "trace.json")
  config.plugin.unshift([new URL("./fixtures/tool-timing-provider.js", import.meta.url).href, { trace }])
  const env = { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }
  // The newer runtime's noninteractive CLI rejects permission requests immediately.
  // A private server leaves this fixture's delayed permission reply in control.
  const url = `http://127.0.0.1:${await freePort()}`
  const stop = new AbortController()
  const server = run(executable, ["serve", "--hostname", "127.0.0.1", "--port", new URL(url).port], { cwd: project, env }, { name: "tool timing server", stop: stop.signal })
    .then((result) => ({ result }), (error) => ({ error }))
  try {
    const query = `?directory=${encodeURIComponent(project)}`
    const deadline = performance.now() + 7000
    while (!(await fetch(`${url}/session${query}`, { signal: AbortSignal.timeout(500) }).then((response) => response.ok, () => false))) {
      assert.ok(performance.now() < deadline, "the private timing server must become ready")
      await setTimeout(25, undefined, { signal: t.signal })
    }
    const created = await fetch(`${url}/session${query}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(3000) })
    assert.equal(created.status, 200)
    const session = await created.json()
    const response = await fetch(`${url}/session/${session.id}/message${query}`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: "nurel", parts: [{ type: "text", text: "Exercise the isolated tool timing fixture" }] }), signal: AbortSignal.timeout(15000) })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).info.error, undefined)
  } finally {
    stop.abort()
    const ended = await server
    if (ended.error) throw ended.error
  }
  const capture = JSON.parse(await readFile(trace, "utf8"))
  assert.deepEqual(capture.failures, [])
  const before = capture.events.filter((event) => event.type === "before" && event.tool === "workflow_timing_probe")
  const after = capture.events.filter((event) => event.type === "after" && event.tool === "workflow_timing_probe")
  const terminal = capture.events.filter((event) => event.part?.tool === "workflow_timing_probe" && ["completed", "error"].includes(event.part.state.status))
  assert.equal(before.length, 5)
  assert.equal(after.length, 3)
  assert.equal(terminal.length, 5)
  assert.deepEqual(terminal.map((event) => event.part.state.status), ["completed", "error", "completed", "completed", "error"])
  assert.equal(new Set(terminal.map((event) => event.part.messageID)).size, 5)
  assert.ok(before.every((event) => event.callID === "call_reused"))
  for (const [index, event] of terminal.entries()) assert.equal(before[index].latestMessage, event.part.messageID, "assistant metadata is observed before the hook")
  const elapsed = after[0].at - before[0].at
  const stored = terminal[0].part.state.time.end - terminal[0].part.state.time.start
  const running = capture.events.filter((event) => event.part?.id === terminal[0].part.id && event.part.state.status === "running")
  assert.ok(running.length, "the native tool entered its running state")
  const reset = running.some((event) => event.part.state.time.start > running[0].part.state.time.start)
  assert.ok(elapsed >= 110)
  // Older Native metadata updates reset start; newer ones preserve it. The
  // harness's independent elapsed timer must cover the full call in both cases.
  assert.ok(reset ? elapsed - stored >= 40 : Math.abs(elapsed - stored) < 40, JSON.stringify({ elapsed, stored, reset }))
  const asked = capture.events.find((event) => event.type === "permission.asked")
  const replied = capture.events.find((event) => event.type === "permission.replied")
  assert.equal(asked.request.tool.callID, "call_reused")
  assert.equal(asked.request.tool.messageID, terminal[2].part.messageID)
  assert.equal(replied.reply.requestID, asked.request.id)
  assert.ok(after[1].at - before[2].at >= 190)
  const main = await loadToolTiming(project, terminal[0].part.sessionID, "nurel", registry.main)
  const child = await loadToolTiming(project, terminal.at(-1).part.sessionID, "code-review", registry.specialists["code-review"].model)
  assert.ok(main, "configured observer persists coordinator tools")
  assert.ok(child, "configured observer persists child tools separately")
  const probes = main.calls.filter((call) => call.tool === "workflow_timing_probe")
  assert.deepEqual(probes.map((call) => call.outcome), ["completed", "error"])
  assert.ok(probes[0].elapsedMs >= 110)
  assert.equal(child.calls[0].outcome, "interrupted")
  assert.ok(child.calls[0].elapsedMs >= 30)
  assert.equal(await loadToolTiming(project, terminal[2].part.sessionID, "code-review", registry.specialists["code-review"].model), undefined, "latest snapshot never leaks into an older review session")
  assert.equal(capture.snapshots.length, 3)
  assert.deepEqual(capture.snapshots.map((item) => item.snapshot.calls[0].outcome), ["completed", "completed", "interrupted"])
  assert.ok(capture.snapshots.slice(0, 2).every((item) => item.snapshot.calls[0].elapsedMs >= 190))
  assert.ok(main.calls.some((call) => call.tool === "task" && call.outcome === "completed"))
  assert.doesNotMatch(JSON.stringify([main, child, capture.snapshots]), /private detail|Fixture output|Fixture tool failure/)
  const entries = await readTiming(project)
  const logged = entries.filter((entry) => entry.kind === "tool" && entry.tool === "workflow_timing_probe")
  assert.equal(logged.length, 5, "the daily log keeps every probe, including repeated call IDs and older sessions")
  assert.deepEqual(logged.map((entry) => entry.outcome).sort(), ["completed", "completed", "completed", "error", "interrupted"])
  assert.ok(logged.every((entry) => Number.isFinite(entry.ms) && entry.ms >= 0))
  assert.doesNotMatch(JSON.stringify(entries), /private detail|Fixture output|Fixture tool failure/)
  const report = JSON.parse((await run(process.execPath, [path.join(import.meta.dirname, "../src/entry.js"), "--registry", filename, "timing", "--json"], { cwd: project, env }, { name: "timing-report" })).stdout)
  const tools = report.agents.flatMap((agent) => agent.tools).filter((tool) => tool.tool === "workflow_timing_probe")
  assert.equal(tools.reduce((sum, tool) => sum + tool.calls, 0), 5, "the public CLI reads the actual Native tool log")
  assert.equal(tools.reduce((sum, tool) => sum + tool.errors, 0), 2)
  t.diagnostic(`Native before→after ${elapsed.toFixed(1)} ms, stored start/end ${stored} ms (metadata reset: ${reset}); permission wait ${(replied.at - asked.at).toFixed(1)} ms`)
}))
