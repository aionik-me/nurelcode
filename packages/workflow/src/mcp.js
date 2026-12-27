import { createInterface } from "node:readline"
import { parseArgs } from "node:util"
import { pathToFileURL } from "node:url"
import { loadRegistry, projectReader } from "./registry.js"
import { callSpecialist } from "./endpoints.js"

// The enabled text and vision helpers, one tool each. An image helper backs the image plugin's
// workflow_image instead (src/media-plugin.js), which the plugin catalog gives agents while it is ready.
export function tools(registry) {
  return Object.entries(registry.specialists)
    .filter(([, item]) => item.enabled && !["agent", "image"].includes(item.kind))
    .map(([id, item]) => ({
      name: `specialist_${id.replaceAll("-", "_")}`,
      description: `${item.description ?? id} Uses ${item.model}. ${item.kind === "vision" ? "image_path must refer to a PNG, JPEG, or WebP inside the workspace." : ""}`,
      inputSchema: {
        type: "object",
        properties: { prompt: { type: "string", minLength: 1, maxLength: 100000 }, ...(item.kind === "vision" ? { image_path: { type: "string", minLength: 1 } } : {}) },
        required: item.kind === "vision" ? ["prompt", "image_path"] : ["prompt"],
        additionalProperties: false,
      },
    }))
}

// MCP stdio uses one JSON-RPC message per line. stdout is protocol-only.
// This small server implements tools only; it advertises no other capabilities.
export async function dispatch(message, registry, workspace) {
  if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string")
    return { jsonrpc: "2.0", id: message?.id ?? null, error: { code: -32600, message: "Invalid Request" } }
  if (message.id === undefined) return undefined
  const reply = (result) => ({ jsonrpc: "2.0", id: message.id, result })
  if (message.method === "initialize")
    return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "nurel-workflow", version: "0.1.0" } })
  if (message.method === "ping") return reply({})
  if (message.method === "tools/list") return reply({ tools: tools(registry) })
  if (message.method !== "tools/call")
    return { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }
  const entry = tools(registry).find((item) => item.name === message.params?.name)
  if (!entry) return { jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "Unknown or disabled tool" } }
  const id = Object.keys(registry.specialists).find((id) => `specialist_${id.replaceAll("-", "_")}` === entry.name)
  try {
    const args = message.params.arguments
    if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).some((key) => !Object.hasOwn(entry.inputSchema.properties, key)))
      throw new Error("Invalid tool arguments")
    return reply(await callSpecialist(registry, id, args, workspace))
  } catch (error) {
    return reply({ isError: true, content: [{ type: "text", text: error.message }] })
  }
}

async function main() {
  const { values } = parseArgs({ options: { registry: { type: "string" }, workspace: { type: "string" } } })
  if (!values.registry || !values.workspace) throw new Error("--registry and --workspace are required")
  const registry = await loadRegistry(values.registry, values.workspace)
  // Effort hot-reloads, as this project chose it; a registry mid-edit keeps the last valid one.
  const read = projectReader(values.registry, values.workspace)
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    if (!line.trim()) continue
    const message = parseMessage(line)
    if (message === undefined) {
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`)
      continue
    }
    // The project's view as saved now decides effort: one it leaves out is none, not the launch's. Only
    // a registry never read since launch keeps the launch's.
    const current = await read()
    // Every request receives a reply with its own id, even after an internal failure.
    const result = await dispatch(message, { ...registry, effort: current ? current.effort : registry.effort }, values.workspace)
      .catch((error) => message?.id === undefined ? undefined : { jsonrpc: "2.0", id: message.id, error: { code: -32603, message: error.message } })
    if (result) process.stdout.write(`${JSON.stringify(result)}\n`)
  }
}

function parseMessage(line) {
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1 })
