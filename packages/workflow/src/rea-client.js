import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { TextDecoder } from "node:util"

// Optional REA transport. Importing this module starts nothing and changes no
// harness configuration. The caller owns one connection per investigation.
export async function createReaClient(options) {
  if (!Array.isArray(options?.command) || !options.command.length || options.command.some((item) => typeof item !== "string" || !item || item.includes("\0")))
    throw new Error("REA requires an explicit executable command vector")
  const timeoutMs = bounded(options.timeoutMs ?? 60000, 1, 3600000, "request timeout")
  const startupTimeoutMs = bounded(options.startupTimeoutMs ?? 15000, 1, 3600000, "startup timeout")
  const closeTimeoutMs = bounded(options.closeTimeoutMs ?? 5000, 1, 120000, "close timeout")
  const maxMessageBytes = bounded(options.maxMessageBytes ?? 10 * 1024 * 1024, 1024, 64 * 1024 * 1024, "message bound")
  const child = spawn(options.command[0], options.command.slice(1), { cwd: options.cwd, env: options.env ?? process.env, stdio: ["pipe", "pipe", "pipe"], shell: false })
  const pending = new Map()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  const fragments = []
  let bytes = 0
  let sequence = 0
  let failure
  let identity
  let busy = false
  let closing
  let closed
  let stderr = Buffer.alloc(0)
  const exited = new Promise((resolve) => {
    child.once("close", (code, signal) => { closed = { code, signal }; fail(problem("REA process exited", "REA_EXITED")); resolve(closed) })
  })
  const fail = (error) => {
    failure ??= error
    for (const record of [...pending.values()]) record.finish(error)
  }
  child.on("error", (error) => fail(problem(`Cannot start REA: ${error.message}`, "REA_PROCESS")))
  child.stdin.on("error", (error) => fail(problem(`REA input failed: ${error.message}`, "REA_TRANSPORT")))
  child.stdout.on("error", (error) => fail(problem(`REA output failed: ${error.message}`, "REA_TRANSPORT")))
  child.stderr.on("data", (chunk) => { stderr = Buffer.concat([stderr, chunk]).subarray(-16384) })
  const send = (message) => {
    const wire = JSON.stringify(message) + "\n"
    if (Buffer.byteLength(wire) > maxMessageBytes) throw problem("REA request exceeds its message bound", "REA_MESSAGE_TOO_LARGE")
    if (child.stdin.destroyed || child.stdin.writableEnded) throw problem("REA input is closed", "REA_TRANSPORT")
    child.stdin.write(wire)
  }
  const receive = (message) => {
    if (!message || message.jsonrpc !== "2.0" || typeof message !== "object" || Array.isArray(message)) throw problem("Invalid REA JSON-RPC envelope", "REA_PROTOCOL")
    if (typeof message.method === "string") {
      if (message.id !== undefined) {
        send(message.method === "ping" ? { jsonrpc: "2.0", id: message.id, result: {} }
          : { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Client method is not supported" } })
      } else if (message.method === "notifications/progress") {
        const record = [...pending.values()].find((entry) => entry.token === message.params?.progressToken)
        if (record && Number.isFinite(message.params.progress) && message.params.progress > record.progress) {
          record.progress = message.params.progress
          try { record.onProgress?.(message.params) } catch { /* UI observers cannot break the protocol. */ }
        }
      }
      return
    }
    const record = pending.get(message.id)
    if (!record) return // A cancelled request can still deliver its final reply.
    if (Object.hasOwn(message, "error") === Object.hasOwn(message, "result")) throw problem("Invalid REA response envelope", "REA_PROTOCOL")
    if (message.error) {
      const error = problem(message.error.message ?? "REA RPC failed", "REA_RPC")
      error.rpc = message.error
      record.finish(error)
    } else record.finish(undefined, message.result)
  }
  child.stdout.on("data", (chunk) => {
    if (closed) return
    try {
      for (let offset = 0; offset < chunk.length;) {
        const newline = chunk.indexOf(10, offset)
        const end = newline < 0 ? chunk.length : newline
        const part = chunk.subarray(offset, end)
        bytes += part.length
        if (bytes > maxMessageBytes) throw problem("REA response exceeds its message bound", "REA_MESSAGE_TOO_LARGE")
        if (part.length) fragments.push(part)
        if (newline < 0) break
        const line = decoder.decode(Buffer.concat(fragments, bytes))
        fragments.length = 0
        bytes = 0
        if (line.trim()) receive(JSON.parse(line))
        offset = end + 1
      }
    } catch (error) { fail(error.code ? error : problem(`Invalid REA protocol output: ${error.message}`, "REA_PROTOCOL")) }
  })
  child.stdout.on("end", () => {
    if (bytes) fail(problem("REA ended inside a JSON-RPC message", "REA_PROTOCOL"))
    else if (!closing) fail(problem("REA output ended", "REA_TRANSPORT"))
  })
  const request = (method, params, settings = {}, recovery = false) => new Promise((resolve, reject) => {
    if (failure && !recovery) return reject(failure)
    if (closed || closing && !recovery) return reject(problem("REA connection is closing", "REA_CLOSED"))
    if (pending.size >= 32) return reject(problem("REA connection has too many pending requests", "REA_BUSY"))
    const signal = settings.signal
    if (signal?.aborted) return reject(problem("REA request cancelled before sending", "REA_CANCELLED"))
    const deadline = bounded(settings.timeoutMs ?? timeoutMs, 1, 3600000, "request timeout")
    const id = ++sequence
    const token = randomUUID()
    let timer
    const finish = (error, result) => {
      if (!pending.delete(id)) return
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
      error ? reject(error) : resolve(result)
    }
    const cancel = (code, message) => {
      const error = problem(message, code)
      error.requiresClose = true
      try { send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: message } }) } catch {}
      finish(error)
      fail(error) // A rejected promise does not establish provider settlement.
    }
    const abort = () => cancel("REA_CANCELLED", "REA request cancelled; provider settlement is unverified")
    pending.set(id, { finish, token, progress: -Infinity, onProgress: settings.onProgress ?? options.onProgress })
    signal?.addEventListener("abort", abort, { once: true })
    timer = setTimeout(() => cancel("REA_TIMEOUT", "REA request deadline exceeded; provider settlement is unverified"), deadline)
    try { send({ jsonrpc: "2.0", id, method, params: { ...params, ...(method === "tools/call" ? { _meta: { progressToken: token } } : {}) } }) }
    catch (error) { finish(error) }
  })
  const waitExit = async (milliseconds) => {
    let timer
    try { return await Promise.race([exited.then(() => true), new Promise((resolve) => { timer = setTimeout(() => resolve(false), milliseconds) })]) }
    finally { clearTimeout(timer) }
  }
  const close = () => closing ??= (async () => {
    let providerCleanup = "unknown"
    let cleanupError
    if (identity && !closed) {
      try {
        const result = await request("tools/call", { name: "close_binary", arguments: {} }, { timeoutMs: closeTimeoutMs }, true)
        if (result?.isError !== true && Array.isArray(result?.content)) providerCleanup = "acknowledged"
        else cleanupError = "REA did not acknowledge provider cleanup"
      } catch (error) { cleanupError = error.message }
    }
    child.stdin.end()
    if (!await waitExit(250)) child.kill("SIGTERM")
    if (!await waitExit(1000)) child.kill("SIGKILL")
    const processExited = await waitExit(1000)
    return { processExited, exit: closed ?? null, providerCleanup, ...(cleanupError ? { cleanupError } : {}), stderr: stderr.toString("utf8") }
  })()
  try {
    const response = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "nurelcode-rea", version: "0.1.0" } }, { timeoutMs: startupTimeoutMs })
    if (response?.protocolVersion !== "2025-06-18" || !response.serverInfo || typeof response.serverInfo.name !== "string" || !response.capabilities?.tools)
      throw problem("REA did not negotiate the required MCP tools protocol", "REA_PROTOCOL")
    identity = response.serverInfo
    send({ jsonrpc: "2.0", method: "notifications/initialized" })
  } catch (error) {
    error.cleanup = await close()
    throw error
  }
  return {
    identity, pid: child.pid,
    async listTools(settings) {
      const tools = []
      const cursors = new Set()
      let catalogBytes = 0
      let cursor
      do {
        if (cursors.size >= 64) throw problem("REA tools catalog has too many pages", "REA_MESSAGE_TOO_LARGE")
        const result = await request("tools/list", cursor ? { cursor } : {}, settings)
        if (!Array.isArray(result?.tools) || result.tools.some((tool) => typeof tool?.name !== "string" || !tool.inputSchema)) throw problem("Invalid REA tools catalog", "REA_PROTOCOL")
        catalogBytes += Buffer.byteLength(JSON.stringify(result.tools))
        if (catalogBytes > maxMessageBytes) throw problem("REA tools catalog exceeds its aggregate byte bound", "REA_MESSAGE_TOO_LARGE")
        tools.push(...result.tools)
        if (tools.length > 4096) throw problem("REA tools catalog exceeds its bound", "REA_MESSAGE_TOO_LARGE")
        cursor = result.nextCursor
        if (cursor !== undefined && (typeof cursor !== "string" || !cursor || cursors.has(cursor))) throw problem("Invalid REA tools cursor", "REA_PROTOCOL")
        if (cursor) cursors.add(cursor)
      } while (cursor)
      if (new Set(tools.map((tool) => tool.name)).size !== tools.length) throw problem("Duplicate REA tool name", "REA_PROTOCOL")
      return tools
    },
    async callTool(name, args, settings) {
      if (busy) throw problem("REA connection already has an active tool; use a separate investigation for parallel work", "REA_BUSY")
      if (typeof name !== "string" || !name || !args || typeof args !== "object" || Array.isArray(args)) throw new Error("Invalid REA tool call")
      busy = true
      try {
        const result = await request("tools/call", { name, arguments: args }, settings)
        if (!Array.isArray(result?.content)) throw problem("Invalid REA tool result", "REA_PROTOCOL")
        return result // Keep structuredContent and typed tool failures intact.
      } finally { busy = false }
    },
    close,
  }
}

function bounded(value, minimum, maximum, label) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error(`Invalid REA ${label}`)
  return value
}

function problem(message, code) {
  return Object.assign(new Error(message), { code })
}
