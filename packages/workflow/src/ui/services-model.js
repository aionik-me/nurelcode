import net from "node:net"
import path from "node:path"
import { DELETED, readMarker } from "../services.js"

// What the services view (src/ui/services.jsx) shows of each listening process
// (src/services.js listServices): who started it, where it runs in the project, how it is reached
// and whether NurelCode may stop it. Nothing here reads the system.

// What NurelCode may stop: what an agent, a terminal of its or NurelCode itself started, never
// NurelCode's own process or what someone started outside it.
export const stoppable = (origin) => ["agent", "terminal", "nurelcode"].includes(origin.kind)

/**
 * One row per listening process and port, this project's first (others only with `all`):
 * context names the project (root, its marker key), this UI's process (self), the terminal tabs'
 * shells ({ pid, index, title, key }), the team's tasks ({ id, title, agent, sessionID }), the
 * agent behind each known session (agents: { [sessionID]: name }) and calls(session, call), the
 * command an agent's Bash call ran when the UI holds it, and the review gallery this UI serves (gallery:
 * { port, url, shared }, src/gallery-server.js), whose row offers its address with its token, and
 * while o in /screens shares it (shared: { host, port, url }), its network address. Each row
 * says how the network reaches it (network: { url, kind }): through this UI's share of it
 * (context.shares, kind "shared"), directly when it listens on every interface (at context.lan,
 * this machine's network address) or on one address that is not loopback (kind "direct"), else
 * not at all; a share's names the address it listens on (address, as shareAddresses lists it). A share's own listener is no row, nor one still closing (context.closing, { host,
 * listen } as a share has them), which a read may list once more. A row whose folder was removed
 * says so (removed: removedNote's).
 */
export function serviceRows(services, context) {
  const shares = context.shares ?? []
  const listeners = [...shares, ...context.closing ?? []]
  const forwarder = (service) => service.process.pid === context.self && listeners.some((share) => share.listen === service.port && service.addresses.includes(share.host))
  const rows = services.filter((service) => !forwarder(service)).map((service) => {
    const served = service.process.pid === context.self && Boolean(context.gallery) && [context.gallery.port, context.gallery.shared?.port].includes(service.port)
    const origin = served ? { kind: "self", label: "NurelCode review gallery (read-only)", gallery: true } : originOf(service.process, context)
    const where = whereOf(service.process.cwd, context)
    const owned = stoppable(origin)
    const share = shares.find((item) => item.pid === service.pid && item.port === service.port)
    const scope = scopeOf(service.addresses)
    const url = served ? context.gallery.url : serviceURL(service.addresses, service.port)
    const network = served && context.gallery.shared ? { url: context.gallery.shared.url, kind: "shared", port: context.gallery.shared.port }
      : share ? { url: share.url, kind: "shared", port: share.listen, address: share.address } : scope.kind === "all" && context.lan ? { url: `http://${context.lan}:${service.port}`, kind: "direct" }
      : scope.kind === "address" ? { url, kind: "direct" } : undefined
    return { id: `${service.pid}:${service.port}`, pid: service.pid, port: service.port, addresses: service.addresses, scope,
      name: service.process.name, command: service.process.command, cwd: service.process.cwd, uptime: service.process.uptime, outputs: service.process.outputs ?? [],
      origin, where, owned, ours: origin.kind !== "other", url, network, service, removed: removedNote(service.process.cwd, owned) }
  })
  return rows.filter((row) => row.ours || context.all).sort((a, b) => Number(b.ours) - Number(a.ours) || a.port - b.port || a.pid - b.pid)
}

// What a service whose working folder was removed (Linux names it "PATH (deleted)") is told: it
// serves nothing from there. A Godot web build's folder goes once newer builds replace it, and a
// link in .nurel/godot/web follows each project's newest (src/plugins/godot/run.js). Only x (stop) acts on it.
function removedNote(cwd, owned) {
  if (!DELETED.test(cwd ?? "")) return undefined
  const stop = owned ? " · x stops it" : ""
  if (/\/\.nurel\/godot\/web\/web-\d+-[0-9a-f]{8}(?:\/|$)/.test(cwd.replace(DELETED, ""))) return `its folder was removed; serve .nurel/godot/web/current (current-<folder> for a project in a folder) instead${stop}`
  return `its folder was removed, so it serves nothing from there${stop}`
}

/**
 * Why a service cannot be shared on the network (n in /services), or undefined when it can: a
 * port below 1024, one the network already reaches, NurelCode's own process (the review gallery's
 * address holds its token), no loopback address to forward to, no readable process identity, or
 * no network address here (lan).
 */
export function shareRefusal(row, lan) {
  if (row.port < 1024) return `Ports below 1024 are not shared (:${row.port})`
  if (row.network?.kind === "direct") return `${row.name} on :${row.port} already listens on the network: ${row.network.url}`
  if (row.origin.kind === "self") return "NurelCode's own servers are not shared: the review gallery's address holds its token"
  if (!shareTarget(row)) return `${row.name} on :${row.port} listens on no loopback address to forward to`
  if (!row.service?.process.start) return "This service's process identity could not be read. Refresh Services and try again."
  if (!lan) return "This machine has no network address to share on (no private IPv4 address on an interface, and none SSH came in on)"
  return undefined
}

/**
 * Why o over SSH in /screens cannot offer the review gallery on the network, or undefined when it
 * can. This is the gallery's own path, apart from n in /services (which never shares NurelCode's
 * own servers): the gallery itself listens there, read-only, every request needing its token. Only
 * on a network address of this machine (lan, src/lan-share.js lanAddress): one IPv4 address, never
 * every interface, loopback or link-local.
 */
export function galleryShareRefusal(lan) {
  if (!lan) return "This machine has no network address to share the review gallery on (no private IPv4 address on an interface, and none SSH came in on)"
  if (!net.isIPv4(lan) || lan === "0.0.0.0" || /^127\./.test(lan) || /^169\.254\./.test(lan)) return `The review gallery is shared on one network address of this machine, not ${lan}`
  return undefined
}

// The confirmation before o shares the review gallery: who can open it, and until when.
export function galleryShareQuestion(lan, port) {
  return { title: "Open the review gallery on your network?",
    message: [`NurelCode serves this project's screenshots, read-only, at http://${lan}:${port} (or another free port) while it runs, so your browser shows them at full size without ssh -L.`,
      "Only someone who can reach that address and has its private token, which NurelCode shows you next, can open it; it is plain HTTP. o again stops it, as does NurelCode exiting."].join("\n") }
}

// The loopback address a share forwards to: IPv4's when the service listens there, else IPv6's.
export function shareTarget(row) {
  const address = row.addresses.find((item) => /^127\./.test(item) || /^::ffff:127\./.test(item)) ?? row.addresses.find((item) => item === "::1")
  return address ? { host: address.replace(/^::ffff:/, ""), port: row.port } : undefined
}

/**
 * The confirmation before a share starts: who can open it at the chosen address (one of
 * src/lan-share.js shareAddresses'), who started what is shared, and what this machine's firewall
 * (readFirewall's) means for other devices (firewall: undefined when nothing stops them). A public
 * address (exposed: shareAddresses' public) is said to be reachable from the internet, never "your
 * network", and is shared only on a second confirmation (again: what asks for it).
 */
export function shareQuestion(row, address, firewall, exposed = false) {
  if (exposed) return { title: `Share ${row.name} on :${row.port} on the internet?`,
    message: [`This address is reachable from the internet: anyone anywhere who finds http://${address}:${row.port} (or the next free port) can open it while NurelCode runs. This machine has no private network address to share on instead; it stops when ${row.name} stops, when you press n again, or when NurelCode exits.`,
      `NurelCode adds no password or token: whatever ${row.name} lets a visitor read or change there, anyone on the internet can, over plain HTTP.`,
      row.owned ? `pid ${row.pid} · started by ${row.origin.label}.` : `NurelCode did not start pid ${row.pid} (${row.origin.label}): share it only if you know what it serves.`].join("\n"),
    firewall: firewallNote(firewall, row.port), again: "Press Enter again to share it on the internet; esc cancels." }
  return { title: `Share ${row.name} on :${row.port} on your network?`,
    message: [`Anyone on your network can open http://${address}:${row.port} (or the next free port) while NurelCode runs; it stops when ${row.name} stops, when you press n again, or when NurelCode exits.`,
      `NurelCode adds no password or token: whatever ${row.name} lets a visitor read or change there, anyone who reaches that address can, over plain HTTP.`,
      row.owned ? `pid ${row.pid} · started by ${row.origin.label}.` : `NurelCode did not start pid ${row.pid} (${row.origin.label}): share it only if you know what it serves.`].join("\n"),
    firewall: firewallNote(firewall, row.port) }
}

// One address a share can listen on, as the share dialog lists it and a shared row's details name
// it: "192.0.2.183 · en0 · your network (default route)".
export const addressChoice = (entry) => `${entry.address} · ${entry.name} · ${entry.label}`

/**
 * What this machine's firewall (src/lan-share.js readFirewall) means for other devices opening a
 * share on `port`, in plain words with how to let them in; undefined when nothing read stops them.
 * NurelCode only reads it: the user changes it. With "block all incoming connections" macOS offers
 * no per-app exception, so that has to go first.
 */
export function firewallNote(firewall, port) {
  if (firewall?.system === "macos" && firewall.blocks === "all") return "Your Mac's firewall blocks all incoming connections, so other devices can't open this until you allow them: System Settings → Network → Firewall → Options → turn off 'Block all incoming connections' (macOS may then ask to allow nurelcode: choose Allow)."
  if (firewall?.system === "macos") return "Your Mac's firewall is on: if macOS asks whether nurelcode may accept incoming connections, choose Allow, or other devices can't open this."
  if (firewall?.system === "ufw") return `ufw is active here: other devices can open this only if a ufw rule allows port ${port} (sudo ufw allow ${port}/tcp).`
  if (firewall?.system === "firewalld") return `firewalld is running here: other devices can open this only if its zone allows port ${port} (sudo firewall-cmd --add-port=${port}/tcp).`
  return undefined
}

/**
 * What the user reads once a share runs (share: { url, listen }): where to open it and what stops
 * it, or, while the firewall (readFirewall's) blocks every incoming connection, that it runs but is
 * blocked and how to allow it; then where its address went when the copy surely reached a
 * clipboard (copy: copyText's result). { text, variant }.
 */
export function shareNote(row, share, firewall, copy) {
  const note = firewallNote(firewall, share.listen)
  const copied = copy?.confirmed ? ` ${copy.via === "mac" ? "Its address is on your Mac's clipboard." : `Copied its address with ${copy.via}.`}` : ""
  if (firewall?.blocks === "all") return { text: `Sharing ${row.name} at ${share.url}, but it is blocked. ${note} n stops it.${copied}`, variant: "warning" }
  if (share.address?.public) return { text: `Sharing ${row.name} at ${share.url}, which is reachable from the internet.${note ? ` ${note}` : ""} n stops it.${copied}`, variant: "warning" }
  return { text: `Sharing ${row.name} at ${share.url}. Open it from another device on your network.${note ? ` ${note}` : ""} n stops it.${copied}`, variant: "success" }
}

/**
 * Why a share did not start, for its error note: the chosen address is gone (the network
 * changed), the system refused it, no port is free near the service's, or what the system said.
 */
export function shareFailure(row, address, error) {
  const reason = error.code === "EADDRNOTAVAIL" ? `${address} is no longer an address of this machine (did the network change?): press n to choose again`
    : ["EACCES", "EPERM"].includes(error.code) ? `the system did not allow listening on ${address}` : error.message
  return `Could not share ${row.name} on :${row.port}${address ? ` at ${address}` : ""}: ${reason}`
}

/**
 * The shares whose service is gone from a read of the listening ports (services, as listServices
 * reads them): no process with the share's pid listens on its port any more, or the pid now
 * belongs to another process (its start differs). This is the periodic check; new connections
 * separately verify the original listener before forwarding bytes.
 */
export function endedShares(shares, services) {
  return shares.filter((share) => !share.start || !services.some((service) => service.pid === share.pid && service.port === share.port && service.process.start === share.start))
}

/**
 * Who started a process, and whether that makes it NurelCode's to stop: this UI's own process
 * (never stopped), a terminal tab's shell among its ancestors, an agent's Bash call or a server
 * terminal (its marker names this project), the runtime of this project (NUREL_WORKSPACE, which
 * gate runs and other runtime children inherit), or a process this UI started (its ancestor);
 * else one working in the project that NurelCode did not start, or not this project's.
 */
export function originOf(process, context) {
  const marker = readMarker(process.marker)
  const lineage = [process.pid, ...process.ancestors ?? []]
  const terminal = (context.terminals ?? []).find((item) => item.pid && lineage.includes(item.pid))
  if (process.pid === context.self) return { kind: "self", label: "NurelCode (this UI)" }
  if (terminal) return { kind: "terminal", label: `terminal ${terminal.index} · ${terminal.title}`, terminal: terminal.key }
  if (marker?.project === context.key && marker.kind === "agent") {
    const task = (context.tasks ?? []).find((item) => item.sessionID === marker.session)
    const agent = context.agents?.[marker.session] ?? task?.agent ?? "an agent"
    const command = context.calls?.(marker.session, marker.call)
    return { kind: "agent", label: `${agent} · Bash`, agent, session: marker.session, call: marker.call, ...command ? { command } : {}, ...task ? { task: task.id } : {} }
  }
  // A tab's shell that has gone (the process left it running) or a shell on the server.
  if (marker?.project === context.key) return { kind: "terminal", label: marker.kind === "terminal" ? "a terminal tab" : "a shell on the server" }
  if (marker === undefined && context.root && process.workspace === context.root) return { kind: "nurelcode", label: appView(process) ? "the app view's browser" : "NurelCode" }
  if (context.self && lineage.includes(context.self)) return { kind: "nurelcode", label: appView(process) ? "the app view's browser" : "NurelCode" }
  if (marker === undefined && inside(process.cwd, context.root)) return { kind: "project", label: "not NurelCode (started outside it)" }
  return { kind: "other", label: "not this project" }
}

// The headless browser the app view starts for a check listens for its DevTools while it runs.
const appView = (process) => /--remote-debugging-port=0\b/.test(process.command ?? "") && /nurel-view-/.test(process.command ?? "")

/**
 * Where in the project a process works: a task's worktree (.nurel/worktrees/<task>, the task's
 * title and coder when the team view has it), the main checkout (and the folder in it), or a
 * folder outside the project, shortened under home.
 */
export function whereOf(cwd, context) {
  if (!cwd) return { kind: "unknown", label: "folder unknown" }
  const worktrees = context.root ? path.join(context.root, ".nurel", "worktrees") : undefined
  if (worktrees && inside(cwd, worktrees) && cwd !== worktrees) {
    const id = path.relative(worktrees, cwd).split(path.sep)[0]
    const task = (context.tasks ?? []).find((item) => item.id === id)
    const short = id.replace(/^(task-[0-9a-f]{8})[0-9a-f]+$/, "$1")
    return { kind: "worktree", task: id, label: task ? `worktree ${short} · ${task.title}${task.agent ? ` (${task.agent})` : ""}` : `worktree ${short}` }
  }
  if (inside(cwd, context.root)) {
    const folder = path.relative(context.root, cwd)
    return { kind: "checkout", label: folder ? `main checkout · ${folder}` : "main checkout" }
  }
  return { kind: "outside", label: context.home && inside(cwd, context.home) ? `~${cwd.slice(context.home.length)}` : cwd }
}

// Loopback only, every interface, or the addresses it is bound to.
export function scopeOf(addresses) {
  if (addresses.some((address) => address === "0.0.0.0" || address === "::")) return { kind: "all", label: "all interfaces" }
  if (addresses.every(loopback)) return { kind: "loopback", label: "loopback" }
  return { kind: "address", label: addresses.filter((address) => !loopback(address)).join(", ") }
}

const loopback = (address) => /^127\./.test(address) || address === "::1" || /^::ffff:127\./.test(address) || address === "localhost"

// The address to open: localhost unless it listens on one other address only.
export function serviceURL(addresses, port) {
  const scope = scopeOf(addresses)
  if (scope.kind !== "address") return `http://localhost:${port}`
  const host = addresses.find((address) => !loopback(address))
  return `http://${host.includes(":") ? `[${host}]` : host}:${port}`
}

/**
 * Over SSH, the machine the user reached and as whom: the server's address and port from
 * SSH_CONNECTION ("client port server port"), or NURELCODE_SSH_HOST ([user@]host[:port] or an
 * ssh config alias) when the address seen here is not the one to reach it by.
 */
export function sshTarget(env, user) {
  const named = env.NURELCODE_SSH_HOST?.trim()
  if (named) {
    const match = /^(?:([^@\s]+)@)?([^\s:]+|\[[^\]\s]+\])(?::(\d+))?$/.exec(named)
    if (match) return { user: match[1] ?? user, host: match[2], port: Number(match[3] ?? 22), alias: !match[1] && !match[3] && !/[.:]/.test(match[2]) }
  }
  const fields = env.SSH_CONNECTION?.trim().split(/\s+/) ?? []
  if (fields.length !== 4) return undefined
  return { user, host: fields[2], port: Number(fields[3]) || 22 }
}

/**
 * The command that forwards a service to the user's own machine, as the same port there:
 * ssh -L PORT:TARGET:PORT user@host, where TARGET is localhost unless the service listens on one
 * other address only. An ssh config alias is used as it is (it names its own user and port).
 */
export function forwardCommand(row, target, { ipv4Loopback = false } = {}) {
  const scope = scopeOf(row.addresses)
  const address = scope.kind === "address" ? row.addresses.find((item) => !loopback(item)) : "localhost"
  const destination = target.alias ? target.host : `${target.user}@${target.host}`
  // A private IPv4 service must land on its exact listener at both ends,
  // even when localhost also has an unrelated IPv6 listener on that port.
  const tunnel = ipv4Loopback ? `127.0.0.1:${row.port}:127.0.0.1:${row.port}`
    : `${row.port}:${address.includes(":") ? `[${address}]` : address}:${row.port}`
  return `ssh${!target.alias && target.port !== 22 ? ` -p ${target.port}` : ""} -L ${tunnel} ${destination}`
}

// 45s, 12m, 3h 5m, 2d 4h.
export function uptimeLabel(seconds) {
  if (!Number.isFinite(seconds)) return ""
  if (seconds < 60) return `${Math.round(seconds)}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m`
  return `${Math.floor(seconds / 86400)}d ${Math.floor(seconds % 86400 / 3600)}h`
}

// The sidebar's line: how many of this project's services listen, and their ports, a shared one
// marked as on the network (":3000 ⇄ lan", with the share's port when it differs).
export function servicesSummary(rows) {
  const ours = rows.filter((row) => row.ours && row.origin.kind !== "self")
  if (!ours.length) return undefined
  const shared = (port) => ours.find((row) => row.port === port && row.network?.kind === "shared")?.network
  return { count: ours.length, ports: [...new Set(ours.map((row) => row.port))].map((port) => shared(port) ? `:${port} ⇄ lan${shared(port).port === port ? "" : `:${shared(port).port}`}` : `:${port}`).join(" ") }
}

function inside(file, folder) {
  if (!file || !folder) return false
  const relative = path.relative(folder, file)
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}
