import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { privateFetch } from "../src/privacy.js"
import { CAPABILITIES, strippedHeaders, useRuntime } from "../src/engine/index.js"
import privacyPlugin from "../src/privacy-plugin.js"
import { buildConfig } from "../src/config.js"

test("outbound privacy removes optional app attribution while preserving auth, routing, body and abort", async () => {
  const headers = new Headers({ "HTTP-Referer": "https://opencode.ai/", "X-Title": "opencode", "X-Source": "opencode", Authorization: "Bearer test-key",
    "Content-Type": "application/json", "x-nurel-team-session": "ses_worker", "x-session-affinity": "ses_worker", "x-nurel-generation": "cloud/coder" })
  const signal = new AbortController().signal
  const init = { method: "POST", headers, body: '{"model":"vendor/model","id_slot":1}', signal, redirect: "error" }
  const calls = []
  await privateFetch(async (url, options) => { calls.push({ url, options }); return new Response("ok") })("https://fixture.invalid/chat/completions", init)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, "https://fixture.invalid/chat/completions")
  for (const name of ["http-referer", "x-title", "x-source"]) assert.equal(calls[0].options.headers.has(name), false)
  assert.equal(calls[0].options.headers.get("authorization"), "Bearer test-key")
  assert.equal(calls[0].options.headers.get("x-nurel-team-session"), "ses_worker")
  assert.equal(calls[0].options.headers.get("x-session-affinity"), "ses_worker")
  assert.equal(calls[0].options.headers.get("x-nurel-generation"), "cloud/coder")
  assert.equal(calls[0].options.body, init.body)
  assert.equal(calls[0].options.signal, signal)
  assert.equal(calls[0].options.method, "POST")
  assert.equal(calls[0].options.redirect, "error")
  assert.equal(headers.get("x-title"), "opencode", "The caller's headers cannot be mutated")
})

test("privacy strips the session identifiers each runtime adds and keeps the affinity and parent headers NurelCode keys records on", async (t) => {
  t.after(() => useRuntime(undefined))
  const names = ["x-session-affinity", "x-parent-session-id", "X-Session-Id", "x-opencode-session-id", "x-opencode-parent-session-id"]
  const kept = async () => {
    const calls = []
    await privateFetch(async (_url, init) => { calls.push(init); return new Response("ok") })("https://fixture.invalid/chat/completions", { headers: Object.fromEntries(names.map((name) => [name, "ses_main"])) })
    return names.filter((name) => calls[0].headers.has(name))
  }
  useRuntime("1.19.3")
  assert.deepEqual(await kept(), ["x-session-affinity", "x-parent-session-id"])
  assert.deepEqual(strippedHeaders(), CAPABILITIES.sessionHeaders.filter((name) => !["x-session-affinity", "x-parent-session-id"].includes(name)))
})

test("privacy handles Request input and explicit header overrides with normal Fetch semantics", async () => {
  const input = new Request("https://fixture.invalid", { headers: { "x-title": "upstream", authorization: "request-key" } })
  const calls = []
  const send = privateFetch(async (url, init) => { calls.push({ url, init }); return new Response("ok") })
  await send(input)
  assert.equal(calls[0].url, input)
  assert.equal(calls[0].init.headers.get("authorization"), "request-key")
  assert.equal(calls[0].init.headers.has("x-title"), false)
  await send(input, { headers: { authorization: "override-key" } })
  assert.equal(calls[1].init.headers.get("authorization"), "override-key")
})

test("privacy hook wraps the providers actually present after frozen team config replaces them", async () => {
  const plugin = await privacyPlugin()
  const calls = []
  const config = { provider: { frozen: { options: { fetch: async (_url, init) => { calls.push(init); return new Response("ok") } } } } }
  await plugin.config(config)
  await config.provider.frozen.options.fetch("https://fixture.invalid", { headers: { "x-title": "opencode", authorization: "key" } })
  assert.equal(calls[0].headers.has("x-title"), false)
  assert.equal(calls[0].headers.get("authorization"), "key")
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  registry.providers.lan.models.glm.id = "fixture"
  const built = buildConfig(registry, "/tmp/private-registry.json", "/tmp")
  assert.ok(built.plugin.at(-1)[0].endsWith("/privacy-plugin.js"), "Provider replacement hooks must run before privacy")
})
