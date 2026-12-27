import { test } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import net from "node:net"
import { once } from "node:events"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { defaultInterface, readFirewall, shareAddresses, startShare } from "../src/lan-share.js"
import { removeLast } from "./fixtures/remove-last.js"
import { freePort } from "../src/serve-checkout.js"

const v4 = (address, internal = false) => ({ address, netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:00", internal, cidr: `${address}/24` })
const v6 = (address, internal = false) => ({ address, netmask: "ffff:ffff:ffff:ffff::", family: "IPv6", mac: "00:00:00:00:00:00", internal, cidr: `${address}/64`, scopeid: 0 })
// The user's Mac: Wi-Fi on the LAN (the default route), ZeroTier's virtual interface, a VPN tunnel.
const mac = { lo0: [v4("127.0.0.1", true), v6("::1", true)], en0: [v6("fe80::1"), v4("192.168.231.183")], feth123: [v4("10.237.118.38")], utun4: [v4("192.0.2.42")], awdl0: [v6("fe80::2")] }
const linux = { lo: [v4("127.0.0.1", true)], docker0: [v4("172.17.0.1")], zt5u4abcd: [v4("10.147.17.3")], wg0: [v4("10.8.0.2")], "br-1a2b": [v4("172.18.0.1")],
  tailscale0: [v4("100.101.102.103")], eth0: [v6("fe80::1"), v4("169.254.3.4"), v4("192.168.1.20")] }
const listed = (list) => list.map((item) => `${item.address} · ${item.name} · ${item.label} · ${item.via}`)

test("a share is offered on the default route's interface first, overlay networks after it, VPN tunnels and bridges only when nothing else is there", () => {
  assert.deepEqual(listed(shareAddresses({}, mac, "en0")), ["192.168.231.183 · en0 · your network (default route) · route", "10.237.118.38 · feth123 · ZeroTier · interface"],
    "the LAN before ZeroTier's 10.x; a tunnel's documentation address is no private one")
  assert.deepEqual(listed(shareAddresses({}, mac, undefined)), ["192.168.231.183 · en0 · local network · interface", "10.237.118.38 · feth123 · ZeroTier · interface"],
    "without a route read, still the real interface before the virtual one")
  assert.deepEqual(listed(shareAddresses({}, linux, "eth0")), ["192.168.1.20 · eth0 · your network (default route) · route", "10.147.17.3 · zt5u4abcd · ZeroTier · interface",
    "100.101.102.103 · tailscale0 · Tailscale · interface"], "containers' bridges and WireGuard are left out")
  assert.deepEqual(listed(shareAddresses({}, { wlan0: [v4("192.168.1.20")], eth1: [v4("10.0.0.5")] }, "wlan0")), ["192.168.1.20 · wlan0 · your network (default route) · route", "10.0.0.5 · eth1 · local network · interface"],
    "of two real networks, the default route's first")
  assert.deepEqual(listed(shareAddresses({}, { en0: [v4("192.168.1.20")], utun3: [v4("10.6.0.2")] }, "utun3")), ["192.168.1.20 · en0 · local network · interface"],
    "a VPN carrying the default route is still no network to share on while the LAN is there")
  assert.deepEqual(listed(shareAddresses({}, { en0: [v4("192.168.1.20")], utun5: [v4("100.100.1.2")] }, "en0")), ["192.168.1.20 · en0 · your network (default route) · route", "100.100.1.2 · utun5 · Tailscale · interface"],
    "Tailscale on macOS is a utun interface with its 100.64.0.0/10 address")
  assert.deepEqual(listed(shareAddresses({}, { docker0: [v4("172.17.0.1")], utun2: [v4("10.6.0.2")] }, "utun2")), ["10.6.0.2 · utun2 · VPN (default route) · route", "172.17.0.1 · docker0 · containers · interface"],
    "with nothing else there, virtual interfaces count, the default route's first")
  assert.deepEqual(listed(shareAddresses({}, { tailscale0: [v4("100.101.102.103")], docker0: [v4("172.17.0.1")] }, undefined)), ["100.101.102.103 · tailscale0 · Tailscale · interface"])
})

test("over SSH a share is offered first on the private address SSH came in on; a public one only when nothing private is there, marked as reachable from the internet", () => {
  assert.deepEqual(listed(shareAddresses({ SSH_CONNECTION: "192.168.231.7 51234 192.168.231.183 22" }, mac, "en0")), ["192.168.231.183 · en0 · the address SSH came in on · ssh", "10.237.118.38 · feth123 · ZeroTier · interface"])
  assert.deepEqual(listed(shareAddresses({ SSH_CONNECTION: "10.237.118.9 51234 10.237.118.38 22" }, mac, "en0")), ["10.237.118.38 · feth123 · the address SSH came in on · ssh", "192.168.231.183 · en0 · your network (default route) · route"],
    "reached through ZeroTier, ZeroTier's address first")
  assert.equal(listed(shareAddresses({ SSH_CONNECTION: "::ffff:192.168.1.7 51234 ::ffff:192.168.1.20 22" }, linux, "eth0"))[0], "192.168.1.20 · eth0 · the address SSH came in on · ssh")
  // A cloud machine: SSH came in on its public address. Its private one is offered, never the public one.
  const cloud = { eth0: [v4("203.0.113.1")], ens5: [v4("10.0.1.17")] }
  assert.deepEqual(listed(shareAddresses({ SSH_CONNECTION: "198.51.100.9 51234 203.0.113.1 22" }, cloud, "eth0")), ["10.0.1.17 · ens5 · local network · interface"])
  const alone = shareAddresses({ SSH_CONNECTION: "198.51.100.9 51234 203.0.113.1 22" }, { eth0: [v4("203.0.113.1")] }, "eth0")
  assert.deepEqual(alone, [{ address: "203.0.113.1", name: "eth0", label: "a public address SSH came in on: reachable from the internet", via: "ssh", public: true }],
    "a public address only because SSH came in on it and nothing private is there, marked public")
  assert.ok(shareAddresses({ SSH_CONNECTION: "192.168.1.7 51234 192.168.1.20 22" }, linux, "eth0").every((entry) => entry.public === undefined), "private ones are never marked")
  // The shared 100.64.0.0/10 range is offered, named as the carrier-grade NAT range it is when no overlay network holds it.
  assert.deepEqual(listed(shareAddresses({}, { eth0: [v4("100.72.1.5")] }, "eth0")), ["100.72.1.5 · eth0 · shared address space (100.64.0.0/10, carrier-grade NAT) (default route) · route"])
  assert.equal(listed(shareAddresses({ SSH_CONNECTION: "100.72.0.1 51234 100.72.1.5 22" }, { eth0: [v4("100.72.1.5")] }, "eth0"))[0],
    "100.72.1.5 · eth0 · the address SSH came in on, shared address space (100.64.0.0/10, carrier-grade NAT) · ssh")
  assert.equal(shareAddresses({ SSH_CONNECTION: "203.0.113.9 51234 203.0.113.1 22" }, mac, "en0")[0].address, "192.168.231.183", "an address no interface has falls back")
  assert.equal(shareAddresses({ SSH_CONNECTION: "fe80::2 51234 fe80::1 22" }, mac, "en0")[0].address, "192.168.231.183", "never IPv6")
  assert.deepEqual(shareAddresses({ SSH_CONNECTION: "127.0.0.1 51234 127.0.0.1 22" }, { lo: [v4("127.0.0.1", true)], eth0: [v4("169.254.3.4"), v6("fd00::5"), v4("203.0.113.1")] }, "eth0"), [],
    "loopback, link-local, IPv6 and public interface addresses are never chosen on their own")
  assert.deepEqual(shareAddresses({}, {}, undefined), [])
})

test("the default route's interface is read from route -n get default on macOS and /proc/net/route on Linux", async (t) => {
  const darwin = (output) => ({ platform: "darwin", run: async (command, args) => {
    assert.deepEqual([command, args], ["route", ["-n", "get", "default"]])
    if (output instanceof Error) throw output
    return output
  } })
  const routeGet = "   route to: default\ndestination: default\n       mask: default\n    gateway: 192.168.231.3\n  interface: en0\n      flags: <UP,GATEWAY,DONE,STATIC,PRCLONING,GLOBAL>\n"
    + " recvpipe  sendpipe  ssthresh  rtt,msec    rttvar  hopcount      mtu     expire\n       0         0         0         0         0         0      1500         0 \n"
  assert.equal(await defaultInterface(darwin(routeGet)), "en0")
  assert.equal(await defaultInterface(darwin("route: writing to routing socket: not in table\n")), undefined, "no default route")
  assert.equal(await defaultInterface(darwin(Object.assign(new Error("spawn route ENOENT"), { code: "ENOENT" }))), undefined)
  const proc = await mkdtemp(path.join(tmpdir(), "nurel-route-"))
  removeLast(t, proc)
  await mkdir(path.join(proc, "net"))
  await writeFile(path.join(proc, "net", "route"), ["Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT",
    "wg0\t0000080A\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0", "docker0\t00000000\t010011AC\t0002\t0\t0\t0\t00000000\t0\t0\t0",
    "wlan0\t00000000\t0101A8C0\t0003\t0\t0\t600\t00000000\t0\t0\t0", "eth0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0",
    "eth0\t0001A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0", ""].join("\n"))
  assert.equal(await defaultInterface({ platform: "linux", proc }), "eth0", "the up default with the lowest metric; a down one and other routes are not it")
  assert.equal(await defaultInterface({ platform: "linux", proc: path.join(proc, "missing") }), undefined)
  assert.equal(await defaultInterface({ platform: "win32" }), undefined)
})

test("the firewall is only read: macOS blocking all, per-app rules or off; ufw or firewalld where they answer without root", async () => {
  const outputs = (answers) => async (command, args) => {
    const answer = answers[`${command} ${args.join(" ")}`]
    if (answer === undefined) throw Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" })
    return answer
  }
  const darwin = (state, blockAll) => readFirewall({ platform: "darwin", run: outputs({ "socketfilterfw --getglobalstate": state, "socketfilterfw --getblockall": blockAll }) })
  assert.deepEqual(await darwin("Firewall is blocking all non-essential incoming connections. (State = 2)\n", "Firewall is blocking all non-essential incoming connections.\n"), { system: "macos", blocks: "all" })
  assert.deepEqual(await darwin("Firewall is enabled. (State = 1)\n", "Block all ENABLED!\n"), { system: "macos", blocks: "all" }, "an older system's block-all answer")
  assert.deepEqual(await darwin("Firewall is enabled. (State = 1)\n", "Block all DISABLED!\n"), { system: "macos", blocks: "apps" })
  assert.equal(await darwin("Firewall is disabled. (State = 0)\n", "Block all DISABLED!\n"), undefined)
  assert.equal(await darwin(undefined, undefined), undefined, "socketfilterfw missing: nothing read")
  const linuxFirewall = (answers) => readFirewall({ platform: "linux", run: outputs(answers) })
  assert.deepEqual(await linuxFirewall({ "ufw status": "Status: active\n\nTo                         Action      From\n--                         ------      ----\n22/tcp                     ALLOW       Anywhere\n" }), { system: "ufw", blocks: "rules" })
  assert.deepEqual(await linuxFirewall({ "ufw status": "ERROR: You need to be root to run this script\n", "firewall-cmd --state": "running\n" }), { system: "firewalld", blocks: "rules" })
  assert.equal(await linuxFirewall({ "ufw status": "Status: inactive\n", "firewall-cmd --state": "not running\n" }), undefined)
  assert.equal(await linuxFirewall({}), undefined)
  assert.equal(await readFirewall({ platform: "win32" }), undefined)
})

test("a share refuses every interface, a name instead of an address and ports below 1024", async () => {
  const target = { host: "127.0.0.1", port: 4000 }
  await assert.rejects(startShare({ host: "0.0.0.0", port: 4000, target }), /one address of this machine/)
  await assert.rejects(startShare({ host: "::", port: 4000, target }), /one address of this machine/)
  await assert.rejects(startShare({ host: "localhost", port: 4000, target }), /one address of this machine/)
  await assert.rejects(startShare({ host: "", port: 4000, target }), /one address of this machine/)
  await assert.rejects(startShare({ host: "127.0.0.1", port: 80, target }), /below 1024/)
  await assert.rejects(startShare({ host: "127.0.0.1", port: 4000, target: { host: "127.0.0.1", port: 22 } }), /below 1024/)
})

test("a port taken on the share's address moves the share to the next free one", async (t) => {
  const taken = net.createServer()
  taken.listen({ host: "127.0.0.1", port: 0 })
  await once(taken, "listening")
  t.after(() => taken.close())
  const port = taken.address().port
  const share = await startShare({ host: "127.0.0.1", port, target: { host: "127.0.0.1", port } })
  t.after(() => share.close())
  // The next free one is the next port only on a machine where nothing else holds it: on a busy one
  // the share was found two above. It is above the taken port, within the ports a share looks through,
  // and the address it gives is the one it listens on.
  assert.ok(share.port > port && share.port <= port + 20, `the share moved from ${port} to ${share.port}`)
  assert.equal(share.url, `http://127.0.0.1:${share.port}`)
  await new Promise((resolve, reject) => net.connect({ host: "127.0.0.1", port: share.port }).once("connect", function () { this.destroy(); resolve() }).once("error", reject))
})

test("a shared server answers through the share, a websocket upgrade passes both ways, and closing the share ends both", async (t) => {
  const service = http.createServer((request, response) => response.end("shared-ok"))
  service.on("upgrade", (request, socket) => {
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
    socket.on("data", (data) => socket.write(data))
  })
  service.listen({ host: "127.0.0.1", port: 0 })
  await once(service, "listening")
  t.after(() => { service.closeAllConnections(); service.close() })
  const share = await startShare({ host: "127.0.0.1", port: await freePort(), target: { host: "127.0.0.1", port: service.address().port } })
  t.after(() => share.close())
  const body = await new Promise((resolve, reject) => http.get(`${share.url}/`, { agent: false }, (response) => {
    const chunks = []
    response.on("data", (chunk) => chunks.push(chunk)).on("end", () => resolve(Buffer.concat(chunks).toString())).on("error", reject)
  }).on("error", reject))
  assert.equal(body, "shared-ok")
  await waitFor(() => share.connections() === 0)
  const socket = net.connect({ host: "127.0.0.1", port: share.port })
  const received = []
  socket.on("data", (data) => received.push(data.toString()))
  await once(socket, "connect")
  socket.write(`GET /hmr HTTP/1.1\r\nHost: 127.0.0.1:${share.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${Buffer.alloc(16, 1).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`)
  await waitFor(() => received.join("").includes("\r\n\r\n"))
  assert.match(received.join(""), /^HTTP\/1\.1 101 Switching Protocols\r\n/)
  socket.write("frame-after-upgrade")
  await waitFor(() => received.join("").endsWith("frame-after-upgrade"))
  assert.equal(share.connections(), 1)
  const ended = once(socket, "close")
  await share.close()
  await ended
  assert.equal(share.connections(), 0)
  await share.close()
  const refused = net.connect({ host: "127.0.0.1", port: share.port })
  const [error] = await once(refused, "error")
  assert.equal(error.code, "ECONNREFUSED")
})

async function waitFor(condition, timeout = 5000) {
  const deadline = Date.now() + timeout
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test("a share refuses a replacement server before the next listening-port poll", { timeout: 15000 }, async (t) => {
  const services = await import("../src/services.js")
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-share-"))
  removeLast(t, folder)
  const children = []
  const requests = []
  t.after(async () => Promise.all(children.filter((child) => child.exitCode === null).map(async (child) => {
    const exited = once(child, "exit")
    child.kill("SIGKILL")
    await exited
  })))
  const start = async (name, port = 0) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", "import http from 'node:http'; const server = http.createServer((request, response) => { process.send({ request: true }); response.end(process.argv[1]) }); server.listen(Number(process.argv[2]), '127.0.0.1', () => process.send({ port: server.address().port })); process.on('message', () => server.close(() => process.exit(0)))", name, String(port)],
      { cwd: folder, env: process.env, stdio: ["ignore", "ignore", "inherit", "ipc"] })
    children.push(child)
    child.on("message", (message) => { if (message.request) requests.push(child.pid) })
    const [ready] = await once(child, "message")
    return { child, port: ready.port }
  }
  const original = await start("original")
  const identity = (await services.listServices()).find((item) => item.pid === original.child.pid && item.port === original.port)
  assert.ok(identity?.process.start)
  const ended = []
  const share = await startShare({ host: "127.0.0.1", port: original.port, target: { host: "127.0.0.1", port: original.port },
    valid: () => services.serviceListening({ pid: original.child.pid, start: identity.process.start, host: "127.0.0.1", port: original.port }),
    onInvalid: () => ended.push(true) })
  t.after(() => share.close())
  const read = () => new Promise((resolve, reject) => http.get(share.url, { agent: false }, (response) => {
    const chunks = []
    response.on("data", (chunk) => chunks.push(chunk)).on("end", () => resolve(Buffer.concat(chunks).toString())).on("error", reject)
  }).on("error", reject))
  assert.equal(await read(), "original")
  const exited = once(original.child, "exit")
  original.child.send("stop")
  await exited
  const replacement = await start("replacement", original.port)
  await assert.rejects(read(), /socket hang up|ECONNRESET|ECONNREFUSED/)
  assert.equal(requests.filter((pid) => pid === replacement.child.pid).length, 0, "no HTTP request reaches the replacement")
  assert.deepEqual(ended, [true], "the invalid share closes once")
  await share.close()
})

test("overlapping connections wait for one identity read, and a later failed read closes the share", async (t) => {
  const state = { accepted: 0, requests: 0, checks: 0, invalid: 0, release: undefined }
  const service = http.createServer((request, response) => { state.requests++; response.end("verified") })
  service.on("connection", () => state.accepted++)
  service.listen(0, "127.0.0.1")
  await once(service, "listening")
  t.after(() => { service.closeAllConnections(); service.close() })
  const share = await startShare({ host: "127.0.0.1", port: service.address().port, target: { host: "127.0.0.1", port: service.address().port },
    valid: () => { state.checks++; return state.checks === 1 ? new Promise((resolve) => { state.release = resolve }) : Promise.reject(new Error("identity unavailable")) },
    onInvalid: () => state.invalid++ })
  t.after(() => share.close())
  const read = () => new Promise((resolve, reject) => http.get(share.url, { agent: false }, (response) => {
    const chunks = []
    response.on("data", (chunk) => chunks.push(chunk)).on("end", () => resolve(Buffer.concat(chunks).toString())).on("error", reject)
  }).on("error", reject))
  const pending = Promise.all([read(), read(), read()])
  await waitFor(() => state.accepted === 3 && state.checks === 1)
  assert.equal(state.requests, 0, "no request bytes cross before identity confirmation")
  state.release(true)
  assert.deepEqual(await pending, ["verified", "verified", "verified"])
  assert.equal(state.requests, 3)
  await assert.rejects(read(), /socket hang up|ECONNRESET|ECONNREFUSED/)
  assert.equal(state.requests, 3, "failed validation forwards no new request")
  assert.equal(state.checks, 2, "a completed check is not cached for the next connection")
  assert.equal(state.invalid, 1)
  await share.close()
})

test("a pending identity check forwards neither direction and cannot revive a closed share", async (t) => {
  const state = { release: undefined, received: [], sent: [], invalid: 0, targets: [] }
  const service = net.createServer((socket) => {
    state.targets.push(socket)
    socket.on("data", (data) => state.sent.push(data.toString())).on("error", () => {})
    socket.write("from-service")
  })
  service.listen(0, "127.0.0.1")
  await once(service, "listening")
  t.after(() => { state.targets.forEach((socket) => socket.destroy()); service.close() })
  const share = await startShare({ host: "127.0.0.1", port: service.address().port, target: { host: "127.0.0.1", port: service.address().port },
    valid: () => new Promise((resolve) => { state.release = resolve }), onInvalid: () => state.invalid++ })
  t.after(() => share.close())
  const client = net.connect({ host: "127.0.0.1", port: share.port })
  t.after(() => client.destroy())
  client.on("data", (data) => state.received.push(data.toString()))
  await once(client, "connect")
  client.write("from-client")
  await waitFor(() => state.release && state.targets.length)
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.deepEqual([state.received, state.sent], [[], []], "both peers wrote, but neither peer received bytes before confirmation")
  const ended = once(client, "close")
  await share.close()
  await ended
  state.release(true)
  await new Promise(setImmediate)
  assert.deepEqual([state.received, state.sent], [[], []], "late confirmation cannot forward buffered bytes after shutdown")
  assert.equal(share.connections(), 0)
  assert.equal(state.invalid, 0, "ordinary disposal does not report an invalid service")
})
