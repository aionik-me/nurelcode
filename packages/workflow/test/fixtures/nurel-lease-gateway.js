import { createServer } from "node:http"
import { once } from "node:events"
import { createHash, randomUUID } from "node:crypto"

// The contract header an extend reply runs under (the inference team's contract, section 3.1).
export const EXTEND_CONTRACT = "v=2; mode=extend; scope=answer; budget=131072; folds=3; wall=2400; loop=tolerant; answer=32768"

// The marker a gateway puts in a reply's reasoning at a fold (contract section 5): len is the length
// in code points of the memory right after it.
export const foldMarker = (n, memory, { kid = "1a2b3c4d", mac = "0123456789abcdef0123456789abcdef" } = {}) => `\n⟦nurel-fold v2 n=${n} len=${[...memory].length} kid=${kid} mac=${mac}⟧\n`

/**
 * An extend reply in the contract's stream shape (section 3.2): one id, the opening reasoning, then at
 * each fold ({ memory, after, tokens }) the marker and the memory, the fold comment, the continuation
 * and a progress comment; then the answer, the finish, one usage frame (usage, with usage.nurel_thinking)
 * and the closing end comment before [DONE]. error (a thinking_* code) ends it instead with the
 * in-stream error the gateway sends after the reply began (section 3.5). Gives { headers, parts }, the
 * events in order. A fold with pauseMs has the gateway read its continuation's prompt that long after the
 * fold comment, when no comment arrives (section 3.4): parts holds { pauseMs, keepaliveMs } there, and
 * gateway.extend sends nothing meanwhile, or a ": keepalive" comment every keepaliveMs where one is given.
 */
export function extendReply({ id = "chatcmpl-A", model = "qwen36", reasoning = "Let me set up the cases. ", folds = [], answer = "The answer is 42.", finish = "stop", usage = { prompt_tokens: 16, completion_tokens: 40 },
  contract = EXTEND_CONTRACT, error, mode = "extend" } = {}) {
  const frame = (delta, extra = {}) => `data: ${JSON.stringify({ id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta, finish_reason: null }], ...extra })}\n\n`
  const comment = (report) => `: nurel-thinking ${JSON.stringify({ v: 2, ...report })}\n\n`
  const parts = [frame({ role: "assistant", content: "" }), frame({ reasoning_content: reasoning }),
    ...folds.flatMap((fold, index) => [frame({ reasoning_content: `${foldMarker(index + 1, fold.memory)}${fold.memory}` }),
      comment({ event: "fold", n: index + 1, t: 400 + index * 100, reasoning_tokens: fold.tokens ?? 0, carried_tokens: Math.ceil([...fold.memory].length / 4), budget: 131072, budget_used: fold.tokens ?? 0, full: false }),
      ...fold.pauseMs ? [{ pauseMs: fold.pauseMs, keepaliveMs: fold.keepaliveMs }] : [],
      frame({ reasoning_content: fold.after }),
      comment({ event: "progress", t: 415 + index * 100, segment: index + 1, folds: index + 1, reasoning_tokens: fold.tokens ?? 0, budget: 131072, budget_used: fold.tokens ?? 0, wall_s: 2400 })]),
    ...error ? [`data: ${JSON.stringify({ error: { message: `${error.replace(/^thinking_/, "").replaceAll("_", " ")} failed`, type: "server_error", code: error } })}\n\n`]
      : [frame({ content: answer }), frame({}, { choices: [{ index: 0, delta: {}, finish_reason: finish }] }), `data: ${JSON.stringify({ id, object: "chat.completion.chunk", model, choices: [], usage })}\n\n`],
    comment({ event: "end", ...usage.nurel_thinking, ...error ? { stop_reason: `error:${error}` } : {} }), "data: [DONE]\n\n"]
  return { headers: { "content-type": "text/event-stream", "x-nurel-thinking": mode, "x-nurel-thinking-contract": contract }, parts }
}

// A local nurel gateway (connect contract v1.2) for tests: hello, the connect document with its
// ETag, leases (create, renew, delete; bound to person and agent), events (SSE with Last-Event-ID)
// and streaming chat completions with the gateway's response headers. Every gateway-made error
// carries X-Nurel-Dispatched: false. A test queues replies (gateway.reply) and lease answers
// (gateway.leaseReply) to script refusals, moves and engine errors, and reads gateway.requests.
export async function nurelGateway({ key = "nk-test", ttl = 300, rev = 7, maxAge = 60 } = {}) {
  const state = {
    rev, etag: () => `"r${state.rev}"`, requests: [], leases: new Map(), replies: [], leaseReplies: [], renewReplies: [],
    streams: new Set(), events: [], eventReplies: [], connectReplies: [], epoch: Date.now(), released: [], maxAge,
    models: [
      { alias: "qwen36", roles: ["coder"], state: "ready", context: { window: 262144, max_output: 32768 }, caps: { tools: true } },
      { alias: "pennyroyal", roles: ["main", "coder"], state: "ready", context: { window: 524288, max_output: 65536 }, caps: { tools: true } },
      { alias: "swift-small", roles: [], state: "ready", context: { window: 131072, max_output: 16384 }, caps: { tools: true } },
    ],
    roles: { main: ["pennyroyal"], coder: ["qwen36", "pennyroyal"], reviewer: ["pennyroyal"] },
    // Each alias's thinking policy (contract section 8), served only in the connect thinking view.
    thinking: {},
  }
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const text = Buffer.concat(chunks).toString("utf8")
    const url = new URL(request.url, "http://gateway.invalid")
    const entry = { method: request.method, path: url.pathname, search: url.search, headers: request.headers, body: text ? JSON.parse(text) : undefined,
      at: performance.now(), connection: request.socket.remotePort, bodyBytes: Buffer.byteLength(text), bodySHA256: createHash("sha256").update(text).digest("hex") }
    state.requests.push(entry)
    const refuse = (status, code, extra = {}) => response.writeHead(status, { "content-type": "application/json", "x-nurel-dispatched": "false", "x-nurel-rev": String(state.rev), ...extra.headers })
      .end(JSON.stringify({ error: { message: extra.message ?? code, type: status === 401 ? "authentication_error" : "server_error", code }, ...extra.body }))
    if (request.method === "GET" && url.pathname === "/nurel/v1/hello")
      return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ schema: "nurel.connect/v1", gateway: { id: "test", name: "nurel (test)" } }))
    if (request.headers.authorization !== `Bearer ${key}`) return refuse(401, "unauthorized", { message: "a valid user key is required" })
    if (request.method === "GET" && url.pathname === "/nurel/v1/connect") {
      const scripted = state.connectReplies.shift()
      if (scripted) return scripted(entry, response)
      if (request.headers["if-none-match"] === state.etag()) return response.writeHead(304, { etag: state.etag() }).end()
      return response.writeHead(200, { "content-type": "application/json", etag: state.etag(), "x-nurel-rev": String(state.rev) }).end(JSON.stringify({
        schema: "nurel.connect/v1", rev: state.rev, gateway: { id: "test", name: "nurel (test)" }, roles: state.roles,
        models: url.searchParams.get("view") === "thinking" ? state.models.map((model) => state.thinking[model.alias] ? { ...model, thinking: state.thinking[model.alias] } : model) : state.models,
        leases: { header: "X-Nurel-Lease", agent_header: "X-Nurel-Agent", ttl_s: ttl, max_per_user: 16 }, refresh: { max_age_s: state.maxAge, etag: state.etag() } }))
    }
    if (request.method === "POST" && url.pathname === "/nurel/v1/leases") {
      const scripted = state.leaseReplies.shift()
      if (scripted) return scripted(entry, response, refuse)
      const lease = place(entry.body)
      return response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify(lease))
    }
    const renew = /^\/nurel\/v1\/leases\/([^/]+)\/renew$/.exec(url.pathname)
    if (request.method === "POST" && renew) {
      const scripted = state.renewReplies.shift()
      if (scripted) return scripted(entry, response, refuse)
      const lease = state.leases.get(decodeURIComponent(renew[1]))
      if (!lease) return refuse(404, "not_found")
      lease.expires_at = new Date(Date.now() + ttl * 1000).toISOString()
      return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(lease))
    }
    const remove = /^\/nurel\/v1\/leases\/([^/]+)$/.exec(url.pathname)
    if (request.method === "DELETE" && remove) {
      const id = decodeURIComponent(remove[1])
      if (!state.leases.delete(id)) return refuse(404, "not_found")
      state.released.push(id)
      return response.writeHead(204).end()
    }
    if (request.method === "GET" && url.pathname === "/nurel/v1/events") {
      const scripted = state.eventReplies.shift()
      if (scripted) return scripted(entry, response, refuse)
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" })
      response.write(": connected\n\n")
      const last = request.headers["last-event-id"]
      const seen = last ? state.events.findIndex((event) => event.id === last) : -1
      if (last && seen < 0) send(response, { id: `${state.epoch}:${state.events.length + 1}`, type: "connect.changed", data: { type: "connect.changed", rev: state.rev, reason: "resync" } })
      if (seen >= 0) for (const event of state.events.slice(seen + 1)) send(response, event)
      state.streams.add(response)
      response.on("close", () => state.streams.delete(response))
      return
    }
    if (request.method === "POST" && /\/v1\/(chat\/)?completions$/.test(url.pathname)) {
      const scripted = state.replies.shift()
      if (scripted) return scripted(entry, response, refuse)
      return answer(entry, response)
    }
    return refuse(404, "not_found")
  })
  // A lease for its agent on the model it asked for: a role is placed on its first alias.
  const place = (body, extra = {}) => {
    const alias = body.model.startsWith("@") ? state.roles[body.model.slice(1)]?.[0] ?? "qwen36" : body.model
    const model = state.models.find((item) => item.alias === alias)
    const previous = body.resume && state.leases.get(body.resume)
    if (previous) state.leases.delete(body.resume)
    const lease = { id: `lease-${randomUUID()}`, agent: body.agent, model: body.model.startsWith("@") ? alias : body.model, mode: body.mode ?? "exclusive",
      affinity: "slot", moved: body.resume ? !previous : false, placement: "p1", expires_at: new Date(Date.now() + ttl * 1000).toISOString(),
      ...(model?.context ? { context: model.context } : {}), ...extra }
    state.leases.set(lease.id, lease)
    return lease
  }
  // The gateway's headers on an answer: the alias that answered and, with a lease, its state.
  const answer = (entry, response, { model, leaseState, status = 200, text = "ok", dispatched = "true", usage = { prompt_tokens: 10, completion_tokens: 1 } } = {}) => {
    const leaseID = entry.headers["x-nurel-lease"]
    const lease = leaseID && state.leases.get(leaseID)
    const valid = lease && lease.agent === entry.headers["x-nurel-agent"]
    const answered = model ?? (valid ? lease.model : entry.body.model.startsWith("@") ? state.roles[entry.body.model.slice(1)]?.[0] : entry.body.model)
    const headers = { "x-nurel-dispatched": dispatched, "x-nurel-model": answered, "x-nurel-rev": String(state.rev),
      ...(entry.body.model.startsWith("@") ? { "x-nurel-role": entry.body.model.slice(1) } : {}),
      ...(leaseID ? { "x-nurel-lease-state": leaseState ?? (valid ? "ok" : "unknown") } : {}) }
    if (valid) lease.expires_at = new Date(Date.now() + ttl * 1000).toISOString()
    if (!entry.body.stream) return response.writeHead(status, { "content-type": "application/json", ...headers })
      .end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage }))
    response.writeHead(status, { "content-type": "text/event-stream", ...headers })
    response.end([{ choices: [{ index: 0, delta: { role: "assistant", content: text } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      { choices: [], usage }].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n")
  }
  // Answers a chat completion with an extend reply (extendReply), with the gateway's headers; paceMs
  // apart, each event goes on its own, as a gateway streams them.
  const extend = async (entry, response, { paceMs = 0, ...options } = {}) => {
    const reply = extendReply(options)
    response.writeHead(200, { ...reply.headers, "x-nurel-dispatched": "true", "x-nurel-model": options.model ?? "qwen36", "x-nurel-rev": String(state.rev) })
    for (const part of reply.parts) {
      if (response.destroyed) return
      if (typeof part === "object") await foldPause(response, part)
      else response.write(part)
      if (paceMs) await new Promise((resolve) => setTimeout(resolve, paceMs))
    }
    response.end()
  }
  // A fold's continuation prompt being read: nothing for pauseMs, or a keepalive every keepaliveMs.
  const foldPause = async (response, { pauseMs, keepaliveMs }) => {
    const until = Date.now() + pauseMs
    while (Date.now() < until && !response.destroyed) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(keepaliveMs ?? pauseMs, until - Date.now())))
      if (keepaliveMs && Date.now() < until && !response.destroyed) response.write(": keepalive\n\n")
    }
  }
  const send = (response, event) => response.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`)
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  return {
    url: `http://127.0.0.1:${server.address().port}`, key, state, place, answer, extend,
    // Answers the next chat completion with handler(entry, response, refuse) instead of "ok".
    reply: (handler) => state.replies.push(handler),
    leaseReply: (handler) => state.leaseReplies.push(handler),
    renewReply: (handler) => state.renewReplies.push(handler),
    eventReply: (handler) => state.eventReplies.push(handler),
    connectReply: (handler) => state.connectReplies.push(handler),
    // Sends an event to every open stream, and keeps it for a reconnect's replay.
    emit(type, data = {}) {
      const event = { id: `${state.epoch}:${state.events.length + 1}`, type, data: { type, rev: state.rev, ...data } }
      state.events.push(event)
      for (const stream of state.streams) send(stream, event)
      return event
    },
    // Ends every open event stream, as a gateway restart would.
    drop() { for (const stream of state.streams) stream.destroy() },
    chats: () => state.requests.filter((entry) => entry.path.endsWith("/completions")),
    leaseRequests: () => state.requests.filter((entry) => entry.path.startsWith("/nurel/v1/leases")),
    async close() {
      for (const stream of state.streams) stream.destroy()
      server.closeAllConnections()
      server.close()
      await once(server, "close")
    },
  }
}
