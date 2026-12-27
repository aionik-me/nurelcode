import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import http from "node:http"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { CUT_OFF_NUDGE } from "../src/cut-off.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

// The report's M1521: a headless run ended on main's first reply, which its server's output cap cut
// while it was still thinking, because the runtime's run exits at the first idle and the plugin's
// continue came too late. The launcher now continues such a turn once, in a run of its own on the
// same session, and the run's JSON output carries the model's reasoning.
test("installed runtime: a headless turn cut at its output cap while thinking is continued once and finishes, with reasoning in the output", { skip: !executable, timeout: 120000 }, async (t) => {
  const { withRuntimeFixture, seedRuntimePlugins } = await import("./fixtures/runtime-process.js")
  const { addEndpoint, newRegistry } = await import("../src/endpoint-setup.js")
  const chats = []
  const stream = (response, events) => response.writeHead(200, { "content-type": "text/event-stream" })
    .end(`${events.map((event) => `data: ${JSON.stringify({ id: "headless-cutoff", object: "chat.completion.chunk", ...event })}\n\n`).join("")}data: [DONE]\n\n`)
  const server = http.createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.method === "GET") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: "fake-model", object: "model", owned_by: "fixture" }] }))
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    if (!body.tools?.length) return stream(response, [{ choices: [{ index: 0, delta: { content: "Orrery" }, finish_reason: "stop" }] }])
    chats.push(body)
    const nudged = JSON.stringify(body.messages.at(-1)).includes(CUT_OFF_NUDGE.slice(0, 60))
    // Continued: a short plan, then the answer. First: thinking until the server's cap cuts it.
    if (nudged) return stream(response, [{ choices: [{ index: 0, delta: { reasoning_content: "Keep it short and act." } }] },
      { choices: [{ index: 0, delta: { content: "The orrery is built." }, finish_reason: "stop" }], usage: { prompt_tokens: 600, completion_tokens: 20, total_tokens: 620 } }])
    return stream(response, [{ choices: [{ index: 0, delta: { reasoning_content: "Plan every planet's orbit in the script before writing it. " } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "length" }], usage: { prompt_tokens: 500, completion_tokens: body.max_tokens, total_tokens: 500 + body.max_tokens } }])
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())
  await withRuntimeFixture({ name: "headless-cutoff", timeout: 110000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory, process.env.NURELCODE_TEST_PLUGIN_MODULES?.split(path.delimiter))
    const project = path.join(directory, "project")
    execFileSync("git", ["init", "-q"], { cwd: project })
    const env = Object.fromEntries(["PATH", "LANG", "LC_ALL", "USER", "LOGNAME"].filter((name) => process.env[name]).map((name) => [name, process.env[name]]))
    for (const [name, folder] of Object.entries({ HOME: "home", XDG_CONFIG_HOME: "config", XDG_DATA_HOME: "data", XDG_STATE_HOME: "state", XDG_CACHE_HOME: "cache" }))
      env[name] = path.join(directory, folder)
    Object.assign(env, { OPENCODE_TEST_HOME: path.join(directory, "test-home"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", NURELCODE_KEY_STORE: "file", SHELL: "/bin/sh", ENV: "/dev/null" })
    const registry = addEndpoint(await newRegistry(), { name: "fake", provider: { kind: "openai-compatible", baseURL: `http://127.0.0.1:${server.address().port}/v1`, timeoutMs: 30000 },
      models: [{ id: "fake-model", context: 131072 }], main: "fake-model" }).registry
    // The server's own output limit (llama.cpp --n-predict 4096), within which main asks for its room.
    registry.providers.fake.models["fake-model"].serverOutput = 4096
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    const record = path.join(directory, "record")
    const result = await run(process.execPath, [fileURLToPath(new URL("../src/entry.js", import.meta.url)), "run", "--registry", filename, "--workspace", project,
      "--runtime", executable, "--skip-checks", "--no-status", "--record", record, "--", "run", "--format", "json", "Build a solar system orrery in Blender."],
    { cwd: project, env }, { name: "headless-cutoff", timeout: 100000 })
    await writeFile(path.join(directory, "headless-cutoff.stdout.jsonl"), result.stdout)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stderr, /Main's reply hit its output limit while still thinking and did nothing; continuing it once/)
    assert.equal(chats.length, 2, "the cut-off reply and the continued one")
    assert.equal(chats[0].max_tokens, 4096)
    const events = result.stdout.trim().split("\n").map((line) => JSON.parse(line))
    assert.deepEqual(events.filter((event) => event.type === "error"), [])
    assert.equal(new Set(events.map((event) => event.sessionID)).size, 1, "both runs are the run's one session")
    assert.deepEqual(events.filter((event) => event.type === "step_finish").map((event) => event.part.reason), ["length", "stop"])
    assert.deepEqual(events.filter((event) => event.type === "reasoning").map((event) => event.part.text.trim()), ["Plan every planet's orbit in the script before writing it.", "Keep it short and act."])
    assert.ok(events.some((event) => event.type === "text" && event.part.text === "The orrery is built."))
    // The run's record: the transcript as printed, and how it ended.
    const saved = JSON.parse(await readFile(path.join(record, "record.json"), "utf8"))
    assert.deepEqual([saved.outcome.continued, saved.outcome.exitCode, saved.outcome.last.finish], [true, 0, "stop"])
    assert.equal(await readFile(path.join(record, "transcript.jsonl"), "utf8"), result.stdout)
  })
})
