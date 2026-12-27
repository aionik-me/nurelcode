import { randomBytes } from "node:crypto"
import { once } from "node:events"
import http from "node:http"
import { requestSession } from "./engine/index.js"
import { connectFetch } from "./nurel-leases.js"
import { openExtend } from "./reply-lifetime.js"

// A runtime that loads no NurelCode plugin (a tune editor's, src/tune-editor.js) still reaches a nurel
// gateway as every NurelCode runtime does: through a loopback relay in the NurelCode process that
// launched it, which sends each request on through connectFetch (src/nurel-leases.js). There a reply
// the gateway runs in extend gets the whole-request bound its own contract grants, and the launcher
// learns while it streams whether it holds to its contract's safety net (src/reply-lifetime.js), which a
// runtime that prints only finished parts cannot show. Only the relay's own random path is relayed,
// so no other local process can use it. A library.

// Request headers that belong to one connection, not to the request relayed.
const HOP = new Set(["host", "connection", "keep-alive", "transfer-encoding", "content-length", "upgrade", "accept-encoding"])
// Response headers that no longer describe the body relayed (fetch has already decoded it).
const DECODED = new Set(["connection", "keep-alive", "transfer-encoding", "content-length", "content-encoding"])
// Sessions a relay remembers for healthy(), the most recent.
const SESSIONS = 64

/**
 * Starts a relay to provider (its id in the registry file) at baseURL, the gateway's URL the runtime
 * would call, holding each request to whole (the whole-request bound the runtime leaves to it).
 * Resolves { baseURL, healthy, close }: the URL the runtime calls instead, whether a relayed reply runs
 * in extend and holds to its contract now, and what stops the relay and gives back its leases.
 */
export async function gatewayRelay({ registry, provider, project, baseURL, whole }) {
  const target = new URL(baseURL)
  const token = randomBytes(16).toString("hex")
  const send = connectFetch(fetch, { registry, provider, env: { ...process.env, NUREL_PROJECT_SCOPE: project }, ...whole ? { whole } : {} })
  const sessions = new Set()
  const relay = async (request, response) => {
    if (!request.url.startsWith(`/${token}/`)) return response.writeHead(404).end()
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    // A runtime that drops its connection stops the request it sent.
    const stop = new AbortController()
    response.on("close", () => {
      if (!response.writableFinished) stop.abort()
    })
    const headers = new Headers(Object.entries(request.headers).filter(([name]) => !HOP.has(name)).flatMap(([name, value]) => [value].flat().map((item) => [name, item])))
    const session = requestSession(headers)
    // The sessions relayed lately, the newest last: only one with an open extend reply counts.
    if (session) {
      sessions.delete(session)
      sessions.add(session)
      if (sessions.size > SESSIONS) sessions.delete(sessions.values().next().value)
    }
    const answer = await send(`${target.origin}${request.url.slice(token.length + 1)}`, { method: request.method, headers, signal: stop.signal,
      ...chunks.length ? { body: Buffer.concat(chunks).toString("utf8") } : {} })
    response.writeHead(answer.status, Object.fromEntries([...answer.headers].filter(([name]) => !DECODED.has(name))))
    if (answer.body) for await (const chunk of answer.body) response.write(chunk)
    response.end()
  }
  // A request that fails, or a reply that breaks off, breaks the runtime's connection, as the gateway's own would.
  const server = http.createServer((request, response) => void relay(request, response).catch(() => response.destroy()))
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  return {
    baseURL: `http://127.0.0.1:${server.address().port}/${token}${target.pathname.replace(/\/$/, "")}`,
    healthy: (at = Date.now()) => [...sessions].some((session) => {
      const reply = openExtend(session)
      return Boolean(reply) && !reply.breach(at)
    }),
    async close() {
      server.closeAllConnections()
      server.close()
      await send.release()
    },
  }
}
