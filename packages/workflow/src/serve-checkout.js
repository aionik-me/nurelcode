import net from "node:net"
import path from "node:path"
import { constants } from "node:fs"
import { lstat, open } from "node:fs/promises"
import { once } from "node:events"
import timers from "node:timers/promises"
import { commandListeners } from "./services.js"
import { escapeRegExp } from "./escape-regexp.js"
import { runBoundedCommand } from "./team-command.js"

// Serving a checkout for a look at it: the project's serve command (src/test-tiers.js resolveServe)
// runs in the checkout itself on a free loopback port (or its setting's), at the machine's lower
// priority and in its slot like a review's setup, until it listens; then the caller looks, and the
// command's whole process group stops. A reviewer's view of its candidate (src/team-review-view.js)
// and a coder's motion check of its worktree (src/team-task-motion.js) serve this way.

// How long the serve command may take until it listens, how long its process group gets to stop on
// SIGTERM before SIGKILL, and how often the wait asks which ports the command's own processes listen on.
export const SERVE_START_MS = 90000
const STOP_GRACE_MS = 1000
const OUTPUT_TAIL = 1500
const OWN_PORT_MS = 1000
// The loopback addresses a server is looked at on, each with the binds on a port that a connection
// to it reaches, the most specific first: the address itself, its family's every-address bind and,
// for IPv4, an IPv6 every-address socket that takes IPv4 too.
const REACHES = { "127.0.0.1": [["127.0.0.1", "::ffff:127.0.0.1"], ["0.0.0.0"], ["::"]], "::1": [["::1"], ["::"]] }
// Every-address binds: a server there is reachable from the network, not only from this machine.
const WILDCARD = ["0.0.0.0", "::"]

/**
 * Runs the project's serve command (resolveServe's { command, source, port, listener }) in
 * directory, a checkout, on its port (else a free loopback one) and in its machine slot, as a
 * review's setup runs; once it listens, resolves what use(origin) resolves, origin being its
 * http://host:port, then stops the command's whole process group. Resolves { value } or { error }
 * with serve { command, source, port } (listener: "any" when the listener looked at was not shown to
 * be the command's own; exposed: true when it listened on every address), and a warning when it was
 * reachable from the network or its processes may not all have stopped. advice ends the error of a
 * command that never listens, saying how the caller goes on.
 */
export async function serveCheckout({ machine, workspace, directory, serve, deadline, signal, env = process.env, startMs = SERVE_START_MS, advice, ready }, use) {
  if (serve.staticIndex) {
    await ready?.()
    return serveIndex(directory, serve, deadline, signal, use).catch((error) => ({ error }))
  }
  const port = serve.port ?? await freePort()
  // A command the machine counts as heavy waits for a slot first, as a review's setup does.
  const held = await machine?.slot({ command: serve.command, project: workspace, deadline, signal })
  // Waiting for a slot can outlast a task's permission to run.
  const server = await Promise.resolve().then(async () => {
    await ready?.()
    return startServer({ machine, directory, command: serve.command, port, deadline, signal, env })
  }).catch(async (error) => {
    await held?.release().catch(() => undefined)
    throw error
  })
  // Whether a command that never listened stopped by itself, asked before stop() ends it.
  const found = await waitForServer(port, server, { listener: serve.listener, until: Math.min(deadline, Date.now() + startMs), signal })
    .then((seen) => ({ ...seen, ended: server.ended() }), (error) => ({ error }))
  const outcome = found.error ? { error: found.error }
    : !found.host ? { error: notListening(serve, port, await server.stop(), found, startMs, advice) }
    : await Promise.resolve().then(() => use(origin(found.host, found.port))).then((value) => ({ value }), (error) => ({ error }))
  const listened = found.port ?? port
  const stopped = await server.stop()
  await held?.release().catch(() => undefined)
  // Another program keeps the port it holds: only a listener the serve command may have left is looked for.
  const open = !found.holder && await stillOpen(listened, found.host, Date.now() + 3000)
  const left = open ? `Port ${listened} still accepts connections after the serve command stopped: ${found.any ? "the program listening there for it (listener any in serve) is none of its processes and may still run; stop it where it runs"
    : "a process it started outside its process group may still run"}.`
    : stopped.error ? `The serve command's processes may not all have stopped: ${stopped.error.message}` : undefined
  // HOST=127.0.0.1 is only a hint: a dev server that ignores it (next dev) is reachable from the LAN while it runs.
  const exposed = found.exposed ? `The server on port ${listened} listened on every network address, not only on this machine's loopback, so other machines on the network could reach it while it ran: set serve in .nurel/testing.json to a command that binds 127.0.0.1 (such as next dev -H 127.0.0.1).` : undefined
  const warning = [exposed, left].filter(Boolean).join(" ")
  return { ...outcome, serve: { command: serve.command, source: serve.source, port: listened, ...found.any ? { listener: "any" } : {}, ...found.exposed ? { exposed: true } : {} }, ...(warning ? { warning } : {}) }
}

// Only literal sibling references in markup. Skip comments, quoted attributes
// and raw text, stopping on unsupported markup rather than guessing at links.
function previewLinks(html) {
  const names = new Set()
  if (!/\.(?:m?js|css|png|jpe?g|webp)\b/i.test(html)) return names
  const tag = /<(!--|!doctype\b|\/?[a-z][\w:-]*)/gi
  const attribute = /\s+([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/y
  const close = /\s*\/?>/y
  let svg = false
  for (let match; (match = tag.exec(html));) {
    const name = match[1].toLowerCase()
    if (name === "!--") {
      const end = html.indexOf("-->", tag.lastIndex)
      if (end < 0) break
      tag.lastIndex = end + 3
      continue
    }
    if (name === "base") return []
    if (["template", "plaintext", "math"].includes(name)) break
    // Continue past ordinary inline icons. Complex SVG is outside this
    // parser's scope, including embedded markup and scripts.
    if (svg && name !== "/svg" && !/^\/?(?:path|circle|ellipse|rect|line|polyline|polygon|g|title|desc)$/.test(name)) break
    const attrs = new Map()
    attribute.lastIndex = tag.lastIndex
    for (let field; (field = attribute.exec(html));) {
      const key = field[1].toLowerCase()
      if (attrs.has(key) || attrs.size >= 128) return names
      attrs.set(key, field[2] ?? field[3] ?? field[4] ?? "")
      tag.lastIndex = attribute.lastIndex
    }
    close.lastIndex = tag.lastIndex
    if (!close.test(html)) break
    tag.lastIndex = close.lastIndex
    if (svg || name === "svg") {
      if (name === "svg") svg = html[tag.lastIndex - 2] !== "/"
      if (name === "/svg") svg = false
      continue
    }
    const rel = name === "link" && attrs.get("rel")?.toLowerCase()
    const image = name === "img" || rel === "preload" && attrs.get("as")?.toLowerCase() === "image"
    const url = name === "script" && /^(?:module|(?:text|application)\/javascript)?$/i.test(attrs.get("type") ?? "") ? attrs.get("src")
      : rel === "stylesheet" || image ? attrs.get(name === "img" ? "src" : "href") : undefined
    const suffix = image ? /\.(?:png|jpe?g|webp)$/i : name === "script" ? /\.m?js$/i : /\.css$/i
    if (url && /^(?:\.\/)?[a-z0-9_-][a-z0-9_.-]{0,150}\.[a-z]+$/i.test(url) && suffix.test(url)) {
      addPreviewLink(names, url.replace(/^\.\//, ""))
    }
    if (["script", "style", "title", "textarea", "noscript", "iframe", "xmp", "noembed", "noframes"].includes(name)) {
      const end = new RegExp("</" + escapeRegExp(name) + "\\s*>", "ig")
      end.lastIndex = tag.lastIndex
      const closing = end.exec(html)
      if (!closing) break
      if (name === "style") previewImages(names, html.slice(tag.lastIndex, closing.index))
      tag.lastIndex = end.lastIndex
    }
  }
  return names
}

function addPreviewLink(names, name) {
  names.add(name)
  if (names.size > 64) throw new Error("The built-in preview supports up to 64 linked files. Configure a serve command for larger apps.")
}

// Extract only literal sibling images. Consume comments and quoted CSS
// strings as units so that examples inside them never add files.
function previewImages(names, css) {
  const token = /\/\*|["']|\burl\(\s*(["']?)(?:\.\/)?([a-z0-9_-][a-z0-9_.-]{0,150}\.(?:png|jpe?g|webp))\1\s*\)/gi
  for (let match; (match = token.exec(css));) {
    if (match[2]) {
      addPreviewLink(names, match[2])
      continue
    }
    if (match[0] === "/*") {
      const end = css.indexOf("*/", token.lastIndex)
      if (end < 0) break
      token.lastIndex = end + 2
      continue
    }
    while (token.lastIndex < css.length && css[token.lastIndex] !== match[0])
      token.lastIndex += css[token.lastIndex] === "\\" ? 2 : 1
    token.lastIndex++
  }
}

async function previewFile(directory, name, remaining) {
  const file = path.join(directory, name)
  const seen = await lstat(file).catch((error) => error.code === "ENOENT" ? undefined : Promise.reject(error))
  if (!seen?.isFile() || seen.nlink !== 1) return
  if (seen.size > remaining) throw new Error("The built-in preview supports up to 32 MiB in total. Configure a serve command for larger apps.")
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  return handle.stat().then(async (info) => {
    if (!info.isFile() || info.nlink !== 1 || info.dev !== seen.dev || info.ino !== seen.ino || info.size !== seen.size)
      throw new Error(`${name} changed before preview. Check the current version again.`)
    const bytes = Buffer.alloc(info.size)
    if ((await handle.read(bytes)).bytesRead !== info.size) throw new Error(`Could not read the full ${name}.`)
    return bytes
  }).finally(() => handle.close())
}

// Snapshot before listening. Requests never select a filesystem path.
async function serveIndex(directory, serve, deadline, signal, use) {
  signal?.throwIfAborted()
  const { createServer } = await import("node:http")
  const limit = 32 * 1024 * 1024
  const html = await previewFile(directory, "index.html", limit)
  if (!html) throw new Error("The built-in preview needs a regular unlinked index.html.")
  const page = { bytes: html, type: "text/html" }
  const files = new Map([["/", page], ["/index.html", page]])
  let remaining = limit - html.length
  // The set iterator also visits images referenced by a linked stylesheet.
  const names = previewLinks(html.toString("utf8"))
  for (const name of names) {
    signal?.throwIfAborted()
    if (Date.now() >= deadline) throw new Error("The preview deadline passed.")
    const bytes = await previewFile(directory, name, remaining)
    if (!bytes) continue
    const type = /\.css$/i.test(name) ? "text/css" : /\.m?js$/i.test(name) ? "text/javascript"
      : "image/" + path.extname(name).slice(1).toLowerCase().replace(/^jpg$/, "jpeg")
    if (type === "text/css") previewImages(names, bytes.toString("utf8"))
    if (type.startsWith("image/")) {
      const { imageType } = await import("./endpoints.js")
      if (imageType(bytes).mime !== type) throw new Error(`${name} has the wrong format for its extension. Check the image before preview.`)
    }
    if (type === "text/javascript" && bytes.includes("__nurelPlay")) {
      const { automationProbe } = await import("./app-view.js")
      if (automationProbe(bytes.toString())) throw new Error(`Normal play is unverified. The play probe in ${name} checks for browser automation.`)
    }
    remaining -= bytes.length
    files.set("/" + name, { bytes, type })
  }
  signal?.throwIfAborted()
  if (Date.now() >= deadline) throw new Error("The preview deadline passed.")
  const server = createServer((request, response) => {
    const file = files.get(request.url.split("?", 1)[0])
    if (!file || request.headers.host !== `127.0.0.1:${server.address()?.port}` || !["GET", "HEAD"].includes(request.method)) return response.writeHead(404).end()
    response.writeHead(200, { "Content-Type": file.type.startsWith("text/") ? file.type + "; charset=utf-8" : file.type, "Cache-Control": "no-store",
      "Cross-Origin-Resource-Policy": "same-origin", "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline' blob: 'self'; style-src 'unsafe-inline' 'self'; worker-src blob:; img-src data: blob: 'self'; font-src data:; media-src data: blob:; frame-ancestors 'none'; form-action 'none'" }).end(file.bytes)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const port = server.address().port
  return Promise.resolve().then(() => {
    signal?.throwIfAborted()
    return use(`http://127.0.0.1:${port}`)
  }).then((value) => ({ value, serve: { ...serve, port } })).finally(() => new Promise((done) => {
    server.close(done)
    server.closeAllConnections()
  }))
}

export function pagePath(input = "/") {
  if (input === "index.html" || input === "./index.html") return "/index.html"
  if (typeof input !== "string" || !input.startsWith("/") || input.startsWith("//") || /[\s\\]/.test(input)) throw new Error(`path is the page's path on the served app, starting with one / (for example /login?tab=2), not ${JSON.stringify(String(input).slice(0, 200))}`)
  return input
}

// Where the serve command listens, { host, port }: on PORT, or else on the one port its own processes
// listen on, as a dev script that pins its own port (astro dev --port 4718) or moves past a busy one
// does: a real project's reviewers waited 90 s for PORT on every view while its server listened on
// 4720. On PORT too only the command's own listener counts, unless listener is any: another program
// can take PORT before the command starts, and a reviewer was once shown that program's page. Once
// the command ended, or at `until`, what the last look saw instead (ownServer).
async function waitForServer(port, server, { listener, until, signal }, seen = {}) {
  const next = Math.min(until, Date.now() + OWN_PORT_MS)
  // A port another program holds answers at once: then only the time paces the next look.
  await (seen.holder ? timers.setTimeout(Math.max(1, next - Date.now()), undefined, { signal }) : waitForPort(port, { until: next, ended: server.ended, signal }))
  const now = await ownServer(port, server, listener)
  if (now.host || server.ended() || Date.now() >= until) return now
  return waitForServer(port, server, { listener, until, signal }, now)
}

/**
 * Where the serve command listens, as lookAt sees it: on PORT, else on the one other port its
 * processes (the group it leads, and their descendants) listen on. Only PORT, the port the setting
 * declares, takes listener any: a fallback port is always the command's own. Else what holds the
 * port that was looked at first, and { unknown } when the listeners could not be read.
 */
async function ownServer(port, server, listener) {
  const listed = await commandListeners(server.group()).then((listeners) => ({ listeners }), (error) => ({ listeners: [], unknown: error.message }))
  const ports = [...new Set(listed.listeners.filter((item) => item.own).map((item) => item.port))]
  // Under listener any, only while the command runs: a listener that outlived it is no longer its.
  const since = listener === "any" && !server.ended() ? await server.started() : undefined
  const looks = await Promise.all([port, ...ports.length === 1 && ports[0] !== port ? ports : []].map((candidate) => lookAt(candidate, listed.listeners, candidate === port ? since : undefined)))
  return looks.find((look) => look.host) ?? { ...looks.find((look) => look.holder), ...listed.unknown ? { unknown: listed.unknown } : {} }
}

/**
 * How port looks from each loopback address: { host, port } where connections reach the serve
 * command's own listener and no other program's, or, given `since` (under listener any, the
 * addresses that answered there as the command started), { host, port, any: true } where whichever
 * listener has answered there since it started; either with exposed: true when that listener binds
 * every address. Else { holder: { port, programs } } where they reach
 * another program's listener (programs, as commandListeners lists them, is empty when it cannot be
 * told whose it is; before: true for one that answered as the command started).
 */
async function lookAt(port, listeners, since) {
  const looks = await Promise.all(Object.entries(REACHES).map(async ([host, tiers]) => ({ host, accepts: await accepts(host, port),
    reached: tiers.map((binds) => listeners.filter((item) => item.port === port && binds.includes(item.address))).find((tier) => tier.length) ?? [] })))
  const own = looks.find((look) => look.accepts && look.reached.length && look.reached.every((item) => item.own))
  const exposed = (mine) => listeners.some((item) => item.port === port && WILDCARD.includes(item.address) && (!mine || item.own)) ? { exposed: true } : {}
  if (own) return { host: own.host, port, ...exposed(true) }
  const fresh = since && looks.find((look) => look.accepts && !since.includes(look.host))
  if (fresh) return { host: fresh.host, port, any: true, ...exposed(false) }
  const other = looks.find((look) => look.accepts)
  return other ? { holder: { port, programs: other.reached.filter((item) => !item.own), ...since ? { before: true } : {} } } : {}
}

/**
 * The loopback address that accepts connections on port, asked again every pollMs: 127.0.0.1 or
 * ::1. Undefined once ended() says the server's command stopped, or at `until`.
 */
export async function waitForPort(port, { until, ended = () => false, signal, pollMs = 150 }) {
  for (;;) {
    const host = (await answering(port))[0]
    if (host || ended() || Date.now() >= until) return host
    await timers.setTimeout(Math.max(1, Math.min(pollMs, until - Date.now())), undefined, { signal })
  }
}

// A port the system has just given out on the loopback address, free when this returns.
export async function freePort() {
  const server = net.createServer()
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve))
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return port
}

// The serve command in the checkout, with PORT (and HOST) naming where it should listen and
// BROWSER=none so a dev server opens no window. group() is the process group it leads once it has
// started, and started() the loopback addresses that answered on its port right then. stop() aborts
// it, ending that group, and resolves { result } or { error } once the group is gone (or its cleanup
// is unconfirmed).
function startServer({ machine, directory, command, port, deadline, signal, env }) {
  const controller = new AbortController()
  const state = { ended: false, group: undefined, started: undefined }
  const running = (machine?.run ?? runBoundedCommand)({ directory, command, deadline, killDelayMs: STOP_GRACE_MS,
    signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
    env: { ...env, PORT: String(port), HOST: "127.0.0.1", BROWSER: "none", NO_COLOR: "1" } }, { onSpawn: (group) => Object.assign(state, { group, started: answering(port) }) })
    .then((result) => ({ result }), (error) => ({ error })).finally(() => { state.ended = true })
  return { ended: () => state.ended, group: () => state.group, started: () => state.started, stop: () => { controller.abort(); return running } }
}

// Why the serve command was not looked at; seen is what waitForServer saw last, with ended.
function notListening(serve, port, stopped, seen, startMs, advice) {
  const output = stopped.result ? `${stopped.result.stdout}\n${stopped.result.stderr}`.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").trim() : stopped.error?.message ?? ""
  const tail = output.length > OUTPUT_TAIL ? `…${output.slice(-OUTPUT_TAIL)}` : output
  const why = seen.ended ? `exited before it listened on port ${port}${stopped.result?.code !== undefined && stopped.result?.code !== null ? ` (exit code ${stopped.result.code})` : ""}`
    : `did not listen on port ${port}, or on one port of its own, within ${Math.round(startMs / 1000)} s`
  const unread = seen.unknown ? ` Which processes listen could not be read (${seen.unknown}), so none was taken for the serve command's.` : ""
  const any = serve.listener === "any"
  // How a command whose app a daemon's program listens for (docker compose) says so.
  const daemon = any ? "" : ` or, if the serve command starts the app through a daemon (docker compose), to ${JSON.stringify({ command: serve.command, listener: "any" })} (with "port" when the daemon publishes the app on a fixed one),`
  const holder = !seen.holder ? "" : seen.holder.before ? `was held when the serve command started, by ${heldBy(seen.holder.programs)}` : `is held by ${heldBy(seen.holder.programs)}, not by the serve command's own processes`
  const next = seen.holder ? `: port ${seen.holder.port} ${holder}, so NurelCode did not look at it.${unread} Leave that program running and set serve in .nurel/testing.json to a command that listens on another port of its own,${daemon} ${advice}.`
    : `.${unread} It is given that port as PORT and must listen in the foreground, on it or on one port of its own${any ? ", or start what listens on it" : ""}; set serve in .nurel/testing.json to such a command,${daemon} ${advice}.`
  return new Error(`The serve command \`${serve.command}\` (${serve.source}) ${why}${next}${tail ? ` Its output: ${tail}` : " It printed nothing."}`)
}

// The program behind another listener, by its processes' names and pids, or what is known when none can be named.
function heldBy(programs) {
  const names = [...new Set(programs.map((item) => `${item.command || "process"} (pid ${item.pid})`))]
  return names.length ? `another program, ${names.join(" and ")}` : "a program NurelCode cannot identify (another user's, or one whose process cannot be read)"
}

function origin(host, port) {
  return `http://${host.includes(":") ? `[${host}]` : host}:${port}`
}

// Whether port still accepts connections at `until` (on host, else on either loopback address), asked
// every 100 ms until it does not.
async function stillOpen(port, host, until) {
  for (;;) {
    if (!(await answering(port, host ? [host] : undefined)).length) return false
    if (Date.now() >= until) return true
    await timers.setTimeout(100)
  }
}

// Those of hosts, the loopback addresses by default, that accept connections on port.
async function answering(port, hosts = Object.keys(REACHES)) {
  const answered = await Promise.all(hosts.map((host) => accepts(host, port)))
  return hosts.filter((_, index) => answered[index])
}

function accepts(host, port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port, timeout: 1000 })
    const done = (value) => { socket.destroy(); resolve(value) }
    socket.once("connect", () => done(true)).once("error", () => done(false)).once("timeout", () => done(false))
  })
}
