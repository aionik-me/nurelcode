import { createInterface } from "node:readline"

const mode = process.argv[2]
const cancelled = new Set()
const timers = new Set()
const write = (message) => process.stdout.write(JSON.stringify(message) + "\n")
const reply = (id, result) => write({ jsonrpc: "2.0", id, result })
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line)
  if (message.method === "initialize") {
    if (mode === "startup-hang") continue
    reply(message.id, { protocolVersion: mode === "wrong-protocol" ? "old" : "2025-06-18", serverInfo: { name: "rea-fixture", version: "6.4.0" }, capabilities: { tools: {} } })
  }
  if (message.method === "notifications/cancelled") cancelled.add(message.params.requestId)
  if (message.method === "tools/list") {
    if (mode === "catalog-large") {
      const page = Number(message.params.cursor ?? 0)
      reply(message.id, { tools: [{ name: `tool_${page}`, description: "x".repeat(600), inputSchema: { type: "object" } }], nextCursor: String(page + 1) })
      continue
    }
    const tool = { name: message.params.cursor ? "analyze_function" : "binary_session", inputSchema: { type: "object", properties: {} } }
    reply(message.id, { tools: [tool], ...(!message.params.cursor || mode === "cursor-loop" ? { nextCursor: "second" } : {}) })
  }
  if (message.method !== "tools/call") continue
  const name = message.params.name
  if (name === "close_binary") {
    for (const timer of timers) clearTimeout(timer)
    reply(message.id, { content: [{ type: "text", text: "closed" }], ...(mode === "cleanup-error" ? { isError: true } : {}) })
    continue
  }
  if (name === "hang") continue
  if (name === "delay") {
    const timer = setTimeout(() => {
      timers.delete(timer)
      if (!cancelled.has(message.id)) reply(message.id, { content: [{ type: "text", text: "done" }] })
    }, 100)
    timers.add(timer)
    continue
  }
  if (name === "invalid-json") { process.stdout.write("this is not json\n"); continue }
  if (name === "oversized") { process.stdout.write("x".repeat(2049)); continue }
  if (name === "partial") { process.stdout.end('{"jsonrpc":'); continue }
  if (name === "rpc-error") { write({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "typed invalid input", data: { field: "path" } } }); continue }
  if (name === "tool-error") { reply(message.id, { isError: true, content: [{ type: "text", text: '{"error":{"code":"provider_unavailable"}}' }] }); continue }
  if (name === "progress") {
    for (const progress of [0, 1, 1, 0, 2]) write({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: message.params._meta.progressToken, progress, message: "analyzing" } })
  }
  const result = { jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "m² 日本語" }], structuredContent: { evidence_id: "ev_fixture", normalized_result: { target: message.params.arguments.path ?? "same" } } } }
  const bytes = Buffer.from(JSON.stringify(result) + "\n")
  // Actual pipe fragmentation across multibyte UTF-8 characters.
  for (let offset = 0; offset < bytes.length; offset += 3) process.stdout.write(bytes.subarray(offset, offset + 3))
}
for (const timer of timers) clearTimeout(timer)
