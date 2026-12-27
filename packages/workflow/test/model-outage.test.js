import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"
import { switchableGateway } from "./fixtures/switchable-gateway.js"
import { connectFetch, gatewayRefusal, releaseLeases } from "../src/nurel-leases.js"
import { readConnect } from "../src/nurel-connect.js"
import { gatewayOutage, waitingText } from "../src/gateway-outage.js"
import { agentResult, backgroundTools } from "../src/background.js"
import { OUTAGE_CONTINUE, OUTAGE, hiddenCalls, isOutageContinue, noteHiddenCalls, outageCleared, outageFailed, outageModel, outageWait, outageSince, replyOutage, takeOutageNote, waitForModel, waitingOn } from "../src/model-outage.js"
import { generationFetch, retainReasoning } from "../src/generation-runtime.js"
import { REPETITION_ERROR } from "../src/repetition.js"
import { THINKING_ERROR } from "../src/thinking-watch.js"
import { removeLast } from "./fixtures/remove-last.js"

const KEY_ENV = "NUREL_OUTAGE_TEST_KEY"
const chat = (model = "@coder") => JSON.stringify({ model, messages: [{ role: "user", content: "Say ok." }], stream: true })
// The words that make runtime 1.19.4 send a request again by itself (its retry patterns, as its
// binary has them), or that ask a person to send it again: neither may be in a failure NurelCode hands on.
const RUNTIME_RETRIES = [/429|500|502|503|504|524/i, /rate increased too quickly|rate limit|rate-limit|rate_limit|too many requests/i,
  /overloaded|service unavailable|service_unavailable|service-unavailable|internal error|internal_error|internal server error|server error|server_error|server-error|provider returned error|provider_returned_error|provider-returned-error/i,
  /terminated|fetch failed|failed to fetch|network[-_\s]error|upstream connect|connection error|connection refused|connection lost|socket connection was closed|socket hang up|reset before headers|getaddrinfo|enotfound|eai_again|econnrefused|econnreset|etimedout/i,
  /^timeout$|\b(?:request|response|connection|network|stream|read) (?:timeout|timed out|time out)\b/i, /try your request again|retry your request|resource exhausted|resource_exhausted/i,
  /\btry again (?:later|in\b)|\b(?:currently|temporarily) at capacity\b/i, /too_many_requests|exhausted|unavailable/i]
const RESEND = /send (?:your|the) message|again to (?:retry|continue)|may already have acted|check the outcome/i

async function gatewayRegistry(t, gateway) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-outage-"))
  removeLast(t, directory)
  const registry = path.join(directory, "workflow.json")
  const provider = { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: KEY_ENV, models: {
    coder: { id: "@coder", context: 262144, tools: true, gateway: { role: "coder", serves: "qwen36" } } } }
  await writeFile(registry, JSON.stringify({ providers: { gw: provider } }))
  return { registry, provider, env: { [KEY_ENV]: gateway.key } }
}

test("every failure NurelCode hands on from a nurel gateway is known as an outage, says what ran, and asks nobody to send anything again", async (t) => {
  const gateway = await nurelGateway()
  t.after(async () => { await releaseLeases(); await gateway.close() })
  const files = await gatewayRegistry(t, gateway)
  const send = connectFetch(fetch, { registry: files.registry, provider: "gw", label: "coder-3", role: "coder" })
  t.after(() => send.release())
  const request = async () => {
    const response = await send(`${gateway.url}/v1/chat/completions`, { method: "POST", body: chat(),
      headers: { authorization: `Bearer ${gateway.key}`, "x-nurel-agent": "nurel-writer", "x-session-affinity": "ses_outage" } })
    return response.ok ? response.text().then(() => "", (error) => error.message) : (await response.json()).error.message
  }
  const failures = {}
  // An answer that breaks off once it streamed.
  gateway.reply((_entry, response) => {
    response.writeHead(200, { "content-type": "text/event-stream", "x-nurel-dispatched": "true" })
    response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "(the props' (the hangar's" } }] })}\n\n`)
    setTimeout(() => response.socket.destroy(), 20)
  })
  failures.broken = await request()
  // The engine that had the request failed (the live upstream_error).
  gateway.reply((_entry, response) => response.writeHead(502, { "content-type": "application/json", "x-nurel-dispatched": "true" })
    .end(JSON.stringify({ error: { message: "upstream failed", type: "server_error", code: "upstream_error" } })))
  failures.engine = await request()
  // A refusal no engine saw, past its retries.
  for (let index = 0; index < 3; index++) gateway.reply((_entry, _response, refuse) => refuse(503, "loading", { headers: { "retry-after": "0" } }))
  failures.refused = await request()
  // A failure the gateway cannot place, and a connection that ended before any answer.
  gateway.reply((_entry, response) => response.writeHead(503, { "content-type": "application/json", "retry-after": "0" })
    .end(JSON.stringify({ error: { message: "busy", type: "server_error", code: "queue_timeout" } })))
  failures.unplaced = await request()
  gateway.reply((_entry, response) => response.destroy())
  failures.unanswered = await request()

  assert.deepEqual(Object.fromEntries(Object.entries(failures).map(([kind, text]) => [kind, gatewayOutage(text)])), {
    broken: { kind: "broken" }, engine: { kind: "engine", code: "upstream_error" }, refused: { kind: "refused", code: "loading" },
    unplaced: { kind: "unplaced", code: "queue_timeout" }, unanswered: { kind: "unanswered" } })
  for (const [kind, text] of Object.entries(failures)) {
    assert.doesNotMatch(text, RESEND, kind)
    for (const pattern of RUNTIME_RETRIES) assert.doesNotMatch(text, pattern, kind)
  }
  assert.match(failures.broken, /that reply is lost, and a tool call it had not finished was not run\.$/)
  assert.match(failures.engine, /\(upstream_error\); no reply came back, so no tool of it ran\.$/)
  // A reply the runtime stored with such an error is an outage; a stop of NurelCode's own guards, or
  // the user's abort, never is.
  const reply = (name, message) => ({ role: "assistant", error: { name, data: { message } }, time: { created: 1, completed: 2 } })
  assert.deepEqual(replyOutage(reply("UnknownError", failures.broken)), { kind: "broken" })
  assert.deepEqual(replyOutage(reply("APIError", failures.engine)), { kind: "engine", code: "upstream_error" })
  for (const stop of [REPETITION_ERROR, `${THINKING_ERROR} It reached about 20,000 tokens.`]) assert.equal(replyOutage(reply("UnknownError", stop)), undefined)
  assert.equal(replyOutage(reply("MessageAbortedError", failures.broken)), undefined)
  assert.equal(replyOutage({ role: "assistant", finish: "stop", time: { completed: 2 } }), undefined)
})

test("a gateway that cannot be reached fails the request at once as an outage no runtime sends again, kept as a refusal no engine saw; a TLS failure stays the runtime's", async (t) => {
  const gateway = await nurelGateway()
  const relay = await switchableGateway(gateway.url)
  t.after(async () => { await releaseLeases(); await relay.close(); await gateway.close() })
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-outage-"))
  removeLast(t, directory)
  const registry = path.join(directory, "workflow.json")
  await writeFile(registry, JSON.stringify({ providers: { gw: { kind: "nurel", baseURL: `${relay.url}/v1`, apiKeyEnv: KEY_ENV,
    models: { coder: { id: "@coder", context: 262144, tools: true } } } } }))
  const request = (transport) => {
    const send = connectFetch(transport, { registry, provider: "gw", label: "coder-3", role: "coder", env: { [KEY_ENV]: gateway.key } })
    t.after(() => send.release())
    return send(`${relay.url}/v1/chat/completions`, { method: "POST", body: chat(), headers: { authorization: `Bearer ${gateway.key}`, "x-nurel-agent": "nurel-writer" } })
  }
  // A real refused connection: nothing listens on the gateway's port.
  await relay.down()
  const refused = await request(fetch)
  const text = (await refused.clone().json()).error.message
  assert.equal(refused.status, 400)
  assert.deepEqual(gatewayOutage(text), { kind: "unreachable" })
  assert.equal(text, "NurelCode: the nurel gateway could not be reached; no model received this request, so no tool of it ran.")
  assert.doesNotMatch(text, RESEND)
  for (const pattern of RUNTIME_RETRIES) assert.doesNotMatch(text, pattern)
  assert.equal(gatewayRefusal(refused), true, "the team transport's lane keeps it as a refusal no engine saw")
  assert.equal(gateway.chats().length, 0)
  // No route to the gateway's host or its network, and no name for it: the runtime's codes and Node's.
  for (const code of ["ENETUNREACH", "EHOSTUNREACH", "ENOTFOUND", "EAI_AGAIN", "FailedToOpenSocket"]) {
    const failed = await request(async () => { throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code }) }) })
    assert.deepEqual(gatewayOutage((await failed.json()).error.message), { kind: "unreachable" }, code)
  }
  // A certificate the gateway's host presents wrongly is no outage waiting mends: thrown on, as before.
  await assert.rejects(request(async () => { throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("certificate has expired"), { code: "CERT_HAS_EXPIRED" }) }) }), /fetch failed/)
  // Back, the gateway answers the same request.
  await relay.up()
  assert.match(await (await request(fetch)).text(), /"content":"ok"/)
  // The runtime stores such a failure on the reply, which is then an outage the turn goes on from.
  assert.deepEqual(replyOutage({ role: "assistant", error: { name: "APIError", data: { message: text, statusCode: 400 } }, time: { created: 1, completed: 2 } }), { kind: "unreachable" })
})

test("a try whose time came waits on while its gateway cannot be reached, without failing, and goes once the gateway answers; a reachable one goes at its time", { timeout: 20000 }, async (t) => {
  const gateway = await nurelGateway()
  const relay = await switchableGateway(gateway.url)
  t.after(async () => { await releaseLeases(); await relay.close(); await gateway.close() })
  const provider = { kind: "nurel", baseURL: `${relay.url}/v1`, apiKeyEnv: KEY_ENV, models: { coder: { id: "@coder", context: 262144, tools: true } } }
  const env = { [KEY_ENV]: gateway.key }
  const model = outageModel("gw/coder", provider)
  await readConnect(provider, env)
  await relay.down()
  // Its time comes 300 ms in, with the gateway gone; it is back 1.5 s in.
  outageFailed("ses_unreachable", model, { kind: "broken", code: "output_stall" }, {}, env, Date.now() - OUTAGE.firstMs + 300)
  const started = Date.now()
  const back = { at: 0 }
  setTimeout(() => void relay.up().then(() => { back.at = Date.now() }), 1500)
  const ended = await waitForModel("ses_unreachable", { env, signal: t.signal })
  assert.equal(ended, "due")
  assert.ok(back.at > 0 && Date.now() >= back.at, "the try went only once the gateway was back")
  assert.ok(Date.now() - started >= OUTAGE.firstMs, `the gateway was read again ${OUTAGE.firstMs} ms after it was found gone: ${Date.now() - started} ms`)
  assert.ok(Date.now() - started < OUTAGE.firstMs + 3000, `and the try went then: ${Date.now() - started} ms`)
  assert.equal(outageWait("ses_unreachable").tries, 1, "a held try is no failed try")
  outageCleared("ses_unreachable")
  // A gateway that answers (a stall while the server is fine) lets the try go at its time.
  outageFailed("ses_reachable", model, { kind: "broken", code: "output_stall" }, {}, env, Date.now() - OUTAGE.firstMs + 300)
  const due = Date.now()
  assert.equal(await waitForModel("ses_reachable", { env, signal: t.signal }), "due")
  // Its time is 300 ms away; held for another read of the gateway, it would go OUTAGE.firstMs later.
  assert.ok(Date.now() - due < 300 + OUTAGE.firstMs / 2, `went at its time: ${Date.now() - due} ms`)
  outageCleared("ses_reachable")
})

test("a hold that begins once its try is already due still waits while its gateway cannot be reached, and goes once it answers; with the gateway there it goes at once", { timeout: 20000 }, async (t) => {
  const gateway = await nurelGateway()
  const relay = await switchableGateway(gateway.url)
  t.after(async () => { await releaseLeases(); await relay.close(); await gateway.close() })
  const provider = { kind: "nurel", baseURL: `${relay.url}/v1`, apiKeyEnv: KEY_ENV, models: { coder: { id: "@coder", context: 262144, tools: true } } }
  const env = { [KEY_ENV]: gateway.key }
  const model = outageModel("gw/coder", provider)
  // A failed assertion leaves no wait behind for the tests after it.
  t.after(() => { for (const session of ["ses_overdue", "ses_overdue_up", "ses_overdue_abort"]) outageCleared(session) })
  await readConnect(provider, env)
  await relay.down()
  // Its time came 100 ms before the hold began; the gateway is back 1.5 s in.
  outageFailed("ses_overdue", model, { kind: "unreachable" }, {}, env, Date.now() - OUTAGE.firstMs - 100)
  const started = Date.now()
  const back = { at: 0 }
  setTimeout(() => void relay.up().then(() => { back.at = Date.now() }), 1500)
  assert.equal(await waitForModel("ses_overdue", { env, signal: t.signal }), "due")
  assert.ok(back.at > 0 && Date.now() >= back.at, `the try went only once the gateway was back: ${Date.now() - started} ms in`)
  assert.ok(Date.now() - started < OUTAGE.firstMs + 3000, `and within a read of its return: ${Date.now() - started} ms`)
  assert.equal(outageWait("ses_overdue").tries, 1, "a held try is no failed try")
  outageCleared("ses_overdue")
  // Overdue with the gateway there: at once.
  outageFailed("ses_overdue_up", model, { kind: "unreachable" }, {}, env, Date.now() - OUTAGE.firstMs - 100)
  const due = Date.now()
  assert.equal(await waitForModel("ses_overdue_up", { env, signal: t.signal }), "due")
  assert.ok(Date.now() - due < OUTAGE.firstMs / 2, `went at once, not after another read of the gateway: ${Date.now() - due} ms`)
  outageCleared("ses_overdue_up")
  // Gone again: an overdue hold waits until its abort.
  await relay.down()
  outageFailed("ses_overdue_abort", model, { kind: "unreachable" }, {}, env, Date.now() - OUTAGE.firstMs - 100)
  // The gateway's going leaves the connection the last read used in the pool, and its next use is reset:
  // that is no answer either, so the hold reads again on a fresh one, which finds no connection.
  await assert.rejects(waitForModel("ses_overdue_abort", { env, signal: AbortSignal.timeout(600) }), { name: "TimeoutError" })
  outageCleared("ses_overdue_abort")
})

test("a failed try waits longer each time it fails in a row, up to a minute, for as long as the model stays down", () => {
  const model = outageModel("gw/coder", { kind: "nurel", baseURL: "http://gateway.invalid/v1", apiKeyEnv: KEY_ENV, models: { coder: { id: "@coder", gateway: { serves: "flashnext" } } } })
  assert.deepEqual(model, { reference: "gw/coder", provider: { baseURL: "http://gateway.invalid/v1", apiKeyEnv: KEY_ENV }, upstream: "@coder", name: "flashnext" })
  const start = 1_000_000
  const waits = Array.from({ length: 9 }, (_, index) => outageFailed("ses_backoff", model, { kind: "engine", code: "upstream_error" }, { agent: "coder-3" }, {}, start + index))
  assert.deepEqual(waits.map((wait, index) => wait.next - (start + index)), [5000, 10000, 20000, 40000, 60000, 60000, 60000, 60000, 60000])
  assert.equal(OUTAGE.maxMs, 60000)
  assert.deepEqual([waits.at(-1).tries, waits.at(-1).since, waits.at(-1).agent], [9, start, "coder-3"])
  outageFailed("ses_backoff_2", model, { kind: "broken" }, { agent: "coder-5" }, {}, start + 50)
  assert.deepEqual(waitingOn("gw/coder").map((wait) => wait.agent), ["coder-3", "coder-5"])
  assert.equal(outageSince("gw/coder"), start)
  outageCleared("ses_backoff")
  assert.equal(outageWait("ses_backoff"), undefined)
  assert.equal(outageSince("gw/coder"), start, "the outage lasts while another session waits on the model")
  outageCleared("ses_backoff_2")
  assert.equal(outageSince("gw/coder"), undefined)
  // Cleared, the next failure starts over at the first wait.
  assert.equal(outageFailed("ses_backoff", model, { kind: "broken" }, {}, {}, start).next - start, OUTAGE.firstMs)
  outageCleared("ses_backoff")
  const at = new Date(2026, 9, 23, 12, 29).getTime()
  assert.equal(waitingText("route", at, { kind: "unanswered" }), "waiting for route (no gateway reply since 12:29)")
  assert.equal(waitingText("flashnext", at), "waiting for flashnext (failing since 12:29)")
  assert.equal(waitingText("flashnext", at, { kind: "unreachable" }), "waiting for flashnext (unreachable since 12:29)")
  // A role's request that failed on another engine than the one answering the role names that engine.
  assert.equal(waitingText("@main · deepseek", at, { kind: "refused", code: "unreachable", engine: "glm" }), "waiting for @main · deepseek: glm unreachable since 12:29")
  assert.equal(waitingText("@main · deepseek", at, { kind: "refused", code: "unreachable", engine: "deepseek" }), "waiting for @main · deepseek (unreachable since 12:29)")
})

test("a wait ends when its time comes, and sooner once the connect document shows the role serving again", async (t) => {
  const gateway = await nurelGateway()
  t.after(async () => { await releaseLeases(); await gateway.close() })
  const files = await gatewayRegistry(t, gateway)
  const model = outageModel("gw/coder", files.provider)
  // Every model of @coder's chain went offline: the document this process holds says so.
  for (const item of gateway.state.models) item.state = "offline"
  gateway.state.rev = 8
  await readConnect(files.provider, files.env)
  outageFailed("ses_early", model, { kind: "engine", code: "upstream_error" }, {}, files.env)
  const started = Date.now()
  const waiting = waitForModel("ses_early", { env: files.env, signal: t.signal })
  setTimeout(() => {
    gateway.state.models.find((item) => item.alias === "qwen36").state = "ready"
    gateway.state.rev = 9
    gateway.emit("connect.changed", { reason: "state" })
  }, 300)
  assert.equal(await waiting, "serving")
  assert.ok(Date.now() - started < OUTAGE.firstMs - 1000, `ended ${Date.now() - started} ms in, before the ${OUTAGE.firstMs} ms its wait gave`)
  const later = Date.now()
  assert.equal(await waitForModel("ses_early", { env: files.env, signal: t.signal }), "due", "a wait that ended early lets every later hold through, the gateway still answering")
  assert.ok(Date.now() - later < OUTAGE.firstMs / 2, `at once, not after the ${OUTAGE.firstMs} ms its wait gave: ${Date.now() - later} ms`)
  outageCleared("ses_early")

  // A document that still shows the model serving at the failure (the gateway has not noticed yet)
  // and does not change is no sign it is back: the wait runs its time.
  outageFailed("ses_due", model, { kind: "broken" }, {}, files.env, Date.now() - OUTAGE.firstMs + 400)
  const due = Date.now()
  assert.equal(await waitForModel("ses_due", { env: files.env, signal: t.signal }), "due")
  assert.ok(Date.now() - due >= 300)
  outageCleared("ses_due")

  // A request for another model, or none pending, does not wait; a stop or an abort ends a wait.
  outageFailed("ses_stop", model, { kind: "broken" }, {}, files.env)
  assert.equal(await waitForModel("ses_stop", { env: files.env, model: "gw/other" }), undefined)
  assert.equal(await waitForModel("ses_none", { env: files.env }), undefined)
  assert.equal(await waitForModel("ses_stop", { env: files.env, signal: t.signal, stop: async () => true }), "stopped")
  const controller = new AbortController()
  setTimeout(() => controller.abort(new Error("Esc")), 50)
  await assert.rejects(waitForModel("ses_stop", { env: files.env, signal: controller.signal }), /Esc/)
  outageCleared("ses_stop")
})

test("a request the gateway refused alike three times in a row waits for its models to change, not each minute, and busy or ready is no change", async (t) => {
  const gateway = await nurelGateway()
  t.after(async () => { await releaseLeases(); await gateway.close() })
  const files = await gatewayRegistry(t, gateway)
  const model = outageModel("gw/coder", files.provider)
  // As the gateway tags its document: by what it says, so a model's state changes it with the rev kept.
  const { createHash } = await import("node:crypto")
  gateway.state.etag = () => `"${createHash("sha256").update(JSON.stringify([gateway.state.rev, gateway.state.models])).digest("hex").slice(0, 16)}"`
  gateway.state.rev = 20
  await readConnect(files.provider, files.env)
  const refused = { kind: "refused", code: "unreachable" }
  const now = Date.now()
  assert.ok(outageFailed("ses_quiet", model, refused, {}, files.env, now).next - now <= OUTAGE.maxMs)
  assert.ok(outageFailed("ses_quiet", model, refused, {}, files.env, now).next - now <= OUTAGE.maxMs)
  assert.equal(outageFailed("ses_quiet", model, refused, {}, files.env, now).next - now, OUTAGE.quietMs, "the third refusal in a row waits for a change")
  const waiting = waitForModel("ses_quiet", { env: files.env, signal: t.signal })
  const woke = { at: undefined }
  void waiting.then(() => { woke.at = Date.now() })
  // An engine going busy, as engines do many times a minute, is no change.
  gateway.state.models[0].state = gateway.state.models[0].state === "busy" ? "ready" : "busy"
  gateway.emit("connect.changed", { reason: "state" })
  await new Promise((resolve) => setTimeout(resolve, 1500))
  assert.equal(woke.at, undefined, "busy or ready leaves the wait alone")
  // One coming or going ends it.
  const started = Date.now()
  gateway.state.models.at(-1).state = gateway.state.models.at(-1).state === "offline" ? "ready" : "offline"
  gateway.emit("connect.changed", { reason: "state" })
  assert.equal(await waiting, "serving")
  assert.ok(Date.now() - started < 3000, `ended ${Date.now() - started} ms after the change`)
  outageCleared("ses_quiet")
})

// A reply that broke off ran the calls it streamed whole (running or done in the runtime's records);
// one still arriving never ran, however its record reads. The runtime replays neither reply.
const assistant = (id, extra = {}) => ({ info: { id, role: "assistant", sessionID: "ses_calls", time: { created: 1, completed: 2 }, ...extra.info }, parts: extra.parts ?? [] })
const tool = (name, state) => ({ type: "tool", tool: name, callID: `call_${name}`, state })

test("outage continuation recognises its persisted gateway wording after becoming provider-neutral", () => {
  assert.equal(isOutageContinue(OUTAGE_CONTINUE), true)
  assert.equal(isOutageContinue("[NurelCode] Your last reply was lost: the model behind the nurel gateway failed while answering. NurelCode waited until it served again; go on from the conversation as it stands."), true)
  assert.equal(isOutageContinue("please continue"), false)
  assert.doesNotMatch(OUTAGE_CONTINUE, /gateway|until it served again/)
})

test("the calls a lost reply ran are named to the model in the continued turn's next request, and that reply's reasoning never goes back", async () => {
  const broken = { name: "UnknownError", data: { message: "NurelCode: the answer from the nurel gateway broke off while the model was answering; that reply is lost, and a tool call it had not finished was not run." } }
  const engine = { name: "APIError", data: { message: "NurelCode: the request reached a model behind the nurel gateway and failed there (upstream_error); no reply came back, so no tool of it ran.", statusCode: 400 } }
  const messages = [
    { info: { id: "msg_user", role: "user", sessionID: "ses_calls" }, parts: [{ type: "text", text: "Build the hangar scene" }] },
    assistant("msg_step", { info: { finish: "tool-calls" }, parts: [tool("read", { status: "completed", input: { filePath: "scene.js" }, output: "…", time: { start: 1, end: 2 } })] }),
    assistant("msg_lost", { info: { error: broken }, parts: [{ type: "reasoning", text: "(the props' (the hangar's (the massing (" },
      tool("edit", { status: "completed", input: { filePath: "src/hangar.js" }, output: "Edit applied", time: { start: 1, end: 2 } }),
      tool("bash", { status: "error", input: { command: "npm test" }, error: "Tool execution aborted", metadata: { interrupted: true }, time: { start: 1, end: 2 } }),
      tool("write", { status: "error", input: {}, raw: "{\"filePath\":\"src/pro", error: "Tool execution aborted", metadata: { interrupted: true }, time: { start: 2, end: 2 } })] }),
    { info: { id: "msg_continue", role: "user", sessionID: "ses_calls" }, parts: [{ type: "text", text: "[NurelCode] continue", synthetic: true }] },
    assistant("msg_failed", { info: { error: engine } }),
  ]
  const calls = hiddenCalls(messages)
  assert.deepEqual(calls, ["edit src/hangar.js", "bash npm test"])
  noteHiddenCalls("ses_calls", calls)
  // The next request of the session carries the line once, after the tool results its step ends with.
  const sent = []
  const fetcher = generationFetch(async (_url, init) => {
    sent.push(JSON.parse(init.body))
    return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  }, { "p/m": { repetitionGuard: false } })
  const request = (body) => fetcher("http://fixture.invalid/v1/chat/completions", { method: "POST", body: JSON.stringify(body),
    headers: { "x-nurel-generation": "p/m", "x-nurel-agent": "nurel-writer", "x-session-affinity": "ses_calls" } }).then((response) => response.text())
  const body = { model: "m", stream: true, messages: [{ role: "user", content: "Build the hangar scene" }, { role: "assistant", content: "", tool_calls: [{ id: "call_read", type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "call_read", content: "…" }] }
  await request(body)
  await request(body)
  assert.deepEqual(sent[0].messages.at(-1), { role: "user", content: sent[0].messages.at(-1).content })
  assert.match(sent[0].messages.at(-1).content, /^\[NurelCode\] The model failed while answering, so your last reply was lost, but before it broke off these tool calls had already run: edit src\/hangar\.js; bash npm test\. Check what they did before running any of them again\.$/)
  assert.deepEqual(sent[1].messages, body.messages, "the line goes once")
  assert.equal(takeOutageNote("ses_calls"), undefined)
  // Should the runtime ever replay the lost reply, its reasoning and text stay out, as a watchdog stop's do.
  const kept = retainReasoning(messages, {})
  assert.deepEqual(kept[2].parts.map((part) => part.type), ["tool", "tool", "tool"])
})

test("a call a lost reply only began to stream is never named as run, in session.messages' shape without its raw input; calls that really ran still are", () => {
  const stalled = { name: "UnknownError", data: { message: "NurelCode: the answer from the nurel gateway broke off (output_stall): its model stopped sending output partway through the answer, so that reply is lost, and a tool call it had not finished was not run." } }
  // The write exactly as session.messages returned it.
  const unfinished = { id: "prt_sample", sessionID: "ses_000000000002SampleSession2", messageID: "msg_sample", type: "tool", callID: "call_unfinished", tool: "write",
    state: { status: "error", input: {}, error: "Tool execution aborted", metadata: { interrupted: true }, time: { start: 1700000003000, end: 1700000003000 } } }
  const lost = (parts) => [
    { info: { id: "msg_user", role: "user", sessionID: "ses_calls" }, parts: [{ type: "text", text: "Read README.md, then start the test write." }] },
    assistant("msg_lost", { info: { error: stalled }, parts: [{ type: "step-start" }, { type: "reasoning", text: "The test read ran. I will begin the next call." }, ...parts] }),
  ]
  assert.deepEqual(hiddenCalls(lost([unfinished])), [], "a write that never ran is not named, so no note claims it")
  // As the SQLite record keeps it, with its raw input: the same.
  assert.deepEqual(hiddenCalls(lost([{ ...unfinished, state: { ...unfinished.state, raw: "" } }])), [])
  // Calls that really ran beside it: one completed, one that failed by itself within its first millisecond,
  // and one interrupted while it ran, which reported output in that millisecond.
  const read = tool("read", { status: "completed", input: { filePath: "README.md" }, output: "Native reply fixture: this read really ran.", title: "README.md", metadata: {}, time: { start: 1700000000000, end: 1700000001000 } })
  const failed = tool("workflow_plan_revise", { status: "error", input: { reason: "x" }, error: "The M21 task title must be 1-200 characters", time: { start: 1700000002000, end: 1700000002000 } })
  const cut = tool("bash", { status: "error", input: { command: "npm test" }, error: "Tool execution aborted", metadata: { output: "> test\n", interrupted: true }, time: { start: 1700000003000, end: 1700000003000 } })
  assert.deepEqual(hiddenCalls(lost([read, failed, cut, unfinished])), ["read README.md", "workflow_plan_revise", "bash npm test"])
})

test("a background agent whose reply a model outage ended is asked to go on, and its findings are collected as ever", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-outage-background-"))
  removeLast(t, workspace)
  const prompts = []
  const engine = { name: "APIError", data: { message: "NurelCode: the request reached a model behind the nurel gateway and failed there (upstream_error); no reply came back, so no tool of it ran.", statusCode: 400 } }
  const client = { session: {
    create: async () => ({ data: { id: "ses_child_outage" } }), abort: async () => ({}),
    prompt: async (request) => {
      prompts.push(request.body.parts[0].text)
      const info = { id: `msg_reply_${prompts.length}`, role: "assistant", sessionID: "ses_child_outage", time: { created: 1, completed: 2 } }
      return prompts.length === 1 ? { data: { info: { ...info, error: engine }, parts: [] } }
        : { data: { info: { ...info, finish: "stop" }, parts: [{ type: "text", text: "Verdict: sound. src/hangar.js:12 checks the bounds." }] } }
    },
  } }
  const tools = backgroundTools({ client, directory: workspace }, { workspace, agents: { "code-review": { model: "gw/reviewer", destination: "http://gateway.invalid/v1", timeoutMs: 60000 } } }).tools
  const context = { sessionID: "ses_parent", agent: "nurel", directory: workspace, abort: new AbortController().signal, metadata() {} }
  const started = JSON.parse(await tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review the hangar." }, context))
  const collected = agentResult(await tools.workflow_agent_result.execute({ task_id: started.task_id }, context))
  assert.deepEqual(prompts, ["Review the hangar.", OUTAGE_CONTINUE], "asked once to go on; its request waits for the model in the transport")
  assert.deepEqual([collected.status, collected.findings], ["done", "Verdict: sound. src/hangar.js:12 checks the bounds."])
  assert.equal(outageWait("ses_child_outage"), undefined, "the wait ends with the reply that got past it")
})
