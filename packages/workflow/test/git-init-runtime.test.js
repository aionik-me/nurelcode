import { test } from "node:test"
import assert from "node:assert/strict"
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { setTimeout } from "node:timers/promises"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { freePort, seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"
import { teamRegistry } from "./fixtures/team-registry.js"

const execute = promisify(execFile)
const executable = process.env.NURELCODE_TEST_OPENCODE
const exists = (file) => lstat(file).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error })
const text = (content) => typeof content === "string" ? content : JSON.stringify(content)
const call = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${name}_${Date.now()}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
const toolResults = (body) => body.messages.filter((message) => message.role === "tool").map((message) => text(message.content))

// Main's model: asks for workflow_git_init until two answers came back, then finishes.
async function mainServer(t) {
  const requests = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.method === "GET" && request.url === "/slots") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([0, 1, 2].map((id) => ({ id, is_processing: false }))))
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") return response.writeHead(404).end()
    const body = JSON.parse(Buffer.concat(chunks).toString())
    requests.push(body)
    const delta = toolResults(body).length < 2 ? call("workflow_git_init", { commit: true }) : { content: "Git setup finished." }
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return { requests, url: `http://127.0.0.1:${server.address().port}/v1` }
}

test("installed runtime: workflow_git_init changes nothing when the user declines the prompt and makes the repository after a yes", { skip: !executable, timeout: 90000 }, (t) =>
  withRuntimeFixture({ name: "team-git-init", timeout: 85000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project/src"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    await writeFile(path.join(project, "README.md"), "A project the user started without Git\n")
    await writeFile(path.join(project, "src/app.js"), "export const app = 1\n")
    // The runtime's plugin folder is the user's to ignore; the fixture's links its modules.
    await writeFile(path.join(project, ".gitignore"), ".opencode/\n")
    // The user's identity, from their global Git config as in real use.
    await writeFile(path.join(directory, "home/.gitconfig"), "[user]\n\tname = Init fixture\n\temail = fixture@invalid.example\n")
    const server = await mainServer(t)
    const registry = teamRegistry()
    registry.providers.lan.baseURL = server.url
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
    const config = buildConfig(registry, filename, project)
    const trace = path.join(directory, "git-init-trace.json")
    config.plugin.unshift([new URL("./fixtures/git-init-provider.js", import.meta.url).href, { trace, replies: ["reject", "once"] }])
    const env = { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"),
      XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }
    const port = await freePort()
    const url = `http://127.0.0.1:${port}`
    const stop = new AbortController()
    const serving = run(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: project, env }, { name: "git-init server", stop: stop.signal, timeout: 80000 })
      .then((result) => ({ result }), (error) => ({ error }))
    try {
      const query = `?directory=${encodeURIComponent(project)}`
      const deadline = performance.now() + 15000
      while (!(await fetch(`${url}/session${query}`, { signal: AbortSignal.timeout(500) }).then((response) => response.ok, () => false))) {
        assert.ok(performance.now() < deadline, "the private server must become ready")
        await setTimeout(50)
      }
      const session = await (await fetch(`${url}/session${query}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json()
      const say = async (words) => {
        const response = await fetch(`${url}/session/${session.id}/message${query}`, { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ agent: "nurel", parts: [{ type: "text", text: words }] }), signal: AbortSignal.timeout(30000) })
        assert.equal(response.status, 200)
        // Legacy runtimes send headers before the turn finishes; join its reply before stopping the server.
        assert.equal((await response.json()).info.role, "assistant")
      }
      // The user declines the runtime's prompt: the runtime ends main's turn, and nothing changed.
      await say("Yes, make this folder a Git repository and commit the current files.")
      assert.equal(await exists(path.join(project, ".git")), false)
      await say("Sorry, I clicked the wrong button. Please go ahead.")
    } finally {
      stop.abort()
      const ended = await serving
      if (ended.error) throw ended.error
    }
    const captured = JSON.parse(await readFile(trace, "utf8"))
    assert.deepEqual(captured.failures, [])
    const asked = captured.events.filter((event) => event.type === "permission.asked")
    const prompt = `git init ${project}, then commit its current files`
    assert.deepEqual(asked.map((event) => [event.request.permission, event.request.patterns, event.reply]), [["git_init", [prompt], "reject"], ["git_init", [prompt], "once"]])
    const results = server.requests.flatMap(toolResults)
    assert.match(results.find((result) => /rejected|declined/i.test(result)) ?? "", /reject/i, "the declined prompt reached main as the tool's refusal")
    assert.match(results.at(-1), /Made .* a Git repository .*Committed 3 files as "Initial commit"/s)
    assert.equal((await execute("git", ["log", "--format=%s"], { cwd: project })).stdout.trim(), "Initial commit")
    assert.deepEqual((await execute("git", ["ls-files"], { cwd: project })).stdout.trim().split("\n"), [".gitignore", "README.md", "src/app.js"], "harness state under .nurel stays out of the commit")
  }))
