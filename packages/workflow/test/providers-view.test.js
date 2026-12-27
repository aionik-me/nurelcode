import { test } from "node:test"
import assert from "node:assert/strict"
import { providerStatus, providerProbe } from "../src/providers-view.js"

const providers = {
  lan: { kind: "openai-compatible", contextSource: "llama.cpp", baseURL: "http://lan.invalid:8080/v1", parallelSlots: 2, models: { main: { id: "glm" } } },
  ollama: { kind: "ollama", baseURL: "http://ollama.invalid:11434/v1", models: { vision: { id: "qwen:35b" }, review: { id: "review:27b" } } },
  cloud: { kind: "openrouter", baseURL: "https://cloud.invalid/api/v1", models: {} },
}
const roster = { main: { id: "nurel", reference: "lan/main", slot: 0 }, coordinator: { id: "nurel", reference: "lan/main", slot: 0 },
  specialists: [{ id: "review", enabled: true, reference: "lan/review", slot: 1 }] }

test("missing data stays unknown, including Ollama loaded state and metrics", () => {
  const [lan, ollama, cloud] = providerStatus({ providers, roster, now: 1000 })
  assert.equal(lan.health, "unknown")
  assert.equal(lan.rate, undefined)
  assert.equal(lan.cache, undefined)
  assert.equal(lan.spend, undefined)
  assert.deepEqual(lan.slots, [{ n: 0, holder: "nurel", state: "unknown" }, { n: 1, holder: "review", state: "unknown" }])
  assert.deepEqual(ollama.models, [{ name: "qwen:35b", loaded: undefined }, { name: "review:27b", loaded: undefined }])
  assert.equal(cloud.health, "unknown")
})

test("only fresh same-task slot deltas contribute a complete measured generation rate", () => {
  const slot = (id, tokens) => ({ id, id_task: id + 10, is_processing: true, next_token: { has_next_token: true, n_decoded: tokens } })
  const sample = { at: 3000, slots: [slot(0, 140), slot(1, 260)], previous: { at: 1000, slots: [slot(0, 100), slot(1, 200)] } }
  const input = { providers, roster, now: 4000, slotSamples: { "http://lan.invalid:8080/slots": sample } }
  const lan = providerStatus(input)[0]
  assert.equal(lan.rate.value, 50)
  assert.match(lan.rate.definition, /generating|generation/)
  assert.equal(lan.health, "up")
  assert.deepEqual(lan.slots.map(item => item.state), ["busy", "busy"])
  assert.equal(providerStatus({ ...input, now: 7000 })[0].rate, undefined)
  sample.previous.slots[1].id_task = 999
  assert.equal(providerStatus(input)[0].rate, undefined, "partial aggregate is not the server's total")
})

test("processing slots without task IDs keep their occupancy without a rate or a render error", () => {
  const input = { providers, roster, now: 3000, slotSamples: { lan: {
    at: 3000, slots: [{ id: 0, is_processing: true, n_prompt_tokens_processed: 2048, next_token: { has_next_token: false } }],
    previous: { at: 2000, slots: [{ id: 0, is_processing: true, n_prompt_tokens_processed: 1024, next_token: { has_next_token: false } }] },
  } } }
  const lan = providerStatus(input)[0]
  assert.equal(lan.health, "up")
  assert.equal(lan.slots[0].state, "reading")
  assert.equal(lan.rate, undefined)
})

test("loaded/cold requires a fresh successful ps response; down health retains cause and time", () => {
  const input = { providers, roster, now: 5000, ollama: { ollama: { checkedAt: 4000, models: [{ name: "qwen:35b" }] } },
    health: { lan: { checkedAt: 4000, health: "down", error: "ECONNREFUSED" } } }
  const [lan, ollama] = providerStatus(input)
  assert.equal(lan.error, "ECONNREFUSED")
  assert.equal(lan.checkedAt, 4000)
  assert.equal(lan.health, "down")
  assert.deepEqual(ollama.models.map(item => item.loaded), [true, false])
  assert.equal(providerStatus({ ...input, now: 20000 })[1].models[0].loaded, undefined)
})

test("cache and reported visible-turn spend use explicit sources, including a real zero", () => {
  const usage = [
    { id: "m1", providerID: "lan", cost: 0.2 }, { id: "m1", providerID: "lan", cost: 0.2 },
    { id: "m2", providerID: "lan", cost: 0 }, { id: "bad", providerID: "lan", cost: NaN },
    { reference: "lan/main", endedAt: 1000, server: { cache_n: 90, prompt_n: 10 } },
    { id: "cloud1", providerID: "cloud", cost: 0 },
  ]
  const rows = providerStatus({ providers, roster, usage, now: 1000 })
  assert.equal(rows[0].cache.value, 0.9)
  assert.equal(rows[0].spend.value, 0.2)
  assert.match(rows[0].spend.definition, /visible/)
  assert.equal(rows[2].spend.value, 0)
  assert.equal(rows[1].spend, undefined)
})

test("an OpenRouter provider's cache share and spend come from its newest reply's own tokens and cost", () => {
  const reply = (id, created, read, input, cost) => ({ id, providerID: "cloud", role: "assistant", time: { created }, cost, tokens: { input, output: 40, reasoning: 0, cache: { read, write: 0 } } })
  const rows = providerStatus({ providers, roster, now: 5000, usage: [reply("old", 1000, 0, 900, 0.01), reply("new", 2000, 750, 200, 0.004), { id: "other", providerID: "lan", time: { created: 3000 }, tokens: { input: 10, cache: { read: 10, write: 0 } } }] })
  assert.equal(rows[2].cache.value, 750 / 950)
  assert.match(rows[2].cache.definition, /cache read/)
  assert.equal(rows[2].spend.value, 0.014)
  assert.equal(rows[0].cache, undefined, "a llama.cpp server's share needs its own counters")
})

test("probe is read-only, authenticated, cadence-aware, and never contacts cloud endpoints", async () => {
  const calls = []
  const configured = { ...providers, lan: { ...providers.lan, apiKeyEnv: "FIXTURE_TOKEN" } }
  const fetch = async (url, options) => {
    calls.push([url, options])
    return new Response(JSON.stringify(url.endsWith("/api/ps") ? { models: [{ name: "qwen:35b" }] } : { status: "ok", version: "0.40" }))
  }
  const first = await providerProbe({ providers: configured, fetch, now: 1000, env: { FIXTURE_TOKEN: "fixture-key" } })
  assert.equal(calls.length, 3)
  assert.ok(calls.every(([url, options]) => !url.includes("cloud.invalid") && options.method === "GET" && !options.body))
  assert.equal(calls.find(([url]) => url.includes("lan.invalid"))[1].headers.Authorization, "Bearer fixture-key")
  assert.equal(first.health.lan.health, "up")
  assert.equal(first.ollama.ollama.models.length, 1)
  await providerProbe({ providers: configured, fetch, now: 2000, previous: first, env: { FIXTURE_TOKEN: "fixture-key" } })
  assert.equal(calls.length, 3)
  await providerProbe({ providers: configured, fetch, now: 7000, previous: first, env: { FIXTURE_TOKEN: "fixture-key" } })
  assert.equal(calls.length, 4, "only Ollama ps is due after 6s")
})

test("probe failures are bounded observations and cancellation does not invent a down endpoint", async () => {
  const first = await providerProbe({ providers: { lan: providers.lan }, now: 1234, fetch: async () => { throw new Error("ECONNREFUSED") } })
  assert.deepEqual([first.health.lan.health, first.health.lan.checkedAt, first.health.lan.error], ["down", 1234, "ECONNREFUSED"])
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(providerProbe({ providers, signal: controller.signal, fetch: async () => assert.fail("cancelled probe contacted a provider") }), /abort/i)
})

test("a changed endpoint bypasses cadence and old health cannot describe its replacement", async () => {
  const previous = { health: { lan: { baseURL: providers.lan.baseURL, checkedAt: 1000, health: "up" } } }
  const changed = { lan: { ...providers.lan, baseURL: "http://replacement.invalid:8090/v1" } }
  assert.equal(providerStatus({ providers: changed, health: previous.health, now: 1500 })[0].health, "unknown")
  const calls = []
  await providerProbe({ providers: changed, previous, now: 1500, fetch: async url => { calls.push(url); return new Response("ok") } })
  assert.deepEqual(calls, ["http://replacement.invalid:8090/health"])
})

test("bad ps data cannot label a configured model cold; default model tags match", async () => {
  const first = await providerProbe({ providers: { ollama: providers.ollama }, now: 1000, fetch: async url => new Response(url.endsWith("/api/ps") ? "x".repeat(1024 * 1024 + 1) : "ok") })
  assert.match(first.ollama.ollama.error, /exceeds 1 MiB/)
  assert.equal(providerStatus({ providers, ollama: first.ollama, now: 1000 })[1].models[0].loaded, undefined)
  const configured = { ollama: { ...providers.ollama, models: { plain: { id: "qwen" } } } }
  assert.equal(providerStatus({ providers: configured, ollama: { ollama: { checkedAt: 1000, models: [{ name: "qwen:latest" }] } }, now: 1000 })[0].models[0].loaded, true)
})

test("an idle sidebar's slower slot samples stay current within the caller's slot age", () => {
  const sample = { at: 1000, slots: [{ id: 0, is_processing: false }, { id: 1, id_task: 3, is_processing: true, next_token: { has_next_token: true, n_decoded: 40 } }] }
  const input = { providers, roster, now: 6500, slotSamples: { "http://lan.invalid:8080/slots": sample } }
  assert.deepEqual(providerStatus(input)[0].slots.map(item => item.state), ["unknown", "unknown"], "default 3 s")
  assert.deepEqual(providerStatus({ ...input, slotAge: 8000 })[0].slots.map(item => item.state), ["free", "busy"])
  assert.deepEqual(providerStatus({ ...input, slotAge: 8000, now: 9500 })[0].slots.map(item => item.state), ["unknown", "unknown"])
})

test("a longer slot age keeps lane occupancy but never extends rate freshness past 3 s", () => {
  const slot = (id, tokens) => ({ id, id_task: id + 10, is_processing: true, next_token: { has_next_token: true, n_decoded: tokens } })
  const sample = { at: 3000, slots: [slot(0, 140), slot(1, 260)], previous: { at: 1000, slots: [slot(0, 100), slot(1, 200)] } }
  const input = { providers, roster, slotAge: 8000, slotSamples: { "http://lan.invalid:8080/slots": sample } }
  assert.equal(providerStatus({ ...input, now: 5500 })[0].rate.value, 50)
  const later = providerStatus({ ...input, now: 8500 })[0]
  assert.deepEqual(later.slots.map(item => item.state), ["busy", "busy"])
  assert.equal(later.rate, undefined)
})

test("several aliases of one Ollama model list it once", () => {
  const aliased = { ollama: { ...providers.ollama, models: { vision: { id: "qwen:35b" }, review: { id: "review:27b" }, helper: { id: "qwen:35b" } } } }
  assert.deepEqual(providerStatus({ providers: aliased, roster, now: 1000 })[0].models.map((model) => model.name), ["qwen:35b", "review:27b"])
})

test("each server's state is the newer of the launch's connection record and this view's probe, a loading one loading", () => {
  const servers = {
    lan: providers.lan,
    vllm: { kind: "openai-compatible", baseURL: "http://vllm.invalid:8002/v1", models: {} },
    gateway: { kind: "nurel", baseURL: "http://gw.invalid:8088/v1", models: { coder: { id: "@coder", gateway: { role: "coder", state: "ready" } },
      qwen36: { id: "qwen36", gateway: { state: "ready" } }, swift: { id: "swift", gateway: { state: "standby" } }, glm: { id: "glm", gateway: { state: "offline" } } } },
    cloud: providers.cloud,
  }
  const connections = {
    "lan.invalid:8080": { state: "loading", since: 1000, checked: 9000 },
    "vllm.invalid:8002": { state: "unreachable", since: 2000, checked: 9000, reason: "http://vllm.invalid:8002/v1/models: HTTP 502" },
    "gw.invalid:8088": { state: "ready", since: 2000, checked: 9000, counts: { ready: 6, standby: 6, unavailable: 2 } },
    "cloud.invalid": { state: "unchecked", since: 0 },
  }
  const status = (extra = {}) => Object.fromEntries(providerStatus({ providers: servers, roster, now: 10000, connections, ...extra }).map((item) => [item.id, item]))
  const now = status()
  assert.deepEqual([now.lan.state, now.lan.since, now.lan.health], ["loading", 1000, "unknown"], "loading, not down, while its health answers 503")
  assert.deepEqual([now.vllm.state, now.vllm.health, now.vllm.error], ["unreachable", "down", "http://vllm.invalid:8002/v1/models: HTTP 502"])
  assert.deepEqual([now.gateway.state, now.gateway.counts], ["ready", { ready: 6, standby: 6, unavailable: 2 }], "a gateway counts its models by state, from its connect document")
  assert.deepEqual([now.cloud.state, now.cloud.health], ["unchecked", "unknown"], "a cloud server is never asked")
  // The view's own probe, newer than the record's check, says the server is back.
  const back = status({ health: { vllm: { baseURL: servers.vllm.baseURL, checkedAt: 9500, health: "up" }, lan: { baseURL: servers.lan.baseURL, checkedAt: 9500, health: "down", error: "HTTP 503" } } })
  assert.deepEqual([back.vllm.state, back.vllm.error, back.lan.state], ["ready", undefined, "loading"])
  const stale = status({ health: { vllm: { baseURL: servers.vllm.baseURL, checkedAt: 8000, health: "up" } } })
  assert.equal(stale.vllm.state, "unreachable", "an older probe does not hide a newer failed check")
  // Without a record (a launch that checks nothing) a gateway counts what model sync keeps in the registry.
  const bare = Object.fromEntries(providerStatus({ providers: servers, roster, now: 10000 }).map((item) => [item.id, item]))
  assert.deepEqual([bare.gateway.counts, bare.vllm.state], [{ ready: 1, standby: 1, unavailable: 1 }, "unchecked"])
})

test("an OpenAI-compatible server is probed by its model list, unless its key is not here", async () => {
  const seen = []
  const transport = async (url) => {
    seen.push(url)
    return new Response(JSON.stringify({ data: [] }), { status: 200 })
  }
  const servers = { vllm: { kind: "openai-compatible", baseURL: "http://vllm.invalid:8002/v1/", models: {} },
    keyed: { kind: "openai-compatible", baseURL: "http://keyed.invalid:8003/v1", apiKeyEnv: "KEYED_TEST_KEY", models: {} } }
  const result = await providerProbe({ providers: servers, fetch: transport, now: 1000, env: {} })
  assert.deepEqual(seen, ["http://vllm.invalid:8002/v1/models"])
  assert.equal(result.health.vllm.health, "up")
  assert.equal(result.health.keyed, undefined, "the launch's checks speak for it")
})
