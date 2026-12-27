import net from "node:net"
import path from "node:path"
import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"

// Sharing a service on the network (/services, n): a raw TCP forwarder on one of this machine's
// network addresses to the service's loopback address, so anyone on the network reaches a server
// that listens on loopback only. Raw TCP, not HTTP: websockets and a dev server's hot reload pass.

// RFC 1918 first, then shared (CGNAT) addresses such as Tailscale's.
const PRIVATE_RANGES = [/^10\./, /^172\.(?:1[6-9]|2\d|3[01])\./, /^192\.168\./, /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./]
// What the share dialog calls an address of 100.64.0.0/10 that is no overlay network's.
const SHARED_RANGE = "shared address space (100.64.0.0/10, carrier-grade NAT)"
// How far past the service's own port a share looks for a free one.
const NEARBY = 20
// Interfaces that are no network of their own, by name, with what the share dialog calls them:
// overlay networks, VPN tunnels, the bridges of containers and virtual machines, Apple's own links.
const VIRTUAL = [[/^(?:feth|zt)/, "ZeroTier"], [/^tailscale/, "Tailscale"], [/^wg/, "WireGuard"], [/^(?:utun|ipsec|ppp)/, "VPN"],
  [/^(?:docker|br-|veth)/, "containers"], [/^(?:vmnet|bridge)/, "virtual machines"], [/^(?:awdl|llw)/, "Apple peer-to-peer Wi-Fi"], [/^anpi/, "Apple internal"]]
// The overlay networks that join the user's own devices: offered beside the LAN, never before it.
const OVERLAYS = ["ZeroTier", "Tailscale"]
// Where macOS and Linux keep the tools read here (route, socketfilterfw), after PATH, where a
// test's stand-ins come first.
const SYSTEM_PATH = ["/sbin", "/usr/sbin", "/usr/libexec/ApplicationFirewall"]

/**
 * The addresses a share can listen on, the one to preselect first (`interfaces` is
 * os.networkInterfaces()'s shape, `route` the interface that carries the default route, as
 * defaultInterface reads it): only private ones, over SSH the server's address from SSH_CONNECTION
 * first when it is a private IPv4 address of this machine (the user reached it by it); then the
 * private IPv4 address of the default route's interface, the other real interfaces' (RFC 1918
 * before the shared 100.64.0.0/10 range, which carrier-grade NAT uses too), and ZeroTier's and
 * Tailscale's. Other virtual and VPN interfaces count only when nothing else is there. Each
 * { address, name (its interface), label (what the dialog calls its network), via: "ssh", "route"
 * or "interface" }; never loopback, link-local, IPv6 or every interface. A public address is
 * offered only when SSH came in on it and this machine has no private one (a cloud machine): alone,
 * marked public: true, as reachable from the internet, for the dialog to ask twice.
 */
export function shareAddresses(env, interfaces, route) {
  const own = Object.entries(interfaces ?? {}).flatMap(([name, items]) => (items ?? [])
    .filter((item) => item && !item.internal && (item.family === "IPv4" || item.family === 4) && net.isIPv4(item.address) && item.address !== "0.0.0.0" && !/^(?:127|169\.254)\./.test(item.address))
    .map((item) => ({ address: item.address, name, kind: kindOf(name, item.address) })))
  const server = env.SSH_CONNECTION?.trim().split(/\s+/)[2]?.replace(/^::ffff:/i, "")
  const rank = (item) => PRIVATE_RANGES.findIndex((range) => range.test(item.address))
  const arrived = own.filter((item) => item.address === server).slice(0, 1)
  const usable = own.filter((item) => item.address !== server && rank(item) >= 0)
  const offered = usable.filter((item) => !item.kind || OVERLAYS.includes(item.kind))
  // Real interfaces before virtual ones, the default route's first, then by range; the sort is
  // stable, so the system's order decides the rest.
  const score = (item) => (item.kind ? 100 : 0) + (item.name === route ? 0 : 10) + rank(item)
  const privates = [...arrived.filter((item) => rank(item) >= 0).map((item) => ({ address: item.address, name: item.name, label: `the address SSH came in on${rank(item) === 3 && !item.kind ? `, ${SHARED_RANGE}` : ""}`, via: "ssh" })),
    ...(offered.length ? offered : usable).sort((a, b) => score(a) - score(b))
      .map((item) => ({ address: item.address, name: item.name, label: labelOf(item, route), via: item.name === route ? "route" : "interface" }))]
  if (privates.length) return privates
  return arrived.map((item) => ({ address: item.address, name: item.name, label: "a public address SSH came in on: reachable from the internet", via: "ssh", public: true }))
}

// Tailscale on macOS is a utun interface holding an address of its 100.64.0.0/10 range.
function kindOf(name, address) {
  const kind = VIRTUAL.find((entry) => entry[0].test(name))?.[1]
  return kind === "VPN" && /^utun/.test(name) && PRIVATE_RANGES[3].test(address) ? "Tailscale" : kind
}

function labelOf(item, route) {
  if (item.kind) return `${item.kind}${item.name === route ? " (default route)" : ""}`
  if (PRIVATE_RANGES[3].test(item.address)) return `${SHARED_RANGE}${item.name === route ? " (default route)" : ""}`
  return item.name === route ? "your network (default route)" : "local network"
}

/**
 * The interface that carries this machine's default IPv4 route: macOS's `route -n get default`
 * ("interface: en0"), Linux's /proc/net/route (the default entry that is up, lowest metric first);
 * undefined elsewhere, without a default route, or when it cannot be read.
 */
export async function defaultInterface({ platform = process.platform, proc = "/proc", run = runTool } = {}) {
  if (platform === "darwin") return run("route", ["-n", "get", "default"]).then((text) => /^\s*interface:\s*(\S+)/m.exec(text)?.[1], () => undefined)
  if (platform !== "linux") return undefined
  const table = await readFile(path.join(proc, "net", "route"), "utf8").catch(() => "")
  // Iface Destination Gateway Flags RefCnt Use Metric Mask ...: a default route's destination and
  // mask are 0, and RTF_UP (1) is among its flags.
  return table.split("\n").slice(1).map((line) => line.trim().split(/\s+/))
    .filter((fields) => fields.length >= 8 && fields[1] === "00000000" && fields[7] === "00000000" && (parseInt(fields[3], 16) & 1) === 1)
    .sort((a, b) => Number(a[6]) - Number(b[6]))[0]?.[0]
}

/**
 * What this machine's firewall lets in, only read (never changed, never with sudo): macOS's
 * Application Firewall, { system: "macos", blocks: "all" } in its "block all incoming connections"
 * mode, else { system: "macos", blocks: "apps" } (its per-app rules); on Linux an active ufw or a
 * running firewalld where they answer without root, { system: "ufw" or "firewalld", blocks:
 * "rules" }. undefined when it is off or nothing could be read.
 */
export async function readFirewall({ platform = process.platform, run = runTool } = {}) {
  const read = (command, args) => run(command, args).catch(() => "")
  if (platform === "darwin") {
    // --getglobalstate: "Firewall is enabled. (State = 1)", "Firewall is blocking all non-essential
    // incoming connections. (State = 2)" or "Firewall is disabled. (State = 0)"; --getblockall:
    // "Firewall is blocking all non-essential incoming connections.", or older "Block all ENABLED!".
    const [state, blockAll] = await Promise.all([read("socketfilterfw", ["--getglobalstate"]), read("socketfilterfw", ["--getblockall"])])
    const level = Number(/State = (\d)/.exec(state)?.[1] ?? Number.NaN)
    if (level === 2 || /blocking all|block all enabled/i.test(blockAll)) return { system: "macos", blocks: "all" }
    return level >= 1 || /\benabled\b/i.test(state) ? { system: "macos", blocks: "apps" } : undefined
  }
  if (platform !== "linux") return undefined
  // Without root ufw says only that it needs root, and firewall-cmd --state exits 252 with "not running".
  const [ufw, firewalld] = await Promise.all([read("ufw", ["status"]), read("firewall-cmd", ["--state"])])
  if (/^Status:\s*active\b/m.test(ufw)) return { system: "ufw", blocks: "rules" }
  return /^running\b/m.test(firewalld) ? { system: "firewalld", blocks: "rules" } : undefined
}

/**
 * Starts forwarding host:port to target ({ host, port }, the service's loopback address): on the
 * same port number when it is free on host, else the next free one of the 20 after it. Refuses
 * every interface, a host that is not an IP address and ports below 1024. Resolves { host, port,
 * url, connections(), close() }; close() stops listening and ends open connections. With valid(),
 * each new connection waits for a fresh check before either direction forwards bytes; overlapping
 * checks share one pending read. A false/failed check closes the share and calls onInvalid once.
 */
export async function startShare({ host, port, target, valid, onInvalid }) {
  if (!net.isIP(host ?? "") || host === "0.0.0.0" || host === "::") throw new Error(`A share listens on one address of this machine, not ${JSON.stringify(host ?? "")}`)
  if (!Number.isInteger(port) || port < 1024 || !Number.isInteger(target?.port) || target.port < 1024) throw new Error("Ports below 1024 are not shared")
  const pairs = new Set()
  const closing = { done: undefined }
  const checking = { current: undefined }
  const current = () => checking.current ??= Promise.resolve().then(valid).then(Boolean, () => false).finally(() => { checking.current = undefined })
  const server = net.createServer((client) => {
    const pair = [client, net.connect({ host: target.host, port: target.port })]
    pairs.add(pair)
    // Either side failing or ending ends both: a half-open pair would hold the share's sockets.
    const end = () => {
      pairs.delete(pair)
      pair.forEach((socket) => socket.destroy())
    }
    pair.forEach((socket) => socket.on("error", end).on("close", end))
    const forward = () => {
      if (closing.done || pair.some((socket) => socket.destroyed)) return end()
      pair[0].pipe(pair[1]).pipe(pair[0])
    }
    if (!valid) return forward()
    pair[1].once("connect", () => {
      void current().then((ok) => {
        if (closing.done) return
        if (ok) return forward()
        void close()
        onInvalid?.()
      })
    })
  })
  const chosen = await listenNearby(server, host, port)
  // A failed accept later (too many open files) must not end the TUI that serves the share.
  server.on("error", () => {})
  return {
    host, port: chosen, url: `http://${host.includes(":") ? `[${host}]` : host}:${chosen}`,
    connections: () => pairs.size,
    close,
  }

  function close() {
    closing.done ??= new Promise((resolve) => {
      server.close(() => resolve())
      pairs.forEach((pair) => pair.forEach((socket) => socket.destroy()))
      pairs.clear()
    })
    return closing.done
  }
}

async function listenNearby(server, host, port, candidate = port) {
  if (candidate > Math.min(port + NEARBY, 65535)) throw new Error(`No port free on ${host} from ${port} to ${port + NEARBY}`)
  const failure = await new Promise((resolve) => {
    server.once("error", resolve)
    server.listen({ host, port: candidate, exclusive: true }, () => {
      server.removeListener("error", resolve)
      resolve(undefined)
    })
  })
  if (!failure) return candidate
  if (failure.code !== "EADDRINUSE") throw failure
  return listenNearby(server, host, port, candidate + 1)
}

// A system tool's output, stdout then stderr, whatever its exit status; rejected only when it
// cannot run or takes over 3 s.
function runTool(command, args) {
  return new Promise((resolve, reject) => execFile(command, args, { encoding: "utf8", timeout: 3000, maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, LC_ALL: "C", PATH: [process.env.PATH, ...SYSTEM_PATH].filter(Boolean).join(path.delimiter) } },
  (error, stdout, stderr) => error && typeof error.code !== "number" ? reject(error) : resolve(`${stdout}${stderr}`)))
}
