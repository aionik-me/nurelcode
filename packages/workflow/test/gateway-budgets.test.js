import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { addEndpoint, newRegistry } from "../src/endpoint-setup.js"
import generationPlugin from "../src/generation-plugin.js"
import modelSyncPlugin from "../src/model-sync-plugin.js"
import privacyPlugin from "../src/privacy-plugin.js"
import { agentBudget, releaseLeases } from "../src/nurel-leases.js"
import { readConnect } from "../src/nurel-connect.js"
import { recheckModels } from "../src/model-sync.js"
import { saveRegistry } from "../src/registry.js"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"
import { useRuntime } from "../src/engine/index.js"

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-budget-scope-"))
  const gateways = { gw: await nurelGateway(), other: await nurelGateway(), plain: await nurelGateway() }
  t.after(async () => {
    await releaseLeases()
    await Promise.all(Object.values(gateways).map((gateway) => gateway.close()))
    await rm(directory, { recursive: true, force: true })
  })
  Object.values(gateways).forEach((gateway) => gateway.state.models.forEach((model) => { model.context = { window: 65536, max_output: 32768 } }))
  const filename = path.join(directory, "registry.json")
  const env = Object.fromEntries(Object.entries(gateways).map(([id, gateway]) => [`NUREL_SCOPE_${id.toUpperCase()}_KEY`, gateway.key]))
  const providers = Object.fromEntries(Object.entries(gateways).map(([id, gateway]) => [id, { kind: id === "plain" ? "openai-compatible" : "nurel",
    baseURL: `${gateway.url}/v1`, apiKeyEnv: `NUREL_SCOPE_${id.toUpperCase()}_KEY`, timeoutMs: 20000 }]))
  const registry = await Object.entries(providers).reduce(async (pending, [id, provider]) => addEndpoint(await pending, { name: id, provider,
    ...(id === "plain" ? { models: [{ id: "wide", context: 65536, tools: true }] } : { doc: (await readConnect(provider, env)).doc }),
    ...(id === "gw" ? { main: "@main" } : {}),
  }).registry, newRegistry())
  await saveRegistry(filename, registry)
  const config = { provider: Object.fromEntries(Object.entries(registry.providers).map(([id, provider]) => [id, {
    options: {}, models: Object.fromEntries(Object.entries(provider.models).map(([alias, model]) => [alias, { id: model.id }])),
  }])) }
  const sync = await modelSyncPlugin({ directory: path.join(directory, "instance"), client: {} }, { registry: filename, workspace: directory, gateways: ["gw", "other"] })
  await sync.config(config)
  const generation = await generationPlugin({}, { registry: filename, workspace: directory, providers: Object.keys(config.provider),
    models: Object.fromEntries(Object.entries(registry.providers).flatMap(([id, provider]) => Object.keys(provider.models).map((alias) => [`${id}/${alias}`, { context: 65536 }]))),
  })
  await generation.config(config)
  await (await privacyPlugin()).config(config)
  const placement = { small: "@coder" }
  const take = (entry, response) => {
    gateways.gw.leaseReply(take)
    response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify(gateways.gw.place(entry.body,
      entry.body.model === placement.small && entry.body.agent.endsWith("/nurel") ? { context: { window: 8192, max_output: 1024 } } : {})))
  }
  gateways.gw.leaseReply(take)
  const send = async (provider, alias, { session = "ses_scope", agent = "nurel", content = "Short seed", max = 10000, body } = {}) => {
    const output = { headers: {} }
    await generation["chat.headers"]({ sessionID: session, agent, model: { providerID: provider, id: alias }, message: { id: `msg_${agent}` } }, output)
    const response = await config.provider[provider].options.fetch(`${gateways[provider].url}/v1/chat/completions`, { method: "POST",
      headers: { ...output.headers, authorization: `Bearer ${gateways[provider].key}`, "content-type": "application/json", "x-session-affinity": session },
      body: JSON.stringify(body ?? { model: config.provider[provider].models[alias].id, messages: [{ role: "user", content }], stream: false, max_tokens: max }) })
    return { response, text: await response.text() }
  }
  const seed = async () => {
    assert.equal((await send("gw", "coder")).response.status, 200)
    assert.equal(agentBudget("ses_scope").window, 8192)
    await recheckModels(filename, { gatewaysOnly: true, force: true, env })
  }
  return { directory, filename, registry, gateways, placement, send, seed }
}

for (const scenario of [
  { name: "ordinary provider", provider: "plain", alias: "wide", agent: "nurel" },
  { name: "another gateway", provider: "other", alias: "coder", agent: "nurel" },
  { name: "another gateway role", provider: "gw", alias: "main", agent: "nurel" },
  { name: "another chat agent", provider: "gw", alias: "coder", agent: "analyst" },
]) test(`a prior small lease cannot overflow ${scenario.name} in the same session`, async (t) => {
  const context = await fixture(t)
  await context.seed()
  assert.equal((await context.send(scenario.provider, scenario.alias, { agent: scenario.agent, content: "x".repeat(30000) })).response.status, 200)
  assert.equal(context.gateways[scenario.provider].chats().at(-1).body.messages.at(-1).content.length, 30000)
})

test("switching back restores the original smaller budget before dispatch", async (t) => {
  const context = await fixture(t)
  await context.seed()
  assert.equal((await context.send("gw", "main")).response.status, 200)
  const before = context.gateways.gw.chats().length
  const reply = await context.send("gw", "coder", { content: "x".repeat(30000) })
  assert.equal(reply.response.status, 400)
  assert.equal(JSON.parse(reply.text).error.code, "context_length_exceeded")
  assert.equal(context.gateways.gw.chats().length, before)
})

test("a lease-less new role never inherits the prior role's output cap", async (t) => {
  const context = await fixture(t)
  await context.seed()
  // Replace the queued lease handler, which otherwise models successful placement.
  context.gateways.gw.state.leaseReplies.length = 0
  context.gateways.gw.leaseReply((_entry, _response, refuse) => refuse(429, "lease_limit"))
  assert.equal((await context.send("gw", "main")).response.status, 200)
  assert.equal(context.gateways.gw.chats().at(-1).body.max_tokens, 10000)
  assert.equal(context.gateways.gw.chats().at(-1).headers["x-nurel-lease"], undefined)
})

test("a title helper never inherits the conversation's output cap", async (t) => {
  const context = await fixture(t)
  await context.seed()
  assert.equal((await context.send("gw", "main", { agent: "title" })).response.status, 200)
  assert.equal(context.gateways.gw.chats().at(-1).body.max_tokens, 10000)
})

test("a summary after switching providers uses the destination's context", async (t) => {
  useRuntime("1.19.4")
  t.after(() => useRuntime(undefined))
  const context = await fixture(t)
  await context.seed()
  context.gateways.plain.reply((entry, response) => context.gateways.plain.answer(entry, response, { text: "A complete private fixture summary." }))
  const reply = await context.send("plain", "wide", { agent: "compaction", body: { model: "wide", stream: true, max_tokens: 1024,
    messages: [{ role: "system", content: "x".repeat(30000) }, { role: "user", content: "Summarize." }] } })
  assert.equal(reply.response.status, 200, reply.text)
  assert.equal(context.gateways.plain.chats().length, 1)
})

test("registry alias remapping uses the current target before generation sizing", async (t) => {
  const context = await fixture(t)
  await context.seed()
  context.registry.providers.gw.models.coder = structuredClone(context.registry.providers.gw.models.main)
  await saveRegistry(context.filename, context.registry)
  const reply = await context.send("gw", "coder", { content: "x".repeat(30000) })
  assert.equal(reply.response.status, 200, reply.text)
  assert.equal(context.gateways.gw.chats().at(-1).body.model, "@main")
})

test("a cached role fallback keeps its smaller budget for the original pinned alias", async (t) => {
  const context = await fixture(t)
  context.placement.small = "@main"
  context.gateways.gw.reply((_entry, _response, refuse) => refuse(503, "not_resident", { headers: { "retry-after": "0" } }))
  assert.equal((await context.send("gw", "swift-small")).response.status, 200)
  assert.equal(agentBudget("ses_scope").window, 8192)
  const before = context.gateways.gw.chats().length
  assert.equal((await context.send("gw", "swift-small", { content: "x".repeat(30000) })).response.status, 400)
  assert.equal(context.gateways.gw.chats().length, before)
})

test("unchanged small targets retain their overflow and final wire cap", async (t) => {
  const context = await fixture(t)
  await context.seed()
  assert.equal(context.gateways.gw.chats()[0].body.max_tokens, 1024)
  assert.equal((await context.send("gw", "coder", { content: "x".repeat(30000) })).response.status, 400)
  assert.equal(context.gateways.gw.chats().length, 1)
})

test("a moved lease keeps its requested alias while diagnostics name the serving model", async (t) => {
  const context = await fixture(t)
  assert.equal((await context.send("gw", "swift-small")).response.status, 200)
  context.gateways.gw.reply((entry, response) => {
    const lease = context.gateways.gw.state.leases.get(entry.headers["x-nurel-lease"])
    assert.equal(lease.model, "swift-small")
    lease.context = { window: 8192, max_output: 1024 }
    context.gateways.gw.answer(entry, response, { model: "qwen36", leaseState: "moved" })
  })
  await context.send("gw", "swift-small")
  const deadline = Date.now() + 3000
  while (agentBudget("ses_scope")?.window !== 8192 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(agentBudget("ses_scope")?.window, 8192)
  assert.equal(agentBudget("ses_scope").model, "qwen36")
  assert.equal(context.gateways.gw.state.leases.values().next().value.model, "swift-small")
})

for (const change of ["destination", "role event"]) test(`a delayed budget document cannot overwrite a newer ${change}`, async (t) => {
  const context = await fixture(t)
  await context.seed()
  const gateway = context.gateways.gw
  const document = await (await fetch(`${gateway.url}/nurel/v1/connect`, { headers: { authorization: `Bearer ${gateway.key}` } })).json()
  document.models.find((model) => model.alias === "swift-small").context = { window: 16384, max_output: 2048 }
  const held = []
  const hold = (_entry, response) => { held.push(response); gateway.connectReply(hold) }
  gateway.connectReply(hold)
  gateway.reply((entry, response) => {
    gateway.state.leases.delete(entry.headers["x-nurel-lease"])
    gateway.answer(entry, response, { leaseState: "unknown", model: "swift-small" })
  })
  await context.send("gw", "coder")
  await until(() => held.length > 0)
  if (change === "destination") assert.equal((await context.send("other", "coder")).response.status, 200)
  if (change === "role event") {
    gateway.emit("role.changed", { role: "coder", from: "qwen36", to: "pennyroyal", context: { window: 32768, max_output: 4096 } })
    await until(() => agentBudget("ses_scope")?.window === 32768)
  }
  held.forEach((response) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(document)))
  if (change === "destination") {
    await until(() => agentBudget("ses_scope")?.model === "swift-small")
    assert.equal((await context.send("other", "coder", { content: "x".repeat(60000) })).response.status, 200)
  }
  if (change === "role event") {
    // Observe beyond the real loopback response, so a late learner can run.
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(agentBudget("ses_scope")?.window, 32768)
    assert.equal(agentBudget("ses_scope").model, "pennyroyal")
  }
})

test("budget lookup matches the key binding and inference URL while ignoring a query string", async (t) => {
  const context = await fixture(t)
  await context.seed()
  const gateway = context.registry.providers.gw
  const request = { gateway, provider: "gw", model: "@coder", agent: "nurel", url: `${context.gateways.gw.url}/v1/chat/completions?fixture=1` }
  assert.equal(agentBudget("ses_scope", request)?.window, 8192)
  assert.equal(agentBudget("ses_scope", { ...request, gateway: { ...gateway, apiKeyEnv: "ANOTHER_PERSON_KEY" } }), undefined)
  assert.equal(agentBudget("ses_scope", { ...request, url: `${context.gateways.other.url}/v1/chat/completions` }), undefined)
})

async function until(check) {
  const deadline = Date.now() + 3000
  while (!check()) {
    assert.ok(Date.now() < deadline, "the real gateway budget observation did not finish")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
