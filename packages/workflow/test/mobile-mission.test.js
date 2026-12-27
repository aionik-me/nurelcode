import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { once } from "node:events"
import { browserHost } from "../src/engine/index.js"
import { missionTask } from "../src/mobile/mission.js"

test("chat backfills visible rows across tool-only pages and stops at a bounded cursor depth", async (t) => {
  const workspace = "/project"
  const id = "ses_root"
  const row = (n, role, parts) => ({ info: { sessionID: id, id: "msg_" + n, role, time: { created: n } }, parts })
  const calls = Array.from({ length: 40 }, (_, i) => row(i + 1, "assistant", [
    { type: "reasoning", text: "secret" },
    { type: "tool", tool: "workflow_image", state: { status: "completed", output: "secret" } },
  ]))
  calls.at(-1).info.tokens = { total: 20000 }
  calls.at(-1).parts[1].state.status = "running"
  const previous = [row(0, "user", [{ type: "text", text: "a".repeat(24001) }]),
    { ...row(1, "assistant", [{ type: "text", text: "secret" }]), info: { sessionID: "ses_other", role: "assistant" } },
    row(2, "user", [{ type: "text", synthetic: true, text: "secret" }])]
  let pages = 0
  let endless = false
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost")
    assert.equal(url.searchParams.get("directory"), workspace)
    if (url.pathname === "/session/" + id) return res.end(JSON.stringify({ id, directory: workspace }))
    if (!url.pathname.endsWith("/message")) return res.end("[]")
    pages++
    if (!endless && url.searchParams.get("before") === "page1") return res.end(JSON.stringify(previous))
    res.setHeader("x-next-cursor", "page" + pages)
    res.end(JSON.stringify(calls.slice(-Number(url.searchParams.get("limit")))))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const host = browserHost({ url: "http://127.0.0.1:" + server.address().port, workspace, password: "test" })
  const result = await host.chat(id, "busy")
  assert.equal(pages, 2)
  assert.equal(result.older, false)
  assert.equal(result.messages.length, 1)
  assert.equal(result.messages[0].text.length, 24000)
  assert.equal(result.messages[0].truncated, true)
  assert.equal(result.activity.context, 20000)
  assert.equal(result.activity.tool, "image")
  assert.equal(result.activity.calls, 40)
  assert.equal(result.activity.partial, false)
  assert.doesNotMatch(JSON.stringify(result), /secret/)
  endless = true
  pages = 0
  const limited = await host.chat(id, "busy")
  assert.equal(pages, 6)
  assert.equal(limited.older, true)
  assert.equal(limited.activity.partial, true)
  const mission = await host.chat(id, "busy", { activityOnly: true })
  assert.equal(pages, 7)
  assert.equal(mission.messages, undefined)
  assert.equal(mission.activity.calls, 8)
})

test("mission only exposes active owner labels, progress and review state", () => {
  const task = { title: "Ship", agent: "worker", state: "reviewing", sessionID: "secret-worker", model: "secret", error: "secret",
    counters: { modelRequests: 10, toolCalls: 9 }, bounds: { modelRequests: 100, toolCalls: 80 },
    review: { agent: "inspector", sessionID: "secret-reviewer", round: 2, context: 64000, test: { status: "passed", command: "secret" } } }
  const activeTool = (id) => id === "secret-reviewer" ? "godot" : "blender"
  const active = missionTask(task, activeTool)
  assert.equal(active.tool, "godot")
  assert.equal(active.round, 2)
  assert.equal(active.requests, 10)
  assert.equal(active.tests, "passed")
  assert.equal(active.contextLimit, 64000)
  assert.doesNotMatch(JSON.stringify(active), /secret/)
  const waiting = missionTask({ ...task, state: "running", queue: { position: 2 } }, activeTool)
  assert.equal(waiting.wait, "Queue position 2")
  assert.equal(waiting.tool, undefined)
  const done = missionTask({ ...task, state: "merged" }, activeTool)
  assert.equal(done.active, false)
  assert.equal(done.tool, undefined)
})

test("live task tools clear on idle and ignore another project's events", async (t) => {
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    const send = (directory, type, properties) => res.write("data: " + JSON.stringify({ directory, type, properties }) + "\n\n")
    const part = { sessionID: "ses_worker", id: "part", type: "tool", tool: "workflow_video", state: { status: "running", input: "secret" } }
    send("/other", "message.part.updated", { part: { ...part, sessionID: "ses_other", id: "part2" } })
    send("/project", "message.part.updated", { part })
    send("/project", "session.idle", { sessionID: part.sessionID })
    res.end()
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const host = browserHost({ url: "http://127.0.0.1:" + server.address().port, workspace: "/project", password: "test" })
  const stream = host.events(AbortSignal.timeout(2000))
  assert.equal((await stream.next()).value.ready, true)
  assert.deepEqual((await stream.next()).value, { id: "ses_worker", refresh: true })
  assert.equal(host.activeTool("ses_worker"), "video")
  assert.equal(host.activeTool("ses_other"), undefined)
  await stream.next()
  assert.equal(host.activeTool("ses_worker"), undefined)
  await stream.return()
})
