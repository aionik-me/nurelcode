import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import { setTimeout } from "node:timers/promises"
import { listTurns } from "../../src/council-store.js"
import { requestSession } from "../../src/engine/index.js"

// Real HTTP model servers. Actor identity and the logical turn come from the
// production store, so a changed brief or backend prompt wrapper cannot fool it.
export async function councilGateway(store, mode) {
  const state = { requests: [], errors: [], held: null, coderHeld: false, asked: false, taskStarted: false, cancel: null, cancelled: false }
  const connections = new Set()
  const servers = []
  const call = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${state.requests.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
  const answer = (response, delta) => {
    if (!response.headersSent) response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`)
  }
  const hold = (response, delta, request, streaming = false) => {
    if (streaming) {
      response.writeHead(200, { "content-type": "text/event-stream" })
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Private discussion in progress." } }] })}\n\n`)
    }
    state.held = { response, delta, request }
    response.on("close", () => { if (state.held?.response === response) state.held = null })
  }
  for (const name of ["main", "member"]) {
    const server = createServer((request, response) => void (async () => {
      if (request.url === "/slots") return response.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify([{ id: 0, is_processing: Boolean(state.held && state.held.request.actor.role === "council") }, { id: 1, is_processing: false }]))
      if (request.method !== "POST") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "main" }, { id: "second" }, { id: "coder" }] }))
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString())
      const sessionID = requestSession(new Headers(request.headers))
      assert.ok(sessionID, "The actual runtime request has its adapter session header")
      const actor = await store.actor({ sessionID, directory: store.workspace }).catch(async () => {
        // A coder's canonical directory is its private worktree.
        const task = (await store.tasks()).find((item) => item.sessionID === sessionID)
        return store.actor({ sessionID, directory: task?.worktree })
      })
      const turn = actor.role === "council" ? (await listTurns(store, actor.consultation)).find((item) => item.member === actor.member && item.status === "dispatched") : null
      const previous = state.requests.filter((item) => item.actor.sessionID === actor.sessionID && (turn ? item.turn?.n === turn.n : true))
      const entry = { actor, turn, step: previous.length, body }
      state.requests.push(entry)
      if (actor.role === "coordinator") {
        if (state.cancel && !state.cancelled) { state.cancelled = true; return answer(response, call("workflow_task_cancel", { task_id: state.cancel })) }
        if (mode === "contention" && !state.taskStarted) {
          state.taskStarted = true
          return answer(response, call("workflow_task_start", { agent: "coder", title: "Private lane occupant", prompt: "Wait for the private fixture response. Change no files.", paths: ["fixture.txt"], tier: "T0" }))
        }
        if (!state.asked) {
          if (mode === "contention") await councilUntil(() => state.held?.request.actor.role === "coder")
          state.asked = true
          return answer(response, call("workflow_council_ask", { question: "Check the bounded private consultation." }))
        }
        return answer(response, { content: "Done." })
      }
      if (actor.role === "coder") {
        if (state.coderHeld) return answer(response, { content: "Private coder is idle." })
        state.coderHeld = true
        return hold(response, { content: "Private coder is idle." }, entry)
      }
      assert.equal(actor.role, "council")
      assert.ok(turn, "Every real member request has one dispatched logical turn")
      if (mode === "unreachable" && actor.member === "first" && turn.kind === "discussion" && entry.step === 0) {
        const member = servers.find((item) => item.name === "member")
        member.server.closeAllConnections()
        member.server.close()
      }
      const delta = entry.step ? { content: "Done." } : call(turn.kind === "closing" ? "workflow_council_report" : "workflow_council_post",
        turn.kind === "discussion" ? { pass: true } : { text: "Private position", verdict: "support" })
      if (actor.member === "second" && turn.kind === "discussion"
        && (entry.step === 0 && ["restart", "manual", "slow", "driver", "abort"].includes(mode) || entry.step === 1 && ["post-wait", "abort-post"].includes(mode)))
        return hold(response, delta, entry, ["restart", "manual"].includes(mode))
      return answer(response, delta)
    })().catch((error) => {
      state.errors.push(error.message)
      if (!response.headersSent) response.writeHead(500, { "content-type": "application/json" })
      response.end(JSON.stringify({ error: { message: error.message } }))
    }))
    server.on("connection", (socket) => { connections.add(socket); socket.on("close", () => connections.delete(socket)) })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    servers.push({ name, server, url: `http://127.0.0.1:${server.address().port}` })
  }
  return { state, main: servers[0].url, member: servers[1].url,
    release() { assert.ok(state.held); answer(state.held.response, state.held.delta) },
    async close() {
      for (const socket of connections) socket.destroy()
      await Promise.all(servers.filter((item) => item.server.listening).map((item) => new Promise((resolve) => item.server.close(resolve))))
    },
  }
}

export async function councilUntil(condition, timeout = 12000) {
  const deadline = Date.now() + timeout
  while (!await condition()) {
    assert.ok(Date.now() < deadline, "The owned council fixture did not reach its expected state")
    await setTimeout(40)
  }
}
