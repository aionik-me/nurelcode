import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { newRegistry } from "../src/endpoint-setup.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry, validateRegistry } from "../src/registry.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

// A self-hosted Qwen behind a stand-in server: no request leaves the process.
async function setup(directory, model = {}) {
  const project = path.join(directory, "project")
  for (const folder of ["config", "data", "state", "cache", "home", "project"]) await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  const registry = validateRegistry({ ...(await newRegistry()), main: "lan/qwen", providers: { lan: { kind: "openai-compatible", baseURL: "http://qwen-fixture.invalid/v1", unmetered: true,
    models: { qwen: { id: "Qwen3.6-35B-A3B", tools: true, reasoning: true, context: 32768, contextMode: "manual", output: 8192, ...model } } } } })
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  const env = { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"),
    XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", NURELCODE_KEY_STORE: "file" }
  return { project, registry, filename, env, trace: path.join(directory, "requests.jsonl") }
}

test("installed runtime: a Qwen call written inside reasoning_content runs as a native tool call", { skip: !executable, timeout: 90000 },
  (t) => withRuntimeFixture({ name: "markup-runtime", timeout: 90000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    const { project, registry, filename, env, trace } = await setup(directory)
    const file = path.join(project, "version.txt")
    await writeFile(file, "MARKUP_FIXTURE_VERSION 4.2.0\n")
    const config = buildConfig(registry, filename, project, env)
    config.plugin.unshift([new URL("./fixtures/think-guard-provider.js", import.meta.url).href, { trace, file }])
    const result = await run(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Which version does version.txt name?"],
      { cwd: project, env: { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) } }, { name: "markup", timeout: 40000 })
    const events = result.stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    assert.deepEqual(events.filter((event) => event.type === "error"), [], result.stderr)
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line)).filter((item) => item.body.tools?.length)
    assert.equal(requests.length, 2, "the runtime ran the call and asked again with its result")
    const assistant = requests[1].body.messages.find((message) => message.role === "assistant")
    assert.deepEqual(assistant.tool_calls.map((call) => [call.function.name, JSON.parse(call.function.arguments)]), [["read", { filePath: file }]])
    assert.doesNotMatch(JSON.stringify(assistant), /<tool_call>/, "the markup never reached the runtime")
    const answer = requests[1].body.messages.find((message) => message.role === "tool")
    assert.match(answer.content, /MARKUP_FIXTURE_VERSION 4\.2\.0/, "the read tool actually ran on the file")
    assert.ok(events.some((event) => event.type === "text" && event.part.text === "The version is 4.2.0."))
    // The repair is in the timing log, with the model, its server and the syntax.
    const logs = path.join(project, ".nurel", "timing-log")
    const lines = (await Promise.all((await readdir(logs)).map((name) => readFile(path.join(logs, name), "utf8")))).join("").trim().split("\n").map((line) => JSON.parse(line))
    assert.deepEqual(lines.filter((line) => line.kind === "guard").map((line) => [line.guard, line.outcome, line.syntax, line.channel, line.tool, line.model, line.server, line.reference]),
      [["tool-call", "recovered", "qwen", "reasoning", "read", "Qwen3.6-35B-A3B", "qwen-fixture.invalid", "lan/qwen"]])
  }))

test("installed runtime: a reply that reasons forever is stopped once and asked again with the advice, and the turn completes", { skip: !executable, timeout: 90000 },
  (t) => withRuntimeFixture({ name: "watch-runtime", timeout: 90000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    // A server with no thinking cap; main's limit lowered to the watchdog's floor so the check is quick.
    const { project, registry, filename, env, trace } = await setup(directory, { outputMode: "server", output: undefined, context: 131072, generation: { roles: { coordinator: { thinkingTokens: 4096 } } } })
    const config = buildConfig(registry, filename, project, env)
    config.plugin.unshift([new URL("./fixtures/think-guard-provider.js", import.meta.url).href, { trace, mode: "forever" }])
    const result = await run(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Fix the build."],
      { cwd: project, env: { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) } }, { name: "watch", timeout: 40000 })
    const events = result.stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    assert.deepEqual(events.filter((event) => event.type === "error"), [], result.stderr)
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line)).filter((item) => item.body.tools?.length)
    assert.equal(requests.length, 2, "asked again once")
    assert.equal(requests[0].body.thinking_budget_tokens, undefined, "the server takes no thinking cap")
    assert.match(JSON.stringify(requests[1].body.messages.at(-1)), /\[NurelCode\] Your previous attempt at this reply thought for about [\d,]+ tokens without acting, so NurelCode stopped it\. Think briefly, then act/)
    const stopped = Number((await readFile(`${trace}.cancel`, "utf8")).trim())
    assert.ok(stopped > 100 && stopped < 1000, `the first attempt was stopped near its limit, after ${stopped} events`)
    assert.ok(events.some((event) => event.type === "text" && event.part.text === "Acted after the advice."))
    const logs = path.join(project, ".nurel", "timing-log")
    const lines = (await Promise.all((await readdir(logs)).map((name) => readFile(path.join(logs, name), "utf8")))).join("").trim().split("\n").map((line) => JSON.parse(line))
    assert.deepEqual(lines.filter((line) => line.kind === "guard").map((line) => [line.guard, line.outcome, line.threshold, line.role, line.server]), [["thinking", "reissued", 4096, "coordinator", "qwen-fixture.invalid"]])
    assert.ok(lines.some((line) => line.kind === "model" && line.watchdog === "reissued" && line.finish === "stop"), "the request's timing line says the watchdog asked again")
  }))
