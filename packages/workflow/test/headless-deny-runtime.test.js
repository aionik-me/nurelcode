import { test } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { execFileSync } from "node:child_process"
import { mkdir, writeFile } from "node:fs/promises"
import http from "node:http"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { buildConfig } from "../src/config.js"
import { useRuntime } from "../src/engine/index.js"
import { setProjectLevel } from "../src/permissions.js"
import { SKIP_NOTICE } from "../src/allow-all.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

test("only a headless launch of a runtime that keeps going after a rejected ask turns that on", (t) => {
  t.after(() => useRuntime(undefined))
  const registry = { version: 1, main: "lan/glm", specialists: {},
    providers: { lan: { kind: "openai-compatible", baseURL: "http://127.0.0.1:9101/v1", models: { glm: { id: "glm", tools: true, context: 32768 } } } } }
  const build = (launch) => buildConfig(structuredClone(registry), "/work/.nurel/workflow.json", "/work", { HOME: "/home/user" }, new Set(), launch)
  useRuntime("1.19.4")
  assert.deepEqual(build({ headless: true }).experimental, { openTelemetry: false, continue_loop_on_deny: true })
  assert.deepEqual(build({}).experimental, { openTelemetry: false }, "in the terminal UI the user's no still stops the turn")
  // The repeated-call ask ends the turn when refused, whatever the experimental setting: a headless
  // run, which refuses every ask, lets the call run; the terminal UI still asks the user.
  assert.equal(build({ headless: true }).agent.nurel.permission.doom_loop, "allow")
  assert.equal(build({}).agent.nurel.permission.doom_loop, undefined)
})

// The runtime's run command rejects every permission ask. A read outside the project and the temp
// folders asks, so before this the session stopped there with nothing said to the model.
test("installed runtime: a headless read outside the workspace is denied, the model is told, and the run finishes", { skip: !executable, timeout: 90000 }, async (t) => {
  // Never created: the runtime asks before it looks, and the root is neither the project nor a temp folder.
  const outside = `/nurel-headless-outside-${randomUUID()}/notes.txt`
  const run = await headlessRun(t, "headless-deny", "Read the notes outside the project, then reply.", (body) => body.messages.some((message) => message.role === "tool")
    ? { content: "Finished after the denial." }
    : { role: "assistant", tool_calls: [{ index: 0, id: "call_outside", type: "function", function: { name: "read", arguments: JSON.stringify({ filePath: outside }) } }] })
  const denied = run.events.find((event) => event.type === "tool_use" && event.part.tool === "read")
  assert.equal(denied?.part.state.status, "error", "the read was refused")
  assert.ok(run.events.some((event) => event.type === "text" && event.part.text === "Finished after the denial."), "the run continued to the model's answer")
  assert.equal(run.chats.length, 2)
  const told = run.chats[1].messages.find((message) => message.role === "tool")
  assert.match(JSON.stringify(told.content), /rejected permission/, "the model got the denial as the tool's result")
})

// The runtime asks before a reply's third identical call (its doom-loop check), and a refused ask
// there ends the turn even with continue_loop_on_deny: a local model repeating a call in one reply
// ended the headless run with nothing said to the model.
// The repeated call is a glob, which runs ripgrep: the fixture's runtime finds the pinned rg in its
// cache folder, as a launch after setup does, so it runs offline (the runtime downloading it stalled
// and failed all three calls in release 147's gate).
test("installed runtime: a headless reply that repeats one call three times runs them and the run finishes", { skip: !executable, timeout: 90000 }, async (t) => {
  const call = (index) => ({ index, id: `call_repeat_${index}`, type: "function", function: { name: "glob", arguments: JSON.stringify({ pattern: "*.md" }) } })
  const run = await headlessRun(t, "headless-repeat", "List the markdown files, then reply.", (body) => body.messages.some((message) => message.role === "tool")
    ? { content: "Finished after the repeated calls." }
    : { role: "assistant", tool_calls: [0, 1, 2].map(call) })
  const globs = run.events.filter((event) => event.type === "tool_use" && event.part.tool === "glob" && event.part.state.status === "completed")
  assert.equal(globs.length, 3, "all three calls ran")
  assert.ok(globs.every((event) => event.part.state.output.includes("notes.md")), "ripgrep ran and found the project's markdown file")
  assert.ok(run.events.some((event) => event.type === "text" && event.part.text === "Finished after the repeated calls."), "the run continued to the model's answer")
  assert.equal(run.chats.length, 2)
})

// A chat agent (role primary) has the runtime's usual tools in the main session, so main's asks before
// changing the machine or making a repository are its asks too. Without them the runtime's default lets
// its bash run sudo, global installs and git init unasked; a headless run, which refuses every ask,
// shows which it asks: git init in a scratch folder runs if bash allows it.
test("installed runtime: a chat agent's git init asks as main's does, so a headless run refuses it", { skip: !executable, timeout: 120000 }, async (t) => {
  for (const chat of [false, true]) {
    const run = await headlessRun(t, `headless-chat-${chat}`, "Make a scratch repository, then reply.", (body) => body.messages.some((message) => message.role === "tool")
      ? { content: "Finished after git init." }
      : { role: "assistant", tool_calls: [{ index: 0, id: "call_init", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "git init -q scratch", description: "Make a scratch repository" }) } }] }, { chat })
    const init = run.events.find((event) => event.type === "tool_use" && event.part.tool === "bash")
    assert.equal(init?.part.state.status, "error", `${chat ? "the chat agent's" : "main's"} git init was asked, and the headless run refused it`)
    assert.match(JSON.stringify(run.chats[1].messages.find((message) => message.role === "tool").content), /rejected permission/)
  }
})

// In a folder whose prompts the user skips, a headless run makes the calls it would ask for, as
// --allow-all does, a chat agent's too, and says so: the git init every run above refuses runs.
test("installed runtime: in a folder that skips prompts a headless run makes the call it would ask for, and says prompts are off", { skip: !executable, timeout: 120000 }, async (t) => {
  const run = await headlessRun(t, "headless-skip", "Make a scratch repository, then reply.", (body) => body.messages.some((message) => message.role === "tool")
    ? { content: "Finished after git init." }
    : { role: "assistant", tool_calls: [{ index: 0, id: "call_init", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "git init -q scratch", description: "Make a scratch repository" }) } }] },
  { chat: true, skip: true })
  const init = run.events.find((event) => event.type === "tool_use" && event.part.tool === "bash")
  assert.equal(init?.part.state.status, "completed", "the chat agent's git init ran unasked")
  assert.ok(run.stderr.includes(SKIP_NOTICE), "the launch says prompts are off")
})

// A headless NurelCode run (the runtime's run command, JSON events) against a fake model server whose
// reply to each request with tools is answer(body), a stream delta. Resolves the run's events and
// the requests the model got. The project holds notes.md. The fixture refuses the runtime's requests
// beyond the fake model and fails a run that made any (withRuntimeFixture's network guard).
// chat: the run talks with a chat agent on main's model (nurelcode run --agent chat); skip: the
// user skips permission prompts in the project (nurelcode permissions skip on).
async function headlessRun(t, name, prompt, answer, { chat = false, skip = false } = {}) {
  const { withRuntimeFixture, seedRuntimePlugins } = await import("./fixtures/runtime-process.js")
  const { addEndpoint, newRegistry } = await import("../src/endpoint-setup.js")
  const chats = []
  const stream = (response, delta) => response.writeHead(200, { "content-type": "text/event-stream" }).end(`data: ${JSON.stringify({
    id: name, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`)
  const server = http.createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.method === "GET") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: "fake-model", object: "model", owned_by: "fixture" }] }))
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    if (!body.tools?.length) return stream(response, { content: "Headless title" })
    chats.push(body)
    return stream(response, answer(body))
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())
  return withRuntimeFixture({ name, timeout: 80000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory, process.env.NURELCODE_TEST_PLUGIN_MODULES?.split(path.delimiter))
    const project = path.join(directory, "project")
    execFileSync("git", ["init", "-q"], { cwd: project })
    await writeFile(path.join(project, "notes.md"), "# Notes\n")
    const env = Object.fromEntries(["PATH", "LANG", "LC_ALL", "USER", "LOGNAME"].filter((variable) => process.env[variable]).map((variable) => [variable, process.env[variable]]))
    for (const [variable, folder] of Object.entries({ HOME: "home", XDG_CONFIG_HOME: "config", XDG_DATA_HOME: "data", XDG_STATE_HOME: "state", XDG_CACHE_HOME: "cache" }))
      env[variable] = path.join(directory, folder)
    Object.assign(env, { OPENCODE_TEST_HOME: path.join(directory, "test-home"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", NURELCODE_KEY_STORE: "file", SHELL: "/bin/sh", ENV: "/dev/null" })
    // The user's saved choice for this folder, in the run's own state folder (src/permissions.js).
    if (skip) await setProjectLevel(project, "skip", env)
    const registry = addEndpoint(await newRegistry(), { name: "fake", provider: { kind: "openai-compatible", baseURL: `http://127.0.0.1:${server.address().port}/v1`, timeoutMs: 30000 },
      models: [{ id: "fake-model" }], main: "fake-model" }).registry
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(chat ? { ...registry, specialists: { chat: { kind: "agent", role: "primary", enabled: true, model: registry.main, description: "A chat agent", steps: 32 } } } : registry))
    const result = await run(process.execPath, [fileURLToPath(new URL("../src/entry.js", import.meta.url)), "run", "--registry", filename, "--workspace", project,
      "--runtime", executable, "--skip-checks", "--no-status", ...chat ? ["--agent", "chat"] : [], "--", "run", "--format", "json", prompt],
    { cwd: project, env }, { name, timeout: 60000, anyExit: true })
    await writeFile(path.join(directory, `${name}.stdout.jsonl`), result.stdout)
    return { events: result.stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)), chats, stderr: result.stderr }
  })
}
