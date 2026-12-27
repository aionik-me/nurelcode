import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, writeFile, readFile, access, readdir, rm, rmdir, lstat } from "node:fs/promises"
import path from "node:path"
import { once } from "node:events"
import { createServer } from "node:http"
import { configureSlots } from "../src/slots.js"
import { buildConfig } from "../src/config.js"
import { gatewayThinkingPolicy, thinkingWatch } from "../src/generation.js"
import { privateEnvironment } from "../src/privacy.js"
import { workflowRoster, workflowStatus } from "../src/status.js"
import { saveRegistry } from "../src/registry.js"
import { withRuntimeFixture, seedRuntimePlugins } from "./fixtures/runtime-process.js"
import { loadRequestTiming, requestTimingLabel } from "../src/request-timing.js"
import { CAPABILITIES, RUNTIME, runOutcome } from "../src/engine/index.js"
import { anchorOf } from "../src/lock.js"
import { agentResult } from "../src/background.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

const runtimeTest = (name, options, check) => test(name, options, (t) => withRuntimeFixture({ name, timeout: options.timeout, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, (fixture) => check(t, fixture)))

for (const scenario of [{ count: 2, reviewSteps: 1 }, { count: 3, reviewSteps: 1, controls: true }, { count: 2, reviewSteps: 14 }, { count: 2, reviewSteps: 1, conflict: true }, { count: 2, reviewSteps: 1, truncated: true }]) runtimeTest(`installed runtime overlaps ${scenario.count} native slots with ${scenario.reviewSteps + 1} review turns${scenario.conflict ? ", refuses a same-slot foreground task" : ""}${scenario.truncated ? ", recovers a reviewer cut off at its output limit" : ""}, collects findings and retains UI child links`, { skip: !executable, timeout: 30000 }, async (t, { directory, run: runChild }) => {
  const count = scenario.count
  const project = path.join(directory, "project")
  for (const folder of ["config", "data/opencode", "state", "cache", "home", "project/.opencode"])
    await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }), { mode: 0o600 })
  await writeFile(path.join(project, "auth.js"), 'export function login(db, name) { return db.query("SELECT * FROM users WHERE name = " + name) }\n')
  await writeFile(path.join(project, "independent.txt"), "independent parent work\n")
  await writeFile(path.join(project, "requirements.md"), "User input must not be concatenated into SQL. Verification evidence is required.\n")
  const source = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  source.providers.lan.baseURL = "http://fixture.invalid/v1"
  Object.assign(source.providers.lan.models.glm, { id: "/weights/GLM-5.3-Flash.gguf", context: 524288, contextMode: "manual", body: { chat_template_kwargs: { preserve_thinking: true } } })
  // This scenario checks server-owned output limits. Role budgets otherwise
  // set finite defaults even without an explicit numeric generation cap.
  source.providers.lan.models.glm.generation = { maxOutputTokens: "server" }
  source.specialists["project-check"] = { kind: "agent", enabled: false, model: source.main, description: "Check task progress against requirements" }
  const reviewRegistry = configureSlots(source, "code-review", { slots: String(count) })
  const registry = count === 3 ? configureSlots(reviewRegistry, "project-check", { slots: "3", "agent-slot": "2" }) : reviewRegistry
  registry.effort = { nurel: "high", "code-review": "low" }
  if (scenario.controls) {
    for (const reference of [registry.main, registry.specialists["code-review"].model, registry.specialists["project-check"].model]) {
      const model = registry.providers.lan.models[reference.split("/")[1]]
      model.generation = { maxOutputTokens: [32768, 16384, 8192][model.slot], sampling: { temperature: 1, topP: 0.95, topK: 0, minP: 0 } }
    }
  }
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  const config = buildConfig(registry, filename, project)
  config.plugin.push([new URL("./fixtures/request-fetch-plugin.js", import.meta.url).href, {}])
  const trace = path.join(directory, "requests.jsonl")
  config.plugin.unshift([new URL("./fixtures/slot-provider.js", import.meta.url).href, { directory: project, trace, registry: filename, threeSlots: count === 3, reviewSteps: scenario.reviewSteps, conflict: scenario.conflict, truncated: scenario.truncated, timings: scenario.controls }])
  const { stdout } = await runChild(executable, ["run", "--format", "json", "--agent", "nurel", "Review auth.js in the background while reading independent.txt; collect the findings."], {
    cwd: project, stdio: ["ignore", "pipe", "pipe"],
    env: { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
  })
  await assertCleanPluginLoad(directory)
  const events = stdout.trim().split("\n").map((line) => JSON.parse(line))
  const requests = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  assert.equal(Math.max(...requests.map((request) => request.active)), count)
  const starts = requests.filter((request) => request.type === "start")
  assert.ok(starts.every((request) => request.inputShape === "Request"), "every coordinator/reviewer request reaches the wire as a Request")
  const released = requests.findIndex((request) => request.type === "barrier")
  assert.ok(released >= 0, "the explicit Fetch overlap handshake must complete")
  for (const [slot, index] of [[0, 2], [1, 0], ...(count === 3 ? [[2, 0]] : [])]) {
    const start = requests.findIndex((request) => request.type === "start" && request.slot === slot && request.index === index)
    assert.ok(start >= 0 && start < released)
    assert.ok(requests.findIndex((request) => request.type === "end" && request.slot === slot && request.index === index) > released)
  }
  assert.equal(starts.filter((request) => request.slot === 0).length, count === 3 ? 6 : 4)
  assert.equal(starts.filter((request) => request.slot === 1).length, scenario.reviewSteps + (scenario.truncated ? 2 : 1))
  if (scenario.truncated) {
    // The cut-off child is asked, in the same session, to write up what it already found.
    const finalize = starts.filter((request) => request.slot === 1).at(-1)
    assert.match(JSON.stringify(finalize.body.messages.at(-1)), /Do not explore further or call tools/)
    assert.match(JSON.stringify(finalize.body.messages), /Still tracing the query builder/)
    assert.equal(finalize.body.tools, undefined, "the write-up request offers no tools")
  }
  assert.equal(starts.filter((request) => request.slot === 2).length, count === 3 ? 2 : 0)
  for (const request of starts) {
    assert.doesNotMatch(JSON.stringify(request.body.messages), /CRITICAL - MAXIMUM STEPS REACHED/)
    assert.equal(request.body.model, "/weights/GLM-5.3-Flash.gguf")
    assert.equal(request.body.cache_prompt, true)
    assert.equal(request.body.max_tokens, scenario.controls ? [32768, 16384, 8192][request.slot] : undefined)
    assert.equal(request.body.max_completion_tokens, undefined)
    if (scenario.controls) {
      assert.equal(request.body.temperature, 1)
      assert.equal(request.body.top_p, 0.95)
      assert.equal(request.body.top_k, 0)
      assert.equal(request.body.min_p, 0)
    }
    const finalizing = scenario.truncated && request.slot === 1 && request.index === scenario.reviewSteps + 1
    if (request.slot !== 0 && !finalizing) assert.deepEqual(request.body.tools.map((tool) => tool.function.name).sort(), ["glob", "grep", "read"])
    const effort = request.slot === 1 ? request.index === 0 ? "low" : "max" : request.slot === 2 ? undefined : request.index === (count === 3 ? 5 : 3) ? undefined : "high"
    assert.equal(request.body.reasoning_effort, effort, await readFile(`${trace}.params`, "utf8"))
    assert.equal(request.body.chat_template_kwargs.reasoning_effort, effort)
    assert.equal(request.body.chat_template_kwargs.preserve_thinking, true)
  }
  const parts = events.filter((event) => event.type === "tool_use").map((event) => event.part)
  assert.ok(parts.filter((part) => part.tool !== "task").every((part) => part.state.status === "completed"), JSON.stringify(parts))
  // Main is offered no task tool while every agent runs in the background, so its call for one never starts.
  assert.equal(parts.find((part) => part.tool === "task"), undefined)
  if (scenario.conflict) assert.match(parts.find((part) => part.tool === "invalid").state.input.error, /unavailable tool 'task'/)
  const started = parts.find((part) => part.tool === "workflow_agent_start")
  const result = parts.find((part) => part.tool === "workflow_agent_result" && part.state.metadata.agent === "code-review")
  assert.equal(started.state.metadata.background, true)
  assert.equal(started.state.metadata.agent, "code-review")
  assert.equal(result.state.metadata.sessionId, JSON.parse(started.state.output).task_id)
  assert.match(agentResult(result.state.output).findings, /SQL injection/)
  const status = workflowStatus(workflowRoster(registry), { sessionStatus: "busy", parts: [started], childStatuses: { [started.state.metadata.sessionId]: "busy" } })
  assert.equal(status.specialists[0].status, "running")
  assert.ok(events.some((event) => event.type === "text" && event.part.text.includes(count === 3 ? "Collected both background checks" : "collected the background review")))
  if (scenario.controls) {
    const parentID = events.find((event) => event.sessionID)?.sessionID
    assert.match(parentID, /^ses_/)
    for (const [agent, slot, sessionID, reference] of [["nurel", 0, parentID, registry.main], ...["code-review", "project-check"].map((agent, index) => [agent, index + 1,
      parts.find((part) => part.tool === "workflow_agent_start" && part.state.metadata.agent === agent).state.metadata.sessionId, registry.specialists[agent].model])]) {
      const timing = await loadRequestTiming(project, sessionID, agent, reference)
      assert.ok(timing, `native timing publication for ${agent}`)
      assert.deepEqual([timing.agent, timing.slot, timing.sessionID], [agent, slot, sessionID])
      assert.deepEqual(timing.server, { prompt_n: 98304 + slot, cache_n: 21 + slot, prompt_ms: 83000 + slot, predicted_n: 1212 + slot, predicted_ms: 26000 + slot })
      assert.match(requestTimingLabel(timing), /Observed: first byte.*first output.*output span.*total/)
      assert.equal(await loadRequestTiming(project, parentID, agent, "other/model"), undefined)
    }
  }
  if (count === 3) {
    const check = starts.find((request) => request.slot === 2)
    assert.match(JSON.stringify(check.body.messages), /Parent session task snapshot at dispatch/)
    assert.match(JSON.stringify(check.body.messages), /Prevent SQL injection/)
    assert.match(JSON.stringify(check.body.messages), /completed/)
    const checker = parts.find((part) => part.tool === "workflow_agent_start" && part.state.metadata.agent === "project-check")
    const collected = parts.find((part) => part.tool === "workflow_agent_result" && part.state.metadata.agent === "project-check")
    assert.equal(collected.state.metadata.sessionId, JSON.parse(checker.state.output).task_id)
    assert.match(agentResult(collected.state.output).findings, /reopen it/)
    const both = workflowStatus(workflowRoster(registry), { sessionStatus: "busy", parts: [started, checker], childStatuses: { [started.state.metadata.sessionId]: "busy", [checker.state.metadata.sessionId]: "busy" } })
    assert.deepEqual(both.specialists.filter((item) => item.enabled).map((item) => [item.id, item.slot, item.status]), [["code-review", 1, "running"], ["project-check", 2, "running"]])
  }
})

runtimeTest("installed runtime preserves current reasoning, strips old/stalled reasoning, enforces sampling/caps and never retries a repetition stop", { skip: !executable, timeout: 60000 }, async (t, { directory, run: runChild }) => {
  const project = path.join(directory, "project")
  for (const folder of ["config", "data", "state", "cache", "home", "project/.opencode"])
    await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  await writeFile(path.join(project, "fixture.txt"), "Verified fixture data\n")
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  registry.providers.lan.baseURL = "http://fixture.invalid/v1"
  Object.assign(registry.providers.lan.models.glm, { id: "deepseek-v4.1-flash", context: 524288, contextMode: "manual", reasoning: true,
    generation: { reasoningRetention: "current-turn", maxOutputTokens: 32768, sampling: { temperature: 1, topP: 0.95, topK: 0, minP: 0 } } })
  const trace = path.join(directory, "requests.jsonl")
  await saveRegistry(path.join(directory, "registry.json"), registry)
  const run = async (mode, sessionID) => {
    const config = buildConfig(registry, path.join(directory, "registry.json"), project)
    config.plugin.unshift([new URL("./fixtures/generation-provider.js", import.meta.url).href, { directory: project, trace, mode }])
    const result = await runChild(executable, ["run", "--format", "json", "--agent", "nurel", ...(sessionID ? ["--session", sessionID] : []), `${mode}: handle this request`], {
      cwd: project, stdio: ["ignore", "pipe", "pipe"], env: { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
    }, { name: mode, timeout: 20000, anyExit: mode === "loop" })
    const events = result.stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    if (mode === "loop") assert.equal(runOutcome({ code: result.code, events }).crashed, false, "a reported repetition stop is a session failure, not a backend crash")
    await assertCleanPluginLoad(directory)
    return events
  }
  const history = await run("history")
  assert.ok(history.some((event) => event.type === "text" && event.part.text.includes("Earlier task completed")), JSON.stringify(history))
  const sessionID = history.find((event) => event.sessionID)?.sessionID
  assert.ok(sessionID, JSON.stringify(history))
  const current = await run("current", sessionID)
  assert.ok(current.some((event) => event.type === "text" && event.part.text.includes("Current task verified")), JSON.stringify(current))
  const loop = await run("loop", sessionID)
  assert.ok(loop.some((event) => event.type === "error" && JSON.stringify(event).includes("NurelCode repetition guard")), JSON.stringify(loop))
  registry.providers.lan.models.glm.generation.reasoningRetention = "all"
  const recovered = await run("recover", sessionID)
  assert.ok(recovered.some((event) => event.type === "text" && event.part.text.includes("Recovered")))
  const requests = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  assert.equal(requests.filter((row) => row.mode === "loop").length, 1)
  for (const row of requests) {
    assert.equal(row.headers["x-nurel-generation"], undefined)
    assert.equal(row.body.max_tokens, 32768)
    assert.equal(row.body.max_completion_tokens, undefined)
    assert.equal(row.body.temperature, 1)
    assert.equal(row.body.top_p, 0.95)
    assert.equal(row.body.top_k, 0)
    assert.equal(row.body.min_p, 0)
  }
  const turns = requests.filter((row) => row.mode === "current")
  assert.equal(turns.length, 2)
  assert.doesNotMatch(JSON.stringify(turns[0].body.messages), /OLD_REASONING_MARKER/)
  assert.match(JSON.stringify(turns[0].body.messages), /Earlier task completed/)
  assert.match(JSON.stringify(turns[1].body.messages), /CURRENT_REASONING_MARKER/)
  assert.ok(turns[1].body.messages.some((message) => message.role === "tool" && message.tool_call_id === "generation_read"))
  const recovery = JSON.stringify(requests.find((row) => row.mode === "recover").body.messages)
  assert.doesNotMatch(recovery, /Let me run|Let me do it/)
  assert.match(recovery, /CURRENT_REASONING_MARKER|OLD_REASONING_MARKER/)
  // Inspect this test's isolated database, never the running user's database.
  const result = await toolsDatabase(directory, sessionID, runChild)
  assert.match(result, /OLD_REASONING_MARKER/)
  assert.match(result, /CURRENT_REASONING_MARKER/)
  assert.match(result, /Let me run/)
})

async function toolsDatabase(directory, sessionID, runChild) {
  const { stdout } = await runChild("python3", ["-c", "import sqlite3,sys; c=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True); print('\\n'.join(r[0] for r in c.execute('SELECT data FROM part WHERE session_id=?',(sys.argv[2],))))", path.join(directory, "data/nurelcode/runtime/opencode.db"), sessionID], {}, { name: "database", timeout: 5000 })
  return stdout
}

async function assertCleanPluginLoad(directory) {
  const logs = path.join(directory, "data/opencode/log")
  for (const name of await readdir(logs).catch(() => [])) {
    const log = await readFile(path.join(logs, name), "utf8")
    assert.doesNotMatch(log, /failed to load plugin|plugin config hook failed|Plugin export is not a function|reifying/)
  }
  // Assert the dependencies the runtime actually used; its install-status log
  // wording differs between backend versions.
  for (const folder of ["config/opencode", "project/.opencode"]) {
    const seeded = path.join(directory, folder)
    assert.equal((await lstat(path.join(seeded, "node_modules"))).isSymbolicLink(), true, "the runtime kept the preseeded modules")
    assert.equal(JSON.parse(await readFile(path.join(seeded, "node_modules", RUNTIME.pluginPackage, "package.json"), "utf8")).version, CAPABILITIES.version)
    assert.deepEqual(JSON.parse(await readFile(path.join(seeded, "package.json"), "utf8")).dependencies, { [RUNTIME.pluginPackage]: CAPABILITIES.version })
    assert.deepEqual(JSON.parse(await readFile(path.join(seeded, "package-lock.json"), "utf8")).packages[""].dependencies, { [RUNTIME.pluginPackage]: CAPABILITIES.version })
  }
}

runtimeTest("installed runtime gives a text-only model a pasted image as a vision description instead of a read error", { skip: !executable, timeout: 60000 }, async (t, { directory, run: runChild }) => {
  const project = path.join(directory, "project")
  for (const folder of ["config", "data/opencode", "state", "cache", "home", "project"])
    await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }), { mode: 0o600 })
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64")
  await writeFile(path.join(project, "screenshot.png"), image)
  const vision = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    vision.push({ url: request.url, body: JSON.parse(Buffer.concat(chunks).toString()) })
    response.setHeader("content-type", "application/json")
    response.end(JSON.stringify({ choices: [{ message: { content: "FIXTURE_VISION: a red square in the top-left on a white canvas." } }] }))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  registry.providers.lan.baseURL = "http://fixture.invalid/v1"
  Object.assign(registry.providers.lan.models.glm, { id: "fixture-text", context: 65536, contextMode: "manual" })
  registry.providers.ollama.baseURL = `http://127.0.0.1:${server.address().port}/v1`
  registry.providers.ollama.models["qwen-vl"] = { id: "qwen2.5vl:32b", name: "Qwen2.5-VL 32B", vision: true, context: 32768, contextMode: "manual", output: 4096 }
  Object.assign(registry.specialists["image-to-text"], { enabled: true, optional: true, model: "ollama/qwen-vl" })
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  const config = buildConfig(registry, filename, project)
  const trace = path.join(directory, "requests.jsonl")
  config.plugin.unshift([new URL("./fixtures/vision-provider.js", import.meta.url).href, { trace }])
  const { stdout } = await runChild(executable, ["run", "--format", "json", "--agent", "nurel", "-f", "screenshot.png", "--", "analyze this image"], {
    cwd: project, stdio: ["ignore", "pipe", "pipe"],
    env: { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
  })
  await assertCleanPluginLoad(directory)
  const requests = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  const agent = JSON.stringify(requests.find((request) => request.tools).messages)
  assert.match(agent, /Attached image \\"screenshot.png\\", saved at \.nurel\/attachments\/[0-9a-f]{16}\.png/)
  assert.match(agent, /FIXTURE_VISION: a red square in the top-left/)
  assert.match(agent, /call workflow_specialist_image_to_text with image_path/)
  assert.doesNotMatch(agent, /Cannot read|does not support image input/)
  // The image library also captions the pasted image, in the background and once (src/image-captions.js).
  const described = vision.filter((item) => !/image library/.test(item.body.messages.at(-1).content[0].text))
  assert.equal(described.length, 1)
  assert.ok(vision.length - described.length <= 1, "the library captions the image at most once")
  assert.equal(described[0].url, "/v1/chat/completions")
  assert.equal(described[0].body.model, "qwen2.5vl:32b")
  assert.match(described[0].body.messages.at(-1).content[1].image_url.url, /^data:image\/png;base64,/)
  const attachments = path.join(project, ".nurel/attachments")
  const saved = await readdir(attachments)
  // A record written under its lock leaves the lock's generations (.lock.N) and its anchor (src/lock.js anchorOf) beside it.
  const anchors = saved.filter((name) => name.endsWith(".json")).map((name) => path.basename(anchorOf(path.join(attachments, `${name}.lock`))))
  assert.deepEqual(saved.filter((name) => name !== "notes" && !/\.lock\.\d+$/.test(name) && !anchors.includes(name)).map((name) => path.extname(name)).sort(), [".json", ".png"])
  // The exact text sent for this image part is frozen on disk for later requests and resumes.
  const notes = await readdir(path.join(project, ".nurel/attachments/notes"))
  assert.equal(notes.length, 1)
  assert.ok(agent.includes(JSON.stringify(await readFile(path.join(project, ".nurel/attachments/notes", notes[0]), "utf8")).slice(1, -1)))
})

runtimeTest("installed runtime freezes the goal snapshot into each coordinator message and keeps it identical across requests and a resumed run", { skip: !executable, timeout: 90000 }, async (t, { directory, run: runChild }) => {
  const { proposeGoalChange, decideProposal, loadGoal } = await import("../src/goal.js")
  const project = path.join(directory, "project")
  for (const folder of ["config", "data/opencode", "state", "cache", "home", "project/.opencode"])
    await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }), { mode: 0o600 })
  const proposal = await proposeGoalChange(project, { action: "goal", payload: { statement: "Ship a safe login flow", constraints: ["No new dependencies"], criteria: ["Login rejects SQL injection"] }, reason: "User request", by: "nurel" })
  await decideProposal(project, proposal.id, { accept: true, by: "user" })
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  registry.providers.lan.baseURL = "http://fixture.invalid/v1"
  Object.assign(registry.providers.lan.models.glm, { id: "fixture-goal", context: 65536, contextMode: "manual" })
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  const trace = path.join(directory, "requests.jsonl")
  const run = async (mode, args) => {
    const config = buildConfig(registry, filename, project)
    // The literal /goal run checks the goal plugin's fallback, for a launch without the
    // inline-commands plugin (which would set the goal and refuse the message first).
    if (mode === "goal-command") config.plugin = config.plugin.filter(([url]) => !url.endsWith("/inline-commands-plugin.js"))
    config.plugin.unshift([new URL("./fixtures/goal-provider.js", import.meta.url).href, { trace, mode }])
    const { stdout } = await runChild(executable, ["run", "--format", "json", "--agent", "nurel", ...args], {
      cwd: project, stdio: ["ignore", "pipe", "pipe"],
      env: { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
    }, { name: mode, timeout: 20000 })
    return stdout.trim().split("\n").map((line) => JSON.parse(line))
  }
  const first = await run("first", ["--", "Fix the login query"])
  const sessionID = first.find((event) => event.sessionID)?.sessionID ?? first.find((event) => event.part?.sessionID)?.part.sessionID
  assert.match(sessionID, /^ses_/)
  await run("resume", ["--session", sessionID, "--", "Continue with the next step"])
  await assertCleanPluginLoad(directory)
  const requests = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  const userTexts = (request) => request.messages.filter((message) => message.role === "user").map((message) => JSON.stringify(message.content))
  assert.deepEqual(requests.map((request) => [request.mode, request.turn]), [["first", 0], ["first", 1], ["resume", 0], ["resume", 1]])
  assert.ok(requests[0].tools.includes("workflow_goal_status") && requests[0].tools.includes("workflow_goal_record") && requests[0].tools.includes("workflow_goal_plan"))
  const original = userTexts(requests[0])[0]
  assert.match(original, /Fix the login query/)
  assert.match(original, /\[Goal ledger snapshot G1 r\d+ · [^\]]+ — call workflow_goal_status for the current state\]\\nGoal G1: Ship a safe login flow\\nConstraints: No new dependencies/)
  assert.match(original, /No checkpoint recorded yet\./)
  // The checkpoint recorded mid-turn changes the ledger, but never the text already sent.
  for (const request of requests) assert.equal(userTexts(request)[0], original)
  const resumed = userTexts(requests[2])[1]
  assert.match(resumed, /Continue with the next step/)
  assert.match(resumed, /Last checkpoint \d+ min ago: Parameterized the login query\. Next: Run auth tests/)
  assert.equal(userTexts(requests[3])[1], resumed)
  assert.equal((await loadGoal(project)).checkpoints.at(-1).summary, "Parameterized the login query")
  const status = JSON.stringify(requests[3].messages.filter((message) => message.role === "tool"))
  assert.match(status, /\\"goal\\":\{\\"id\\":\\"G1\\"/)

  // This is the same literal user-message input emitted by the TUI for /goal
  // followed by arguments; no server command template may expand its contents.
  const statement = `Ship password reset; keep !\`touch ${path.join(project, "must-not-run")}\` literal`
  // The CLI quotes argv entries containing spaces, so provide individual words
  // to preserve the exact text that an interactive prompt sends.
  await run("goal-command", ["--session", sessionID, "--", "/goal", ...statement.split(" ")])
  const changed = await loadGoal(project)
  assert.equal(changed.goal.id, "G2")
  assert.equal(changed.goal.statement, statement)
  assert.deepEqual(changed.criteria, [])
  await assert.rejects(access(path.join(project, "must-not-run")), { code: "ENOENT" })
  const goalRequests = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line)).filter((row) => row.mode === "goal-command")
  assert.equal(goalRequests.length, 2)
  const command = userTexts(goalRequests[0]).at(-1)
  assert.match(command, /The user set goal G2:/)
  assert.match(command, /Acceptance criteria needed/)
  assert.doesNotMatch(command, /0\/0 met/)
  assert.equal(userTexts(goalRequests[1]).at(-1), command)
  assert.equal(userTexts(goalRequests[0])[0], original, "setting a goal does not rewrite the old admitted message")
})

runtimeTest("installed runtime retries a server that is still loading its model every few seconds, not on a growing backoff", { skip: !executable, timeout: 60000 }, async (t, { directory, run: runChild }) => {
  const project = path.join(directory, "project")
  for (const folder of ["config", "data", "state", "cache", "home", "project/.opencode"])
    await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  registry.providers.lan.baseURL = "http://fixture.invalid/v1"
  registry.providers.lan.models.glm.id = "deepseek-v4.1-flash"
  registry.providers.lan.models.glm.reasoning = false
  assert.equal(thinkingWatch(registry.providers.lan, registry.providers.lan.models.glm), undefined)
  assert.equal(gatewayThinkingPolicy(registry.providers.lan, registry.providers.lan.models.glm), undefined)
  await saveRegistry(path.join(directory, "registry.json"), registry)
  const trace = path.join(directory, "requests.jsonl")
  const config = buildConfig(registry, path.join(directory, "registry.json"), project)
  config.plugin.unshift([new URL("./fixtures/loading-provider.js", import.meta.url).href, { trace, failures: 3 }])
  const { stdout } = await runChild(executable, ["run", "--format", "json", "--agent", "nurel", "Say hello"], {
    cwd: project, stdio: ["ignore", "pipe", "pipe"], env: { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
  }, { name: "loading", timeout: 45000 })
  await assertCleanPluginLoad(directory)
  const events = stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
  assert.ok(events.some((event) => event.type === "text" && event.part.text.includes("Recovered after the server loaded its model")), JSON.stringify(events))
  const requests = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  assert.equal(requests.length, 4)
  assert.deepEqual(requests.map((request) => request.status), [503, 503, 503, 200])
  assert.ok(requests.every((request) => [request.inferenceHeaders, request.responseInferenceHeaders]
    .every((headers) => headers.thinking === null && headers.tokens === null)))
  t.diagnostic(JSON.stringify({ gate: "G9", scenario: "model-loading", effectiveInferencePolicyOff: true,
    requests: requests.map((request) => request.inferenceHeaders), responses: requests.map((request) => ({ status: request.status, headers: request.responseInferenceHeaders })) }))
  // Without a hint the gaps double (2 s, 4 s, 8 s, ... without limit); with it each is about 3 s. Load
  // only lengthens a gap, so the upper bound sits halfway to the doubled third gap's 8 s.
  const gaps = requests.slice(1).map((request, index) => request.at - requests[index].at)
  assert.ok(gaps.every((gap) => gap >= 2500 && gap < 5500), JSON.stringify(gaps))
})

for (const large of [false, true]) runtimeTest(large ? "installed runtime retains successful recovered-review status across native findings truncation" : "installed runtime collects a background review after a restart from the stored child session without re-running it", { skip: !executable, timeout: 60000 }, async (t, { directory, run: runChild }) => {
  const project = path.join(directory, "project")
  for (const folder of ["config", "data/opencode", "state", "cache", "home", "project/.opencode"])
    await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }), { mode: 0o600 })
  await writeFile(path.join(project, "auth.js"), 'export function login(db, name) { return db.query("SELECT * FROM users WHERE name = " + name) }\n')
  const source = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  source.providers.lan.baseURL = "http://fixture.invalid/v1"
  Object.assign(source.providers.lan.models.glm, { id: "fixture-recovery", context: 65536, contextMode: "manual" })
  const registry = configureSlots(source, "code-review", { slots: "2" })
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  const trace = path.join(directory, "requests.jsonl")
  const run = async (mode, args) => {
    const config = buildConfig(registry, filename, project)
    config.plugin.unshift([new URL("./fixtures/recovery-provider.js", import.meta.url).href, { trace, mode, large }])
    const { stdout } = await runChild(executable, ["run", "--format", "json", "--agent", "nurel", ...args], {
      cwd: project, stdio: ["ignore", "pipe", "pipe"],
      env: { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
    }, { name: mode, timeout: 20000 })
    return stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
  }
  const first = await run("first", ["--", "Review auth.js in the background"])
  const sessionID = first.find((event) => event.sessionID)?.sessionID
  const started = first.find((event) => event.type === "tool_use" && event.part.tool === "workflow_agent_start")
  const taskID = JSON.parse(started.part.state.output).task_id
  // A new process: its background tools have never seen this task.
  const second = await run("after-restart", ["--session", sessionID, "--", "Collect the earlier review"])
  await assertCleanPluginLoad(directory)
  const collected = second.find((event) => event.type === "tool_use" && event.part.tool === "workflow_agent_result")
  assert.equal(collected.part.state.status, "completed", JSON.stringify(collected.part.state))
  if (!large) assert.deepEqual(agentResult(collected.part.state.output), { task_id: taskID, agent: "code-review", status: "done", findings: "auth.js:1 SQL injection; use a parameterized query.", recovered: true })
  if (large) {
    assert.equal(collected.part.state.metadata.truncated, true, "native truncation really ran")
    assert.equal(collected.part.state.metadata.status, "done", "status survives the truncation")
    assert.equal(agentResult(collected.part.state.output).status, "done", "the header is ahead of the cut")
    await run("after-collection", ["--session", sessionID, "--", "Continue"])
  }
  const requests = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  assert.equal(requests.filter((request) => request.slot === 1).length, 1, "the review ran once, in the first process")
  assert.ok(second.some((event) => event.type === "text" && event.part.text.includes("Recovered the earlier review")))
  if (large) {
    assert.match(JSON.stringify(requests.find((request) => request.mode === "after-restart" && request.turn === 0).messages.at(-1)), /Background reviews not collected/, "finished findings were still uncollected after the restart")
    assert.doesNotMatch(JSON.stringify([...requests.at(-1).messages].reverse().find((message) => message.role === "user")), /Background reviews not collected/, "collecting a large recovered result prevents later reminders")
  }
})

for (const reminder of [false, true]) runtimeTest(reminder ? "installed runtime reminds a restarted coordinator to collect an interrupted review on a generic user turn" : "installed runtime resumes a background review that a process exit interrupted, in its own child session", { skip: !executable, timeout: 60000 }, async (t, { directory, run: runChild }) => {
  const project = path.join(directory, "project")
  for (const folder of ["config", "data/opencode", "state", "cache", "home", "project/.opencode"])
    await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }), { mode: 0o600 })
  await writeFile(path.join(project, "auth.js"), 'export function login(db, name) { return db.query("SELECT * FROM users WHERE name = " + name) }\n')
  const source = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  source.providers.lan.baseURL = "http://fixture.invalid/v1"
  Object.assign(source.providers.lan.models.glm, { id: "fixture-resume", context: 65536, contextMode: "manual" })
  const registry = configureSlots(source, "code-review", { slots: "2" })
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  const trace = path.join(directory, "requests.jsonl")
  const run = async (mode, args) => {
    const config = buildConfig(registry, filename, project)
    config.plugin.unshift([new URL("./fixtures/resume-provider.js", import.meta.url).href, { trace, mode, reminder, file: path.join(project, "auth.js") }])
    const { stdout } = await runChild(executable, ["run", "--format", "json", "--agent", "nurel", ...args], {
      cwd: project, stdio: ["ignore", "pipe", "pipe"],
      env: { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
    }, { name: mode, timeout: 20000 })
    return stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
  }
  const first = await run("first", ["--", "Review auth.js in the background"])
  const sessionID = first.find((event) => event.sessionID)?.sessionID
  const taskID = JSON.parse(first.find((event) => event.type === "tool_use" && event.part.tool === "workflow_agent_start").part.state.output).task_id
  if (reminder) await runChild("python3", [new URL("./fixtures/seed-review-history.py", import.meta.url).pathname, path.join(directory, "data/nurelcode/runtime/opencode.db"), sessionID], {}, { name: "seed-2000-messages", timeout: 5000 })
  const second = await run("after-restart", ["--session", sessionID, "--", reminder ? "Continue" : "Collect the earlier review"])
  await assertCleanPluginLoad(directory)
  const collected = second.find((event) => event.type === "tool_use" && event.part.tool === "workflow_agent_result")
  assert.ok(collected, "the restarted coordinator must collect the earlier review")
  assert.equal(collected.part.state.status, "completed", JSON.stringify(collected.part.state))
  assert.deepEqual(agentResult(collected.part.state.output), { task_id: taskID, agent: "code-review", status: "done", findings: "auth.js:1 SQL injection; use a parameterized query.", resumed: true })
  const requests = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  const resumed = requests.filter((request) => request.slot === 1 && request.mode === "after-restart")
  assert.equal(resumed.length, 1, "the review resumed once")
  const history = JSON.stringify(resumed[0].messages)
  assert.match(history, /Review auth\.js\. Do not edit files\./, "the original review prompt is kept")
  assert.match(history, /SELECT \* FROM users/, "the file the review read before the exit is kept")
  assert.match(history, /interrupted before it finished/)
  assert.equal(JSON.parse(await readFile(path.join(project, ".nurel", "background", `${taskID}.json`), "utf8")).ended, "done", "a finished resume is never resumed again")
  if (reminder) {
    const previous = requests.filter((request) => request.slot === 0 && request.mode === "first").at(-1).messages
    const current = requests.filter((request) => request.slot === 0 && request.mode === "after-restart")
    assert.deepEqual(current[0].messages.slice(0, previous.length), previous, "new admission preserves the old request prefix")
    assert.match(JSON.stringify(current[0].messages.at(-1)), new RegExp(`Background reviews not collected[\\s\\S]*${taskID}[\\s\\S]*interrupted`))
    assert.deepEqual(current[1].messages.slice(0, current[0].messages.length), current[0].messages, "tool continuation reuses the frozen reminder verbatim")
    assert.doesNotMatch(history, /Background reviews not collected/, "the child reviewer gets no coordinator reminder")
    await run("after-collection", ["--session", sessionID, "--", "Continue after that review"])
    const final = JSON.parse((await readFile(trace, "utf8")).trim().split("\n").at(-1))
    assert.doesNotMatch(JSON.stringify([...final.messages].reverse().find((message) => message.role === "user")), /Background reviews not collected/, "collected findings do not produce another reminder")
    const measurements = (await readFile(`${trace}.admission`, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    const large = measurements.find((item) => item.mode === "after-restart")
    assert.ok(large.pages >= 40, JSON.stringify(measurements))
    assert.ok(large.elapsedMs < 1000, JSON.stringify(large))
    t.diagnostic(`Native SQLite + SDK: ${large.pages} pages across 2,000+ stored messages in ${large.elapsedMs.toFixed(2)} ms (first-page dispatch to last-page read, before final child/claim validation)`)
  }
})

runtimeTest("installed runtime: a reviewer at its step limit answers the notice instead of echoing it, and its findings are collected", { skip: !executable, timeout: 60000 }, async (t, { directory, run: runChild }) => {
  const project = path.join(directory, "project")
  for (const folder of ["config", "data/opencode", "state", "cache", "home", "project/.opencode"])
    await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }), { mode: 0o600 })
  await writeFile(path.join(project, "auth.js"), 'export function login(db, name) { return db.query("SELECT * FROM users WHERE name = " + name) }\n')
  const source = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  source.providers.lan.baseURL = "http://fixture.invalid/v1"
  Object.assign(source.providers.lan.models.glm, { id: "fixture-step-limit", context: 65536, contextMode: "manual" })
  const registry = configureSlots(source, "code-review", { slots: "2" })
  registry.specialists["code-review"].steps = 2
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  const trace = path.join(directory, "requests.jsonl")
  const config = buildConfig(registry, filename, project)
  config.plugin.unshift([new URL("./fixtures/step-limit-provider.js", import.meta.url).href, { trace, file: path.join(project, "auth.js") }])
  const { stdout } = await runChild(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Review auth.js in the background"], {
    cwd: project, stdio: ["ignore", "pipe", "pipe"],
    env: { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
  }, { name: "step-limit", timeout: 20000 })
  await assertCleanPluginLoad(directory)
  const events = stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
  const collected = events.find((event) => event.type === "tool_use" && event.part.tool === "workflow_agent_result")
  assert.equal(collected.part.state.status, "completed", JSON.stringify(collected.part.state))
  assert.equal(agentResult(collected.part.state.output).findings, "Verdict: auth.js:1 SQL injection; use a parameterized query.")
  const requests = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  const last = requests.filter((request) => request.slot === 1).at(-1)
  assert.deepEqual(last.tail, { role: "user", content: "CRITICAL - MAXIMUM STEPS REACHED\n\nThe ma" }, "OpenCode's step-limit notice reaches the server as a user message")
})

runtimeTest("installed runtime: a roster change reaches the coordinator once as a stored note, replayed unchanged", { skip: !executable, timeout: 60000 }, async (t, { directory, run: runChild }) => {
  const project = path.join(directory, "project")
  for (const folder of ["config", "data/opencode", "state", "cache", "home", "project/.opencode"])
    await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }), { mode: 0o600 })
  const source = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  source.providers.lan.baseURL = "http://fixture.invalid/v1"
  Object.assign(source.providers.lan.models.glm, { id: "fixture-roster", context: 65536, contextMode: "manual" })
  const registry = configureSlots(source, "code-review", { slots: "2" })
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  const trace = path.join(directory, "requests.jsonl")
  // The config stays the launch config: the registry changes on disk while it "runs".
  const config = buildConfig(registry, filename, project)
  const run = async (mode, args) => {
    const launch = structuredClone(config)
    launch.plugin.unshift([new URL("./fixtures/roster-provider.js", import.meta.url).href, { trace, mode }])
    const { stdout } = await runChild(executable, ["run", "--format", "json", "--agent", "nurel", ...args], {
      cwd: project, stdio: ["ignore", "pipe", "pipe"],
      env: { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(launch) },
    }, { name: mode, timeout: 20000 })
    return stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
  }
  const first = await run("first", ["--", "Hello"])
  const sessionID = first.find((event) => event.sessionID)?.sessionID
  registry.specialists["code-review"].profile = "Security reviewer for auth code"
  await saveRegistry(filename, registry)
  await run("changed", ["--session", sessionID, "--", "Continue"])
  await run("after", ["--session", sessionID, "--", "And again"])
  await assertCleanPluginLoad(directory)
  const requests = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  const text = (request) => JSON.stringify(request.messages)
  const byMode = (mode) => requests.filter((request) => request.mode === mode)
  assert.doesNotMatch(text(byMode("first")[0]), /\[Team roster v/)
  const note = text(byMode("changed")[0]).match(/\[Team roster v2: changed code-review \(profile\) to reviewer[^\]]*Security reviewer for auth code[^\]]*\]/)?.[0]
  assert.ok(note, `the changed turn carries the note: ${text(byMode("changed")[0]).slice(-600)}`)
  const after = text(byMode("after")[0])
  assert.equal(after.split("[Team roster v").length - 1, 1, "the stored note is replayed once and not announced again")
  assert.ok(after.includes(note), "the replayed note is byte-identical")
})

test("installed runtime retains diagnostics when an isolated provider never responds", { skip: !executable, timeout: 25000 }, async () => {
  let failure
  try {
    await withRuntimeFixture({ name: "native-provider-hang", timeout: 20000, runtime: executable }, async ({ directory, run }) => {
      const project = path.join(directory, "project")
      for (const folder of ["config", "data", "state", "cache", "home", "project/.opencode"])
        await mkdir(path.join(directory, folder), { recursive: true })
      await seedRuntimePlugins(directory)
      const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
      registry.providers.lan.baseURL = "http://fixture.invalid/v1"
      Object.assign(registry.providers.lan.models.glm, { id: "fixture-goal", context: 65536, contextMode: "manual" })
      const filename = path.join(directory, "registry.json")
      await saveRegistry(filename, registry)
      const config = buildConfig(registry, filename, project)
      config.plugin.unshift([new URL("./fixtures/goal-provider.js", import.meta.url).href, { trace: path.join(directory, "requests.jsonl"), mode: "hang" }])
      await run(executable, ["run", "--format", "json", "--agent", "nurel", "Exercise a stalled fixture"], {
        cwd: project,
        env: { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
      }, { name: "native-hang", timeout: 10000 })
      assert.fail("the stalled provider must hit its child deadline")
    })
  } catch (error) { failure = error }
  try {
    assert.match(failure.message, /native-hang exceeded.*deadline/)
    assert.match(await readFile(path.join(failure.diagnostics, "requests.jsonl"), "utf8"), /"mode":"hang"/)
    assert.ok((await readFile(path.join(failure.diagnostics, "opencode.log.tail"), "utf8")).length > 0)
    const record = JSON.parse(await readFile(path.join(failure.diagnostics, "1-native-hang.json"), "utf8"))
    assert.equal(record.timedOut, true)
    assert.equal(record.signal, "SIGKILL")
    assert.throws(() => process.kill(record.pid, 0), { code: "ESRCH" })
  } finally {
    if (failure?.diagnostics) await rm(failure.diagnostics, { recursive: true, force: true })
    // The folder the failures were kept in goes with its last one (a run that leaves it fails, test/run.js).
    if (failure?.diagnostics) await rmdir(path.dirname(failure.diagnostics)).catch(() => {})
    if (failure?.workspace) await rm(failure.workspace, { recursive: true, force: true })
  }
})
