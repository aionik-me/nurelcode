import net from "node:net"
import { networkInterfaces } from "node:os"
import { gatewayHello } from "./nurel-connect.js"
import { timedFetch } from "./timeout-signal.js"

// Finding model servers on the local network for setup and nurelcode scan: each host in a range
// is tried on the ports model servers usually listen on, first with a bare TCP connection (most
// hosts and ports refuse or time out at once), then with GET /nurel/v1/hello (a nurel gateway
// answers it without a key) and GET /v1/models (GET /api/tags for Ollama). Nothing is ever sent
// but those reads, and no key: a server that wants one answers 401 and is reported as needing a key.

// llama.cpp 8080, vLLM 8000, SGLang 30000, Ollama 11434, LM Studio 1234, a nurel gateway 8088, and
// their usual neighbours.
export const SCAN_PORTS = [8000, 8001, 8002, 8003, 8080, 8081, 8082, 8083, 8088, 8090, 11434, 30000, 1234]
const MAX_HOSTS = 1024

// "192.168.1.0/24", "192.168.1.20-40", "192.168.1.5" or a comma-separated list of those.
export function parseRange(text) {
  const hosts = String(text).split(",").map((part) => part.trim()).filter(Boolean).flatMap(rangeHosts)
  if (!hosts.length) throw new Error("Give a range such as 192.168.1.0/24, 192.168.1.20-40 or 192.168.1.5")
  if (hosts.length > MAX_HOSTS) throw new Error(`That range has ${hosts.length} addresses; scan at most ${MAX_HOSTS} (a /22) at a time`)
  return [...new Set(hosts)]
}

function rangeHosts(part) {
  const cidr = /^(\d+\.\d+\.\d+\.\d+)\/(\d+)$/.exec(part)
  if (cidr) {
    const bits = Number(cidr[2])
    if (bits < 22 || bits > 32) throw new Error(`Use a /22 to /32 range, not /${bits}`)
    // Bitwise operators work in signed 32 bits: >>> 0 keeps addresses above 127.255.255.255 positive.
    const base = (toNumber(cidr[1]) & (bits === 32 ? 0xffffffff : (0xffffffff << (32 - bits)) >>> 0)) >>> 0
    const size = 2 ** (32 - bits)
    // A network's first and last addresses are not hosts, except in a /31 or /32.
    return Array.from({ length: size }, (_, index) => base + index).filter((value, index) => size <= 2 || (index > 0 && index < size - 1)).map(toAddress)
  }
  const span = /^(\d+\.\d+\.\d+)\.(\d+)-(\d+)$/.exec(part)
  if (span) {
    const [from, to] = [Number(span[2]), Number(span[3])]
    if (from > to || to > 255) throw new Error(`${part} is not a range of addresses`)
    return Array.from({ length: to - from + 1 }, (_, index) => `${span[1]}.${from + index}`)
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(part)) return [toAddress(toNumber(part))]
  throw new Error(`${part} is not an address or range`)
}

function toNumber(address) {
  const parts = address.split(".").map(Number)
  if (parts.length !== 4 || parts.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) throw new Error(`${address} is not an IPv4 address`)
  return parts.reduce((total, value) => total * 256 + value, 0)
}

const toAddress = (value) => [24, 16, 8, 0].map((shift) => Math.floor(value / 2 ** shift) % 256).join(".")

// The /24 of each private IPv4 address of this machine (10/8, 172.16/12, 192.168/16), to offer as the range to scan.
export function localRanges(interfaces = networkInterfaces()) {
  const addresses = Object.values(interfaces).flat().filter((item) => item && item.family === "IPv4" && !item.internal && /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(item.address))
  return [...new Set(addresses.map((item) => `${item.address.split(".").slice(0, 3).join(".")}.0/24`))]
}

// The model servers that answered, sorted by host and port: { url, host, port, kind, models, needsKey },
// and gateway ({ id, name }) for a nurel gateway.
export async function scanRange(hosts, { ports = SCAN_PORTS, connectMs = 400, readMs = 2500, concurrency = 128, transport = fetch, connect = tcpOpen, onProgress } = {}) {
  const targets = hosts.flatMap((host) => ports.map((port) => ({ host, port })))
  const open = []
  const slow = []
  const pass = async (list, ms, progress) => {
    let next = 0
    const worker = async () => {
      while (next < list.length) {
        const target = list[next++]
        const result = await connect(target.host, target.port, ms)
        if (result) open.push(target)
        if (result === null) slow.push(target)
        progress?.()
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, worker))
  }
  let done = 0
  await pass(targets, connectMs, () => onProgress?.(++done, targets.length))
  // Connecting to a whole subnet at once queues address resolution, so a server that answers in
  // milliseconds alone can take longer than connectMs; a connection that timed out gets a second,
  // longer try once the rest have settled. Across many ports, only on hosts that answered at all.
  const seen = new Set([...open, ...targets.filter((target) => !slow.includes(target))].map((target) => target.host))
  const retry = slow.splice(0)
  await pass(retry.length <= 512 ? retry : retry.filter((target) => seen.has(target.host)), connectMs * 4)
  const found = await Promise.all(open.map((target) => identify(target, { readMs, transport })))
  return found.filter(Boolean).sort((a, b) => a.host.localeCompare(b.host, undefined, { numeric: true }) || a.port - b.port)
}

async function identify({ host, port }, { readMs, transport }) {
  const timed = timedFetch(transport, readMs)
  const read = (pathname) => timed(`http://${host}:${port}${pathname}`).catch(() => undefined)
  if (port === 11434) {
    const tags = await read("/api/tags")
    if (tags?.ok) {
      const body = await tags.json().catch(() => ({}))
      return { url: `http://${host}:${port}/v1`, host, port, kind: "ollama", models: (body.models ?? []).map((model) => model.name).filter(Boolean), needsKey: false }
    }
  }
  // A gateway's models are this person's: they are listed once its key is given.
  const hello = await gatewayHello(`http://${host}:${port}`, transport, readMs)
  if (hello) return { url: `http://${host}:${port}/v1`, host, port, kind: "nurel", gateway: { id: hello.gateway.id, name: hello.gateway.name ?? hello.gateway.id }, models: [], needsKey: true }
  const listed = await read("/v1/models")
  if (!listed) return undefined
  if (listed.status === 401 || listed.status === 403) return { url: `http://${host}:${port}/v1`, host, port, kind: "openai-compatible", models: [], needsKey: true }
  if (!listed.ok) return undefined
  const body = await listed.json().catch(() => undefined)
  if (!Array.isArray(body?.data)) return undefined
  return { url: `http://${host}:${port}/v1`, host, port, kind: "openai-compatible", models: body.data.map((model) => model.id).filter(Boolean), needsKey: false }
}

// true when the port accepts, false when refused or unreachable, null when it timed out.
function tcpOpen(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port })
    const finish = (open) => { socket.destroy(); resolve(open) }
    socket.setTimeout(timeoutMs, () => finish(null))
    socket.once("connect", () => finish(true))
    socket.once("error", () => finish(false))
  })
}

// One line per server for the terminal. Model ids and a gateway's name come from the network: no
// control character of theirs reaches the terminal.
export function formatFound(found) {
  return found.map((item, index) => `  ${index + 1}) ${item.url.padEnd(30)} ${item.kind === "nurel" ? `nurel gateway ${item.gateway.name}: every model of its fleet with your key`
    : item.needsKey ? "needs an API key" : item.models.length ? item.models.join(", ") : "no models listed"}${item.kind === "ollama" ? " (Ollama)" : ""}`.replace(/[\x00-\x1f\x7f-\x9f]/g, "")).join("\n")
}
