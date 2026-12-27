import { execFile, spawn } from "node:child_process"
import { writeFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { randomUUID } from "node:crypto"
import http from "node:http"
import https from "node:https"
import timers from "node:timers/promises"
import { CAPABILITIES, beforeConnection, fetchInit, requestParent, requestSession, retriedWords, transcript } from "./engine/index.js"
import { sseLines } from "./sse-lines.js"
import { THINKING_VIEW, gatewayRetryAfter } from "./nurel-connect.js"
import { projectHeaders } from "./project-scope.js"
import { GATEWAY_FAILED, cannotConnect } from "./gateway-outage.js"
import { THINKING_HEADER, THINKING_REPORT, withoutNativeThinking } from "./thinking-continuity.js"
import { TOKENS_HEADER, TOKENS_VERSION } from "./engine-tokens.js"
import { extendNet, offerLimits, providerBounds, silenceMs } from "./reply-bounds.js"
import { heldFrom, heldRun, openRequest, REQUEST_WAIT, requestLifetime, requestWaiting } from "./reply-lifetime.js"
import { timedFetch } from "./timeout-signal.js"
import { currentKey } from "./keys.js"

// The request path to a nurel gateway (Nurel Connect, level 2 of its contract,
// design/nurel-connect-kit HARNESS-INTEGRATION.md). Every request names the agent that sends it
// (X-Nurel-Agent), and each long-lived agent holds a lease that keeps its requests on one server
// slot, so its prompt cache survives between turns; the gateway's events (lease moves, role
// changes) reach them through one event stream per process. A library, not a plugin: model-sync-plugin.js
// and the team plugin wrap each provider's innermost fetch with connectFetch, so whatever an outer
// wrapper adds or removes, the request that leaves for the gateway carries these headers.

// generationFetch forwards the runtime's agent name to the innermost fetch in this header; a
// gateway reads its own X-Nurel-Agent, a stable id per agent, under the same name. Every other
// server gets neither.
const AGENT = "x-nurel-agent"
const LEASE = "x-nurel-lease"
// The build every gateway request names, so the router's log tells runs of two builds apart (a fair
// A/B of an offer needs one build on both arms): the version, and the checkout's commit as git
// describes it, -dirty with uncommitted changes. Read once per process, at its first gateway request.
const CLIENT = "x-nurel-client"
const client = once(async () => {
  const root = new URL("../", import.meta.url)
  const version = JSON.parse(await readFile(new URL("package.json", root), "utf8")).version
  const commit = await new Promise((resolve) => execFile("git", ["--no-optional-locks", "describe", "--tags", "--always", "--dirty", "--abbrev=12", "--match", "nurelcode-v*"],
    { cwd: root, timeout: 5000, maxBuffer: 64 * 1024 }, (error, stdout) => resolve(error ? undefined : stdout.trim())))
  return `nurelcode/${version}${commit ? ` (${commit})` : ""}`
})
// The gateway refuses a longer agent id.
const AGENT_LIMIT = 128
// A lease's life when the gateway names no expiry (the contract's 300 s).
const LEASE_TTL_MS = 300000
// A lease call never holds a request up longer than this: the request runs lease-less instead.
const LEASE_CALL_MS = 10000
const RELEASE_CALL_MS = 3000
// After a lease the gateway could not give for a passing reason, the agent asks again this much later.
const LEASE_RETRY_MS = 30000
// Times a refused request is sent again; only a refusal the gateway marks X-Nurel-Dispatched:
// false is (no engine saw it). One an engine had (a 502, an engine's own 503) never is.
const RESENDS = 2
// Refusals that say only that the gateway has no room now (every slot leased, its queue full or timed
// out): no engine saw the request, so it waits and is sent again for as long as its caller waits,
// however many times, each wait longer up to CAPACITY_MAX_S. Nothing grows meanwhile.
const CAPACITY = new Set(["slots_leased", "queue_capacity", "queue_timeout"])
const CAPACITY_MAX_S = 60
// 503 codes for a gateway too busy or not ready yet: sent again after Retry-After.
const BUSY = new Set(["queue_timeout", "queue_capacity", "slots_leased", "loading", "not_ready", "health_stale", "generation", "fenced", "unreachable"])
// 503 codes for a model the gateway has not loaded, or whose backend is down: the agent's role
// serves it instead, at once and for a while (another backend answers a role, so the model's own
// Retry-After does not apply). A role's own unreachable backend is waited for as BUSY says.
const ABSENT = new Set(["not_resident", "not_loaded", "unreachable"])
const ABSENT_MS = 60000
// The longest Retry-After waited out; a gateway asking for more ends the request.
const WAIT_LIMIT_S = 30
// The gateway's own error codes, which a NurelCode message may name.
const CODES = new Set([...BUSY, ...ABSENT, "upstream_error", "lease_invalid", "lease_limit", "suspended", "pool_empty", "model_not_found", "capability"])
// The gateway sends a keepalive comment every 15 s on its event stream: one silent for three is dead,
// and connects again. That stream carries lease and role events alone, and its end touches no request:
// a reply's own stream is bounded by its lifetime (src/reply-lifetime.js), one the gateway runs in extend
// by its contract's no-byte bound, however long a fold's pause keeps it quiet.
const SILENCE_MS = 45000
// The first and the longest pause before the event stream connects again.
const RECONNECT_MS = [1000, 30000]
// The failures NurelCode hands the runtime as final begin with src/gateway-outage.js GATEWAY_FAILED.
// None of them asks anyone to send anything again: the agent's turn is continued once the model
// serves again (src/model-outage.js), which knows such a turn by those words.
//
// What such a failure did: a model behind the gateway acts only through tool calls, and the runtime,
// not the model or the gateway, runs them. Runtime 1.19.4 runs a call only once it arrived whole (its
// OpenAI-compatible provider emits a call when the call's arguments parse as complete JSON); a call
// still arriving when the stream breaks stays pending, and the runtime's cleanup marks it "Tool
// execution aborted" without running it. NurelCode's guards in front of the runtime make no call
// early: a call a model wrote as text becomes one only at its reply's finish (src/tool-markup.js), the
// thinking watchdog and the repetition guard only stop a reply or ask again, and native calls pass them
// as the server sent them. A failure answered before any of the reply streamed ran nothing. The
// runtime leaves a reply that ended in such an error out of every later request
// (transcript.replayed), so its reasoning and text never go back to the model. Redoing the request
// costs its tokens only, except for a whole call streamed before an answer broke off: that call ran,
// and the continue tells the model so (src/model-outage.js hiddenCalls). An answer that breaks off once
// it streamed fails in the words of its lifetime (src/reply-lifetime.js).

// The agent each session's own requests were sent as: a summary continues that agent's prompt.
const owners = new Map()
// The gateways this process talks to, by base URL and key variable, with their agents' leases.
const gateways = new Map()
// Budgets belong to a gateway, agent and wire target; bindings remember when an
// input alias temporarily follows a role. Both caches are bounded independently.
const budgets = new Map()
// A role may have failed over since discovery. Only the responding engine
// can identify which reviewer actually asked for an independent opinion.
const responses = new Map()
function responder(response, id) {
  const text = response.headers.get("x-nurel-served")
  if (!text || text.length > 4096 || response.headers.get("x-request-id") !== id ||
    response.headers.get("x-nurel-request") !== id) return
  const served = attempt(() => JSON.parse(text))
  if (served?.alias && served.alias === response.headers.get("x-nurel-model") && served.backend)
    return { alias: served.alias, backend: served.backend, model: served.model, checkpoint: served.checkpoint }
}

export function answeringModel(session, provider) {
  const base = provider.baseURL.replace(/\/+$/, "").replace(/\/v1$/, "")
  return responses.get(JSON.stringify([session, base, provider.apiKeyEnv ?? ""]))
}
const bindings = new Map()
// Notices already shown in this process.
const said = new Set()
// What each gateway error NurelCode handed on was: dispatched to an engine or not (gatewayRefusal).
const finals = new WeakMap()

// One logical generation can resend a refusal or restart a stream. The symbol
// travels only between wrappers, never in the body or on the network.
export const GATEWAY_ATTEMPTS = Symbol("gateway-attempts")

// Copy only bounded identity fields. Gateway headers are untrusted diagnostics.
// A response with missing identity or mismatched IDs cannot pin a benchmark.
function gatewayAttempt(id, model, response) {
  const headers = response.headers
  const field = (value) => typeof value === "string" && /^[A-Za-z0-9_.@:/+~-]{1,192}$/.test(value) ? value : undefined
  const json = (name) => {
    const text = headers.get(name)
    return text && text.length <= 4096 ? attempt(() => JSON.parse(text)) : undefined
  }
  const served = json("x-nurel-served")
  const fallback = json("x-nurel-fallback")
  const fields = ["alias", "backend", "model", "checkpoint", "revision", "engine", "engine_version", "quantization", "chat_template_sha256", "adapter", "adapter_revision"]
  const identity = Object.fromEntries(fields.filter((name) => field(served?.[name])).map((name) => [name, served[name]]))
  const echoed = field(headers.get("x-request-id"))
  const request = field(headers.get("x-nurel-request"))
  return { id, status: response.status, requested: field(model), echoed, request, matched: echoed === id && request === id,
    model: field(headers.get("x-nurel-model")), served: identity, forwardedEffort: field(headers.get("x-nurel-effort")),
    dispatched: field(headers.get("x-nurel-dispatched")),
    ...(typeof fallback?.used === "boolean" ? { fallback: { used: fallback.used, requested: field(fallback.requested),
      ...(Number.isSafeInteger(fallback.chain_position) && fallback.chain_position >= 0 ? { position: fallback.chain_position } : {}) } } : {}) }
}

/**
 * Wraps a provider's innermost fetch. For a provider of kind nurel (read from the registry) every
 * request names its agent and asks for the thinking report (src/thinking-continuity.js), its body
 * carries no native thinking control, and an agent's requests use its lease; for any other provider
 * the forwarded agent name is removed. Every provider's answer is read by its lifetime, the first reader
 * of the network's bytes, which reads event streams paced (src/reply-stream.js NETWORK_PACE_MS). label names the agent where its native
 * agent is shared (a coder's or reviewer's own name in its task or review Instance), and role the
 * gateway role (main, coder, reviewer) that serves it when its model is not loaded; alive() says
 * whether that agent still works (a lease is released once it does not); notice(message) shows
 * the user what they need to know, once per process. release() returns the leases it took.
 * Refusals the gateway marks undispatched are sent again (at most twice, after Retry-After);
 * every other failure reaches the runtime as final, so it is never replayed. hold(session, signal),
 * awaited before a session's inference request goes, lets the request wait for a model an outage took
 * (src/model-outage.js waitForModel) where no transport in front of this one held it already. whole, the
 * whole request's bound in ms that the runtime left to this fetch (src/model-sync-plugin.js), runs from
 * each call as the runtime's own would, and gives way, for a reply its gateway runs in extend mode, to
 * that reply's own contract; each request's lifetime, its answer's reading included, is one owner's
 * (src/reply-lifetime.js), and every stall check knows such a reply by its session while it streams.
 * @param {typeof fetch} transport
 * @param {{ registry?: string, provider: string, label?: string, role?: string, alive?: () => boolean | Promise<boolean>, notice?: (message: string) => void, env?: Record<string, string | undefined>, hold?: (session: string | undefined, signal: AbortSignal | undefined) => Promise<unknown>, whole?: number }} options
 */
export function connectFetch(transport, options) {
  const registry = once(() => options.registry ? readFile(options.registry, "utf8").then(JSON.parse, () => undefined) : undefined)
  const send = async (url, initial = {}) => {
    const fetched = await fetchInit(url, initial)
    // The request's lifetime: its whole bound until its answer arrives, then that answer read to its end,
    // its cancel or its failure; a refusal made final or a throw ends it at once.
    const life = requestLifetime(fetched.signal, options.whole)
    return answer(url, { ...fetched, signal: life.signal }, life, fetched[REQUEST_WAIT]).catch((error) => {
      life.end()
      throw error
    })
  }
  const answer = async (url, init, life, waitToken) => {
    init.signal?.throwIfAborted()
    const headers = new Headers(init.headers ?? (url instanceof Request ? url.headers : undefined))
    const name = headers.get(AGENT)
    headers.delete(AGENT)
    headers.delete("X-Nurel-Project")
    const provider = (await registry())?.providers?.[options.provider]
    init.signal?.throwIfAborted()
    const session = requestSession(headers)
    // A long-lived agent's conversation, whose request is its open one while it runs (src/reply-lifetime.js
    // openRequest); the runtime's helpers and session-less calls have none.
    const conversation = session && !transcript.isAuxiliaryAgent(name) ? session : undefined
    if (provider?.kind !== "nurel") {
      const generating = inference(url, init)
      const bounds = providerBounds(provider ?? {})
      if (generating) await options.hold?.(session, init.signal)
      init.signal?.throwIfAborted()
      if (generating) life.sent(conversation, bounds)
      const response = await transport(url, { ...init, headers }).then((answer) => {
        // This request never opted in to gateway token progress. Discard an unsolicited echo before
        // either the lifetime or the timing observer can give its comments authority.
        if (!answer.headers.has(TOKENS_HEADER)) return answer
        const kept = new Headers(answer.headers)
        kept.delete(TOKENS_HEADER)
        // Fetch already decoded the body: its length and encoding on the wire describe none it carries.
        kept.delete("content-length")
        kept.delete("content-encoding")
        return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers: kept })
      })
      const stream = generating && response.ok && response.headers.get("content-type")?.includes("text/event-stream")
      // Local first prefill keeps the runtime's long wait. Once model output starts, comments cannot
      // keep it alive; the same lifetime/parser owns its silence and DONE, without Connect authority.
      return life.answer(response, { stall: stream ? Math.min(bounds.bound, silenceMs()) : undefined,
        name: generating ? JSON.parse(init.body).model : undefined })
    }
    const gateway = gatewayFor(provider, options)
    // Kept in memory only, for the lease calls of a provider whose key variable this process lacks.
    gateway.authorization = headers.get("authorization") ?? gateway.authorization
    listen(gateway)
    const agent = agentID(session, name, options.label, gateway.project)
    headers.set(AGENT, agent)
    if (gateway.project) headers.set("X-Nurel-Project", gateway.project)
    headers.set(CLIENT, await client())
    // Every request asks for the thinking report; a role the user opted in brings its own header
    // (src/generation-runtime.js), which stays.
    if (!headers.has(THINKING_HEADER)) headers.set(THINKING_HEADER, THINKING_REPORT)
    if (!inference(url, init)) {
      const response = await transport(url, { ...init, headers, redirect: "manual" })
      observe(gateway, { session }, response)
      return life.answer(response)
    }
    // An inference request asks for the engine's token progress while the gateway holds output back,
    // which its answer's lifetime reads as model output (src/engine-tokens.js).
    headers.set(TOKENS_HEADER, TOKENS_VERSION)
    await options.hold?.(session, init.signal)
    init.signal?.throwIfAborted()
    const parsed = JSON.parse(init.body)
    const body = withoutNativeThinking(parsed)
    const role = options.role ?? roleOf(await registry(), name)
    // A long-lived agent's conversation holds a lease.
    const leased = Boolean(conversation)
    const details = { agent, session, provider: options.provider, owner: send, alive: options.alive, main: !options.label && !requestParent(headers) }
    const lease = (model) => leased ? leaseFor(gateway, { ...details, model, need: need(provider, model) }, init.signal) : undefined
    // A model the gateway's document lists offline cannot answer: the role does from the first request.
    const offline = !body.model.startsWith("@") && gateway.document?.models?.find((item) => item.alias === body.model)?.state === "offline"
    if (offline) absent(gateway, body.model, role)
    const asked = (gateway.absent.get(body.model) ?? 0) > Date.now() ? { ...body, model: `@${role}` } : body
    const sent = { body: asked, record: await lease(asked.model) }
    const bounds = providerBounds(provider)
    life.sent(conversation, bounds)
    for (let attempt = 0; ; attempt++) {
      init.signal?.throwIfAborted()
      if (sent.record?.id) headers.set(LEASE, sent.record.id)
      else headers.delete(LEASE)
      // The model answering this agent now may take less output than the request asks for.
      const request = { ...details, requested: sent.body.model }
      const binding = JSON.stringify([session, gateway.id, options.provider, agent, body.model])
      bindings.delete(binding)
      bindings.set(binding, { model: sent.body.model, until: sent.body.model === body.model ? undefined : gateway.absent.get(body.model) })
      if (bindings.size > 256) bindings.delete(bindings.keys().next().value)
      const wire = fitted(sent.body, budgetFor(gateway, request))
      const id = randomUUID()
      const outbound = new Headers(headers)
      outbound.set("x-request-id", id)
      const trace = init[GATEWAY_ATTEMPTS]
      const previous = trace?.count
      const sentAt = performance.now()
      const record = (response) => {
        // Only the innermost Connect wrapper sent a physical request. Keep
        // diagnostic writes independent of dispatch, including on abort.
        if (!trace || previous !== trace.count) return
        trace.parent ??= id
        const receipt = response ? gatewayAttempt(id, sent.body.model, response) : { id, status: null, matched: false }
        trace.count++
        if (trace.onAttempt) {
          const row = { parent: trace.parent, number: trace.count, at: Date.now(), ms: performance.now() - sentAt, ...receipt }
          void Promise.resolve().then(() => trace.onAttempt(row)).catch(() => {})
        }
        trace.attempts.push(receipt)
        if (trace.attempts.length > 8) trace.attempts.shift()
      }
      // The legacy backend can resend a POST inside fetch when a pooled socket closes.
      const response = await Promise.resolve().then(() => transport(url, { ...init, headers: outbound, redirect: "manual",
        ...(CAPABILITIES.pooledPostRetry ? { keepalive: false } : {}), ...(wire !== parsed ? { body: JSON.stringify(wire) } : {}) })).catch((error) => {
        record()
        if (init.signal?.aborted || error?.name === "AbortError") throw error
        // A gateway that cannot be reached got nothing. Thrown on, the runtime ends the turn on its own
        // words for it (ENETUNREACH, say), which nobody continues; made final in NurelCode's, the turn
        // waits for the gateway and goes on once it serves again (src/model-outage.js).
        if (cannotConnect(error)) return unreachable()
        if (beforeConnection(error)) throw error
        return unanswered()
      })
      record(response)
      if (response.ok && conversation && (role === "reviewer" || role === "coder" || ["@reviewer", "@coder"].includes(sent.body.model))) {
        const key = JSON.stringify([session, gateway.base, provider.apiKeyEnv ?? ""])
        responses.delete(key)
        const served = responder(response, id)
        if (served) responses.set(key, served)
        if (responses.size > 256) responses.delete(responses.keys().next().value)
      }
      // Another connect wrapper has already made this failure final. Keep its delivery evidence.
      if (finals.has(response)) {
        life.end()
        return response
      }
      observe(gateway, { ...request, record: sent.record }, response)
      if (response.ok) {
        // A reply the gateway runs in extend is held from here to its own contract's safety net instead
        // of the request's bound (the offer's thinking view stands in for what the contract leaves out),
        // and its session's stall checks know it while it streams; one whose wall neither gives is the
        // gateway's to end, and its no-byte bound still finds it hung (src/reply-lifetime.js).
        // The view of the offer that served, else, for a request a role answers instead, the asked model's.
        const view = [sent.body.model, body.model].map((id) => Object.values(provider.models ?? {}).find((model) => model.id === id)?.gateway?.thinking).find(Boolean)
        const net = extendNet(response.headers, offerLimits(view), view?.progress)
        const stream = !net && response.headers.get("content-type")?.includes("text/event-stream")
        // A stream in any other mode keeps the provider's own wait between chunks, where the runtime's
        // was raised for this gateway's extend replies (src/reply-bounds.js providerBounds). That bound
        // also covers a first prefill (30 minutes for a gateway nurelcode connect added), so once the
        // model began answering, no output for the contract's no-byte bound, or the provider's own where
        // shorter, is a stalled answer however many comments still come (src/reply-lifetime.js). An
        // extend reply that sent any byte stalls at its net's no-byte bound. Its words name the alias
        // that answered.
        const quiet = stream && bounds.between > bounds.bound ? bounds.bound : undefined
        const stall = stream ? Math.min(bounds.bound, silenceMs(view?.progress)) : undefined
        return life.answer(response, { net, quiet, stall, gateway: true, name: response.headers.get("x-nurel-model") ?? sent.body.model })
      }
      const dispatched = response.headers.get("x-nurel-dispatched")
      const error = (await response.clone().json().catch(() => undefined))?.error
      const code = error?.code
      // The engine that failed, where the gateway's message begins with one it offers ("glm: … is
      // unreachable"): a role's request can fail on another engine than the one answering it now.
      if (code === "model_not_found") gateway.stale = true
      const wait = gatewayRetryAfter(response) ?? 1
      // The lease ended while the request waited: a new one. The model is not loaded: the role.
      // Busy or not ready: Retry-After. Only ever for a refusal no engine saw.
      const room = response.status === 503 && CAPACITY.has(code)
      const next = dispatched !== "false" || attempt >= RESENDS && !room ? undefined
        : response.status === 503 && ABSENT.has(code) && !sent.body.model.startsWith("@") ? "role"
          : wait > WAIT_LIMIT_S && !room ? undefined
            : response.status === 409 && code === "lease_invalid" && sent.record ? "lease"
              : response.status === 503 && BUSY.has(code) ? "wait" : undefined
      if (!next) {
        life.end()
        return final(response, { dispatched, code, attempt, engine: failedEngine(error?.message, provider) })
      }
      await response.body?.cancel()
      if (next === "lease") lost(sent.record)
      if (next === "role") {
        absent(gateway, sent.body.model, role)
        sent.body = { ...sent.body, model: `@${role}` }
      }
      // Waiting for room is no turn time (heldRun), and the request's own answer bounds start again once it goes.
      const held = Date.now()
      const hold = {}
      // Room is waited for as the gateway asks, else a little longer each time.
      const roomWait = Math.min(CAPACITY_MAX_S, gatewayRetryAfter(response) ?? 2 ** Math.min(attempt, 6))
      if (room) {
        requestWaiting(waitToken, { code, since: held, until: held + Math.max(0.05, roomWait) * 1000 })
        heldFrom(session, held, hold)
      }
      try {
        if (next !== "role") await timers.setTimeout((room ? Math.max(0.05, roomWait) : wait) * 1000, undefined, { signal: init.signal })
      } finally {
        if (room) {
          requestWaiting(waitToken, undefined)
          heldRun(session, held, Date.now(), hold)
        }
      }
      if (room) life.sent(conversation, bounds)
      if (next !== "wait") sent.record = await lease(sent.body.model)
    }
  }
  send.release = () => Promise.all([...gateways.values()].flatMap((gateway) => [...gateway.agents.values()].filter((record) => record.owner === send).map((record) => release(gateway, record))))
    .then(() => { for (const gateway of gateways.values()) quietIfUnused(gateway) })
  return send
}

/**
 * The budget a nurel gateway gave a session's agent: { model, window, maxOutput } of the model
 * that answers it now, from its lease (exact for where the lease is placed) or, once another model
 * answers, from the connect document. Undefined until a gateway said. The runtime's own
 * compaction threshold stays the one it launched with (it reads model limits once per Instance);
 * src/generation-runtime.js sizes each request and summary by this budget, and answers a request
 * that no longer fits as an overflow so the runtime compacts first.
 * Without a request, returns the last observed budget for diagnostics. Request
 * consumers must provide their destination, provider, model and agent so another
 * target's budget can never constrain them.
 * @param {string | undefined | null} session
 */
export function agentBudget(session, request, env = process.env) {
  if (!session) return
  const project = projectHeaders(env)["X-Nurel-Project"]
  const known = [...budgets.values()].filter((entry) => entry.session === session && gateways.get(entry.gateway)?.project === project)
  if (!request) return known.at(-1)?.value
  if (!request.url || !request.model || request.gateway && request.gateway.kind !== "nurel") return
  const destination = new URL(request.url instanceof Request ? request.url.url : request.url)
  const base = destination.origin + destination.pathname.replace(/\/(?:chat\/completions|completions|messages)$/, "").replace(/\/v1$/, "").replace(/\/$/, "")
  const gateway = request.gateway && `${request.gateway.baseURL.replace(/\/+$/, "").replace(/\/v1$/, "")}\n${request.gateway.apiKeyEnv ?? ""}`
  const agent = agentID(session, request.agent, request.label, project, false)
  const candidates = known.filter((entry) => entry.base === base && entry.agent === agent && (!gateway || gateways.get(entry.gateway)?.endpoint === gateway))
  // A URL alone cannot identify a person when two key variables use that gateway.
  if (!gateway && new Set(candidates.map((entry) => entry.gateway)).size > 1) return
  return candidates.findLast((entry) => {
    const binding = bindings.get(JSON.stringify([session, entry.gateway, request.provider ?? entry.provider, agent, request.model]))
    if (!binding || binding.until !== undefined && binding.until <= Date.now()) return false
    if (binding.model === request.model && (gateways.get(entry.gateway)?.absent.get(request.model) ?? 0) > Date.now()) return false
    return entry.requested === binding.model
  })?.value
}

/**
 * For the team transport: true when a nurel gateway refused a response's request before any engine
 * saw it (X-Nurel-Dispatched: false), false when delivery happened or is uncertain and its failure
 * was kept final; undefined for any other response, which keeps the transport's own judgement.
 * @param {Response} response
 */
export function gatewayRefusal(response) {
  const outcome = finals.get(response)
  if (outcome?.dispatched === "false") return true
  return outcome?.replayed ? false : undefined
}


/**
 * Calls listener(event) with each connect.changed event ({ type, rev, reason: state | resync }) of
 * a nurel provider's gateway, starting that gateway's event stream when this process has none
 * (one per gateway and process, shared with the agents' lease and role events). Returns the
 * function that ends the subscription.
 * @param {{ baseURL: string, apiKeyEnv?: string }} provider
 * @param {(event: object) => void} listener
 */
export function onConnectChanged(provider, listener, env = process.env) {
  return subscribe(provider, "connect.changed", listener, env)
}

/**
 * The same for role.changed ({ type, rev, role, from, to, reason: choice | availability, context }):
 * a role now answers with another model, or its budget changed (from = to). The agents asking for
 * that role already follow its budget (agentBudget).
 * @param {{ baseURL: string, apiKeyEnv?: string }} provider
 * @param {(event: object) => void} listener
 */
export function onRoleChanged(provider, listener, env = process.env) {
  return subscribe(provider, "role.changed", listener, env)
}

/**
 * Releases every lease this process holds and closes its event streams (NurelCode is stopping).
 * A gateway frees a lease nobody releases once its time runs out.
 */
export function releaseLeases() {
  return Promise.all([...gateways.values()].flatMap((gateway) => {
    clearTimeout(gateway.timer)
    quiet(gateway)
    return [...gateway.agents.values()].map((record) => release(gateway, record))
  }))
}

// A process that exits without stopping its team (quitting the terminal UI ends the runtime without
// awaiting its plugins) still gives its leases back, so an exclusive slot is not held for the rest of
// its lease time. An exiting process cannot wait for a request, so the exit starts one detached curl
// per held lease; its headers, key included, are read from a private file it deletes, never from the
// command line, where any process listing would show the key. Without curl the leases end with their time.
// A crash exits so too; a SIGTERM, SIGHUP or SIGINT nothing else handles ends the process without an
// exit, so each gives the leases back first and then ends it as it would have. Each lease is given
// back once, whichever comes first.
process.once("exit", releaseDetached)
for (const name of ["SIGTERM", "SIGHUP", "SIGINT"]) process.once(name, () => {
  releaseDetached()
  if (!process.listenerCount(name)) process.kill(process.pid, name)
})

function releaseDetached() {
  const records = [...gateways.values()].flatMap((gateway) => [...gateway.agents.values()].filter((record) => record.id && key(gateway)).map((record) => ({ gateway, record })))
  const held = records.map((entry) => ({ url: `${entry.gateway.base}/nurel/v1/leases/${encodeURIComponent(entry.record.id)}`,
    headers: `Authorization: ${key(entry.gateway)}\nX-Nurel-Agent: ${entry.record.agent}\n` + (entry.gateway.project ? `X-Nurel-Project: ${entry.gateway.project}\n` : "") }))
  for (const entry of records) entry.record.id = undefined
  if (!held.length) return
  const files = held.map((lease) => {
    const file = path.join(tmpdir(), `nurel-lease-release-${randomUUID()}`)
    writeFileSync(file, lease.headers, { mode: 0o600 })
    return file
  })
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`
  const script = held.map((lease, index) => `curl -s -m 5 -o /dev/null -X DELETE -H @${quote(files[index])} ${quote(lease.url)}; rm -f ${quote(files[index])}`).join("; ")
  try { spawn("sh", ["-c", script], { detached: true, stdio: "ignore" }).unref() } catch {}
}

function subscribe(provider, type, listener, env) {
  const gateway = gatewayFor(provider, { env })
  if (!gateway.listeners.has(type)) gateway.listeners.set(type, new Set())
  gateway.listeners.get(type).add(listener)
  listen(gateway)
  return () => {
    gateway.listeners.get(type).delete(listener)
    quietIfUnused(gateway)
  }
}

// session/agent: the session that sends and the agent it runs as. A summary is sent as its
// session's own agent, since it continues that agent's prompt; the runtime's title and summary
// helpers are agents of their own. A request without a session belongs to this process.
function agentID(session, name, label, project, remember = true) {
  if (!session) return clip(`nurelcode-${process.pid}/${label ?? name ?? "nurel"}`)
  const owner = project ? `${project}\n${session}` : session
  if (name === transcript.summaryAgent) return owners.get(owner) ?? clip(`${session}/${label ?? "nurel"}`)
  if (transcript.isAuxiliaryAgent(name)) return clip(`${session}/${name}`)
  const agent = clip(`${session}/${label ?? name ?? "nurel"}`)
  if (!remember) return agent
  owners.delete(owner)
  owners.set(owner, agent)
  if (owners.size > 256) owners.delete(owners.keys().next().value)
  return agent
}

const clip = (agent) => agent.slice(0, AGENT_LIMIT)

// Inference routes, whose bodies name the model; listings and the like only name their agent.
function inference(url, init) {
  return (init.method ?? "GET").toUpperCase() === "POST" && typeof init.body === "string"
    && /\/(?:chat\/completions|completions|messages)$/.test(new URL(url instanceof Request ? url.url : url).pathname)
}

// The role that serves an agent whose model the gateway has not loaded: coder or reviewer for
// such registry agents, main for the coordinator, its chat agents and anything else.
function roleOf(registry, name) {
  const specialist = registry?.specialists?.[name]
  if (!specialist || specialist.role === "primary") return "main"
  return specialist.role === "coder" ? "coder" : "reviewer"
}

// A failure the runtime would send again by itself (a 408, 409, 429 or 5xx answer), once NurelCode
// did what may be done: handed on as one it does not, saying what happened (only the gateway's own
// codes are named, never words that make the runtime retry). The rest pass unchanged.
function final(response, outcome) {
  const replayed = [408, 409, 429].includes(response.status) || response.status >= 500
  if (!replayed) {
    finals.set(response, { dispatched: outcome.dispatched, replayed })
    return response
  }
  void response.body?.cancel().catch(() => {})
  const code = CODES.has(outcome.code) ? outcome.code : undefined
  // The failed engine joins the code, but never a name the runtime would send the request again for.
  const engine = code && outcome.engine && !retriedWords(outcome.engine) ? `, ${outcome.engine}` : ""
  const named = code ? ` (${code}${engine})` : ""
  const tries = outcome.attempt ? ` after ${outcome.attempt === 1 ? "a retry" : `${outcome.attempt} retries`}` : ""
  const message = outcome.dispatched === "false" ? `${GATEWAY_FAILED.refused}${named}${tries}; no model received it.`
    : `${outcome.dispatched === "true" ? GATEWAY_FAILED.engine : GATEWAY_FAILED.unplaced}${named}; no reply came back, so no tool of it ran.`
  const headers = new Headers(response.headers)
  for (const header of ["content-length", "content-encoding", "retry-after", "retry-after-ms"]) headers.delete(header)
  headers.set("content-type", "application/json")
  const answer = new Response(JSON.stringify({ error: { message, type: "nurel_gateway", code: code ?? "nurel_gateway" } }), { status: 400, headers })
  finals.set(answer, { dispatched: outcome.dispatched, replayed })
  return answer
}

// The alias a gateway's error message begins with, when the gateway offers it (an engine, not a role).
function failedEngine(message, provider) {
  const alias = typeof message === "string" ? /^([a-z0-9][a-z0-9._-]{0,47}): /i.exec(message)?.[1] : undefined
  return alias && Object.values(provider.models ?? {}).some((model) => model.id === alias && !model.gateway?.role) ? alias : undefined
}

// No response arrived, so delivery cannot be proved either way. A neutral 400 stops the
// SDK replaying the request, without inventing the gateway's dispatched marker or leaking
// transport error details. Team settlement must also keep this distinct from a safe refusal.
function unanswered() {
  const answer = Response.json({ error: {
    message: `${GATEWAY_FAILED.unanswered}; no reply came back, so no tool of it ran.`,
    type: "nurel_gateway", code: "nurel_connection_unknown",
  } }, { status: 400 })
  finals.set(answer, { replayed: true })
  return answer
}

// No connection to the gateway opened, so no model received the request: a refusal no engine saw, as
// the team transport keeps it (gatewayRefusal), in words no runtime sends a request again for.
function unreachable() {
  const answer = Response.json({ error: {
    message: `${GATEWAY_FAILED.unreachable}; no model received this request, so no tool of it ran.`,
    type: "nurel_gateway", code: "nurel_gateway_unreachable",
  } }, { status: 400 })
  finals.set(answer, { dispatched: "false", replayed: false })
  return answer
}

// A request asks for no more output than the model answering its agent takes.
function fitted(body, budget) {
  const fields = ["max_tokens", "max_completion_tokens"]
  if (!budget?.maxOutput || !fields.some((field) => body[field] > budget.maxOutput)) return body
  return Object.fromEntries(Object.entries(body).map(([field, value]) => [field, fields.includes(field) && value > budget.maxOutput ? budget.maxOutput : value]))
}

// What a gateway's answer says about the agent: a changed registry revision makes the connect
// document stale; a lease it could not use goes; a moved lease (the agent now runs elsewhere, its
// cache cold) holds the agent's new budget; and the budget follows the model that answered, unless
// the agent's lease, exact for where it is placed, already gave it.
function observe(gateway, request, response) {
  const rev = Number(response.headers.get("x-nurel-rev"))
  if (gateway.document && Number.isSafeInteger(rev) && rev !== gateway.document.rev) gateway.stale = true
  const state = response.headers.get("x-nurel-lease-state")
  const record = request.record
  if (record && state === "unknown") lost(record)
  const model = response.headers.get("x-nurel-model")
  const current = budgetFor(gateway, request)
  if (model && current && record?.id && ["ok", "moved"].includes(state) && record.lease?.context && current.model !== model)
    budget(gateway, request, { model, context: { window: current.window, max_output: current.maxOutput } })
  if (record?.id && state === "moved") void refresh(gateway, record).catch(() => {})
  if (!request.session || !request.requested || !model || current?.model === model || state === "moved" || record?.id && state === "ok" && record.lease?.context) return
  void follow(gateway, request, model).catch(() => {})
}

// The budget of the model that answered, as the connect document gives it.
async function follow(gateway, request, model) {
  const current = budgetFor(gateway, request)
  const context = (await connectDocument(gateway))?.models?.find((item) => item.alias === model)?.context
  // The same session may have moved to a new role during the document read.
  const active = gateway.agents.get(request.agent)
  if (active && active.model !== request.requested) return
  if (context?.window && budgetFor(gateway, request) === current) budget(gateway, request, { model, context })
}

function budget(gateway, request, details) {
  if (!request.session || !request.agent || !request.requested || !Number.isSafeInteger(details.context?.window)) return
  const key = JSON.stringify([request.session, gateway.id, request.agent, request.requested])
  const base = new URL(gateway.base)
  budgets.delete(key)
  budgets.set(key, { session: request.session, gateway: gateway.id, provider: request.provider, agent: request.agent, requested: request.requested,
    base: base.origin + base.pathname.replace(/\/$/, ""), value: { gateway: gateway.id, requested: request.requested, model: details.model, window: details.context.window,
      ...(Number.isSafeInteger(details.context.max_output) ? { maxOutput: details.context.max_output } : {}) } })
  if (budgets.size > 256) budgets.delete(budgets.keys().next().value)
}

function budgetFor(gateway, request) {
  return budgets.get(JSON.stringify([request.session, gateway.id, request.agent, request.requested]))?.value
}

// GET /nurel/v1/connect in its thinking view (src/nurel-connect.js THINKING_VIEW), as model sync reads
// it, cached by its ETag: read again once stale (another registry revision, a connect.changed event)
// or older than the document's refresh.max_age_s.
function connectDocument(gateway) {
  const age = Date.now() - gateway.fetched
  if (gateway.document && !gateway.stale && age < (gateway.document.refresh?.max_age_s ?? 60) * 1000) return Promise.resolve(gateway.document)
  gateway.reading ??= (async () => {
    const response = await call(gateway, "GET", `/nurel/v1/connect?view=${THINKING_VIEW}`, `nurelcode-${process.pid}`, undefined, gateway.etag ? { "if-none-match": gateway.etag } : {})
    if (response.status === 200) {
      gateway.document = await response.json()
      gateway.etag = response.headers.get("etag") ?? undefined
    } else await response.body?.cancel()
    if (response.status === 200 || response.status === 304) Object.assign(gateway, { fetched: Date.now(), stale: false })
    return gateway.document
  })().finally(() => { gateway.reading = undefined })
  return gateway.reading
}

// What the agent's conversation needs from the server its lease places it on: the model's
// context as the registry knows it, and tool calls.
function need(provider, model) {
  const context = Object.values(provider.models ?? {}).find((item) => item.id === model)?.context
  return { ...(Number.isSafeInteger(context) && context > 0 ? { context } : {}), caps: ["tools"] }
}

function gatewayFor(provider, options) {
  const base = provider.baseURL.replace(/\/+$/, "").replace(/\/v1$/, "")
  const endpoint = `${base}\n${provider.apiKeyEnv ?? ""}`
  // Pin the scope for the full lease lifetime, even when an outer environment changes.
  const project = projectHeaders(options.env)["X-Nurel-Project"]
  const id = project ? `${endpoint}\n${project}` : endpoint
  if (!gateways.has(id)) gateways.set(id, { id, base, endpoint, project, keyName: provider.apiKeyEnv, env: options.env ?? process.env, authorization: undefined,
    agents: new Map(), timer: undefined, refused: false, fullUntil: 0, notice: undefined, absent: new Map(),
    document: undefined, etag: undefined, fetched: 0, stale: false, reading: undefined, events: undefined, listeners: new Map() })
  const gateway = gateways.get(id)
  gateway.notice = options.notice ?? gateway.notice
  return gateway
}

// The agent's lease for this model, taken when it has none (one request at a time takes it).
// Undefined when the gateway gives none: the request then runs lease-less.
async function leaseFor(gateway, details, signal) {
  signal?.throwIfAborted()
  const current = gateway.agents.get(details.agent)
  // A model switch (the user's /models, or a role in place of an alias) needs a lease for that model.
  const record = current?.model === details.model ? current : remember(gateway, { ...details })
  // Register its replacement before releasing the old model, including a lease-less record.
  if (current && current !== record) void release(gateway, current)
  record.used = Date.now()
  if (record.id || gateway.refused || Date.now() < gateway.fullUntil || Date.now() < (record.retryAt ?? 0)) return record.id ? record : undefined
  // Placement can serve another caller or the next turn. Cancel this wait while still
  // observing its result, so releasing the Instance can return a lease that arrives late.
  await waitForLease(retake(gateway, record), signal)
  return record.id ? record : undefined
}

// The agent's one take at a time: a request's, and a renewal's after a gateway restart, share it, so
// the agent never holds two leases.
function retake(gateway, record) {
  record.taking ??= take(gateway, record).catch(() => { record.retryAt = Date.now() + LEASE_RETRY_MS }).finally(() => { record.taking = undefined })
  return record.taking
}

function waitForLease(promise, signal) {
  if (!signal) return promise
  const canceled = Promise.withResolvers()
  const stop = () => canceled.reject(signal.reason)
  signal.addEventListener("abort", stop, { once: true })
  if (signal.aborted) stop()
  return Promise.race([promise, canceled.promise]).finally(() => signal.removeEventListener("abort", stop))
}

function remember(gateway, details) {
  const record = { agent: details.agent, model: details.model, session: details.session, provider: details.provider, need: details.need, main: details.main,
    owner: details.owner, alive: details.alive, id: undefined, previous: undefined, lease: undefined, ttl: LEASE_TTL_MS, used: Date.now(), retryAt: 0, taking: undefined }
  gateway.agents.set(record.agent, record)
  return record
}

// POST /nurel/v1/leases: an exclusive slot for the agent, at its previous placement when the
// gateway can keep it. 429 lease_limit (16 per person) and a key or gateway without leases leave
// agents lease-less, said once; anything else is asked again a little later.
async function take(gateway, record) {
  const response = await call(gateway, "POST", "/nurel/v1/leases", record.agent, { agent: record.agent, model: record.model, mode: "exclusive",
    need: record.need, ...(record.previous ? { resume: record.previous } : {}) }).catch(() => undefined)
  if (response?.status === 201) return placed(gateway, record, await response.json())
  const code = response && (await response.json().catch(() => undefined))?.error?.code
  record.retryAt = Date.now() + LEASE_RETRY_MS
  if (code === "lease_limit") {
    gateway.fullUntil = Date.now() + 2 * LEASE_RETRY_MS
    return tell(gateway, "lease-limit", "Your nurel gateway key already holds its 16 leases, so further agents run without a reserved slot: their prompt cache can be evicted between turns. Agents get one again as others end.")
  }
  if (response && [403, 404, 405, 501].includes(response.status)) {
    gateway.refused = true
    return tell(gateway, "lease-refused", `The nurel gateway gives this key no leases (${code ?? response.status}), so agents run without a reserved slot: their prompt cache can be evicted between turns.`)
  }
}

function placed(gateway, record, lease) {
  // Released while the gateway placed it: give the new lease straight back.
  if (gateway.agents.get(record.agent) !== record) return void call(gateway, "DELETE", `/nurel/v1/leases/${encodeURIComponent(lease.id)}`, record.agent).catch(() => {})
  record.id = lease.id
  record.lease = lease
  record.previous = undefined
  const left = Date.parse(lease.expires_at) - Date.now()
  record.ttl = Number.isFinite(left) && left > 0 ? left : LEASE_TTL_MS
  const request = { session: record.session, provider: record.provider, agent: record.agent, requested: record.model }
  budget(gateway, request, { model: budgetFor(gateway, request)?.model ?? lease.model, context: lease.context })
  schedule(gateway)
}

// POST .../renew: the lease's current state, with its budget where it is placed now. A restarted
// gateway forgot its leases (404): a new one keeps the placement when it can.
async function refresh(gateway, record) {
  const id = record.id
  const response = await call(gateway, "POST", `/nurel/v1/leases/${encodeURIComponent(id)}/renew`, record.agent).catch(() => undefined)
  if (record.id !== id) return response?.body?.cancel()
  if (response?.status === 200) return placed(gateway, record, await response.json())
  await response?.body?.cancel()
  if (response?.status !== 404) return
  lost(record)
  return retake(gateway, record)
}

// The lease is gone (expired, deleted, or the gateway could not use it): the agent's next request
// takes a new one, resuming its placement when it can.
function lost(record) {
  if (!record.id) return
  record.previous = record.id
  record.id = undefined
}

async function release(gateway, record) {
  if (gateway.agents.get(record.agent) === record) gateway.agents.delete(record.agent)
  const id = record.id
  record.id = undefined
  if (id) await call(gateway, "DELETE", `/nurel/v1/leases/${encodeURIComponent(id)}`, record.agent).catch(() => {})
  quietIfUnused(gateway)
}

function quietIfUnused(gateway) {
  if (gateway.agents.size || [...gateway.listeners.values()].some((listeners) => listeners.size)) return
  clearTimeout(gateway.timer)
  quiet(gateway)
}

// Any request with a lease renews it; an idle agent's lease is renewed a third of the way through
// its life. An agent idle for two lease lives (the coordinator's own sessions: six), or one its
// Instance says has ended (a merged or cancelled task, a finished review), gives its lease back. An
// agent whose request is still open (a reply streaming, however long) is not idle: its lease is
// renewed, and its idle time starts once that request ends.
function schedule(gateway) {
  clearTimeout(gateway.timer)
  const leases = [...gateway.agents.values()].filter((record) => record.id)
  if (!leases.length) return
  gateway.timer = setTimeout(() => void tick(gateway).catch(() => {}).then(() => schedule(gateway)),
    Math.min(100000, Math.max(1000, Math.min(...leases.map((record) => record.ttl)) / 3)))
  gateway.timer.unref?.()
}

function tick(gateway) {
  // An agent left without a lease (lost, refused) is forgotten once it is as idle as one with a lease would be.
  for (const record of gateway.agents.values()) {
    if (openRequest(record.session)) record.used = Date.now()
    if (!record.id && !record.taking && Date.now() - record.used > (record.main ? 6 : 2) * record.ttl) gateway.agents.delete(record.agent)
  }
  return Promise.all([...gateway.agents.values()].filter((record) => record.id && !record.taking).map(async (record) => {
    if (openRequest(record.session)) return refresh(gateway, record)
    const idle = Date.now() - record.used
    const ended = await Promise.resolve().then(() => record.alive?.()).then((alive) => alive === false, () => false)
    if (ended || idle > (record.main ? 6 : 2) * record.ttl) return release(gateway, record)
    if (idle >= record.ttl / 3) return refresh(gateway, record)
  }))
}

// GET /nurel/v1/events, once per gateway and process: lease and role changes for this key's
// agents, and connect.changed for the doc sync. It connects again with Last-Event-ID after a
// growing pause, ends for a revoked or rescoped key (401, 403) or a gateway without events, and
// its socket never keeps the process alive.
function listen(gateway) {
  if (gateway.events) return
  const events = { last: gateway.cursor, request: undefined, end: undefined, stopped: false, pause: RECONNECT_MS[0], timer: undefined, silence: undefined }
  gateway.events = events
  const again = () => {
    if (events.stopped) return
    clearTimeout(events.timer)
    events.timer = setTimeout(open, events.pause)
    events.timer.unref?.()
    events.pause = Math.min(events.pause * 2, RECONNECT_MS[1])
  }
  const open = () => {
    const authorization = key(gateway)
    if (events.stopped) return
    // No key yet: the provider's first request brings it.
    if (!authorization) return again()
    const url = new URL("/nurel/v1/events", gateway.base)
    const request = (url.protocol === "https:" ? https : http).request(url, { headers: { authorization, accept: "text/event-stream", ...(gateway.project ? { "X-Nurel-Project": gateway.project } : {}),
      [AGENT]: `nurelcode-${process.pid}/events`, ...(events.last ? { "last-event-id": events.last } : {}) } })
    events.request = request
    const stream = { ended: false, response: undefined }
    const end = () => {
      if (stream.ended) return
      stream.ended = true
      request.destroy()
      stream.response?.destroy()
      if (events.request !== request) return
      clearTimeout(events.silence)
      if (!events.stopped) again()
    }
    events.end = end
    const heard = () => {
      clearTimeout(events.silence)
      events.silence = setTimeout(end, SILENCE_MS)
      events.silence.unref?.()
    }
    request.on("socket", (socket) => socket.unref())
    request.on("response", (response) => {
      response.on("error", end)
      if (stream.ended || events.stopped || events.request !== request) return response.destroy()
      stream.response = response
      response.on("end", end)
      response.on("close", end)
      if ([401, 403, 404, 405, 501].includes(response.statusCode)) {
        events.stopped = true
        return end()
      }
      if (response.statusCode !== 200) return response.resume()
      events.pause = RECONNECT_MS[0]
      heard()
      const lines = sseLines()
      const frame = { id: undefined, data: [] }
      response.on("data", (chunk) => {
        if (stream.ended) return
        heard()
        for (const line of lines(chunk)) read(gateway, events, frame, line)
      })
    })
    // Bun can close the request while its response is still streaming. Only
    // response completion or a request error ends this attempt.
    request.on("error", end)
    heard()
    request.end()
  }
  open()
}

// One line of the event stream: fields gather into a frame, a blank line dispatches it. Comments
// (the keepalive) and an oversized line (null) carry nothing.
function read(gateway, events, frame, line) {
  if (line === null) frame.data = []
  if (line === null || line.startsWith(":")) return
  if (line !== "") {
    const colon = line.indexOf(":")
    const field = colon < 0 ? line : line.slice(0, colon)
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "")
    if (field === "id") frame.id = value
    if (field === "data") frame.data.push(value)
    return
  }
  if (frame.id !== undefined) events.last = frame.id
  const data = frame.data.join("\n")
  frame.id = undefined
  frame.data = []
  const event = data ? attempt(() => JSON.parse(data)) : undefined
  if (event && typeof event.type === "string") dispatch(gateway, event)
}

// What an event means for this process's agents, then for whoever subscribed to its type.
// connect.changed makes the connect document stale and lets pinned models be asked for again; a
// resync (a replay the gateway could not give) reads every lease again. A moved lease holds its
// agent's new budget; an expired or deleted one is replaced by the agent's next request.
function dispatch(gateway, event) {
  if (event.type === "connect.changed") {
    gateway.stale = true
    gateway.absent.clear()
    if (event.reason === "resync") for (const record of gateway.agents.values()) if (record.id) void refresh(gateway, record).catch(() => {})
  }
  if (event.type === "role.changed") follows(gateway, event)
  const record = typeof event.lease === "string" ? [...gateway.agents.values()].find((item) => item.id === event.lease) : undefined
  if (record && event.type === "lease.moved") void refresh(gateway, record).catch(() => {})
  if (record && ["lease.expired", "lease.deleted"].includes(event.type)) lost(record)
  for (const listener of gateway.listeners.get(event.type) ?? []) Promise.resolve().then(() => listener(event)).catch(() => {})
}

// role.changed: every agent asking for that role takes its new budget. Without one (no model
// serves the role, or it reports no window) they keep their last, and the user is told once.
function follows(gateway, event) {
  const requested = `@${event.role}`
  const sessions = [...budgets.values()].filter((item) => item.gateway === gateway.id && item.requested === requested)
  // A lease-less agent is registered before its first asynchronous budget lookup
  // finishes. Give it the event now so follow() cannot replace it with older data.
  if (typeof event.to === "string" && event.to) for (const record of gateway.agents.values()) {
    if (record.model !== requested || !record.session) continue
    const request = { session: record.session, provider: record.provider, agent: record.agent, requested }
    if (!budgetFor(gateway, request)) sessions.push(request)
  }
  if (!sessions.length) return
  if (!Number.isSafeInteger(event.context?.window))
    return tell(gateway, `role-${event.role}`, `The nurel gateway reports no budget for @${event.role} now${event.to ? "" : " (no model serves it)"}; agents asking for it keep their last known budget.`)
  for (const item of sessions) budget(gateway, item, { model: event.to ?? item.value.model, context: event.context })
}

function quiet(gateway) {
  const events = gateway.events
  if (!events) return
  gateway.cursor = events.last
  events.stopped = true
  clearTimeout(events.timer)
  clearTimeout(events.silence)
  events.end?.()
  gateway.events = undefined
}

// The provider's key, from its variable, or as its last request sent it.
function key(gateway) {
  const saved = gateway.keyName && currentKey(gateway.keyName, gateway.env)
  return saved ? `Bearer ${saved}` : gateway.authorization
}

function attempt(action) {
  try {
    return action()
  } catch {
    return undefined
  }
}

// A lease call to the gateway, with the provider's key. A release is quick or given up: it must
// never hold up NurelCode stopping, and the gateway frees the lease when its time runs out anyway.
// A redirect is never followed, as src/nurel-connect.js gatewayRequest never follows one: the key
// goes to no other address, and the redirect answers as the failure it is.
function call(gateway, method, route, agent, body, extra = {}) {
  const authorization = key(gateway)
  return timedFetch(fetch, method === "DELETE" ? RELEASE_CALL_MS : LEASE_CALL_MS)(gateway.base + route, { method, redirect: "manual",
    headers: { ...(authorization ? { authorization } : {}), [AGENT]: agent, ...(gateway.project ? { "X-Nurel-Project": gateway.project } : {}), ...(body ? { "content-type": "application/json" } : {}), ...extra },
    ...(body ? { body: JSON.stringify(body) } : {}) })
}

// A model that cannot answer now: its agents ask their role for a while, and the user is told once.
function absent(gateway, model, role) {
  gateway.absent.set(model, Date.now() + ABSENT_MS)
  tell(gateway, `absent-${gateway.id}-${model}`, `${model} is not available on the nurel gateway now, so its agents are answered by @${role} until it is back. Choose another model in /agents or /models to stop this.`)
}

function tell(gateway, key, message) {
  if (said.has(key)) return
  said.add(key)
  Promise.resolve().then(() => gateway.notice?.(message)).catch(() => {})
}

function once(load) {
  const state = { value: undefined }
  return () => state.value ??= Promise.resolve().then(load)
}
