import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, writeFile, realpath, symlink, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { fileURLToPath } from "node:url"
import { buildConfig } from "../src/config.js"
import { validateRegistry, resolveSpecialist, loadRegistry, saveRegistry } from "../src/registry.js"
import { doctor, discover, callSpecialist } from "../src/endpoints.js"
import { dispatch, tools } from "../src/mcp.js"
import { detectContext, syncContext } from "../src/context.js"
import { workflowRoster, workflowStatus, specialistSessions, sessionCalls } from "../src/status.js"
import { prepareTui } from "../src/tui-config.js"
import outputPlugin from "../src/output-plugin.js"
import { privateEnvironment } from "../src/privacy.js"
import { PRIVATE_ENV, RUNTIME, VERSION_VARIABLE, providerTimeouts, runtimeEnv, useRuntime } from "../src/engine/index.js"
import { endpointURL } from "../src/agents.js"
import { removeLast } from "./fixtures/remove-last.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0])

function registry() {
  const result = structuredClone(example)
  result.providers.lan.models.glm.id = "actual-glm-alias"
  result.providers.lan.models.glm.outputMode = "manual"
  result.providers.lan.models.glm.output = 8192
  result.providers.ollama.models.review = { id: "local-review:latest", tools: true }
  result.providers.ollama.models.vision = { id: "local-vision:latest", vision: true }
  result.providers["image-local"].models.image = { id: "local-diffusion", image: true }
  result.specialists["code-review"].model = "ollama/review"
  result.specialists["image-to-text"].model = "ollama/vision"
  result.specialists["text-to-image"].model = "image-local/image"
  return result
}

async function workspace(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-workflow-"))
  removeLast(t, directory)
  return directory
}

// Use an explicit Fetch-compatible transport, with real Response/ReadableStream
// objects, so wire-contract tests run without opening sockets or replacing globals.
async function server(t, handler) {
  const calls = []
  const transport = async (url, options) => {
    const req = { url: new URL(url).pathname, query: new URL(url).searchParams, headers: Object.fromEntries(Object.entries(options.headers).map(([key, value]) => [key.toLowerCase(), value])) }
    const body = options.body ? JSON.parse(options.body) : undefined
    calls.push({ ...req, body })
    const chunks = []
    let status = 200
    let headers = {}
    const res = {
      writeHead(code, values) { status = code; headers = values },
      write(chunk) { chunks.push(Buffer.from(chunk)) },
      end(chunk) { if (chunk) chunks.push(Buffer.from(chunk)) },
    }
    await handler(req, res, body)
    return new Response(new ReadableStream({ start(controller) { chunks.forEach((chunk) => controller.enqueue(chunk)); controller.close() } }), { status, headers })
  }
  return { baseURL: "http://fixture.invalid/v1", calls, transport }
}

function sendJSON(res, body) {
  res.writeHead(200, { "Content-Type": "application/json" })
  res.end(JSON.stringify(body))
}

test("native routing preserves upstream IDs, V1 schema, keys, and read-only review permissions", () => {
  const data = registry()
  data.specialists["code-review"].enabled = true
  data.providers.openrouter.models.review = { id: "vendor/model-with/slashes", tools: true }
  data.specialists["code-review"].model = "openrouter/review"
  // Without its key the reviewer sits out of the launch (src/config.js keyNotes says why), and main is not offered it.
  const keyless = buildConfig(data, "/tmp/registry.json", "/tmp", {})
  assert.deepEqual(keyless.watcher.ignore, [".nurel/team/**", ".nurel/connect/**", ".nurel/goal.json.lock*"])
  assert.deepEqual(keyless.agent["code-review"], { disable: true })
  assert.equal(keyless.agent.nurel.permission.task["code-review"], undefined)
  const config = buildConfig(data, "/tmp/registry.json", "/tmp", { OPENROUTER_API_KEY: "secret-value" })
  assert.equal(config.provider.lan.models.glm.id, "actual-glm-alias")
  assert.equal(config.provider.openrouter.npm, "@openrouter/ai-sdk-provider")
  assert.equal(config.provider.openrouter.models.review.id, "vendor/model-with/slashes")
  assert.equal(config.agent["code-review"].permission["*"], "deny")
  assert.equal(config.agent["code-review"].permission.read, "allow")
  assert.equal(config.agent.nurel.permission.task["code-review"], "allow")
  assert.equal(config.small_model, data.main)
  assert.equal(config.providers, undefined)
  assert.ok(!JSON.stringify(config).includes("secret-value"))
  assert.equal(config.mcp.workflow.enabled, false)
})

test("unresolved models, invalid capabilities, and malformed registry fail before launch", () => {
  assert.throws(() => buildConfig(example, "/tmp/r.json", "/tmp"), /no upstream model ID/)
  const data = registry()
  data.specialists["image-to-text"].enabled = true
  data.specialists["image-to-text"].model = "ollama/review"
  assert.throws(() => validateRegistry(data), /vision: true/)
  data.specialists["image-to-text"].enabled = false
  data.specialists["code-review"].enabled = true
  data.providers.ollama.models.review.tools = false
  assert.throws(() => validateRegistry(data), /tools: true/)
  data.specialists["code-review"].enabled = false
  data.providers.lan.baseURL = "http://user:secret@host/v1"
  assert.throws(() => validateRegistry(data), /Invalid baseURL/)
})

test("only activated tool specialists appear; disabled calls fail", async () => {
  const data = registry()
  assert.deepEqual(tools(data), [])
  data.specialists["image-to-text"].enabled = true
  // An image helper backs the image plugin's workflow_image (src/media-plugin.js), never an MCP tool.
  data.specialists["text-to-image"].enabled = true
  assert.deepEqual(tools(data).map((item) => item.name), ["specialist_image_to_text"])
  const response = await dispatch({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "specialist_text_to_image", arguments: { prompt: "test" } } }, data, "/tmp")
  assert.equal(response.error.code, -32602)
  assert.throws(() => resolveSpecialist(data, "code-review"), /disabled/)
  assert.equal(await dispatch({ jsonrpc: "2.0", method: "notifications/initialized" }, data, "/tmp"), undefined)
})

test("doctor checks fragmented streaming tool calls and tool-result continuation", async (t) => {
  const fixture = await server(t, (req, res, body) => {
    if (req.url === "/v1/models") return sendJSON(res, { data: [{ id: "actual-glm-alias" }] })
    if (req.url === "/props") return sendJSON(res, { modalities: { vision: false } })
    const marker = JSON.stringify(body.messages).match(/nurel-[a-f0-9-]+/)[0]
    const events = body.tools ? [
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "workflow_echo", arguments: '{"val' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: `ue":"${marker}"}` } }] }, finish_reason: "tool_calls" }] },
    ] : [{ choices: [{ delta: { content: marker }, finish_reason: "stop" }] }]
    res.writeHead(200, { "Content-Type": "text/event-stream" })
    for (const event of events) {
      const line = `data: ${JSON.stringify(event)}\r\n\r\n`
      res.write(line.slice(0, 11))
      res.write(line.slice(11))
    }
    res.end("data: [DONE]\n\n")
  })
  const data = registry()
  data.providers.lan.baseURL = fixture.baseURL
  const result = await doctor(data, true, {}, fixture.transport)
  assert.equal(result[0].ok, true)
  assert.equal(result[0].toolResult, true)
  assert.equal(fixture.calls.length, 5)
  const continuation = fixture.calls.filter((item) => item.url === "/v1/chat/completions").at(-1)
  assert.equal(continuation.body.messages[2].role, "tool")
  assert.equal(continuation.body.messages[2].tool_call_id, "call_1")
})

test("doctor fails an endpoint that ignores tools and a mismatched model ID", async (t) => {
  const fixture = await server(t, (req, res, body) => {
    if (!body) return sendJSON(res, { data: [{ id: "actual-glm-alias" }] })
    const marker = JSON.stringify(body.messages).match(/nurel-[a-f0-9-]+/)[0]
    res.writeHead(200, { "Content-Type": "text/event-stream" })
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: marker }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`)
  })
  const data = registry()
  data.providers.lan.baseURL = fixture.baseURL
  assert.equal((await doctor(data, true, {}, fixture.transport))[0].ok, false)
  data.providers.lan.models.glm.id = "not-on-server"
  const failed = await doctor(data, false, {}, fixture.transport)
  assert.match(failed[0].error, /not advertised/)
})

test("Ollama discovery uses native API and authenticated vision uses chat completions", async (t) => {
  const directory = await workspace(t)
  await writeFile(path.join(directory, "image.png"), png)
  const fixture = await server(t, (req, res, body) => {
    if (req.url === "/api/tags") return sendJSON(res, { models: [{ name: "local-vision:latest" }] })
    assert.equal(req.url, "/v1/chat/completions")
    assert.equal(body.model, "local-vision:latest")
    assert.equal(body.messages[0].content[1].image_url.url, `data:image/png;base64,${png.toString("base64")}`)
    sendJSON(res, { choices: [{ message: { content: "Visible text: hello" } }] })
  })
  const data = registry()
  data.providers.ollama.baseURL = fixture.baseURL
  data.providers.ollama.apiKeyEnv = "TEST_KEY"
  data.specialists["image-to-text"].enabled = true
  assert.equal((await discover(data.providers.ollama, { TEST_KEY: "fixture-key" }, fixture.transport))[0].id, "local-vision:latest")
  const result = await callSpecialist(data, "image-to-text", { prompt: "Transcribe", image_path: "image.png" }, directory, { TEST_KEY: "fixture-key" }, fixture.transport)
  assert.match(result.content[0].text, /hello/)
  assert.ok(fixture.calls.every((item) => item.headers.authorization === "Bearer fixture-key"))
})

test("a specialist on a nurel gateway names itself on its request, and a refusal reads as the gateway's message", async (t) => {
  const directory = await workspace(t)
  await writeFile(path.join(directory, "image.png"), png)
  const data = registry()
  data.providers.ollama = { ...data.providers.ollama, kind: "nurel", baseURL: "http://gateway.test:8088/v1", apiKeyEnv: "NUREL_CONNECT_KEY" }
  data.specialists["image-to-text"].enabled = true
  const sent = []
  const answers = [Response.json({ choices: [{ message: { content: "Visible text: hello" } }] }),
    Response.json({ error: { code: "capacity", message: "every slot is busy (503)" } }, { status: 503, headers: { "X-Nurel-Dispatched": "false", "Retry-After": "2" } })]
  const transport = async (url, init) => {
    sent.push(new Headers(init.headers))
    return answers.shift()
  }
  const args = { prompt: "Transcribe", image_path: "image.png" }
  assert.match((await callSpecialist(data, "image-to-text", args, directory, { NUREL_CONNECT_KEY: "fixture-key" }, transport)).content[0].text, /hello/)
  assert.equal(sent[0].get("x-nurel-agent"), `nurelcode-${process.pid}/image-to-text`)
  const refused = await callSpecialist(data, "image-to-text", args, directory, { NUREL_CONNECT_KEY: "fixture-key" }, transport).catch((error) => error)
  assert.match(refused.message, /nurel gateway at gateway\.test/)
  assert.doesNotMatch(refused.message, /HTTP 503|\b503\b/)
})

test("local discovery preserves loopback destinations and uses the serving backend's inventory API", async () => {
  const cases = [
    ["http://localhost:8080", "openai-compatible", "http://localhost:8080/v1/models"],
    ["http://127.0.0.1:8080/v1/", "openai-compatible", "http://127.0.0.1:8080/v1/models"],
    ["http://[::1]:8080/v1", "openai-compatible", "http://[::1]:8080/v1/models"],
    ["http://localhost:11434", "ollama", "http://localhost:11434/api/tags"],
    ["http://127.0.0.1:11434/v1", "ollama", "http://127.0.0.1:11434/api/tags"],
  ]
  for (const [input, kind, expected] of cases) {
    const result = await discover({ kind, baseURL: endpointURL(input, kind) }, {}, async (url, options) => {
      assert.equal(url, expected)
      assert.equal(options.method, "GET")
      assert.equal(options.redirect, "error")
      return Response.json(kind === "ollama" ? { models: [{ name: "local-model" }] } : { data: [{ id: "local-model" }] })
    })
    assert.deepEqual(result, [{ id: "local-model", name: "local-model" }])
  }
})

test("vision denies traversal and symlinks escaping the workspace before network access", async (t) => {
  const directory = await workspace(t)
  const outside = await workspace(t)
  await writeFile(path.join(outside, "image.png"), png)
  await symlink(outside, path.join(directory, "escape"))
  const data = registry()
  data.specialists["image-to-text"].enabled = true
  for (const image_path of [path.join(outside, "image.png"), "escape/image.png"])
    await assert.rejects(callSpecialist(data, "image-to-text", { prompt: "Describe", image_path }, directory), /outside the workspace/)
})

test("local and OpenRouter image endpoints save bytes with correct extensions", async (t) => {
  const directory = await workspace(t)
  const fixture = await server(t, (req, res, body) => {
    assert.equal(body.prompt, "A landscape")
    sendJSON(res, { data: [{ b64_json: png.toString("base64"), media_type: "image/png" }] })
  })
  const data = registry()
  data.specialists["text-to-image"].enabled = true
  for (const kind of ["openai-images", "openrouter"]) {
    data.providers["image-local"].kind = kind
    data.providers["image-local"].baseURL = fixture.baseURL
    const result = await callSpecialist(data, "text-to-image", { prompt: "A landscape" }, directory, {}, fixture.transport)
    const artifact = JSON.parse(result.content[0].text)
    assert.ok(artifact.path.startsWith(await realpath(directory)))
    assert.equal(artifact.mimeType, "image/png")
    assert.deepEqual(await readFile(artifact.path), png)
  }
  assert.deepEqual(fixture.calls.map((item) => item.url), ["/v1/images/generations", "/v1/images"])
  assert.equal(fixture.calls[0].body.response_format, "b64_json")
  assert.equal(fixture.calls[1].body.response_format, undefined)
})

test("image generation does not create artifacts through an escaping .nurel symlink", async (t) => {
  const directory = await workspace(t)
  const outside = await workspace(t)
  await symlink(outside, path.join(directory, ".nurel"))
  const fixture = await server(t, (req, res) => sendJSON(res, { data: [{ b64_json: png.toString("base64") }] }))
  const data = registry()
  data.providers["image-local"].baseURL = fixture.baseURL
  data.specialists["text-to-image"].enabled = true
  await assert.rejects(callSpecialist(data, "text-to-image", { prompt: "A landscape" }, directory, {}, fixture.transport), /outside the workspace/)
  await assert.rejects(readFile(path.join(outside, "artifacts")), /ENOENT/)
})

test("MCP subprocess frames initialize, notifications and tools/list on stdout", async (t) => {
  const directory = await workspace(t)
  const filename = path.join(directory, "registry.json")
  const data = registry()
  data.specialists["image-to-text"].enabled = true
  await saveRegistry(filename, data)
  const child = spawn(process.execPath, [fileURLToPath(new URL("../src/mcp.js", import.meta.url)), "--registry", filename, "--workspace", directory], { stdio: ["pipe", "pipe", "pipe"] })
  let output = ""
  let errors = ""
  child.stdout.on("data", (chunk) => { output += chunk })
  child.stderr.on("data", (chunk) => { errors += chunk })
  child.stdin.end([
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ].map((item) => JSON.stringify(item)).join("\n") + "\n")
  assert.equal((await once(child, "close"))[0], 0, errors)
  const messages = output.trim().split("\n").map((line) => JSON.parse(line))
  assert.equal(messages.length, 2)
  assert.equal(messages[0].result.serverInfo.name, "nurel-workflow")
  assert.equal(messages[1].result.tools[0].name, "specialist_image_to_text")
})

test("activation persists atomically and launcher passes config to executable in the target workspace", async (t) => {
  const directory = await workspace(t)
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry())
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url))
  const run = async (args, targetWorkspace = directory) => {
    const child = spawn(process.execPath, [cli, "--registry", filename, "--workspace", targetWorkspace, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, OTEL_EXPORTER_OTLP_ENDPOINT: "http://telemetry.invalid", OPENCODE_AUTO_SHARE: "true", OPENCODE_DISABLE_MODELS_FETCH: "false" },
    })
    let stderr = ""
    child.stderr.on("data", (chunk) => { stderr += chunk })
    child.stdout.resume()
    assert.equal((await once(child, "close"))[0], 0, stderr)
    return stderr
  }
  await run(["activate", "code-review", "--model", "ollama/review"])
  assert.equal((await loadRegistry(filename, path.dirname(filename))).specialists["code-review"].enabled, true)
  // A stand-in for the pinned runtime: a launch refuses a runtime of another generation.
  const fake = path.join(directory, "fake-opencode.cjs")
  await writeFile(fake, `#!${process.execPath}
if (process.argv.includes("--version")) { console.log(${JSON.stringify(RUNTIME.version)}); process.exit(0) }
require("node:fs").writeFileSync(${JSON.stringify(path.join(directory, "received.json"))}, JSON.stringify({config: JSON.parse(process.env.OPENCODE_CONFIG_CONTENT), projectConfigFlag: process.env.OPENCODE_DISABLE_PROJECT_CONFIG ?? null, telemetryEndpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? null, telemetryDisabled: process.env.OTEL_SDK_DISABLED, shareDisabled: process.env.OPENCODE_DISABLE_SHARE ?? null, autoShare: process.env.OPENCODE_AUTO_SHARE, catalogDisabled: process.env.OPENCODE_DISABLE_MODELS_FETCH, runtimeVersion: process.env.${VERSION_VARIABLE}}))`, { mode: 0o700 })
  assert.doesNotMatch(await run(["run", "--skip-checks", "--opencode", fake]), /Automatic compaction is off/)
  const received = JSON.parse(await readFile(path.join(directory, "received.json"), "utf8"))
  assert.equal(received.config.agent["code-review"].model, "ollama/review")
  assert.deepEqual(received.config.compaction, { auto: true, prune: false, reserved: 0 }, "old tool results are not pruned by default")
  assert.equal(received.config.experimental.openTelemetry, false)
  assert.deepEqual(received.config.enabled_providers, ["lan", "ollama"])
  assert.equal(received.telemetryEndpoint, null)
  assert.equal(received.telemetryDisabled, "true")
  // The launcher reads the stand-in's version and gives the runtime the private variables of the
  // profile it selects (no share switch where the runtime has none).
  assert.equal(received.runtimeVersion, RUNTIME.version)
  useRuntime(received.runtimeVersion)
  t.after(() => useRuntime(undefined))
  assert.equal(received.shareDisabled, PRIVATE_ENV.OPENCODE_DISABLE_SHARE ?? null)
  assert.equal(received.config.share, "disabled")
  assert.equal(received.autoShare, "false")
  assert.equal(received.catalogDisabled, "true")
  // The launch runs in the workspace's real folder (macOS keeps temporary folders behind /var).
  assert.equal(received.config.mcp.workflow.command.at(-1), await realpath(directory))
  // A project's own runtime config stays off everywhere unless the user chooses it.
  assert.equal(received.projectConfigFlag, process.env.OPENCODE_DISABLE_PROJECT_CONFIG ?? "true")
  const harness = fileURLToPath(new URL("../../../", import.meta.url))
  const args = ["run", "--skip-checks", "--opencode", fake]
  await run(args, harness)
  assert.equal(JSON.parse(await readFile(path.join(directory, "received.json"), "utf8")).projectConfigFlag, process.env.OPENCODE_DISABLE_PROJECT_CONFIG ?? "true")
  await run(["run", "--project-config", ...args.slice(1)], harness)
  assert.equal(JSON.parse(await readFile(path.join(directory, "received.json"), "utf8")).projectConfigFlag, "false")
  // A project's own registry, which --workspace once switched to, is said to be unread, never read.
  await mkdir(path.join(directory, ".nurel"), { recursive: true })
  await writeFile(path.join(directory, ".nurel", "workflow.json"), "{}")
  assert.match(await run(["run", "--skip-checks", "--opencode", fake]), /\.nurel\/workflow\.json is no longer read: every project shares .*registry\.json and keeps its own model choices there\./)
  await rm(path.join(directory, ".nurel", "workflow.json"))
  await run(["compaction", "set", "--auto", "off"])
  assert.match(await run(["run", "--skip-checks", "--opencode", fake]), /Automatic compaction is off: a session that fills its context stops on a cut-off reply until you run \/compact/,
    "an explicit off from an older registry is kept, and said at launch")
  await run(["compaction", "set", "--auto", "on"])
  await run(["deactivate", "code-review"])
  assert.equal((await loadRegistry(filename, path.dirname(filename))).specialists["code-review"].enabled, false)
})

test("privacy removes inherited OTLP exporters without dropping model credentials or changing the parent environment", () => {
  const env = {
    OTEL_EXPORTER_OTLP_ENDPOINT: "http://telemetry.invalid",
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://telemetry.invalid/traces",
    OTEL_EXPORTER_OTLP_HEADERS: "authorization=secret",
    OTEL_RESOURCE_ATTRIBUTES: "user.id=private",
    OTEL_SDK_DISABLED: "false", OPENROUTER_API_KEY: "model-key",
  }
  const result = privateEnvironment(env)
  assert.equal(result.OTEL_EXPORTER_OTLP_ENDPOINT, undefined)
  assert.equal(result.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, undefined)
  assert.equal(result.OTEL_EXPORTER_OTLP_HEADERS, undefined)
  assert.equal(result.OTEL_RESOURCE_ATTRIBUTES, undefined)
  assert.equal(result.OTEL_SDK_DISABLED, "true")
  assert.equal(result.OTEL_TRACES_EXPORTER, "none")
  assert.equal(result.OPENROUTER_API_KEY, "model-key")
  assert.equal(result.OPENCODE_DISABLE_LSP_DOWNLOAD, "true")
  assert.equal(result.OPENCODE_DISABLE_DEFAULT_PLUGINS, "true")
  assert.equal(result.OPENCODE_DISABLE_AUTOUPDATE, "true")
  assert.equal(env.OTEL_SDK_DISABLED, "false")
})

test("llama.cpp context uses slot allocation rather than training maximum or total allocation", async (t) => {
  const data = registry()
  const fixture = await server(t, (req, res) => {
    assert.equal(req.query.get("model"), "actual-glm-alias")
    if (req.url === "/slots") return sendJSON(res, [{ n_ctx: 131072 }, { n_ctx: 65536 }])
    throw new Error(`Unexpected route ${req.url}`)
  })
  data.providers.lan.baseURL = fixture.baseURL
  const selected = { provider: data.providers.lan, model: data.providers.lan.models.glm }
  assert.deepEqual(await detectContext(selected, {}, fixture.transport), {
    context: 65536, source: "llama.cpp /slots (per slot)", slots: 2,
  })
  assert.equal(fixture.calls.length, 1)
})

test("disabled slots fall back to props; malformed or unreachable metadata never invents a context", async (t) => {
  const data = registry()
  const fixture = await server(t, (req, res) => {
    if (req.url === "/slots") { res.writeHead(501, {}); res.end(); return }
    sendJSON(res, { default_generation_settings: { n_ctx: 262144 }, total_slots: 4 })
  })
  data.providers.lan.baseURL = fixture.baseURL
  const results = await syncContext(data, "lan", {}, fixture.transport)
  assert.equal(results[0].context, 262144)
  assert.equal(data.providers.lan.models.glm.context, 262144)
  assert.equal(data.providers.lan.models.glm.output, 8192)
  const bad = await server(t, (req, res) => sendJSON(res, { n_ctx_train: 1000000 }))
  const fallback = await syncContext(data, "lan", {}, bad.transport)
  assert.equal(fallback[0].source, "configured fallback")
  assert.equal(fallback[0].context, 262144)
  assert.match(fallback[0].error, /no valid per-slot/)
})

test("Ollama context matches loaded model and preserves explicit output and manual context", async (t) => {
  const data = registry()
  data.specialists["code-review"].enabled = true
  const fixture = await server(t, (req, res) => {
    assert.equal(req.url, "/api/ps")
    sendJSON(res, { models: [{ name: "other-model", context_length: 262144 }, { name: "local-review:latest", context_length: 4096 }] })
  })
  data.providers.ollama.baseURL = fixture.baseURL
  const results = await syncContext(data, "ollama", {}, fixture.transport)
  assert.equal(results[0].context, 4096)
  assert.equal(data.providers.ollama.models.review.output, undefined)
  assert.equal(results[0].output, 8192)
  data.providers.ollama.models.review.contextMode = "manual"
  data.providers.ollama.models.review.context = 65536
  assert.equal((await syncContext(data, "ollama", {}, fixture.transport))[0].context, 65536)
  assert.equal(fixture.calls.length, 1)
  data.providers.ollama.models.review.contextMode = "auto"
  data.providers.ollama.models.review.id = "unloaded-model"
  assert.match((await syncContext(data, "ollama", {}, fixture.transport))[0].error, /load\/probe/)
})

test("server output comes from props defaults, never the last slot request or a quarter-context cap", async (t) => {
  const data = registry()
  data.providers.lan.models.glm.outputMode = "server"
  const fixture = await server(t, (req, res) => {
    if (req.url === "/slots") return sendJSON(res, [{ n_ctx: 196608, params: { n_predict: 8192 } }])
    sendJSON(res, { default_generation_settings: { n_ctx: 196608, params: { n_predict: 131072 } } })
  })
  data.providers.lan.baseURL = fixture.baseURL
  const limits = await syncContext(data, "lan", {}, fixture.transport)
  assert.equal(limits[0].output, 131072)
  assert.equal(data.providers.lan.models.glm.serverOutput, 131072)
  const config = buildConfig(data, "/registry", "/workspace", {}, new Set(limits.filter((item) => !item.error).map((item) => item.model)))
  assert.equal(config.provider.lan.models.glm.limit.output, 131072)
  assert.equal(config.provider.lan.models.glm.limit.input, 157286)
  assert.deepEqual(config.plugin.find(([url]) => url.endsWith("output-plugin.js"))[1], { models: ["lan/glm"] })
  const plugin = await outputPlugin({}, config.plugin.find(([url]) => url.endsWith("output-plugin.js"))[1])
  const params = { maxOutputTokens: 32000, temperature: 0.2 }
  await plugin["chat.params"]({ model: { providerID: "lan", id: "glm" } }, params)
  assert.equal(params.maxOutputTokens, undefined)
  assert.equal(params.temperature, 0.2)
  const other = { maxOutputTokens: 8192 }
  await plugin["chat.params"]({ model: { providerID: "ollama", id: "review" } }, other)
  assert.equal(other.maxOutputTokens, 8192)
})

test("unlimited and unadvertised server output are explicit instead of invented numeric caps", async (t) => {
  const data = registry()
  data.providers.lan.models.glm.outputMode = "server"
  const fixture = await server(t, (req, res) => {
    if (req.url === "/slots") return sendJSON(res, [{ n_ctx: 196608 }])
    sendJSON(res, { default_generation_settings: { n_ctx: 196608, params: { n_predict: -1 } } })
  })
  data.providers.lan.baseURL = fixture.baseURL
  const limits = await syncContext(data, "lan", {}, fixture.transport)
  assert.equal(limits[0].output, "unlimited")
  assert.equal(data.providers.lan.models.glm.serverOutput, -1)
  const missing = await server(t, (req, res) => sendJSON(res, req.url === "/slots" ? [{ n_ctx: 196608 }] : {}))
  assert.equal((await syncContext(data, "lan", {}, missing.transport))[0].output, "server-default")
  data.providers.lan.models.glm.outputMode = "invalid"
  assert.throws(() => validateRegistry(data), /Invalid outputMode/)
})

test("workflow status separates configured agents, concurrent calls, background work and errors", () => {
  const data = registry()
  data.specialists["code-review"].enabled = true
  data.specialists["image-to-text"].enabled = true
  const roster = workflowRoster(data)
  assert.equal(JSON.stringify(roster).includes("apiKey"), false)
  const initial = workflowStatus(roster, {})
  assert.deepEqual(initial.specialists.map((item) => item.status), ["enabled", "enabled", "disabled"])
  const calls = [
    { type: "tool", tool: "task", state: { status: "completed", input: { subagent_type: "code-review" }, metadata: { sessionId: "child" } } },
    { type: "tool", tool: "workflow_specialist_image_to_text", state: { status: "running" } },
  ]
  const busy = workflowStatus(roster, { parts: calls, sessionStatus: "busy", childStatuses: { child: "busy" } })
  assert.equal(busy.main.status, "running")
  assert.deepEqual(busy.specialists.map((item) => item.status), ["running", "running", "disabled"])
  const finished = workflowStatus(roster, { parts: [calls[0], { ...calls[1], state: { status: "error" } }], sessionStatus: "idle", childStatuses: { child: "idle" } })
  assert.deepEqual(finished.specialists.map((item) => item.status), ["done", "error", "disabled"])
  const interrupted = workflowStatus(roster, { parts: [calls[1]], sessionStatus: "idle" })
  assert.equal(interrupted.specialists[1].status, "interrupted")
  assert.equal(workflowStatus(roster, { mcp: { status: "failed" } }).specialists[1].status, "unavailable")
  const childView = workflowStatus(roster, { main: { ...roster.specialists[0], id: "code-review" }, sessionStatus: "busy" })
  assert.equal(childView.main.reference, "ollama/review")
  assert.equal(childView.main.id, "code-review")
})

test("session calls read each finished reply once and give the helpers and statuses its parts give", () => {
  const data = registry()
  data.specialists["code-review"].enabled = true
  data.specialists["image-to-text"].enabled = true
  const roster = workflowRoster(data)
  const parts = {
    m1: [{ type: "text", text: "plan" }, { type: "tool", tool: "task", state: { status: "completed", input: { subagent_type: "code-review", prompt: "Review it" }, output: "done", metadata: { sessionId: "child-1" } } }],
    m2: [{ type: "tool", tool: "workflow_agent_start", state: { status: "completed", input: { agent: "code-review" }, metadata: { agent: "code-review", sessionId: "child-2" } } }],
    m3: [{ type: "tool", tool: "workflow_specialist_image_to_text", state: { status: "error", error: "MessageAbortedError: Aborted", input: {} } }],
    m4: [{ type: "tool", tool: "workflow_agent_result", state: { status: "running", input: { task_id: "child-2" } } }],
  }
  const messages = [{ id: "u1", role: "user" }, ...["m1", "m2", "m3", "m4"].map((id, index) => ({ id, role: "assistant", time: { completed: index + 1 } }))]
  const reads = []
  const partsOf = (id) => { reads.push(id); return parts[id] ?? [] }
  const kept = new Map()
  const calls = sessionCalls(messages, partsOf, kept)
  const raw = messages.flatMap((message) => parts[message.id] ?? [])
  assert.deepEqual(specialistSessions(roster, calls), specialistSessions(roster, raw))
  for (const sessionStatus of ["idle", "busy"])
    assert.deepEqual(workflowStatus(roster, { sessionStatus, parts: calls }), workflowStatus(roster, { sessionStatus, parts: raw }))
  assert.deepEqual(reads, ["m1", "m2", "m3", "m4"], "the user's messages hold no calls and are not read")
  reads.length = 0
  assert.deepEqual(sessionCalls(messages, partsOf, kept), calls)
  assert.deepEqual(reads, ["m4"], "only a reply with a call still running is read again")
  parts.m4[0].state.status = "completed"
  messages.push({ id: "m5", role: "assistant", time: { created: 9 } })
  parts.m5 = [{ type: "tool", tool: "task", state: { status: "pending", input: { subagent_type: "code-review" } } }]
  reads.length = 0
  assert.deepEqual(specialistSessions(roster, sessionCalls(messages, partsOf, kept))["code-review"], ["child-1", "child-2"])
  assert.equal(workflowStatus(roster, { sessionStatus: "busy", parts: sessionCalls(messages, partsOf, kept) }).specialists[0].status, "waiting")
  assert.deepEqual(reads, ["m4", "m5", "m5"], "a reply still being written is read on every update; one finished is kept once its calls end")
  const bounded = new Map()
  sessionCalls(Array.from({ length: 10 }, (_, index) => ({ id: `r${index}`, role: "assistant", time: { completed: index + 1 } })), () => [], bounded, 4)
  assert.deepEqual([...bounded.keys()], ["r6", "r7", "r8", "r9"], "only the newest finished replies are kept")
})

test("TUI launch configuration is private, cleaned up, and preserves an explicit custom override", async () => {
  const ui = await prepareTui(registry(), {})
  const config = JSON.parse(await readFile(ui.tuiConfig, "utf8"))
  assert.ok(config.plugin[0][0].endsWith("/src/tui.jsx"))
  assert.equal(config.plugin[0][1].roster.main.reference, "lan/glm")
  assert.equal(config.theme, "matrix")
  assert.equal(config.plugin[0][1].appearance, true)
  assert.equal(config.plugin[0][1].terminalTitle, true)
  assert.equal(runtimeEnv(ui.env, { cwd: "/workspace", tuiConfig: ui.tuiConfig }).OPENCODE_DISABLE_TERMINAL_TITLE, "true")
  assert.equal(config.plugin_enabled["internal:home-tips"], false)
  assert.equal(config.plugin_enabled["internal:sidebar-context"], false)
  assert.equal(config.plugin_enabled["internal:sidebar-mcp"], false)
  assert.equal(config.plugin_enabled["internal:sidebar-footer"], false)
  await ui.cleanup()
  await assert.rejects(readFile(ui.tuiConfig), /ENOENT/)
  const custom = await prepareTui(registry(), { OPENCODE_TUI_CONFIG: "/custom/tui.jsonc" })
  assert.equal(custom.tuiConfig, undefined)
  assert.match(custom.warning, /Custom OPENCODE_TUI_CONFIG preserved/)
  assert.ok(custom.env.NUREL_WORKFLOW_ROSTER)
  const inherited = runtimeEnv({ ...custom.env, OPENCODE_TUI_CONFIG: "/custom/tui.jsonc" }, { cwd: "/workspace", tuiConfig: custom.tuiConfig })
  assert.equal(inherited.OPENCODE_TUI_CONFIG, "/custom/tui.jsonc")
  assert.equal(inherited.OPENCODE_DISABLE_TERMINAL_TITLE, undefined)
  assert.deepEqual((await prepareTui(registry(), {}, false)).env, {})
  const configOverride = registry()
  configOverride.compaction = { auto: true, prune: false }
  assert.deepEqual(buildConfig(configOverride, "/registry", "/workspace", {}).compaction, { auto: true, prune: false, reserved: 0 })
  configOverride.compaction.auto = "false"
  assert.throws(() => validateRegistry(configOverride), /must be boolean/)
})

test("managed terminal branding preserves the user's explicit disabled-title preference", async (t) => {
  const configured = []
  t.after(() => Promise.all(configured.map((ui) => ui.cleanup())))
  for (const [value, enabled] of [["true", false], ["TRUE", false], ["1", false], ["false", true], ["0", true]]) {
    const ui = await prepareTui(registry(), { OPENCODE_DISABLE_TERMINAL_TITLE: value })
    configured.push(ui)
    const config = JSON.parse(await readFile(ui.tuiConfig, "utf8"))
    assert.equal(config.plugin[0][1].terminalTitle, enabled, value)
    assert.equal(runtimeEnv({ OPENCODE_DISABLE_TERMINAL_TITLE: value }, { cwd: "/workspace", tuiConfig: ui.tuiConfig }).OPENCODE_DISABLE_TERMINAL_TITLE, "true", "the native writer must not race the managed writer")
  }
})

test("local inference gets a request timeout long enough for a large first prefill; explicit and remote timeouts are kept", () => {
  const registry = structuredClone(example)
  registry.providers.lan.models.glm.id = "/weights/glm.gguf"
  const timeout = (changes) => {
    const copy = structuredClone(registry)
    changes(copy.providers.lan)
    return buildConfig(copy, "/tmp/registry.json", "/workspace").provider.lan.options.timeout
  }
  assert.equal(timeout((lan) => { delete lan.timeoutMs }), 1800000, "llama.cpp")
  assert.equal(timeout((lan) => { delete lan.timeoutMs; lan.kind = "ollama"; delete lan.contextSource }), 1800000, "Ollama")
  // A remote server streams: its three minutes bound the wait for headers and between chunks, and only
  // an hour's ceiling the whole request, so a long healthy reply is not cut off (src/reply-bounds.js).
  assert.equal(timeout((lan) => { delete lan.timeoutMs; delete lan.contextSource }), 3600000, "a remote OpenAI-compatible server")
  const remote = structuredClone(registry)
  delete remote.providers.lan.timeoutMs
  delete remote.providers.lan.contextSource
  const remoteOptions = buildConfig(remote, "/tmp/registry.json", "/workspace").provider.lan.options
  assert.deepEqual(Object.fromEntries(Object.keys(providerTimeouts(1)).map((key) => [key, remoteOptions[key]])), providerTimeouts(180000, 3600000, 180000))
  assert.equal(timeout((lan) => { lan.timeoutMs = 240000 }), 240000, "an explicit timeout")
  // Every bound the runtime applies gets the same value, so none cuts a long prefill short.
  const options = buildConfig(registry, "/tmp/registry.json", "/workspace").provider.lan.options
  assert.deepEqual(Object.fromEntries(Object.keys(providerTimeouts(1)).map((key) => [key, options[key]])), providerTimeouts(1800000))
})

test("registry rejects overflowing timeouts, non-object request bodies and inherited alias names", () => {
  const data = registry()
  data.providers.lan.timeoutMs = 3e9
  assert.throws(() => validateRegistry(data), /timeoutMs/)
  data.providers.lan.timeoutMs = 2147483647
  assert.doesNotThrow(() => validateRegistry(data))
  for (const body of ["abc", ["stream"], null]) {
    const candidate = registry()
    candidate.providers.lan.models.glm.body = body
    assert.throws(() => validateRegistry(candidate), /body must be an object/)
  }
  for (const reference of ["lan/__proto__", "lan/toString", "constructor/glm", "__proto__/glm"]) {
    const candidate = registry()
    candidate.specialists["code-review"].model = reference
    assert.throws(() => validateRegistry(candidate), /Unknown model alias/)
  }
})

test("a provider the user marks unmetered (self-hosted, no per-request cost) validates its flag and launches unchanged", () => {
  for (const flag of [true, false, undefined]) {
    const data = registry()
    data.providers.lan.unmetered = flag
    assert.doesNotThrow(() => validateRegistry(data))
  }
  for (const flag of ["yes", "true", 1, 0, null, {}]) {
    const data = registry()
    data.providers.lan.unmetered = flag
    assert.throws(() => validateRegistry(data), { message: "Invalid unmetered flag for lan; use true or false" })
  }
  const marked = registry()
  marked.providers.lan.unmetered = true
  assert.deepEqual(buildConfig(marked, "/tmp/registry.json", "/tmp"), buildConfig(registry(), "/tmp/registry.json", "/tmp"))
})

test("MCP answers every request id with the last valid effort after the registry becomes unreadable", async (t) => {
  const directory = await workspace(t)
  const filename = path.join(directory, "registry.json")
  const data = registry()
  data.specialists["image-to-text"].enabled = true
  await saveRegistry(filename, data)
  const child = spawn(process.execPath, [fileURLToPath(new URL("../src/mcp.js", import.meta.url)), "--registry", filename, "--workspace", directory], { stdio: ["pipe", "pipe", "pipe"] })
  let output = ""
  const first = Promise.withResolvers()
  child.stdout.on("data", (chunk) => { output += chunk; if (output.includes("\n")) first.resolve() })
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`)
  await first.promise
  await writeFile(filename, '{ "version": 1, "effort": ')
  child.stdin.end(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\nnot json\n`)
  assert.equal((await once(child, "close"))[0], 0)
  const messages = output.trim().split("\n").map((line) => JSON.parse(line))
  assert.deepEqual(messages.map((message) => message.id), [1, 2, null])
  assert.equal(messages[1].result.tools[0].name, "specialist_image_to_text")
  assert.equal(messages[2].error.code, -32700)
})

test("optional vision never blocks doctor, keeps an availability-independent prompt and validates its flag", async () => {
  const data = registry()
  Object.assign(data.specialists["image-to-text"], { enabled: true, optional: true })
  const offline = async (url) => {
    if (url.includes("11434")) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } })
    return Response.json({ data: [{ id: "actual-glm-alias" }] })
  }
  const results = await doctor(data, false, {}, offline)
  assert.deepEqual(results.map((item) => [item.model, item.ok, item.optional ?? false]), [["lan/glm", true, false], ["ollama/vision", false, true]])
  assert.match(results[1].error, /ECONNREFUSED/)
  const required = structuredClone(data)
  required.specialists["image-to-text"].optional = false
  assert.equal((await doctor(required, false, {}, offline))[1].optional, undefined)
  const shared = structuredClone(data)
  shared.specialists["code-review"] = { ...shared.specialists["code-review"], enabled: true, model: "ollama/vision" }
  shared.providers.ollama.models.vision.tools = true
  assert.equal((await doctor(shared, false, {}, offline))[1].optional, undefined, "a model a required specialist also uses stays required")
  const prompt = buildConfig(data, "/tmp/r.json", "/tmp").agent.nurel.prompt
  assert.match(prompt, /reach you as descriptions written by a separate vision model/)
  assert.match(prompt, /call workflow_specialist_image_to_text with an image_path/)
  assert.doesNotMatch(prompt, /cannot see images/)
  assert.equal(buildConfig(data, "/tmp/r.json", "/tmp").mcp.workflow.enabled, true)
  const none = registry()
  assert.match(buildConfig(none, "/tmp/r.json", "/tmp").agent.nurel.prompt, /No vision model is configured, so you cannot see images/)
  data.specialists["image-to-text"].optional = "yes"
  assert.throws(() => validateRegistry(data), /Invalid optional/)
})

test("doctor warns when a vision helper is an Ollama thinking model that would spend its output budget thinking", async () => {
  const data = registry()
  Object.assign(data.specialists["image-to-text"], { enabled: true, optional: true })
  const transport = async (url) => {
    if (url.endsWith("/api/tags")) return Response.json({ models: [{ name: "local-vision:latest" }] })
    if (url.endsWith("/api/show")) return Response.json({ capabilities: ["completion", "vision", "thinking"] })
    return Response.json({ data: [{ id: "actual-glm-alias" }] })
  }
  const vision = (results) => results.find((item) => item.model === "ollama/vision")
  const warned = vision(await doctor(data, false, {}, transport))
  assert.equal(warned.ok, true)
  assert.match(warned.warning, /thinking model.*body\.reasoning_effort "none".*think: false is ignored/)
  data.providers.ollama.models.vision.body = { reasoning_effort: "none" }
  assert.equal(vision(await doctor(data, false, {}, transport)).warning, undefined)
})

test("an offered model is configured like an active one so the model picker can switch to it mid-session", async () => {
  const { offerModel } = await import("../src/agents.js")
  const source = registry()
  source.providers.lan.models.spare = { id: "/weights/spare.gguf", name: "Spare", tools: true, context: 262144, contextMode: "manual",
    outputMode: "server", generation: { reasoningRetention: "all", maxOutputTokens: 4096 }, effort: { levels: ["low", "high"], default: "low", transport: "llama.cpp" } }
  assert.equal(buildConfig(source, "/tmp/registry.json", "/tmp").provider.lan.models.spare, undefined, "an unused model is not offered by default")
  const offered = offerModel(source, "lan/spare", true)
  const config = buildConfig(offered, "/tmp/registry.json", "/tmp")
  const model = config.provider.lan.models.spare
  assert.equal(model.limit.context, 262144, "a manual context is kept, so compaction has a real trigger")
  assert.equal(config.plugin.find(([url]) => url.endsWith("/generation-plugin.js"))[1].models["lan/spare"].maxOutputTokens, 4096)
  assert.deepEqual(config.plugin.find(([url]) => url.endsWith("/effort-plugin.js"))[1].profiles["lan/spare"].levels, ["low", "high"])
  assert.equal(config.agent.nurel.model, offered.main, "offering never changes the selected main model")
  assert.equal(Object.values(config.agent).some((agent) => agent.model === "lan/spare"), false, "and never creates an agent")
  assert.equal(buildConfig(offerModel(offered, "lan/spare", false), "/tmp/registry.json", "/tmp").provider.lan.models.spare, undefined)
  // Only a chat model with tools can serve as the main model, so only those are offered.
  source.providers.lan.models.spare.tools = false
  assert.throws(() => offerModel(source, "lan/spare", true), /tool calling can be offered/)
})

test("the agent admin lists specialists and selectable models, and applies model, description and status changes", async (t) => {
  const { agentRows, selectableModels, setAgentModel, setAgentDescription, setAgentEnabled, createAgent, removeAgentNamed } = await import("../src/agent-admin.js")
  const directory = await workspace(t)
  const filename = path.join(directory, "registry.json")
  const source = registry()
  source.providers.lan.models.spare = { id: "/weights/spare.gguf", name: "Spare", tools: true, context: 262144, contextMode: "manual" }
  source.providers["image-local"].models.painter = { id: "sd", tools: false }
  await saveRegistry(filename, source)
  const rows = agentRows(await loadRegistry(filename, path.dirname(filename)))
  const review = rows.find((row) => row.name === "code-review")
  assert.deepEqual([review.role, review.model, review.destination], ["reviewer", source.specialists["code-review"].model, "127.0.0.1:11434"])
  const models = selectableModels(source)
  assert.deepEqual(models.map((item) => item.reference).sort(), ["lan/glm", "lan/spare", "ollama/review"].filter((item) => models.some((model) => model.reference === item)).sort())
  assert.equal(models.some((item) => item.reference === "image-local/painter"), false, "an image model cannot run an agent")
  await setAgentModel(filename, path.dirname(filename), "code-review", "lan/spare")
  assert.equal((await loadRegistry(filename, path.dirname(filename))).specialists["code-review"].model, "lan/spare")
  await setAgentDescription(filename, path.dirname(filename), "code-review", "Looks for regressions and missing tests")
  assert.equal((await loadRegistry(filename, path.dirname(filename))).specialists["code-review"].description, "Looks for regressions and missing tests")
  await assert.rejects(setAgentDescription(filename, path.dirname(filename), "code-review", "   "), /1-400 characters/)
  await setAgentEnabled(filename, path.dirname(filename), "code-review", false)
  assert.equal((await loadRegistry(filename, path.dirname(filename))).specialists["code-review"].enabled, false)
  await createAgent(filename, path.dirname(filename), { name: "second-review", model: "lan/spare", description: "Second opinion" })
  const created = (await loadRegistry(filename, path.dirname(filename))).specialists["second-review"]
  assert.deepEqual([created.model, created.description, created.kind], ["lan/spare", "Second opinion", "agent"])
  await assert.rejects(createAgent(filename, path.dirname(filename), { name: "second-review", model: "lan/spare", description: "x" }), /already exists/)
  await assert.rejects(createAgent(filename, path.dirname(filename), { name: "Bad Name", model: "lan/spare", description: "x" }), /lowercase letters/)
  await removeAgentNamed(filename, path.dirname(filename), "second-review")
  assert.equal(Object.hasOwn((await loadRegistry(filename, path.dirname(filename))).specialists, "second-review"), false)
})

test("a main model that cannot be used is replaced for this launch by one that answers, without a question", async () => {
  const { candidates, launchWarnings, fallbackMain, noteLine } = await import("../src/launch-choice.js")
  const source = registry()
  // Aliases naming the same upstream model on the same server, plus a stale endpoint.
  source.providers.ollama.models.spare = { id: "local-review:latest", name: "Spare", tools: true }
  source.providers.stale = { kind: "ollama", baseURL: "http://host:11434/v1", models: { model: { id: "local-review:latest", tools: true } } }
  source.providers["image-local"].models.painter = { id: "sd", tools: false }
  const results = [
    { model: source.main, ok: false, error: "Server advertises 1 llama.cpp slots and 2 are configured. Reconfigure before launching." },
    { model: "ollama/review", ok: true, advertised: true },
  ]
  assert.deepEqual(candidates(source, results).map((item) => item.reference), ["ollama/review", "stale/model"],
    "the checked alias represents its server's model; a different server is still a choice")
  assert.match(noteLine(launchWarnings(source, results)[0]), /^lan\/glm \(used by main[^)]*\) cannot be used: Server advertises 1 llama\.cpp slots and 2 are configured\. Reconfigure before launching\. /)
  assert.deepEqual(launchWarnings(source, [{ model: "ollama/review", ok: false, optional: true, error: "down" }]), [])
  const asked = []
  const probe = async (provider) => { asked.push(provider.baseURL); return provider.baseURL.includes("host:11434") ? undefined : ["local-review:latest"] }
  assert.equal(await fallbackMain({ registry: source, results, probe }), "ollama/review", "a model the checks confirmed is taken")
  assert.deepEqual(asked, ["http://host:11434/v1"], "a server that already answered is not asked again")
  const silent = async () => undefined
  assert.equal(await fallbackMain({ registry: source, results, probe: silent }), "ollama/review", "a checked model needs no second ask; a stale endpoint is never taken")
  const deadOnly = { ...source, providers: { lan: source.providers.lan }, specialists: {} }
  assert.equal(await fallbackMain({ registry: deadOnly, results: [{ model: source.main, ok: false, error: "ECONNREFUSED" }], probe: silent }), undefined, "nothing else answers: the launch goes on unchanged")
  // The same model on another server comes first.
  const twin = structuredClone(source)
  twin.providers.lan2 = { kind: "openai-compatible", baseURL: "http://192.168.231.26:8080/v1", models: { glm: { ...source.providers.lan.models.glm, slot: undefined } } }
  delete twin.providers.lan2.models.glm.slot
  const twins = async (provider) => provider.baseURL.includes("192.168.231.26") ? [twin.providers.lan2.models.glm.id] : ["local-review:latest"]
  assert.equal(await fallbackMain({ registry: twin, results, probe: twins }), "lan2/glm")
})

test("a fallback main is taken only if its server lists the model, its key is set, and it shares no agent's slot", async () => {
  const { candidates, fallbackMain } = await import("../src/launch-choice.js")
  const source = registry()
  source.providers.ollama.models.gone = { id: "unloaded:latest", tools: true }
  source.providers.cloud = { kind: "openrouter", baseURL: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY", models: { coder: { id: "vendor/coder", tools: true } } }
  source.providers.deepseek = { kind: "openai-compatible", contextSource: "llama.cpp", baseURL: "http://192.168.231.21:8090/v1", parallelSlots: 3,
    models: { flash: { id: "deepseek-flash", tools: true, slot: 0 }, "worker-slot-1": { id: "deepseek-flash", tools: true, slot: 1 } } }
  source.specialists.worker = { kind: "agent", role: "coder", enabled: true, model: "deepseek/worker-slot-1", description: "coder", steps: 40 }
  const results = [{ model: source.main, ok: false, error: "connect ECONNREFUSED 192.168.231.21:8080" }]
  const references = (env) => candidates(source, results, env).map((item) => item.reference)
  assert.equal(references({}).includes("cloud/coder"), false, "an absent key is never taken: it would fail at once")
  assert.equal(references({ OPENROUTER_API_KEY: "set" }).includes("cloud/coder"), true)
  assert.equal(references({}).includes("deepseek/worker-slot-1"), false, "a worker's slot alias cannot become main")
  assert.equal(references({}).includes("deepseek/flash"), true, "the same model on a free slot is still a choice")
  const inventories = { "http://127.0.0.1:11434/v1": ["local-review:latest"], "http://192.168.231.21:8090/v1": ["deepseek-flash"] }
  const chosen = await fallbackMain({ registry: source, results, env: {}, probe: async (provider) => inventories[provider.baseURL] })
  assert.ok(["ollama/review", "deepseek/flash"].includes(chosen), chosen)
  assert.equal(await fallbackMain({ registry: source, results, env: {}, probe: async (provider) => provider.baseURL.includes("8090") ? ["other"] : undefined }), undefined,
    "a model its server no longer lists is not taken")
})

test("launch configures the council: a restricted cold-member agent, its plugin after orchestration, and member models only when their keys are set", () => {
  const council = (data) => {
    data.providers.openrouter.models.critic = { id: "vendor/critic", tools: true }
    data.providers.ollama.models.second = { id: "second:latest", tools: true }
    data.providers.ollama.models.pending = { id: null, tools: true }
    data.council = { members: {
      critic: { enabled: true, description: "Cloud critic", model: "openrouter/critic" },
      second: { enabled: true, description: "Local second opinion", model: "ollama/second" },
      unnamed: { enabled: true, description: "No upstream id yet", model: "ollama/pending" },
      resting: { enabled: false, description: "Disabled", model: "ollama/review" },
    }, settings: { stepsPerTurn: 24 } }
    return data
  }
  const keyless = buildConfig(council(registry()), "/tmp/registry.json", "/tmp", {})
  assert.equal(keyless.provider.openrouter, undefined, "a member whose key is missing is left out; launch does not fail")
  assert.equal(keyless.enabled_providers.includes("openrouter"), false)
  assert.equal(keyless.provider.ollama.models.second.id, "second:latest")
  assert.deepEqual(Object.keys(keyless.provider.ollama.models), ["second"], "no model without an upstream id, and none of a disabled member")
  const config = buildConfig(council(registry()), "/tmp/registry.json", "/tmp", { OPENROUTER_API_KEY: "secret-value" })
  assert.equal(config.provider.openrouter.models.critic.id, "vendor/critic")
  assert.ok(!JSON.stringify(config).includes("secret-value"))
  assert.deepEqual(config.agent.council, { mode: "subagent", description: "Council member (cold start)", prompt: config.agent.council.prompt, steps: 24,
    permission: { "*": "deny", ...Object.fromEntries(["read", "glob", "grep", "list", "bash", "webfetch",
      "workflow_app_view", "workflow_council_post", "workflow_council_report", "workflow_lessons"].map((tool) => [tool, "allow"])), skill: "deny" } })
  assert.match(config.agent.council.prompt, /^You are a member of the coordinator.s \(main.s\) council\. Think and answer as the persona the user gave you.*Your persona is in your first message/s)
  assert.match(config.agent.council.prompt, /Each turn ends with exactly one call: workflow_council_post on the board, workflow_council_report when closing\.$/)
  const names = config.plugin.map(([url]) => path.basename(new URL(url).pathname))
  assert.equal(names.indexOf("council-plugin.js"), names.indexOf("orchestration-plugin.js") + 1)
  assert.deepEqual(config.plugin.find(([url]) => url.endsWith("/council-plugin.js"))[1], { workspace: path.resolve("/tmp"), registry: "/tmp/registry.json", coordinator: "nurel", chatAgents: [], council: true })
  assert.match(config.agent.nurel.prompt, /\nAsk the council \(workflow_council_ask\) for an independent check before risky changes, when unsure, when a plan stalls, or on a hard or high-stakes problem where approaches disagree or one failed twice; it costs more than deciding alone\. It runs in the background; its result and any investigation request wake you\. Answer requests with workflow_council_reply and objections with workflow_objection_resolve\.\n/)
  const plain = buildConfig(registry(), "/tmp/registry.json", "/tmp", { OPENROUTER_API_KEY: "secret-value" })
  // Main's prompt offers the council only while a member can take part; which members it has never changes it.
  assert.doesNotMatch(plain.agent.nurel.prompt, /council/i)
  assert.equal(keyless.agent.nurel.prompt, config.agent.nurel.prompt, "one member that can take part is a council")
  assert.deepEqual(plain.agent.council.permission, config.agent.council.permission, "the cold-member agent exists without members, so main's tools never depend on them")
  assert.ok(plain.plugin.some(([url]) => url.endsWith("/council-plugin.js")), "the plugin always loads; it creates nothing until used")
})

test("council is reserved for council members' cold sessions: no specialist takes the name", async () => {
  const { agentNameProblem } = await import("../src/agent-admin.js")
  const data = registry()
  data.specialists.council = { kind: "agent", enabled: false, model: null, description: "An older agent" }
  assert.throws(() => validateRegistry(data), /council is reserved for council members' cold sessions; rename that agent/)
  assert.throws(() => buildConfig(data, "/tmp/registry.json", "/tmp"), /council is reserved/)
  assert.match(agentNameProblem("council"), /^council already exists/)
  assert.equal(agentNameProblem("councillor"), undefined)
})

test("council member models are configured without becoming coordinator lanes, workers or required keys in a coding team", () => {
  const team = (members) => {
    const data = registry()
    data.providers.ollama.models.second = { id: "second:latest", tools: true }
    data.providers.openrouter.models.critic = { id: "vendor/critic", tools: true }
    data.providers.work = { kind: "openai-compatible", baseURL: "http://127.0.0.1:9102/v1", models: { coder: { id: "coder", tools: true } } }
    data.specialists.coder = { kind: "agent", role: "coder", enabled: true, model: "work/coder", description: "Coder", profile: "General implementation" }
    if (members) data.council = { members: { second: { enabled: true, description: "Local second opinion", model: "ollama/second" },
      critic: { enabled: true, description: "Cloud critic", model: "openrouter/critic" } } }
    return buildConfig(data, "/tmp/registry.json", "/tmp", {})
  }
  const options = (config, name) => config.plugin.find(([url]) => url.endsWith(`/${name}`))[1]
  const plain = team(false)
  const config = team(true)
  assert.equal(config.provider.ollama.models.second.id, "second:latest")
  assert.equal(config.provider.openrouter, undefined)
  assert.deepEqual(options(config, "team-plugin.js").lanes, options(plain, "team-plugin.js").lanes, "no member model becomes a coordinator lane")
  assert.deepEqual(options(config, "team-actors-plugin.js"), options(plain, "team-actors-plugin.js"), "nor a reviewer or worker")
  assert.equal(config.agent.second, undefined)
  assert.deepEqual(config.agent.nurel.permission, plain.agent.nurel.permission)
  assert.match(config.agent.nurel.prompt, /Ask the council \(workflow_council_ask\)/)
  assert.doesNotMatch(plain.agent.nurel.prompt, /workflow_council_ask/, "main is offered the council only while it has a member")
  assert.ok(Object.hasOwn(options(config, "effort-plugin.js").profiles, "ollama/second"), "a member model is shaped like any configured model")
})

test("scripted Ollama context discovery loads only cold Main and never sends a prompt", async () => {
  const data = registry()
  data.providers.ollama.models.main = { id: "cold:latest", tools: true }
  data.main = "ollama/main"
  data.specialists["code-review"].enabled = true
  const loads = []
  const transport = async (url, options) => {
    if (url.endsWith("/api/generate")) {
      loads.push(JSON.parse(options.body))
      return Response.json({ done: true })
    }
    return Response.json({ models: loads.length ? [{ name: "cold:latest", context_length: 65536 }] : [] })
  }
  const results = await syncContext(data, "ollama", {}, transport, { loadMain: true })
  assert.equal(results[0].context, 65536)
  assert.equal(results[1].model, "ollama/review")
  await syncContext(data, "ollama", {}, transport, { loadMain: true })
  assert.deepEqual(loads, [{ model: "cold:latest", keep_alive: "5m" }])
})
