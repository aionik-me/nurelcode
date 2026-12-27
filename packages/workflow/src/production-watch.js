import { randomBytes, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { connect } from "node:net"
import path from "node:path"
import { alive, HOST, isLocal, withLock } from "./lock.js"
import { parseCheck } from "./production-risk.js"
import { actionLine, productionFolder, readPolicy, recentActions } from "./production-records.js"

// The availability watch: the health checks a project declares in .nurel/production.json (an HTTP
// GET answering a status, a TCP connect), looked at only while there is work: main busy, the team at
// work, or a five-minute verification lease after a production step lands (coalesced, capped). At no
// other time does it keep a timer or send a request. Every 120 s normally, every 15 s in a lease, one
// request in flight per check and four at most, each bounded (5 s, no body read, no redirect, no
// credentials), and no catch-up after a sleep: a gap starts a new baseline instead. A check changes
// state only after two results agree (down, unreachable, or a config or auth error, apart from an
// initial unknown), so one blip asserts nothing; every check unreachable at once reads as this
// machine being offline, not as servers down. One incident per outage: one down notice and one
// recovery notice, and a check that fails again soon after recovering reopens the same incident
// quietly. It reports what it observed, never a cause: an incident names the production steps it was
// observed after, the ones that touched the check's host first, "cause unconfirmed". The model servers
// the team runs on are watched by the gateway outage logic already, which this only adds the same
// correlation to (inferenceCorrelation). One process watches a workspace (a lease file), a restart
// remembers open incidents, and a late result from before a config change or dispose is dropped.
// A library, not a plugin.

export const WATCH = Object.freeze({ normalMs: 120000, verifyMs: 15000, leaseMs: 5 * 60000, requestMs: 5000, concurrency: 4, agree: 2, reopenMs: 10 * 60000, historyMs: 30 * 60000 })
const watches = new Map()
// The lease tokens of the watches this process runs now: a lease another, disposed watch of this
// process left can be taken over; one a live watch holds cannot.
const tokens = new Set()

/**
 * A workspace's watch. options: { workspace, teamActive (resolves whether the team has work in
 * flight), onIncident(incident), onRecovery(incident), onClosed(incident: closed because its check
 * changed or went), probe ({ http, tcp }: stand-ins for the
 * network), now, timers ({ setTimeout, clearTimeout }) }. activity(busy) says whether main works;
 * verify() starts or extends the post-step lease; dispose() stops it all.
 */
export function createProductionWatch(options) {
  const workspace = options.workspace
  const now = options.now ?? Date.now
  const timers = options.timers ?? { setTimeout, clearTimeout }
  const probe = { http: options.probe?.http ?? httpProbe, tcp: options.probe?.tcp ?? tcpProbe }
  const state = { busy: false, team: false, lease: 0, timer: undefined, due: 0, generation: 0, version: undefined, lastTick: 0, looked: 0, running: undefined, disposed: false,
    checks: new Map(), inFlight: new Set(), offline: false, token: randomUUID() }
  tokens.add(state.token)
  const controller = { abort: new AbortController() }
  const watch = {
    activity(busy) {
      state.busy = busy
      schedule()
    },
    verify(at = now()) {
      // A lease runs five minutes past the latest step, never longer.
      state.lease = Math.max(state.lease, Math.min(at, now()) + WATCH.leaseMs)
      schedule(true)
    },
    // Whether the team has work, looked at now: at startup, the team may be at work while main is idle.
    async refresh() {
      state.team = await Promise.resolve().then(() => options.teamActive?.() ?? false).catch(() => false)
      schedule()
    },
    get active() { return Boolean(state.timer) || Boolean(state.running) },
    get leaseUntil() { return state.lease },
    tick: () => tick(),
    async dispose() {
      state.disposed = true
      state.generation += 1
      controller.abort.abort()
      if (state.timer) timers.clearTimeout(state.timer)
      state.timer = undefined
      await state.running?.catch(() => undefined)
      tokens.delete(state.token)
      await releaseLease(workspace, state.token).catch(() => undefined)
      if (watches.get(workspace) === watch) watches.delete(workspace)
    },
  }
  watches.get(workspace)?.dispose()
  watches.set(workspace, watch)
  return watch

  // Keeps one timer while there is work, none otherwise. soon: a step just landed, so look now-ish.
  function schedule(soon = false) {
    if (state.disposed) return
    const working = state.busy || state.team || state.lease > now()
    if (!working) {
      if (state.timer) timers.clearTimeout(state.timer)
      state.timer = undefined
      return
    }
    const interval = state.lease > now() ? WATCH.verifyMs : WATCH.normalMs
    // From the last look, whatever it found: one with nothing to check (no checks, no lease) is a
    // look too, or the watch looked again at once, over and over, for as long as main worked.
    const due = soon ? now() + 1000 : Math.max(now(), Math.max(state.lastTick, state.looked) + interval)
    if (state.timer && state.due <= due) return
    if (state.timer) timers.clearTimeout(state.timer)
    state.due = due
    state.timer = timers.setTimeout(() => {
      state.timer = undefined
      state.running = tick().catch(() => undefined).finally(() => { state.running = undefined; schedule() })
    }, Math.max(0, due - now()))
    state.timer.unref?.()
  }

  async function tick() {
    const generation = state.generation
    state.looked = now()
    state.team = await Promise.resolve().then(() => options.teamActive?.() ?? false).catch(() => false)
    const policy = await readPolicy(workspace)
    const checks = (policy.production?.checks ?? []).flatMap((line) => { try { return [parseCheck(line)] } catch { return [] } })
    if (state.version !== undefined && state.version !== policy.version) {
      // New settings: what was in flight belongs to the old ones.
      state.generation += 1
      controller.abort.abort()
      controller.abort = new AbortController()
    }
    state.version = policy.version
    if (state.disposed) return
    // No checks and no incident left open: nothing to look at or close, so no lease and no write. A
    // check removed last (checks: [], the file deleted, a restart after that) still closes below.
    if (!checks.length && !Object.keys((await readIncidents(workspace)).checks).length) return
    if (!await takeLease(workspace, now(), WATCH.normalMs * 2, state.token).catch(() => false)) return
    const at = now()
    const interval = state.lease > at ? WATCH.verifyMs : WATCH.normalMs
    // After a sleep or a long gap, results start a new baseline: nothing changes state on them alone.
    const gap = state.lastTick && at - state.lastTick > interval * 2 + 30000
    state.lastTick = at
    const remembered = await readIncidents(workspace)
    const results = await limited(checks.filter((check) => !state.inFlight.has(check.name)), WATCH.concurrency, async (check) => {
      state.inFlight.add(check.name)
      try { return [check, await measure(check, controller.abort.signal, probe)] } finally { state.inFlight.delete(check.name) }
    })
    if (generation !== state.generation || state.disposed) return
    // Every check unreachable at once, more than one of them: this machine is likely offline.
    const offline = results.length > 1 && results.every(([, result]) => result.kind === "unreachable")
    state.offline = offline
    for (const [check, result] of results) await observe(check, result, { gap, offline, remembered, at })
    // A check taken out of production.json closes its open incident as removed.
    for (const name of Object.keys(remembered.checks).filter((item) => !checks.some((check) => check.name === item))) {
      const saved = remembered.checks[name]
      await retire(name, state.checks.get(name) ?? { incident: saved?.incident }, "the check was removed", at)
      delete remembered.checks[name]
    }
    await writeIncidents(workspace, remembered)
  }

  async function observe(check, result, { gap, offline, remembered, at }) {
    const identity = checkIdentity(check)
    const saved = remembered.checks[check.name]
    const known = state.checks.get(check.name) ?? { state: saved?.state ?? "unknown", streak: [], incident: saved?.incident ?? null, identity: saved?.identity ?? identity }
    // A check whose target changed is another check: what was seen of the old target never decides
    // the new one's state, and the old target's open incident closes as changed, never recovered.
    if (known.identity !== identity) await retire(check.name, known, "the check changed", at)
    const entry = known.identity === identity ? known : { state: "unknown", streak: [], incident: null, identity }
    state.checks.set(check.name, entry)
    // When the run of bad results began: what the incident was observed since.
    if (result.kind !== "up" && entry.streak.at(-1) !== "bad") entry.badSince = at
    entry.streak = [...entry.streak, result.kind === "up" ? "up" : "bad"].slice(-WATCH.agree)
    entry.last = result
    if (gap || offline) {
      if (gap) {
        entry.streak = entry.streak.slice(-1)
        entry.badSince = at
      }
      remembered.checks[check.name] = { state: entry.state, incident: entry.incident, identity }
      return
    }
    const agreed = entry.streak.length === WATCH.agree && entry.streak.every((item) => item === entry.streak[0]) ? entry.streak[0] : undefined
    if (agreed === "bad" && entry.state !== "down") {
      entry.state = "down"
      const reopened = entry.incident?.recoveredAt && at - entry.incident.recoveredAt < WATCH.reopenMs
      if (reopened) entry.incident = { ...entry.incident, recoveredAt: null, reopened: (entry.incident.reopened ?? 0) + 1, detail: result.detail }
      else {
        const since = entry.badSince ?? at
        entry.incident = { id: `pi-${randomBytes(6).toString("hex")}`, check: check.name, target: describe(check), kind: result.kind, detail: result.detail, since,
          observedAfter: await observedAfter(workspace, check, since), recoveredAt: null }
        await options.onIncident?.(entry.incident)
      }
    }
    if (agreed === "up" && entry.state !== "up") {
      const was = entry.state
      entry.state = "up"
      if (was === "down" && entry.incident && !entry.incident.recoveredAt) {
        entry.incident = { ...entry.incident, recoveredAt: at }
        await options.onRecovery?.(entry.incident)
      }
    }
    remembered.checks[check.name] = { state: entry.state, incident: entry.incident, identity }
  }

  // Closes a check's open incident because the check changed or went (why), never as a recovery.
  async function retire(name, entry, why, at) {
    if (entry.incident && !entry.incident.recoveredAt && !entry.incident.closedAt) await options.onClosed?.({ ...entry.incident, closedAt: at, closed: why })
    state.checks.delete(name)
  }
}

/** What a check watches, normalised: its kind, endpoint and expected status. A change of any is another check. */
export function checkIdentity(check) {
  if (check.kind === "tcp") return `tcp ${check.host.toLowerCase()}:${check.port}`
  return `http ${new URL(check.url).href} ${check.status ?? "2xx-3xx"}`
}

/** The workspace's live watch in this process, or undefined: what views ask for its state. */
export function productionWatch(workspace) {
  return watches.get(workspace)
}

/** A step landed in a workspace (a production action finished, a production merge landed): its watch looks closely for five minutes. */
export function productionLanded(workspace, at = Date.now()) {
  watches.get(workspace)?.verify(at)
}

/** How an incident reads for main and the user: what was observed, since when, and after what (cause unconfirmed). */
export function incidentText(incident, { recovered = false } = {}) {
  const time = new Date(incident.since).toTimeString().slice(0, 5)
  if (incident.closed) return `[Production watch] Incident ${incident.id} for ${incident.check} (${incident.target}) is closed: ${incident.closed}. That target was not seen answering again.`
  if (recovered) return `[Production watch] ${incident.check} (${incident.target}) answers again, after ${Math.max(1, Math.round((incident.recoveredAt - incident.since) / 60000))} min (incident ${incident.id}).`
  const what = { down: `is failing its health check (${incident.detail})`, unreachable: `is unreachable from this machine (${incident.detail})`, error: `answers with a config or auth error (${incident.detail})` }[incident.kind]
  const after = incident.observedAfter?.length ? ` Observed after: ${incident.observedAfter.map((item) => `${item.line} (${Math.round((incident.since - item.at) / 1000)} s before)`).join("; ")}; cause unconfirmed.` : " No production step was recorded in the 30 minutes before it."
  return `[Production watch] ${incident.check} (${incident.target}) ${what} since ${time} (incident ${incident.id}).${after} Check it now: what changed, whether to roll back, and say what you find.`
}

/**
 * What an inference outage was observed after: the most recent production step that could stop a
 * model server, within 15 minutes before since, as a phrase to add to the outage's note; empty when none.
 */
export async function inferenceCorrelation(workspace, since) {
  const [step] = await recentActions(workspace, { before: since, windowMs: 15 * 60000, filter: (record) => record.risk?.inference === true, limit: 1 }).catch(() => [])
  if (!step) return ""
  return ` It was observed ${Math.max(0, Math.round((since - (step.outcome?.at ?? step.updatedAt)) / 1000))} s after ${actionLine(step)} (${step.id}), a step that can take models offline; cause unconfirmed.`
}

// The recorded production steps in the 30 minutes before since: the ones that named the check's
// host, or touched what it serves, first; at most three.
async function observedAfter(workspace, check, since) {
  const host = check.kind === "http" ? new URL(check.url).hostname : check.host
  const steps = await recentActions(workspace, { before: since, windowMs: WATCH.historyMs, limit: 10 }).catch(() => [])
  const touches = (record) => JSON.stringify(record.action ?? {}).includes(host) || record.kind === "merge"
  return [...steps.filter(touches), ...steps.filter((record) => !touches(record))].slice(0, 3).map((record) => ({ id: record.id, at: record.outcome?.at ?? record.updatedAt, line: actionLine(record) }))
}

function describe(check) {
  return check.kind === "http" ? `${check.url}${check.status ? ` → ${check.status}` : ""}` : `tcp ${check.host}:${check.port}`
}

// One result: up, down (a health failure: the wrong status), unreachable (no connection, a timeout)
// or error (the check's own config or auth: 401, 403, a bad URL), with what was seen.
async function measure(check, signal, probe) {
  const result = await Promise.resolve().then(() => probe[check.kind](check, signal)).catch((error) => ({ error: error?.cause?.code ?? error?.code ?? error?.name ?? "error" }))
  return httpLike(result, check.kind === "http" ? check.status : undefined)
}

function httpLike(result, expected) {
  if (result.error) return { kind: "unreachable", detail: result.error }
  if (result.connected) return { kind: "up", detail: "connected" }
  if ([401, 403, 407].includes(result.status)) return { kind: "error", detail: `HTTP ${result.status}` }
  const ok = expected ? result.status === expected : result.status >= 200 && result.status < 400
  return ok ? { kind: "up", detail: `HTTP ${result.status}` } : { kind: "down", detail: `HTTP ${result.status}${expected ? `, expected ${expected}` : ""}` }
}

// A GET, bounded, with no body read, no redirect followed and no credentials sent.
async function httpProbe(check, signal) {
  const response = await fetch(check.url, { method: "GET", redirect: "manual", signal: AbortSignal.any([signal, AbortSignal.timeout(WATCH.requestMs)]), headers: { "user-agent": "NurelCode production watch" } })
  await response.body?.cancel().catch(() => undefined)
  return { status: response.status }
}

function tcpProbe(check, signal) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: check.host, port: check.port })
    const done = (value, error) => {
      socket.destroy()
      clearTimeout(timer)
      signal.removeEventListener("abort", aborted)
      if (error) reject(error)
      else resolve(value)
    }
    const aborted = () => done(undefined, Object.assign(new Error("aborted"), { code: "ABORTED" }))
    const timer = setTimeout(() => done(undefined, Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })), WATCH.requestMs)
    signal.addEventListener("abort", aborted, { once: true })
    socket.once("connect", () => done({ connected: true }))
    socket.once("error", (error) => done(undefined, error))
  })
}

async function limited(items, limit, work) {
  const results = []
  const queue = [...items]
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) results.push(await work(queue.shift()))
  }))
  return results
}

// One watch watches a workspace: the lease names its process and its own token until a time. Taking,
// refreshing and releasing it run under the owner-token lock (src/lock.js), so two processes never
// both take it; a lease past its time, of a process that ended, or of a disposed watch of this process
// is taken over, and a watch releases only the lease its own token holds.
async function takeLease(workspace, at, ttl, token) {
  const file = path.join(productionFolder(workspace), "watch.json")
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  return withLock(`${file}.lock`, async () => {
    const current = await readFile(file, "utf8").then(JSON.parse).catch(() => undefined)
    const own = current?.token === token
    const local = isLocal(current)
    if (current && !own && current.until > at && (local ? tokens.has(current.token) : alive(current.pid, current.host))) return false
    await atomicWrite(file, { version: 1, pid: process.pid, host: HOST, token, until: at + ttl })
    return true
  }, { timeoutMs: 5000, operation: "production watch lease" })
}

async function releaseLease(workspace, token) {
  const file = path.join(productionFolder(workspace), "watch.json")
  await withLock(`${file}.lock`, async () => {
    const current = await readFile(file, "utf8").then(JSON.parse).catch(() => undefined)
    if (current?.token === token) await rm(file, { force: true })
  }, { timeoutMs: 5000, operation: "production watch lease" })
}

async function readIncidents(workspace) {
  const value = await readFile(path.join(productionFolder(workspace), "incidents.json"), "utf8").then(JSON.parse).catch(() => undefined)
  return value?.version === 1 && value.checks && typeof value.checks === "object" ? value : { version: 1, checks: {} }
}

async function writeIncidents(workspace, value) {
  await mkdir(productionFolder(workspace), { recursive: true, mode: 0o700 })
  await atomicWrite(path.join(productionFolder(workspace), "incidents.json"), value)
}

async function atomicWrite(file, value) {
  const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 })
  await rename(temporary, file).catch(async (error) => { await rm(temporary, { force: true }); throw error })
}
