import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { createReaClient } from "../src/rea-client.js"

const command = (mode = "normal") => [process.execPath, fileURLToPath(new URL("./fixtures/rea-stdio.js", import.meta.url)), mode]
const connect = (options = {}) => createReaClient({ command: command(), timeoutMs: 2000, startupTimeoutMs: 2000, closeTimeoutMs: 1000, ...options })

test("REA bounds the whole paginated catalog, not just each individual response", async (t) => {
  const client = await connect({ command: command("catalog-large"), maxMessageBytes: 1024 })
  t.after(() => client.close())
  await assert.rejects(client.listTools(), /aggregate byte bound/)
  assert.equal((await client.close()).processExited, true)
})

test("REA initializes, reads every catalog page, preserves fragmented Unicode and canonical evidence", async (t) => {
  const client = await connect()
  t.after(() => client.close())
  assert.deepEqual(client.identity, { name: "rea-fixture", version: "6.4.0" })
  assert.deepEqual((await client.listTools()).map((tool) => tool.name), ["binary_session", "analyze_function"])
  const result = await client.callTool("inspect", { path: "/target/app" })
  assert.equal(result.content[0].text, "m² 日本語")
  assert.equal(result.structuredContent.normalized_result.target, "/target/app")
  assert.equal(result.structuredContent.evidence_id, "ev_fixture")
  const closed = await client.close()
  assert.equal(closed.processExited, true)
  assert.equal(closed.providerCleanup, "acknowledged")
  assert.equal(closed.exit.code, 0)
  assert.deepEqual(await client.close(), closed)
})

test("REA progress is request-scoped and monotonic; an observer error cannot break analysis", async (t) => {
  const client = await connect()
  t.after(() => client.close())
  const observed = []
  const result = await client.callTool("progress", {}, { onProgress(value) { observed.push(value.progress); if (value.progress === 1) throw new Error("UI observer failed") } })
  assert.deepEqual(observed, [0, 1, 2])
  assert.equal(result.content[0].text, "m² 日本語")
})

test("a connection refuses overlapping stateful tools while separate investigations stay independent", async (t) => {
  const first = await connect()
  const second = await connect()
  t.after(() => Promise.all([first.close(), second.close()]))
  const running = first.callTool("delay", {})
  await assert.rejects(first.callTool("inspect", {}), { code: "REA_BUSY" })
  assert.equal((await second.callTool("inspect", { path: "another" })).structuredContent.normalized_result.target, "another")
  await running
})

for (const kind of ["cancel", "timeout"]) test(`REA ${kind} does not claim settlement and requires close before another call`, async (t) => {
  const client = await connect()
  t.after(() => client.close())
  const abort = new AbortController()
  const running = client.callTool("hang", {}, { signal: abort.signal, timeoutMs: kind === "timeout" ? 30 : 2000 })
  const rejected = assert.rejects(running, (error) => error.code === (kind === "timeout" ? "REA_TIMEOUT" : "REA_CANCELLED") && error.requiresClose === true)
  if (kind === "cancel") abort.abort()
  await rejected
  await assert.rejects(client.callTool("inspect", {}), /settlement is unverified/)
  const closed = await client.close()
  assert.equal(closed.processExited, true)
  assert.equal(closed.providerCleanup, "acknowledged", "recovery can drain the same connection after cancellation")
})

test("an already-aborted call does not poison a usable connection", async (t) => {
  const client = await connect()
  t.after(() => client.close())
  await assert.rejects(client.callTool("inspect", {}, { signal: AbortSignal.abort() }), { code: "REA_CANCELLED" })
  assert.equal((await client.callTool("inspect", {})).isError, undefined)
})

test("REA returns typed tool failures intact and exposes RPC diagnostics separately", async (t) => {
  const client = await connect()
  t.after(() => client.close())
  const result = await client.callTool("tool-error", {})
  assert.equal(result.isError, true)
  assert.equal(JSON.parse(result.content[0].text).error.code, "provider_unavailable")
  await assert.rejects(client.callTool("rpc-error", {}), (error) => error.code === "REA_RPC" && error.rpc.code === -32602 && error.rpc.data.field === "path")
})

for (const name of ["invalid-json", "oversized", "partial"]) test(`REA rejects ${name} protocol output within its bound`, async (t) => {
  const client = await connect({ maxMessageBytes: 1024 })
  t.after(() => client.close())
  await assert.rejects(client.callTool(name, {}), (error) => ["REA_PROTOCOL", "REA_MESSAGE_TOO_LARGE"].includes(error.code))
  assert.equal((await client.close()).processExited, true)
})

test("catalog cursor loops are rejected rather than fetching forever", async (t) => {
  const client = await connect({ command: command("cursor-loop") })
  t.after(() => client.close())
  await assert.rejects(client.listTools(), { code: "REA_PROTOCOL" })
})

test("startup rejection or timeout reaps only the client's own process", async () => {
  for (const mode of ["wrong-protocol", "startup-hang"]) {
    await assert.rejects(connect({ command: command(mode), startupTimeoutMs: mode === "startup-hang" ? 30 : 2000 }), (error) => {
      assert.equal(error.cleanup.processExited, true)
      assert.equal(error.cleanup.providerCleanup, "unknown")
      return ["REA_PROTOCOL", "REA_TIMEOUT"].includes(error.code)
    })
  }
  await assert.rejects(connect({ command: ["/nonexistent/nurel-rea-fixture"] }), (error) => error.code === "REA_PROCESS" && error.cleanup.processExited)
})

test("a failed provider close never becomes a successful cleanup claim", async () => {
  const client = await connect({ command: command("cleanup-error") })
  const result = await client.close()
  assert.equal(result.processExited, true)
  assert.equal(result.providerCleanup, "unknown")
  assert.match(result.cleanupError, /did not acknowledge/)
})

test("oversized outgoing arguments fail locally without poisoning the connection", async (t) => {
  const client = await connect({ maxMessageBytes: 1024 })
  t.after(() => client.close())
  await assert.rejects(client.callTool("inspect", { data: "x".repeat(2048) }), { code: "REA_MESSAGE_TOO_LARGE" })
  assert.equal((await client.callTool("inspect", {})).content[0].text, "m² 日本語")
})
