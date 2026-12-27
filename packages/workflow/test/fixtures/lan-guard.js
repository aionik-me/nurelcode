import net from "node:net"

// Loaded into every test process by test/run.js, and through NODE_OPTIONS into the node processes
// tests start: no test reaches a server on the LAN, where the user's inference servers answer a
// test's request (and log a 401 for its missing or made-up key). The connection is refused as a
// closed port would refuse it, and stderr names it, so the test can use a local fixture server.
// Private, link-local and shared (CGNAT) IPv4, IPv4-mapped IPv6, unique local IPv6 and mDNS names.
const PRIVATE_V4 = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|169\.254\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/
const lan = (host) => {
  const name = host.toLowerCase().replace(/^\[|\]$/g, "")
  const mapped = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/.exec(name)
  const v4 = !mapped ? name : mapped[1] ?? [mapped[2], mapped[3]].flatMap((group) => [parseInt(group, 16) >> 8, parseInt(group, 16) & 255]).join(".")
  return PRIVATE_V4.test(v4) || /^f[cd][0-9a-f]{2}:/.test(name) || name.endsWith(".local")
}
const connect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  // net.connect passes its normalized [options, callback] pair.
  const options = Array.isArray(args[0]) ? args[0][0] : args[0]
  const host = options && typeof options === "object" ? options.host : args[1]
  if (typeof host !== "string" || !lan(host)) return connect.apply(this, args)
  const port = options && typeof options === "object" ? options.port : options
  process.stderr.write(`Tests must not reach the LAN: refused ${host}:${port}. Use a local fixture server.\n`)
  process.nextTick(() => this.destroy(Object.assign(new Error(`connect ECONNREFUSED ${host}:${port}`), { code: "ECONNREFUSED", syscall: "connect", address: host, port })))
  return this
}
