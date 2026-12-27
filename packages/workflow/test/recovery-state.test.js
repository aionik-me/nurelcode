import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { pluginModules, RUNTIME, runtimePackages } from "../src/engine/index.js"
import cutOffPlugin from "../src/cut-off-plugin.js"
import { CUT_OFF_NUDGE } from "../src/cut-off.js"
import { OUTAGE_CONTINUE, outageCleared } from "../src/model-outage.js"

test("recovery remains eligible after an unanswered or unsettled check, and sends once after a valid idle read", async (t) => {
  const modules = await pluginModules(process.env.NURELCODE_TEST_PLUGIN_MODULES ? [process.env.NURELCODE_TEST_PLUGIN_MODULES] : undefined)
  assert.ok(modules, "the pinned runtime's plugin API and SDK must be installed")
  const sdk = path.join(modules, runtimePackages(RUNTIME.version).sdkPackage)
  const manifest = JSON.parse(await readFile(path.join(sdk, "package.json"), "utf8"))
  const { createOpencodeClient } = await import(pathToFileURL(path.join(sdk, manifest.exports["./client"].import)).href)
  for (const kind of ["outage", "cut-off"]) for (const scenario of ["idle", "send failure", "status failure", "null status", "array status", "busy", "compacting", "session failure", "missing session", "foreign session"])
    await t.test(`${kind}: ${scenario}`, async (t) => {
      const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-recovery-state-")))
      const sessionID = `ses_${path.basename(workspace).replaceAll("-", "_")}`
      t.after(() => { outageCleared(sessionID); return rm(workspace, { recursive: true, force: true }) })
      const now = Date.now()
      const messages = [
        { info: { id: "msg_user", sessionID, role: "user", agent: "nurel", model: { providerID: "fixture", modelID: "main" }, time: { created: now - 1000 } },
          parts: [{ id: "prt_user", type: "text", text: "Continue the private fixture." }] },
        { info: { id: "msg_reply", sessionID, parentID: "msg_user", role: "assistant", agent: "nurel", mode: "nurel", providerID: "fixture", modelID: "main",
          time: { created: now - 900, completed: now - 10 },
          ...kind === "outage" ? { error: { name: "APIError", data: { statusCode: 400,
            message: "NurelCode: the request reached a model behind the nurel gateway and failed there (upstream_error); no reply came back, so no tool of it ran." } } }
            : { finish: "length", tokens: { total: 3072, input: 2048, output: 1024, reasoning: 0, cache: { read: 0, write: 0 } } } },
          parts: [{ type: "reasoning", text: "Planning the next change." }] },
      ]
      const stage = { healthy: scenario === "idle" || scenario === "send failure" }
      const prompts = []
      const statuses = []
      const server = createServer(async (request, response) => {
        const url = new URL(request.url, "http://localhost")
        response.setHeader("Content-Type", "application/json")
        if (request.method === "GET" && url.pathname === "/session/status") {
          statuses.push(url.searchParams.get("directory"))
          if (!stage.healthy && scenario === "status failure") {
            response.statusCode = 503
            return response.end(JSON.stringify({ name: "FixtureUnavailable" }))
          }
          return response.end(JSON.stringify(!stage.healthy && scenario === "null status" ? null
            : !stage.healthy && scenario === "array status" ? []
            : !stage.healthy && scenario === "busy" ? { [sessionID]: { type: "busy" } } : {}))
        }
        if (request.method === "GET" && url.pathname === `/session/${sessionID}/message`)
          return response.end(JSON.stringify(messages.slice(-Number(url.searchParams.get("limit")))))
        if (request.method === "GET" && url.pathname === `/session/${sessionID}`) {
          if (!stage.healthy && scenario === "session failure") {
            response.statusCode = 503
            return response.end(JSON.stringify({ name: "FixtureUnavailable" }))
          }
          return response.end(JSON.stringify(!stage.healthy && scenario === "missing session" ? null
            : { id: !stage.healthy && scenario === "foreign session" ? "ses_elsewhere" : sessionID,
              time: !stage.healthy && scenario === "compacting" ? { compacting: now } : {} }))
        }
        if (request.method === "POST" && url.pathname === `/session/${sessionID}/prompt_async`) {
          const chunks = []
          for await (const chunk of request) chunks.push(chunk)
          prompts.push(JSON.parse(Buffer.concat(chunks).toString()))
          if (scenario === "send failure") {
            response.statusCode = 503
            return response.end(JSON.stringify({ name: "FixtureSendUnconfirmed" }))
          }
          return response.end("true")
        }
        if (request.method === "POST" && url.pathname === "/tui/show-toast") return response.end("true")
        response.statusCode = 404
        response.end("null")
      })
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
      t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections() }))
      const client = createOpencodeClient({ baseUrl: `http://127.0.0.1:${server.address().port}` })
      const hooks = await cutOffPlugin({ directory: workspace, client }, { workspace, coordinator: "nurel", models: { "fixture/main": { context: 32768, output: 1024 } } })
      t.after(() => hooks.dispose())
      const idle = () => hooks.event({ event: { type: "session.idle", properties: { sessionID } } })
      await idle()
      assert.equal(prompts.length, stage.healthy ? 1 : 0, "unavailable or unsettled state cannot authorize a continue")
      assert.ok(statuses.length > 0, "the actual SDK read must reach the loopback status route")
      assert.ok(statuses.every((directory) => directory === workspace))
      stage.healthy = true
      await Promise.all([idle(), idle()])
      assert.equal(prompts.length, 1, "a failed observation cannot consume the recovery, and queued idle events cannot duplicate it")
      assert.deepEqual(prompts[0].parts, [{ type: "text", text: kind === "outage" ? OUTAGE_CONTINUE : CUT_OFF_NUDGE, synthetic: true }])
      assert.equal(prompts[0].agent, "nurel")
      assert.deepEqual(prompts[0].model, { providerID: "fixture", modelID: "main" })
    })
})
