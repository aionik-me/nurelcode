import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { createServer } from "node:http"
import { once } from "node:events"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"
import { agentBudget, connectFetch, gatewayRefusal, onConnectChanged, onRoleChanged, releaseLeases } from "../src/nurel-leases.js"
import modelSyncPlugin from "../src/model-sync-plugin.js"
import generationPlugin from "../src/generation-plugin.js"
import privacyPlugin from "../src/privacy-plugin.js"
import { beforeConnection, transcript, useRuntime } from "../src/engine/index.js"
import { saveRegistry, validateRegistry } from "../src/registry.js"
import { KEY, gatewayRegistry } from "./fixtures/nurel-gateway.js"
import { removeLast } from "./fixtures/remove-last.js"

const chat =(model, extra = {}) => JSON.stringify({ model, messages: [{ role: "user", content: "Say ok." }], stream: true, ...extra })

// A registry with a nurel gateway (gw) and an ordinary OpenAI-compatible server (lan).
async function workspace(t, gateway, lan) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-leases-"))
  removeLast(t, directory)
  const registry = path.join(directory, "workflow.json")
  await writeFile(registry, JSON.stringify({ providers: {
    gw: { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: "NUREL_TEST_KEY", models: {
      main: { id: "@main", context: 524288, tools: true }, coder: { id: "@coder", context: 262144, tools: true }, pinned: { id: "swift-small", context: 131072, tools: true }, wide: { id: "pr-524k", context: 524288, tools: true } } },
    ...(lan ? { lan: { kind: "openai-compatible", baseURL: `${lan.url}/v1`, models: { glm: { id: "glm", context: 32768, tools: true } } } } : {}),
  } }))
  return { directory, registry }
}

// The plugins that wrap a provider's fetch in a NurelCode launch, innermost first, as the runtime
// builds them; send() adds the headers the runtime itself sets (the key and the session).
async function launch(t, gateway, lan, reviewID) {
  const files = await workspace(t, gateway, lan)
  const config = { provider: { gw: { options: {}, models: { main: { id: "@main" }, coder: { id: "@coder" } } },
    ...(lan ? { lan: { options: {}, models: { glm: { id: "glm" } } } } : {}) } }
  const sync = await modelSyncPlugin({ directory: path.join(files.directory, "instance"), client: {} }, { registry: files.registry, workspace: files.directory })
  await sync.config(config)
  const generation = await generationPlugin({}, { models: { "gw/main": { context: 524288 }, "gw/coder": { context: 262144 }, ...(lan ? { "lan/glm": { context: 32768 } } : {}) },
    providers: Object.keys(config.provider), workspace: files.directory,
    ...(reviewID ? { reviewID, label: "code-review", roles: { "code-review": "reviewer" } } : {}) })
  await generation.config(config)
  await (await privacyPlugin()).config(config)
  const send = async (providerID, alias, { session, agent = "nurel", body, key = gateway.key, asRequest = false } = {}) => {
    const output = { headers: {} }
    await generation["chat.headers"]({ sessionID: session, agent, model: { providerID, id: alias }, message: { id: `msg_${agent}` } }, output)
    const base = providerID === "gw" ? gateway.url : lan.url
    const url = `${base}/v1/chat/completions`
    const init = { method: "POST",
      headers: { ...output.headers, authorization: `Bearer ${key}`, "content-type": "application/json", ...(session ? { "x-session-affinity": session } : {}) },
      body: body ?? chat(config.provider[providerID].models[alias].id) }
    const response = await config.provider[providerID].options.fetch(asRequest ? new Request(url, init) : url, asRequest ? undefined : init)
    return { response, text: await response.text() }
  }
  return { ...files, config, send }
}

// An OpenAI-compatible server that records the headers it was sent.
async function plainServer(t) {
  const seen = []
  const server = createServer(async (request, response) => {
    for await (const _ of request);
    seen.push(request.headers)
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => { server.closeAllConnections(); server.close() })
  return { url: `http://127.0.0.1:${server.address().port}`, seen }
}

test("Request inference keeps identity, leases and output caps through the production plugin chain", async (t) => {
  const gateway = await nurelGateway()
  t.after(async () => { await releaseLeases(); await gateway.close() })
  const harness = await launch(t, gateway)
  for (const asRequest of [false, true]) {
    const reply = await harness.send("gw", "coder", { session: asRequest ? "ses_request" : "ses_url", asRequest,
      body: chat("@coder", { stream: false, max_tokens: 100000 }) })
    assert.equal(reply.response.status, 200, reply.text)
    assert.equal(JSON.parse(reply.text).choices[0].message.content, "ok")
  }
  assert.equal(gateway.leaseRequests().length, 2, "both request forms acquire a session lease")
  assert.deepEqual(gateway.chats().map((entry) => entry.headers["x-nurel-agent"]), ["ses_url/nurel", "ses_request/nurel"])
  assert.ok(gateway.chats().every((entry) => entry.headers["x-nurel-lease"]), "both requests use their lease")
  assert.deepEqual(gateway.chats().map((entry) => entry.body.max_tokens), [32768, 32768])
  assert.deepEqual(gateway.chats()[1].body, gateway.chats()[0].body, "the wire body is identical for equivalent calls")
})

test("every request to a nurel gateway names its agent through the plugin chain; other servers never see the header", async (t) => {
  useRuntime("1.19.4")
  t.after(() => useRuntime(undefined))
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const lan = await plainServer(t)
  const harness = await launch(t, gateway, lan)
  assert.equal((await harness.send("gw", "main", { session: "ses_main" })).response.status, 200)
  // A summary continues its session's prompt, so it is the session's own agent; the title helper is not.
  await harness.send("gw", "main", { session: "ses_main", agent: transcript.summaryAgent })
  await harness.send("gw", "main", { session: "ses_main", agent: "title" })
  await harness.send("gw", "main", { session: "ses_review", agent: "code-review" })
  assert.deepEqual(gateway.chats().map((entry) => entry.headers["x-nurel-agent"]), ["ses_main/nurel", "ses_main/nurel", "ses_main/title", "ses_review/code-review"])
  assert.equal((await harness.send("lan", "glm", { session: "ses_main" })).response.status, 200)
  assert.equal(lan.seen.length, 1)
  assert.equal(lan.seen[0]["x-nurel-agent"], undefined, "the forwarded agent name never reaches a server that is not a nurel gateway")
  assert.equal(lan.seen[0]["x-nurel-generation"], undefined)
  // Each names the build too, so the router's log tells two builds' runs apart; other servers never see it.
  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
  assert.ok(gateway.chats().every((entry) => entry.headers["x-nurel-client"]?.startsWith(`nurelcode/${version} (`)), gateway.chats()[0].headers["x-nurel-client"])
  assert.equal(lan.seen[0]["x-nurel-client"], undefined)
  // Each model request asks for the engine's token progress while output is held (contract P1); a
  // gateway request that is no model request, and any other server, never does.
  await harness.config.provider.gw.options.fetch(`${gateway.url}/v1/models`, { headers: { authorization: `Bearer ${gateway.key}` } }).then((response) => response.text())
  assert.deepEqual(gateway.chats().map((entry) => entry.headers["x-nurel-tokens"]), ["v=1", "v=1", "v=1", "v=1"])
  const others = gateway.state.requests.filter((entry) => !entry.path.endsWith("/completions"))
  assert.ok(others.some((entry) => entry.path === "/v1/models") && others.every((entry) => entry.headers["x-nurel-tokens"] === undefined), JSON.stringify(others.map((entry) => entry.path)))
  assert.equal(lan.seen[0]["x-nurel-tokens"], undefined)
})

// The inference team's default (section 9 of their integration document): every gateway request asks
// for the version-2 thinking report without a mode, so an operator's extend trial reaches it untouched,
// and no native thinking field makes the gateway stand aside.
test("every gateway request carries X-Nurel-Thinking: v=2 and no native thinking field; other servers see neither change", async (t) => {
  const gateway = await nurelGateway()
  t.after(async () => { await releaseLeases(); await gateway.close() })
  const lan = await plainServer(t)
  const harness = await launch(t, gateway, lan)
  const native = { thinking_budget_tokens: 4096, thinking_token_budget: 4096, reasoning_budget_tokens: 4096, reasoning_control: "budget",
    custom_params: { thinking_budget: 4096, keep: true }, chat_template_kwargs: { thinking_budget: 4096, preserve_thinking: true }, reasoning_effort: "high" }
  await harness.send("gw", "coder", { session: "ses_native", body: chat("@coder", native) })
  await harness.send("gw", "coder", { session: "ses_plain" })
  const [capped, plain] = gateway.chats()
  assert.deepEqual(gateway.chats().map((entry) => entry.headers["x-nurel-thinking"]), ["v=2", "v=2"])
  assert.deepEqual(Object.keys(capped.body).filter((key) => /budget|control/.test(key)), [], JSON.stringify(capped.body))
  assert.deepEqual([capped.body.custom_params, capped.body.chat_template_kwargs, capped.body.reasoning_effort], [{ keep: true }, { preserve_thinking: true }, "high"],
    "effort and the template switch that keeps earlier reasoning stay")
  assert.equal(plain.body.custom_params, undefined)
  // A role the user opted in sends its own header, which the gateway receives as it was set, and a
  // body without native fields goes byte for byte as it came.
  const files = await workspace(t, gateway)
  const send = connectFetch(fetch, { registry: files.registry, provider: "gw" })
  t.after(() => send.release())
  await (await send(`${gateway.url}/v1/chat/completions`, { method: "POST", body: chat("@coder"),
    headers: { authorization: `Bearer ${gateway.key}`, "x-nurel-agent": "nurel-writer", "x-session-affinity": "ses_opted", "x-nurel-thinking": "v=2; mode=extend; budget=65536; scope=answer" } })).text()
  assert.equal(gateway.chats().at(-1).headers["x-nurel-thinking"], "v=2; mode=extend; budget=65536; scope=answer")
  assert.equal(gateway.chats().at(-1).bodySHA256, createHash("sha256").update(chat("@coder")).digest("hex"))
  await harness.send("lan", "glm", { session: "ses_lan", body: chat("glm", native) })
  assert.equal(lan.seen[0]["x-nurel-thinking"], undefined, "a server that is not a nurel gateway never sees the header")
})

test("a coder's or reviewer's requests carry its own name, not the writer agent its Instance shares", async (t) => {
  const gateway = await nurelGateway()
  t.after(async () => { await releaseLeases(); await gateway.close() })
  const files = await workspace(t, gateway)
  const project = "2bb93d07-ab51-40fe-9706-a384b1112d63"
  const send = connectFetch(fetch, { registry: files.registry, provider: "gw", label: "coder-2", env: { NUREL_PROJECT_SCOPE: project } })
  const response = await send(`${gateway.url}/v1/chat/completions`, { method: "POST", body: chat("@coder"),
    headers: { authorization: `Bearer ${gateway.key}`, "x-nurel-agent": "nurel-writer", "x-session-affinity": "ses_task" } })
  await response.text()
  assert.equal(gateway.chats()[0].headers["x-nurel-agent"], "ses_task/coder-2")
  assert.equal(gateway.chats()[0].headers["x-nurel-project"], project)
  // A provider the registry does not mark nurel passes through with the forwarded name removed.
  const plain = connectFetch(async (_url, init) => Response.json({ agent: new Headers(init.headers).get("x-nurel-agent"), project: new Headers(init.headers).get("x-nurel-project") }), { registry: files.registry, provider: "missing" })
  assert.deepEqual(await (await plain("http://fixture.invalid/v1/chat/completions", { method: "POST", headers: { "x-nurel-agent": "nurel", "x-nurel-project": "spoof" }, body: "{}" })).json(), { agent: null, project: null })
})

test("two projects at one Connect endpoint keep separate leases, renewals, releases and event reconnects", async (t) => {
  const gateway = await nurelGateway()
  t.after(async () => { await releaseLeases(); await gateway.close() })
  const files = await workspace(t, gateway)
  const projects = ["2bb93d07-ab51-40fe-9706-a384b1112d63", "34c3c271-c1bc-45b5-8116-cfedefcd1185"]
  for (const [index, id] of projects.entries()) {
    gateway.state.roles.coder = [gateway.state.models[index].alias]
    const send = connectFetch(fetch, { registry: files.registry, provider: "gw", env: { NUREL_PROJECT_SCOPE: id } })
    const response = await send(`${gateway.url}/v1/chat/completions`, { method: "POST", body: chat("@coder"),
      headers: { authorization: `Bearer ${gateway.key}`, "x-session-affinity": "ses_shared", "x-nurel-project": "spoof" } })
    await response.text()
  }
  const provider = JSON.parse(await readFile(files.registry, "utf8")).providers.gw
  const request = { gateway: provider, url: provider.baseURL + "/chat/completions", model: "@coder", provider: "gw" }
  assert.equal(agentBudget("ses_shared", request, {}), undefined)
  for (const [index, id] of projects.entries()) {
    const env = { NUREL_PROJECT_SCOPE: id }
    assert.equal(agentBudget("ses_shared", request, env)?.window, gateway.state.models[index].context.window)
    assert.equal(agentBudget("ses_shared", undefined, env)?.model, gateway.state.models[index].alias)
  }
  await until(() => gateway.state.streams.size === 2)
  const leases = gateway.chats().map((call) => call.headers["x-nurel-lease"])
  assert.ok(leases[0] && leases[1] && leases[0] !== leases[1])
  for (const lease of leases) gateway.emit("lease.moved", { lease })
  await until(() => gateway.leaseRequests().filter((item) => item.path.endsWith("/renew")).length === 2)
  gateway.drop()
  await until(() => gateway.state.requests.filter((item) => item.path === "/nurel/v1/events").length >= 4)
  await releaseLeases()
  assert.deepEqual(gateway.chats().map((call) => call.headers["x-nurel-project"]), projects)
  assert.deepEqual(gateway.leaseRequests().filter((item) => item.body?.model).map((item) => item.headers["x-nurel-project"]), projects)
  for (const [index, id] of projects.entries()) {
    const calls = gateway.state.requests.filter((call) => call.headers["x-nurel-project"] === id)
    assert.ok(calls.filter((call) => call.path === "/nurel/v1/events").length >= 2)
    assert.ok(calls.some((call) => call.path.endsWith(`/${leases[index]}/renew`)))
    assert.ok(calls.some((call) => call.method === "DELETE" && call.path.endsWith("/" + leases[index])))
  }
})

// One connection to the gateway for an agent of a task or review Instance, as the team plugin opens it.
async function connection(t, gateway, options = {}) {
  const files = await workspace(t, gateway)
  const send = connectFetch(fetch, { registry: files.registry, provider: "gw", ...options })
  t.after(() => send.release())
  const request = async (session, { model = "@coder", agent = "nurel-writer", parent, body } = {}) => {
    const response = await send(`${gateway.url}/v1/chat/completions`, { method: "POST", body: body ?? chat(model),
      headers: { authorization: `Bearer ${gateway.key}`, "x-nurel-agent": agent, "x-session-affinity": session, ...(parent ? { "x-parent-session-id": parent } : {}) } })
    return { response, text: await response.text() }
  }
  return { send, request, files }
}

const until = async (check, ms = 5000) => {
  const deadline = Date.now() + ms
  while (!await check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting")
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

test("each long-lived agent takes one exclusive lease and sends it with its agent; a summary shares it, helpers run without one", async (t) => {
  useRuntime("1.19.4")
  t.after(() => useRuntime(undefined))
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const harness = await launch(t, gateway)
  await harness.send("gw", "main", { session: "ses_main" })
  await harness.send("gw", "main", { session: "ses_main" })
  await harness.send("gw", "main", { session: "ses_main", agent: transcript.summaryAgent })
  await harness.send("gw", "main", { session: "ses_main", agent: "title" })
  await harness.send("gw", "coder", { session: "ses_other" })
  const taken = gateway.leaseRequests().filter((entry) => entry.method === "POST")
  assert.deepEqual(taken.map((entry) => entry.body), [
    { agent: "ses_main/nurel", model: "@main", mode: "exclusive", need: { context: 524288, caps: ["tools"] } },
    { agent: "ses_other/nurel", model: "@coder", mode: "exclusive", need: { context: 262144, caps: ["tools"] } }])
  assert.deepEqual(taken.map((entry) => entry.headers["x-nurel-agent"]), ["ses_main/nurel", "ses_other/nurel"])
  const [main, other] = [...gateway.state.leases.values()]
  assert.deepEqual(gateway.chats().map((entry) => entry.headers["x-nurel-lease"]), [main.id, main.id, main.id, undefined, other.id])
})

test("a lease the gateway cannot use is replaced at its placement; lease_invalid is sent again once, only when no engine saw it", async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const agent = await connection(t, gateway, { label: "coder-1" })
  await agent.request("ses_task")
  const first = [...gateway.state.leases.keys()][0]
  gateway.reply((entry, response) => gateway.answer(entry, response, { leaseState: "unknown" }))
  await agent.request("ses_task")
  await agent.request("ses_task")
  const resumed = gateway.leaseRequests().filter((entry) => entry.method === "POST")
  assert.equal(resumed.length, 2)
  assert.equal(resumed[1].body.resume, first, "the replacement keeps the placement when it can")
  const second = [...gateway.state.leases.keys()].at(-1)
  assert.equal(gateway.chats().at(-1).headers["x-nurel-lease"], second)
  // The lease ended while the request waited: a new lease, and the request once more.
  gateway.reply((_entry, _response, refuse) => refuse(409, "lease_invalid"))
  const resent = await agent.request("ses_task")
  assert.equal(resent.response.status, 200)
  assert.equal(gateway.leaseRequests().filter((entry) => entry.method === "POST").at(-1).body.resume, second)
  assert.notEqual(gateway.chats().at(-1).headers["x-nurel-lease"], second)
  // Marked dispatched, the same refusal is the engine's own answer: never sent again.
  const before = gateway.chats().length
  gateway.reply((_entry, response) => response.writeHead(409, { "content-type": "application/json", "x-nurel-dispatched": "true" })
    .end(JSON.stringify({ error: { message: "lease_invalid", type: "server_error", code: "lease_invalid" } })))
  assert.notEqual((await agent.request("ses_task")).response.status, 200)
  assert.equal(gateway.chats().length, before + 1)
})

test("with every lease of the key held, agents run without one and the user is told once", async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const notices = []
  const agent = await connection(t, gateway, { notice: (message) => notices.push(message) })
  gateway.leaseReply((_entry, _response, refuse) => refuse(429, "lease_limit"))
  assert.equal((await agent.request("ses_a")).response.status, 200)
  assert.equal((await agent.request("ses_b")).response.status, 200)
  assert.equal(gateway.leaseRequests().length, 1, "a full key is not asked again for each agent")
  assert.deepEqual(gateway.chats().map((entry) => entry.headers["x-nurel-lease"]), [undefined, undefined])
  await until(() => notices.length === 1)
  assert.match(notices[0], /16 leases/)
})

test("an idle lease is renewed, taken again after a gateway restart, and given back once its agent ends", async (t) => {
  // Three-second leases renew every second.
  const gateway = await nurelGateway({ ttl: 3 })
  t.after(() => gateway.close())
  const state = { alive: true }
  const agent = await connection(t, gateway, { label: "coder-1", alive: () => state.alive })
  await agent.request("ses_task")
  const first = [...gateway.state.leases.keys()][0]
  await until(() => gateway.leaseRequests().some((entry) => entry.path.endsWith(`${first}/renew`)))
  // A restarted gateway forgot its leases: renew answers 404 and a new lease resumes the placement.
  gateway.state.leases.clear()
  await until(() => gateway.leaseRequests().some((entry) => entry.method === "POST" && entry.body?.resume === first))
  const second = [...gateway.state.leases.keys()][0]
  state.alive = false
  await until(() => gateway.state.released.includes(second))
  assert.equal(gateway.state.leases.size, 0)
})

test("a lease stays while its reply streams, however long past two lease lives it runs, and goes once the agent is idle after it", async (t) => {
  // One-second leases: an agent idle for two seconds gives its lease back.
  const gateway = await nurelGateway({ ttl: 1 })
  t.after(() => gateway.close())
  const agent = await connection(t, gateway, { label: "coder-1" })
  const streamed = { released: undefined }
  gateway.reply(async (_entry, response) => {
    response.writeHead(200, { "content-type": "text/event-stream", "x-nurel-dispatched": "true", "x-nurel-model": "qwen36" })
    for (let tick = 0; tick < 16; tick++) {
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "." } }] })}\n\n`)
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    streamed.released = [...gateway.state.released]
    response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`)
  })
  const reply = await agent.request("ses_long")
  assert.equal(reply.response.status, 200)
  assert.deepEqual(streamed.released, [], "no DELETE while the reply streamed")
  const lease = [...gateway.state.leases.keys()][0]
  await until(() => gateway.state.released.includes(lease), 8000)
})

test("a gateway restart a renewal finds takes one new lease, though a request starts while it is placed", async (t) => {
  const gateway = await nurelGateway({ ttl: 3 })
  t.after(() => gateway.close())
  const agent = await connection(t, gateway, { label: "coder-1" })
  await agent.request("ses_task")
  const first = [...gateway.state.leases.keys()][0]
  // The restarted gateway answers the renewal 404, and takes its time placing the new lease.
  const placing = Promise.withResolvers()
  gateway.leaseReply(async (entry, response) => {
    placing.resolve()
    await new Promise((resolve) => setTimeout(resolve, 500))
    response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify(gateway.place(entry.body)))
  })
  gateway.state.leases.clear()
  await placing.promise
  await agent.request("ses_task")
  const taken = gateway.leaseRequests().filter((entry) => entry.method === "POST" && entry.path === "/nurel/v1/leases")
  assert.deepEqual(taken.map((entry) => entry.body.resume), [undefined, first], "the request waited for the renewal's new lease")
  assert.equal(gateway.state.leases.size, 1)
  assert.equal(gateway.chats().at(-1).headers["x-nurel-lease"], [...gateway.state.leases.keys()][0])
})

test("lease calls never follow a redirect, so the key goes to no other address", async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const elsewhere = await plainServer(t)
  const agent = await connection(t, gateway, { label: "coder-1" })
  gateway.leaseReply((_entry, response) => response.writeHead(307, { location: `${elsewhere.url}/nurel/v1/leases` }).end())
  assert.equal((await agent.request("ses_task")).response.status, 200)
  assert.equal(elsewhere.seen.length, 0, "the redirect's address never heard from it")
  assert.equal(gateway.chats()[0].headers["x-nurel-lease"], undefined, "the request ran without a lease")
})

test("releasing gives back every lease the connection took", async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const agent = await connection(t, gateway)
  await agent.request("ses_a")
  await agent.request("ses_b", { model: "@main", agent: "nurel" })
  assert.equal(gateway.state.leases.size, 2)
  await agent.send.release()
  assert.equal(gateway.state.leases.size, 0)
  assert.equal(gateway.leaseRequests().filter((entry) => entry.method === "DELETE").length, 2)
})

test("a moved lease's budget sizes the agent's next requests, and a conversation the new window cannot hold is compacted first", async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const harness = await launch(t, gateway)
  await harness.send("gw", "main", { session: "ses_move" })
  assert.deepEqual({ ...agentBudget("ses_move"), gateway: undefined }, { gateway: undefined, requested: "@main", model: "pennyroyal", window: 524288, maxOutput: 65536 })
  // The role now answers with a smaller model: the lease follows it there, its cache cold.
  gateway.reply((entry, response) => {
    Object.assign(gateway.state.leases.get(entry.headers["x-nurel-lease"]), { model: "swift-small", context: { window: 131072, max_output: 16384 } })
    gateway.answer(entry, response, { leaseState: "moved", model: "swift-small" })
  })
  await harness.send("gw", "main", { session: "ses_move" })
  await until(() => agentBudget("ses_move")?.window === 131072)
  assert.equal(agentBudget("ses_move").maxOutput, 16384)
  await harness.send("gw", "main", { session: "ses_move", body: chat("@main", { max_tokens: 65536 }) })
  assert.equal(gateway.chats().at(-1).body.max_tokens, 16384, "no request asks for more output than the answering model takes")
  // The conversation outgrew the new window: answered as an overflow, so the runtime compacts it first.
  const large = chat("@main", { messages: [{ role: "user", content: "x".repeat(1200000) }] })
  const before = gateway.chats().length
  const overflow = await harness.send("gw", "main", { session: "ses_move", body: large })
  assert.equal(overflow.response.status, 400)
  assert.equal(JSON.parse(overflow.text).error.code, "context_length_exceeded")
  assert.match(JSON.parse(overflow.text).error.message, /swift-small now answers this agent with a window of 131072 tokens/)
  assert.equal(gateway.chats().length, before)
  // Once per window: if it still looks too large after compaction, the gateway decides.
  await harness.send("gw", "main", { session: "ses_move", body: large })
  assert.equal(gateway.chats().length, before + 1)
})

test("without a lease the budget follows the model that answered, from the connect document cached by its ETag", async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const agent = await connection(t, gateway)
  gateway.leaseReply((_entry, _response, refuse) => refuse(403, "forbidden"))
  const reads = () => gateway.state.requests.filter((entry) => entry.path === "/nurel/v1/connect")
  gateway.reply((entry, response) => gateway.answer(entry, response, { model: "swift-small" }))
  await agent.request("ses_free")
  await until(() => agentBudget("ses_free")?.window === 131072)
  gateway.reply((entry, response) => gateway.answer(entry, response, { model: "qwen36" }))
  await agent.request("ses_free")
  await until(() => agentBudget("ses_free")?.window === 262144)
  assert.equal(reads().length, 1, "an unchanged document is read once")
  // Another registry revision makes it stale: read again, with its ETag.
  gateway.state.rev = 8
  gateway.reply((entry, response) => gateway.answer(entry, response, { model: "pennyroyal" }))
  await agent.request("ses_free")
  await until(() => agentBudget("ses_free")?.window === 524288)
  assert.equal(reads().length, 2)
  assert.equal(reads()[1].headers["if-none-match"], '"r7"')
  assert.deepEqual(reads().map((entry) => entry.search), ["?view=thinking", "?view=thinking"], "the document is read in its thinking view, as model sync reads it")
})

// What the runtime sends again by itself: a 408, 409, 429 or 5xx answer, or one whose text names
// a server error, an overload or a 5xx status.
const replayable = (response, text) => [408, 409, 429].includes(response.status) || response.status >= 500 || /429|50[0-9]|server_error|overloaded|unavailable|terminated/i.test(text)

test("an inference connection closed before a reply stays final without claiming a pre-generation refusal", async (t) => {
  const gateway = await nurelGateway()
  const agent = await connection(t, gateway)
  t.after(() => gateway.close())
  gateway.reply((_entry, response) => response.destroy())
  try {
    const reply = await agent.request("ses_ambiguous")
    assert.equal(reply.response.status, 400)
    assert.equal(gatewayRefusal(reply.response), false, "an unknown delivery cannot be called a safe refusal")
    assert.equal(reply.response.headers.get("x-nurel-dispatched"), null, "no gateway dispatch proof is fabricated")
    assert.equal(JSON.parse(reply.text).error.code, "nurel_connection_unknown")
    assert.match(JSON.parse(reply.text).error.message, /connection ended before a reply; no reply came back, so no tool of it ran\.$/)
    assert.equal(replayable(reply.response, reply.text), false)
    assert.equal(gateway.chats().length, 1)
    assert.ok(gateway.chats()[0].bodyBytes > 0)
  } finally {
    await agent.send.release()
  }
})

test("nested gateway wrappers retain unknown delivery evidence and omit transport details", async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const files = await workspace(t, gateway)
  const inner = connectFetch((url, init) => fetch(url, init).catch((error) => {
    error.message += " Authorization: Bearer private-fixture-secret"
    throw error
  }), { registry: files.registry, provider: "gw", label: "coder-1" })
  const outer = connectFetch(inner, { registry: files.registry, provider: "gw", label: "coder-1" })
  t.after(() => Promise.all([inner.release(), outer.release()]))
  gateway.reply((_entry, response) => response.destroy())
  const response = await outer(`${gateway.url}/v1/chat/completions`, { method: "POST", body: chat("@coder"),
    headers: { authorization: `Bearer ${gateway.key}`, "x-nurel-agent": "nurel", "x-session-affinity": "ses_nested" } })
  const text = await response.text()
  assert.equal(response.status, 400)
  assert.equal(gatewayRefusal(response), false)
  assert.equal(JSON.parse(text).error.code, "nurel_connection_unknown")
  assert.doesNotMatch(text, /private-fixture-secret|Authorization|fetch failed/)
  assert.equal(response.headers.get("x-nurel-dispatched"), null)
  assert.equal(gateway.chats().length, 1)
  for (let attempt = 0; attempt < 3; attempt++) gateway.reply((_entry, _response, refuse) => refuse(503, "loading", { headers: { "retry-after": "0" } }))
  const refused = await outer(`${gateway.url}/v1/chat/completions`, { method: "POST", body: chat("@coder"),
    headers: { authorization: `Bearer ${gateway.key}`, "x-nurel-agent": "nurel", "x-session-affinity": "ses_nested" } })
  assert.equal(gatewayRefusal(refused), true)
  await refused.text()
  assert.equal(gateway.chats().length, 4, "nested wrappers do not multiply the safe refusal bound")
})

test("a real connection refusal answers as an unreachable gateway, and a caller abort keeps its transport error", async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const closed = await nurelGateway()
  await closed.close()
  const files = await workspace(t, gateway)
  const refused = connectFetch(fetch, { registry: files.registry, provider: "gw" })
  const cancelled = connectFetch(fetch, { registry: files.registry, provider: "gw" })
  t.after(() => Promise.all([refused.release(), cancelled.release()]))
  // No connection opened, so no model received it: a final answer, never a retry (src/nurel-leases.js).
  const unreachable = await refused(`${closed.url}/v1/chat/completions`, { method: "POST", body: chat("@coder"),
    headers: { authorization: `Bearer ${gateway.key}`, "x-nurel-agent": "title" } })
  assert.equal(unreachable.status, 400)
  const answer = await unreachable.json()
  assert.equal(answer.error.code, "nurel_gateway_unreachable")
  assert.match(answer.error.message, /no model received this request/)
  assert.equal(gateway.chats().length, 0)
  const controller = new AbortController()
  gateway.reply(() => {})
  const request = cancelled(`${gateway.url}/v1/chat/completions`, { method: "POST", body: chat("@coder"), signal: controller.signal,
    headers: { authorization: `Bearer ${gateway.key}`, "x-nurel-agent": "title" } })
  const rejected = assert.rejects(request, (error) => error.name === "AbortError")
  await until(() => gateway.chats().length === 1)
  controller.abort()
  await rejected
})

test("non-inference gateway calls and other providers keep their ordinary network failures", async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const closed = await nurelGateway()
  await closed.close()
  const files = await workspace(t, gateway)
  const metadata = connectFetch(fetch, { registry: files.registry, provider: "gw" })
  const plain = connectFetch(fetch, { registry: files.registry, provider: "missing" })
  await assert.rejects(metadata(`${closed.url}/v1/models`), beforeConnection)
  gateway.reply((_entry, response) => response.destroy())
  await assert.rejects(plain(`${gateway.url}/v1/chat/completions`, { method: "POST", body: chat("@coder"),
    headers: { authorization: `Bearer ${gateway.key}`, "x-nurel-agent": "title" } }), (error) => !beforeConnection(error))
  assert.equal(gateway.chats().length, 1)
})

for (const scenario of [
  { name: "lease replacement", status: 409, code: "lease_invalid", model: "@coder" },
  { name: "busy retry", status: 503, code: "loading", model: "@coder" },
]) {
  test(`${scenario.name} waits for Retry-After before acquiring or sending again`, async (t) => {
    const gateway = await nurelGateway()
    t.after(() => gateway.close())
    const agent = await connection(t, gateway, { label: "coder-1", role: "coder" })
    const steps = []
    gateway.leaseReply((entry, response) => response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify(gateway.place(entry.body))))
    gateway.leaseReply((entry, response) => {
      steps.push({ type: "lease", at: performance.now() })
      response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify(gateway.place(entry.body)))
    })
    gateway.reply((_entry, _response, refuse) => {
      steps.push({ type: "refused", at: performance.now() })
      refuse(scenario.status, scenario.code, { headers: { "retry-after": "0.15" } })
    })
    gateway.reply((entry, response) => {
      steps.push({ type: "inference", at: performance.now() })
      gateway.answer(entry, response)
    })
    assert.equal((await agent.request("ses_backoff", { model: scenario.model })).response.status, 200)
    assert.ok(steps.slice(1).every((step) => step.at - steps[0].at >= 140), JSON.stringify(steps))
    assert.equal(gateway.chats().length, 2)
    const leases = gateway.leaseRequests().filter((entry) => entry.method === "POST")
    assert.equal(leases.length, scenario.code === "loading" ? 1 : 2)
    if (scenario.code === "lease_invalid") assert.equal(leases[1].body.resume, gateway.chats()[0].headers["x-nurel-lease"])
    t.diagnostic(JSON.stringify({ scenario: scenario.name, steps }))
  })

  test(`${scenario.name} refuses a wait beyond 30 seconds without another lease or inference`, async (t) => {
    const gateway = await nurelGateway()
    t.after(() => gateway.close())
    const agent = await connection(t, gateway, { label: "coder-1", role: "coder" })
    gateway.reply((_entry, _response, refuse) => refuse(scenario.status, scenario.code, { headers: { "retry-after": "31" } }))
    const reply = await agent.request("ses_long_wait", { model: scenario.model })
    assert.equal(reply.response.status, 400)
    assert.equal(gatewayRefusal(reply.response), true)
    assert.equal(replayable(reply.response, reply.text), false)
    assert.equal(gateway.chats().length, 1)
    assert.equal(gateway.leaseRequests().filter((entry) => entry.method === "POST").length, 1)
  })

  test(`cancelling ${scenario.name} during Retry-After prevents another lease and inference`, async (t) => {
    const gateway = await nurelGateway()
    t.after(() => gateway.close())
    const agent = await connection(t, gateway, { label: "coder-1", role: "coder" })
    const refused = []
    gateway.reply((_entry, _response, refuse) => {
      refused.push(true)
      refuse(scenario.status, scenario.code, { headers: { "retry-after": "1" } })
    })
    const controller = new AbortController()
    const pending = agent.send(`${gateway.url}/v1/chat/completions`, { method: "POST", body: chat(scenario.model), signal: controller.signal,
      headers: { authorization: `Bearer ${gateway.key}`, "x-nurel-agent": "nurel", "x-session-affinity": "ses_cancel_backoff" } })
      .then((response) => ({ response }), (error) => ({ error }))
    await until(() => refused.length === 1)
    await new Promise((resolve) => setTimeout(resolve, 30))
    controller.abort()
    const outcome = await pending
    await outcome.response?.body?.cancel().catch((error) => { if (error.name !== "AbortError") throw error })
    assert.equal(outcome.error?.name, "AbortError")
    assert.equal(gateway.chats().length, 1)
    assert.equal(gateway.leaseRequests().filter((entry) => entry.method === "POST").length, 1)
  })
}

test("replacement leases keep the two-retry cap and resume the preceding placement after each wait", async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const agent = await connection(t, gateway, { label: "coder-1" })
  const times = []
  for (let attempt = 0; attempt < 3; attempt++) gateway.reply((_entry, _response, refuse) => {
    times.push(performance.now())
    refuse(409, "lease_invalid", { headers: { "retry-after": "0.05" } })
  })
  const reply = await agent.request("ses_retry_cap")
  assert.equal(reply.response.status, 400)
  assert.equal(gatewayRefusal(reply.response), true)
  assert.equal(gateway.chats().length, 3)
  const leases = gateway.leaseRequests().filter((entry) => entry.method === "POST")
  assert.equal(leases.length, 3)
  assert.ok(times.slice(1).every((at, index) => at - times[index] >= 40), JSON.stringify(times))
  assert.deepEqual(leases.slice(1).map((entry) => entry.body.resume), gateway.chats().slice(0, 2).map((entry) => entry.headers["x-nurel-lease"]))
})

test("a refusal names the engine that failed when the gateway's message begins with one it offers, never one the runtime would send again for", async (t) => {
  const { gatewayOutage } = await import("../src/gateway-outage.js")
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const agent = await connection(t, gateway, { label: "coder-1", role: "coder" })
  const refused = async (message) => {
    for (let index = 0; index < 3; index++) gateway.reply((_entry, _response, refuse) => refuse(503, "unreachable", { message, headers: { "retry-after": "0" } }))
    const failed = await agent.request("ses_engine")
    assert.equal(failed.response.status, 400)
    assert.equal(replayable(failed.response, failed.text), false)
    return JSON.parse(failed.text).error.message
  }
  const named = await refused("swift-small: http://127.0.0.1:8000 is unreachable")
  assert.match(named, /could not take this request \(unreachable, swift-small\) after 2 retries; no model received it/)
  assert.deepEqual(gatewayOutage(named), { kind: "refused", code: "unreachable", engine: "swift-small" })
  assert.match(await refused("glm: http://127.0.0.1:8000 is unreachable"), /\(unreachable\) after 2 retries/, "an engine the gateway does not offer here is not named")
  assert.match(await refused("pr-524k: http://127.0.0.1:8000 is unreachable"), /\(unreachable\) after 2 retries/, "524 in a name would make the runtime send the request again")
})

test("an expired Retry-After date permits the safe resend within the caller's remaining bound", async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const agent = await connection(t, gateway)
  const controller = new AbortController()
  const state = { timer: undefined }
  gateway.reply((_entry, _response, refuse) => {
    state.timer = setTimeout(() => controller.abort(), 600)
    refuse(503, "queue_capacity", { headers: { "retry-after": "Thu, 01 Jan 1970 00:00:00 GMT" } })
  })
  try {
    const response = await agent.send(`${gateway.url}/v1/chat/completions`, { method: "POST", body: chat("@coder"), signal: controller.signal,
      headers: { authorization: `Bearer ${gateway.key}`, "x-nurel-agent": "nurel", "x-session-affinity": "ses_past_date" } })
    assert.equal(response.status, 200)
    await response.text()
    assert.equal(controller.signal.aborted, false)
    assert.equal(gateway.chats().length, 2)
  } finally {
    clearTimeout(state.timer)
  }
})

test("busy refusals no engine saw are sent again after Retry-After, at most twice; whatever an engine had is never sent again", async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const agent = await connection(t, gateway, { label: "coder-1", role: "coder" })
  gateway.reply((_entry, _response, refuse) => refuse(503, "queue_timeout", { headers: { "retry-after": "0" } }))
  assert.equal((await agent.request("ses_busy")).response.status, 200)
  assert.equal(gateway.chats().length, 2)
  // Still busy after two more tries: final, and not something the runtime sends again.
  for (let index = 0; index < 3; index++) gateway.reply((_entry, _response, refuse) => refuse(503, "loading", { headers: { "retry-after": "0" } }))
  const exhausted = await agent.request("ses_busy")
  assert.equal(gateway.chats().length, 5)
  assert.equal(exhausted.response.status, 400)
  assert.match(JSON.parse(exhausted.text).error.message, /could not take this request \(loading\) after 2 retries; no model received it/)
  assert.equal(replayable(exhausted.response, exhausted.text), false)
  // An engine's own 503 (marked dispatched), a 502 and an answer without the marker go out once.
  for (const [status, dispatched, code] of [[503, "true", "server_error"], [502, "true", "upstream_error"], [503, undefined, "queue_timeout"]]) {
    const before = gateway.chats().length
    gateway.reply((_entry, response) => response.writeHead(status, { "content-type": "application/json", "retry-after": "0", ...(dispatched ? { "x-nurel-dispatched": dispatched } : {}) })
      .end(JSON.stringify({ error: { message: "Service Unavailable: upstream returned 503", type: "server_error", code } })))
    const failed = await agent.request("ses_busy")
    assert.equal(gateway.chats().length, before + 1, `${status} ${code} is sent once`)
    assert.equal(failed.response.status, 400)
    assert.match(JSON.parse(failed.text).error.message, dispatched === "true" ? /reached a model behind the nurel gateway and failed there/ : /cannot confirm whether a model received/)
    assert.equal(replayable(failed.response, failed.text), false, `the runtime does not send ${status} ${code} again`)
  }
  // A gateway asking to wait longer than half a minute ends the request at once.
  const before = gateway.chats().length
  gateway.reply((_entry, _response, refuse) => refuse(503, "loading", { headers: { "retry-after": "31" } }))
  assert.equal((await agent.request("ses_busy")).response.status, 400)
  assert.equal(gateway.chats().length, before + 1)
})

test("a model the gateway cannot serve now is asked for by the agent's role at once, whatever its Retry-After, and the user is told once", async (t) => {
  for (const code of ["not_resident", "unreachable"]) {
    const gateway = await nurelGateway()
    t.after(() => gateway.close())
    const notices = []
    const agent = await connection(t, gateway, { label: "coder-1", role: "coder", notice: (message) => notices.push(message) })
    gateway.reply((_entry, _response, refuse) => refuse(503, code, { headers: { "retry-after": "31" } }))
    const started = performance.now()
    assert.equal((await agent.request("ses_down", { model: "swift-small" })).response.status, 200, code)
    assert.ok(performance.now() - started < 5000, `${code}: no wait before the role`)
    await agent.request("ses_down", { model: "swift-small" })
    assert.deepEqual(gateway.chats().map((entry) => entry.body.model), ["swift-small", "@coder", "@coder"], code)
    await until(() => notices.length > 0)
    assert.match(notices[0], /swift-small is not available on the nurel gateway now, so its agents are answered by @coder/)
  }
})

test("a role whose backend is unreachable is waited for, not replaced", async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const agent = await connection(t, gateway, { label: "coder-1", role: "coder" })
  gateway.reply((_entry, _response, refuse) => refuse(503, "unreachable", { headers: { "retry-after": "0.15" } }))
  const started = performance.now()
  assert.equal((await agent.request("ses_role_down", { model: "@coder" })).response.status, 200)
  assert.ok(performance.now() - started >= 140)
  assert.deepEqual(gateway.chats().map((entry) => entry.body.model), ["@coder", "@coder"])
})

test("a pinned model the gateway has not loaded is asked for by the agent's role, for a while", async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const agent = await connection(t, gateway, { label: "coder-1", role: "coder" })
  gateway.reply((_entry, _response, refuse) => refuse(503, "not_resident", { body: { resident: { aliases: ["qwen36"] } } }))
  assert.equal((await agent.request("ses_pinned", { model: "swift-small" })).response.status, 200)
  await agent.request("ses_pinned", { model: "swift-small" })
  assert.deepEqual(gateway.chats().map((entry) => entry.body.model), ["swift-small", "@coder", "@coder"])
  // The pinned model's lease went back; the role's lease serves the agent now.
  const taken = gateway.leaseRequests().filter((entry) => entry.method === "POST").map((entry) => entry.body.model)
  assert.deepEqual(taken, ["swift-small", "@coder"])
  await until(() => gateway.leaseRequests().filter((entry) => entry.method === "DELETE").length === 1)
  assert.equal(gateway.chats().at(-1).headers["x-nurel-lease"], [...gateway.state.leases.keys()][0])
})

test("an answer that breaks off once it streams fails as final; a cancel stays a cancel", async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const agent = await connection(t, gateway)
  gateway.reply((_entry, response) => {
    response.writeHead(200, { "content-type": "text/event-stream", "x-nurel-dispatched": "true" })
    response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "par" } }] })}\n\n`)
    setTimeout(() => response.socket.destroy(), 20)
  })
  await assert.rejects(agent.request("ses_cut"), (error) => {
    assert.match(error.message, /broke off while the model was answering; that reply is lost, and a tool call it had not finished was not run\.$/)
    assert.equal(replayable({ status: 200 }, error.message), false)
    return true
  })
  assert.equal(gateway.chats().length, 1)
  const controller = new AbortController()
  gateway.reply((_entry, response) => {
    response.writeHead(200, { "content-type": "text/event-stream", "x-nurel-dispatched": "true" })
    response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "par" } }] })}\n\n`)
  })
  const response = await agent.send(`${gateway.url}/v1/chat/completions`, { method: "POST", body: chat("@coder"), signal: controller.signal,
    headers: { authorization: `Bearer ${gateway.key}`, "x-nurel-agent": "nurel", "x-session-affinity": "ses_cut" } })
  const reader = response.body.getReader()
  await reader.read()
  controller.abort()
  await assert.rejects(reader.read(), (error) => error.name === "AbortError")
})

test("the team transport hears from the gateway whether a refused request ever reached an engine", async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const agent = await connection(t, gateway)
  const send = (session) => agent.send(`${gateway.url}/v1/chat/completions`, { method: "POST", body: chat("@coder"),
    headers: { authorization: `Bearer ${gateway.key}`, "x-nurel-agent": "nurel", "x-session-affinity": session } })
  for (let index = 0; index < 3; index++) gateway.reply((_entry, _response, refuse) => refuse(503, "loading", { headers: { "retry-after": "0" } }))
  assert.equal(gatewayRefusal(await send("ses_team")), true)
  // No room (every slot leased) is waited out however many times it comes, and that wait is no turn time.
  const { extendClock } = await import("../src/reply-lifetime.js")
  const clock = extendClock("ses_room")
  for (let index = 0; index < 6; index++) gateway.reply((_entry, _response, refuse) => refuse(503, "slots_leased", { headers: { "retry-after": "0.1" } }))
  const roomy = await send("ses_room")
  assert.equal(gatewayRefusal(roomy), undefined, "answered once a slot was free")
  await roomy.text()
  assert.ok(clock() < 300, `the ~0.6 s waited for room is not counted (counted ${clock()} ms)`)
  gateway.reply((_entry, response) => response.writeHead(502, { "content-type": "application/json", "x-nurel-dispatched": "true" })
    .end(JSON.stringify({ error: { message: "upstream failed", type: "server_error", code: "upstream_error" } })))
  assert.equal(gatewayRefusal(await send("ses_team")), false)
  const answered = await send("ses_team")
  assert.equal(gatewayRefusal(answered), undefined)
  await answered.text()
})

test("one event stream per gateway brings connect and role changes to subscribers, and replays what a dropped stream missed", async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const provider = { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: "NUREL_EVENTS_KEY" }
  const env = { NUREL_EVENTS_KEY: gateway.key }
  const seen = { connect: [], role: [] }
  const ends = [onConnectChanged(provider, (event) => seen.connect.push(event), env), onRoleChanged(provider, (event) => seen.role.push(event), env)]
  t.after(() => ends.forEach((end) => end()))
  await until(() => gateway.state.streams.size === 1)
  gateway.emit("connect.changed", { reason: "state" })
  gateway.emit("role.changed", { role: "coder", from: "qwen36", to: "pennyroyal", reason: "availability", context: { window: 524288, max_output: 65536 } })
  await until(() => seen.connect.length === 1 && seen.role.length === 1)
  assert.deepEqual(seen.role[0], { type: "role.changed", rev: 7, role: "coder", from: "qwen36", to: "pennyroyal", reason: "availability", context: { window: 524288, max_output: 65536 } })
  const streams = () => gateway.state.requests.filter((entry) => entry.path === "/nurel/v1/events")
  assert.equal(streams().length, 1, "both subscriptions share one stream")
  assert.equal(streams()[0].headers.authorization, `Bearer ${gateway.key}`)
  // The stream drops; what happened meanwhile arrives once it is back, replayed after Last-Event-ID.
  const last = gateway.state.events.at(-1).id
  gateway.drop()
  await until(() => gateway.state.streams.size === 0)
  gateway.emit("connect.changed", { reason: "state" })
  await until(() => seen.connect.length === 2)
  assert.equal(streams().at(-1).headers["last-event-id"], last)
})

test("lease moves and role changes on the event stream move the agents' budgets; an ended lease is replaced and a resync reads every lease again", async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const notices = []
  const agent = await connection(t, gateway, { label: "coder-1", role: "coder", notice: (message) => notices.push(message) })
  await agent.request("ses_events")
  await until(() => gateway.state.streams.size === 1)
  assert.equal(agentBudget("ses_events").window, 262144)
  gateway.emit("role.changed", { role: "coder", from: "qwen36", to: "pennyroyal", reason: "availability", context: { window: 524288, max_output: 65536 } })
  await until(() => agentBudget("ses_events")?.window === 524288)
  assert.equal(agentBudget("ses_events").model, "pennyroyal")
  // Nothing serves the role for now: the agent keeps its last budget, and the user is told once.
  gateway.emit("role.changed", { role: "coder", from: "pennyroyal", to: null, reason: "availability", context: null })
  await until(() => notices.length === 1)
  assert.match(notices[0], /no budget for @coder now \(no model serves it\)/)
  assert.equal(agentBudget("ses_events").window, 524288)
  // The role keeps its target, whose budget shrank (a pool member went down).
  gateway.emit("role.changed", { role: "coder", from: "pennyroyal", to: "pennyroyal", reason: "availability", context: { window: 262144, max_output: 32768 } })
  await until(() => agentBudget("ses_events")?.window === 262144)
  // The gateway placed the lease elsewhere: its new budget is read from the lease.
  const id = [...gateway.state.leases.keys()][0]
  Object.assign(gateway.state.leases.get(id), { model: "swift-small", context: { window: 131072, max_output: 16384 } })
  gateway.emit("lease.moved", { lease: id, agent: "ses_events/coder-1", affinity: "backend" })
  await until(() => agentBudget("ses_events")?.window === 131072)
  // The lease expired; events arrive in order, so once the role change after it is seen, so was the expiry.
  gateway.state.leases.delete(id)
  gateway.emit("lease.expired", { lease: id, agent: "ses_events/coder-1" })
  gateway.emit("role.changed", { role: "coder", from: "pennyroyal", to: "qwen36", reason: "choice", context: { window: 200000, max_output: 32768 } })
  await until(() => agentBudget("ses_events")?.window === 200000)
  await agent.request("ses_events")
  assert.equal(gateway.leaseRequests().filter((entry) => entry.method === "POST").at(-1).body.resume, id)
  const current = [...gateway.state.leases.keys()][0]
  assert.equal(gateway.chats().at(-1).headers["x-nurel-lease"], current)
  // A replay the gateway cannot give (it restarted): every lease is read again.
  gateway.state.events.splice(0)
  gateway.drop()
  await until(() => gateway.leaseRequests().some((entry) => entry.path.endsWith(`${current}/renew`)))
})

test("stopping releases every lease and closes the event streams", async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const agent = await connection(t, gateway)
  await agent.request("ses_stop")
  await until(() => gateway.state.streams.size === 1 && gateway.state.leases.size === 1)
  await releaseLeases()
  assert.equal(gateway.state.leases.size, 0)
  await until(() => gateway.state.streams.size === 0)
})

test("the root Instance's model sync rereads a gateway's connect document on its connect and role events", async (t) => {
  const gateway = await nurelGateway({ key: KEY })
  t.after(() => gateway.close())
  // Model sync reads the gateway's document with the key from the process environment, as the runtime has it.
  const own = process.env.NUREL_CONNECT_KEY === undefined
  if (own) process.env.NUREL_CONNECT_KEY = KEY
  t.after(() => { if (own) delete process.env.NUREL_CONNECT_KEY })
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-leases-sync-"))
  removeLast(t, directory)
  const filename = path.join(directory, "workflow.json")
  const registry = await gatewayRegistry()
  registry.providers.nurel.baseURL = `${gateway.url}/v1`
  await saveRegistry(filename, validateRegistry(registry))
  const hooks = await modelSyncPlugin({ directory, client: {} }, { registry: filename, workspace: directory, gateways: ["nurel"] })
  t.after(() => hooks.dispose())
  await until(() => gateway.state.streams.size === 1)
  const reads = () => gateway.state.requests.filter((entry) => entry.path === "/nurel/v1/connect")
  // Once this process owns the registry's model checks, a role change has the document read again.
  await until(async () => {
    gateway.emit("role.changed", { role: "coder", from: "qwen36", to: "pennyroyal", reason: "availability", context: { window: 524288, max_output: 65536 } })
    await new Promise((resolve) => setTimeout(resolve, 100))
    return reads().length > 0
  })
  const before = reads().length
  await new Promise((resolve) => setTimeout(resolve, 2100))
  gateway.emit("connect.changed", { reason: "state" })
  await until(() => reads().length > before)
})

test("a process that exits without stopping its team still gives its lease back, without its key on any command line", async (t) => {
  const { spawn } = await import("node:child_process")
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const files = await workspace(t, gateway)
  const child = spawn(process.execPath, [new URL("./fixtures/lease-exit-child.js", import.meta.url).pathname, gateway.url, files.registry],
    { env: { ...process.env, NUREL_TEST_KEY: gateway.key }, stdio: "ignore" })
  await once(child, "exit")
  const taken = gateway.leaseRequests().filter((entry) => entry.method === "POST")
  assert.equal(taken.length, 1, "the child took a lease")
  const deadline = Date.now() + 5000
  while (Date.now() < deadline && !gateway.leaseRequests().some((entry) => entry.method === "DELETE")) await new Promise((resolve) => setTimeout(resolve, 50))
  const released = gateway.leaseRequests().filter((entry) => entry.method === "DELETE")
  assert.equal(released.length, 1, "its lease was released after it exited")
  assert.equal(released[0].headers["x-nurel-agent"], "ses_exit/nurel")
  assert.deepEqual([...gateway.state.leases.keys()], [], "the gateway holds no lease for it")
})

for (const name of ["SIGTERM", "SIGHUP"]) test(`a process ended by ${name} gives its lease back, and still ends by that signal`, async (t) => {
  const { spawn } = await import("node:child_process")
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const files = await workspace(t, gateway)
  const child = spawn(process.execPath, [new URL("./fixtures/lease-exit-child.js", import.meta.url).pathname, gateway.url, files.registry, "wait"],
    { env: { ...process.env, NUREL_TEST_KEY: gateway.key }, stdio: ["ignore", "pipe", "ignore"] })
  t.after(() => child.kill("SIGKILL"))
  await once(child.stdout, "data")
  assert.equal(gateway.state.leases.size, 1, "the child holds a lease")
  child.kill(name)
  const [code, signal] = await once(child, "exit")
  assert.deepEqual([code, signal], [null, name])
  await until(() => gateway.state.leases.size === 0)
  const released = gateway.leaseRequests().filter((entry) => entry.method === "DELETE")
  assert.deepEqual(released.map((entry) => entry.headers["x-nurel-agent"]), ["ses_exit/nurel"], "released once")
})

test("Connect gives each physical retry a unique ID and records only bounded route metadata", async (t) => {
  const { readTiming } = await import("../src/timing-log.js")
  useRuntime("1.19.4")
  t.after(() => useRuntime(undefined))
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const lan = await plainServer(t)
  const harness = await launch(t, gateway, lan)
  gateway.reply((_entry, _response, refuse) => refuse(503, "loading", { headers: { "retry-after": "0" } }))
  gateway.reply((entry, response) => {
    const id = entry.headers["x-request-id"]
    response.writeHead(200, { "content-type": "text/event-stream", "x-request-id": id, "x-nurel-request": id,
      "x-nurel-served": JSON.stringify({ alias: "glm", backend: "local", checkpoint: "fixture/checkpoint", private: "never-log", revision: "x".repeat(800) }),
      "x-nurel-model": "glm", "x-nurel-fallback": JSON.stringify({ used: false, requested: "@main", chain_position: 0 }),
      "x-nurel-thinking-contract": "v=2; mode=observe" })
    response.end('data: {"choices":[{"index":0,"delta":{"content":"done"},"finish_reason":"stop"}],"usage":{"completion_tokens":10,"reasoning_tokens":7}}\n\ndata: [DONE]\n\n')
  })
  const result = await harness.send("gw", "main", { session: "ses_receipts", asRequest: true })
  assert.equal(result.response.status, 200)
  const ids = gateway.chats().map((entry) => entry.headers["x-request-id"])
  assert.equal(ids.length, 2)
  assert.notEqual(ids[0], ids[1])
  for (const id of ids) assert.match(id, /^[0-9a-f-]{36}$/)
  assert.ok(gateway.chats().every((entry) => entry.headers["x-nurel-meta"] === undefined))
  await harness.send("lan", "glm", { session: "ses_other" })
  assert.equal(lan.seen[0]["x-request-id"], undefined)
  const receipt = async () => (await readTiming(harness.directory)).find((entry) => entry.session === "ses_receipts")
  await until(receipt)
  const record = await receipt()
  assert.equal(record.reasoningTokens, 7)
  assert.equal(record.thinking.contract.mode, "observe")
  const trace = record.gateway
  assert.equal(trace.count, 2)
  assert.equal(trace.parent, ids[0])
  assert.equal(trace.requested, "@main")
  assert.deepEqual(trace.attempts.map((item) => item.id), ids)
  assert.deepEqual(trace.attempts.map((item) => item.matched), [false, true])
  assert.deepEqual(trace.attempts[1].served, { alias: "glm", backend: "local", checkpoint: "fixture/checkpoint" })
  assert.deepEqual(trace.attempts[1].fallback, { used: false, requested: "@main", position: 0 })
  assert.doesNotMatch(JSON.stringify(record), /never-log|Bearer|Say ok/)
})

test("review receipts keep physical attempts across generations, echo mismatches and snapshot eviction", async (t) => {
  const { readTiming } = await import("../src/timing-log.js")
  const { randomUUID } = await import("node:crypto")
  useRuntime("1.19.4")
  t.after(() => useRuntime(undefined))
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const reviewID = "review-" + randomUUID().replaceAll("-", "")
  const harness = await launch(t, gateway, undefined, reviewID)
  const scenarios = [
    { count: 2, usage: { prompt_tokens: 20, prompt_tokens_details: { cached_tokens: 12, image_tokens: 3 }, completion_tokens: 10, reasoning_tokens: 8 } },
    { count: 1, mismatch: true, usage: { completion_tokens: 12 } },
    { count: 10, usage: { reasoning_tokens: 8 } },
  ]
  const partial = { prompt_tokens: 19, prompt_tokens_details: { cached_tokens: 10, image_tokens: 2 }, completion_tokens: 9, reasoning_tokens: 5 }
  for (const scenario of scenarios) {
    for (let i = 1; i < scenario.count; i++) gateway.reply((entry, _response, refuse) => {
      const id = entry.headers["x-request-id"]
      refuse(503, "queue_capacity", { headers: { "retry-after": "0", "x-request-id": id, "x-nurel-request": id } })
    })
    gateway.reply((entry, response) => {
      const id = entry.headers["x-request-id"]
      response.writeHead(200, { "content-type": "text/event-stream", "x-request-id": id, "x-nurel-request": scenario.mismatch ? "mismatch" : id,
        "x-nurel-served": JSON.stringify({ alias: "fixture", backend: "local" }), "x-nurel-model": "fixture",
        "x-nurel-fallback": JSON.stringify({ used: false, requested: "swift-small", chain_position: 0 }), "x-nurel-dispatched": "true" })
      response.end([ { usage: partial, choices: [] }, { usage: scenario.usage, choices: [{ index: 0, delta: { content: "receipt-test" }, finish_reason: "stop" }] } ]
        .map((event) => "data: " + JSON.stringify(event) + "\n\n").join("") + "data: [DONE]\n\n")
    })
    const result = await harness.send("gw", "main", { session: "ses_receipts", agent: "code-review", body: chat("swift-small"), asRequest: true })
    assert.equal(result.response.status, 200)
    assert.match(result.text, /receipt-test/)
  }
  const ids = gateway.chats().map((entry) => entry.headers["x-request-id"])
  assert.equal(new Set(ids).size, 13)
  assert.equal(JSON.stringify(gateway.chats()).includes(reviewID), false)
  const rows = async (attempts) => (await readTiming(harness.directory, { attempts })).filter((row) => row.reviewID === reviewID)
  await until(async () => (await rows(false)).length === 3 && (await rows(true)).length === 13)
  const attempts = await rows(true)
  const calls = (await rows(false)).sort((a, b) => ids.indexOf(a.gateway.parent) - ids.indexOf(b.gateway.parent))
  let offset = 0
  for (const [index, record] of calls.entries()) {
    const trace = record.gateway
    const scenario = scenarios[index]
    const ledger = attempts.filter((entry) => entry.parent === trace.parent).sort((a, b) => a.number - b.number)
    assert.equal(trace.role, "reviewer")
    assert.equal(trace.parent, ids[offset])
    assert.equal(trace.count, scenario.count)
    assert.equal(Boolean(trace.truncated), trace.count > 8)
    assert.deepEqual(ledger.map((entry) => entry.id), ids.slice(offset, offset + trace.count))
    assert.deepEqual(trace.attempts.map((entry) => entry.id), ledger.slice(-8).map((entry) => entry.id))
    assert.deepEqual(ledger.map((entry) => entry.number), Array.from({ length: trace.count }, (_, i) => i + 1))
    assert.equal(ledger.every((entry) => entry.matched), !scenario.mismatch)
    assert.equal(record.inputTokens, scenario.usage.prompt_tokens)
    assert.equal(record.cachedTokens, scenario.usage.prompt_tokens_details?.cached_tokens)
    assert.equal(record.imageTokens, scenario.usage.prompt_tokens_details?.image_tokens)
    assert.equal(record.outputTokens, scenario.usage.completion_tokens)
    assert.equal(record.reasoningTokens, index === 0 ? 8 : undefined)
    assert.equal(record.reasoningStatus, index === 0 ? "reported" : "unknown")
    if (process.env.NUREL_TEST_REVIEW_RECEIPTS === "1")
      t.diagnostic("receipt " + JSON.stringify({ reviewID, generation: index + 1, partial, final: scenario.usage, status: record.reasoningStatus,
        prompt: record.inputTokens ?? null, cached: record.cachedTokens ?? null, images: record.imageTokens ?? null,
        output: record.outputTokens ?? null, generated: record.reasoningTokens ?? null, residual: record.residualTokens ?? null,
        parent: trace.parent, retained: trace.attempts.map((entry) => entry.id), truncated: Boolean(trace.truncated), ledger }))
    offset += trace.count
  }
  assert.doesNotMatch(JSON.stringify([calls, attempts]), /receipt-test|Bearer|Say ok/)
})
