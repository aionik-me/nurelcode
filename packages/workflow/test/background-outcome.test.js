import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setImmediate } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { agentResult, backgroundTools } from "../src/background.js"
import { HOST, processMark } from "../src/lock.js"
import { pluginModules, runtimePackages, RUNTIME } from "../src/engine/index.js"

test("a failed prompt request keeps its background slot and runner claim until the runtime confirms idle", async (t) => {
  const modules = await pluginModules(process.env.NURELCODE_TEST_PLUGIN_MODULES ? [process.env.NURELCODE_TEST_PLUGIN_MODULES] : undefined)
  assert.ok(modules, "the pinned runtime SDK is required")
  const sdk = path.join(modules, runtimePackages(RUNTIME.version).sdkPackage)
  const manifest = JSON.parse(await readFile(path.join(sdk, "package.json"), "utf8"))
  const { createOpencodeClient } = await import(pathToFileURL(path.join(sdk, manifest.exports["./client"].import)).href)
  for (const failure of ["HTTP failure", "truncated body", "missing reply", "empty info", "non-object info", "empty finish", "non-string finish"]) await t.test(failure, { timeout: 10000 }, async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), "nurel-background-outcome-"))
    const arrived = Promise.withResolvers()
    const state = { created: 0, status: { "child-1": { type: "busy" } }, requests: [], pending: [] }
    const reply = (id) => JSON.stringify({ info: { id: `message-${id}`, sessionID: id, role: "assistant", finish: "stop", time: { created: 1, completed: 2 } },
      parts: [{ type: "text", text: "Independent review completed." }] })
    const server = createServer(async (request, response) => {
      for await (const chunk of request) { /* Drain the owned request before replying. */ }
      const url = new URL(request.url, "http://localhost")
      state.requests.push([request.method, url.pathname, url.searchParams.get("directory")])
      response.setHeader("Content-Type", "application/json")
      if (request.method === "POST" && url.pathname === "/session") {
        response.end(JSON.stringify({ id: `child-${++state.created}`, parentID: "parent", directory }))
        return
      }
      if (url.pathname === "/session/status") { response.end(JSON.stringify(state.status)); return }
      if (url.pathname === "/session/child-1/message") {
        if (failure === "HTTP failure") { response.writeHead(503); response.end(JSON.stringify({ name: "FixtureUnavailable" })); return }
        if (failure === "truncated body") { response.end("{\"info\":"); return }
        response.end(JSON.stringify({
          "missing reply": { parts: [] },
          "empty info": { info: {}, parts: [] },
          "non-object info": { info: 42, parts: [] },
          "empty finish": { info: { finish: "" }, parts: [] },
          "non-string finish": { info: { finish: 42 }, parts: [] },
        }[failure]))
        return
      }
      if (url.pathname === "/session/child-2/message") { state.pending.push(response); arrived.resolve(); return }
      response.writeHead(404)
      response.end("{}")
    })
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    const fixture = backgroundTools({ directory, client: createOpencodeClient({ baseUrl: `http://127.0.0.1:${server.address().port}` }) },
      { workspace: directory, agents: { "code-review": { model: "lan/review", destination: "http://fixture.invalid/v1", slot: 1, timeoutMs: 60000 } } })
    const context = { agent: "nurel", sessionID: "parent", abort: new AbortController().signal, metadata() {} }
    const start = () => fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review." }, context).then(JSON.parse)
    t.after(async () => {
      state.status = {}
      await fixture.before({ tool: "task" }, { args: { subagent_type: "code-review" } }).catch(() => {})
      state.pending.forEach((response) => response.end(reply("child-2")))
      await setImmediate()
      await new Promise((resolve) => { server.close(resolve); server.closeAllConnections() })
      await setImmediate()
      await rm(directory, { recursive: true, force: true })
    })
    assert.equal((await start()).task_id, "child-1")
    await assert.rejects(fixture.tools.workflow_agent_result.execute({ task_id: "child-1" }, context))
    await setImmediate()
    await assert.rejects(start(), /has not confirmed stopping/)
    await assert.rejects(fixture.before({ tool: "task" }, { args: { subagent_type: "code-review" } }), /stopping in the background/)
    assert.equal(state.created, 1)
    assert.deepEqual(JSON.parse(await readFile(path.join(directory, ".nurel/background/child-1.json"), "utf8")), { pid: process.pid, host: HOST, ...processMark() })
    assert.equal(state.requests.filter(([method, url]) => method === "POST" && url === "/session/child-1/message").length, 1,
      "an unknown request outcome must not trigger another write-up")
    state.status = []
    await assert.rejects(start(), /has not confirmed stopping/, "an invalid state cannot release the claim")
    state.status = { "child-1": { type: "retry", attempt: 1 } }
    await assert.rejects(start(), /has not confirmed stopping/, "a retry is still active")
    state.status = {}
    assert.equal((await start()).task_id, "child-2")
    await assert.rejects(readFile(path.join(directory, ".nurel/background/child-1.json")), { code: "ENOENT" })
    // Wait for the successor's actual HTTP request before returning its findings.
    await arrived.promise
    assert.equal(state.pending.length, 1)
    state.pending[0].end(reply("child-2"))
    const result = agentResult(await fixture.tools.workflow_agent_result.execute({ task_id: "child-2" }, context))
    assert.equal(result.status, "done")
    assert.equal(result.findings, "Independent review completed.")
    assert.ok(state.requests.every(([, , requested]) => requested === directory))
  })
})

test("a stopped background child's later request failure cannot release its still busy slot", async (t) => {
  for (const stopped of ["cancelled", "timed out"]) for (const failure of ["rejected request", "SDK error"])
    await t.test(`${stopped}: ${failure}`, async (t) => {
      const completion = Promise.withResolvers()
      t.after(() => completion.resolve({ data: { info: { finish: "stop" }, parts: [{ type: "text", text: "Done." }] } }))
      const state = { created: 0, status: { "child-1": { type: "busy" } } }
      const fixture = backgroundTools({ directory: "/fixture", client: { session: {
        create: async () => ({ data: { id: `child-${++state.created}` } }),
        prompt: (request) => request.path.id === "child-1" ? completion.promise
          : Promise.resolve({ data: { info: { finish: "stop" }, parts: [{ type: "text", text: "Successor completed." }] } }),
        abort: async () => ({}),
        status: async () => ({ data: state.status }),
      } } }, { agents: { "code-review": { model: "lan/review", destination: "http://fixture.invalid/v1", slot: 1, timeoutMs: stopped === "timed out" ? 10 : 60000 } } })
      const context = { agent: "nurel", sessionID: "parent", abort: new AbortController().signal, metadata() {} }
      const start = () => fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review." }, context).then(JSON.parse)
      assert.equal((await start()).task_id, "child-1")
      if (stopped === "cancelled") assert.equal(JSON.parse(await fixture.tools.workflow_agent_cancel.execute({ task_id: "child-1" }, context)).status, "cancelled")
      if (stopped === "timed out") await assert.rejects(fixture.tools.workflow_agent_result.execute({ task_id: "child-1" }, context), /timed out/)
      if (failure === "rejected request") completion.reject(new Error("The reply connection was lost"))
      if (failure === "SDK error") completion.resolve({ error: { name: "FixtureUnavailable" }, response: { status: 503 } })
      await setImmediate()
      await assert.rejects(start(), /has not confirmed stopping/)
      assert.equal(state.created, 1)
      state.status = {}
      assert.equal((await start()).task_id, "child-2")
      assert.equal(agentResult(await fixture.tools.workflow_agent_result.execute({ task_id: "child-2" }, context)).findings, "Successor completed.")
    })
})
