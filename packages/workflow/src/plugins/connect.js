import { randomUUID } from "node:crypto"
import path from "node:path"
import { open, rm } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"
import { pipeline } from "node:stream/promises"
import { json, request } from "../endpoints.js"
import { capabilityAge, shareDiscovery, cachedConnect, connectModels, connectRefreshDelay, documentKey, gatewayRoot, readConnect, refreshMedia, refreshMesh, rememberImage } from "../nurel-connect.js"
import { timeBound } from "../timeout-signal.js"

// One local read for the coordinator or coder's tool descriptions. Dispatch
// still validates current capabilities and access for the selected engine.
export async function cachedMedia(registry, workspace, plugins, env = process.env) {
  const roles = ["image", "video", "video-edit", "mesh"].filter((role) => plugins.includes(role))
  if (!roles.length) return {}
  try {
    const { useConnectCache } = await import("../nurel-connect.js")
    const { loadRegistry } = await import("../registry.js")
    await useConnectCache(path.join(path.dirname(registry), "connect-cache.json"))
    const loaded = await loadRegistry(registry, workspace)
    return Object.fromEntries(await Promise.all(roles.map(async (role) => {
      if (role === "image") {
        const { imageBacking } = await import("./image/run.js")
        return [role, (await imageBacking(loaded, { cached: true, env })).role?.capabilities]
      }
      return [role, (await connectRole(loaded, role, { cached: true, env })).capabilities]
    })))
  } catch {
    return {}
  }
}

// Nurel Connect roles behind NurelCode's media plugins (image, video and mesh): which gateway set up
// here offers a role to this key, and one generation job on it. The gateway's connect document is
// the source of truth for what it serves; a role is used by name (@video), so the gateway picks the
// model that answers.

// The roles a gateway's video capabilities (GET /v1/videos/capabilities) can list.
export const MEDIA_ROLES = ["video", "video-edit"]

// Image capabilities read, by gateway and key: { at, entry }. Read again after a minute, as the
// gateway's Cache-Control says (private, max-age=60).
const imageReads = new Map()
let imageReadCount = 0

/**
 * What a gateway's @image takes for this key (GET /v1/images/capabilities): the entry its order runs
 * first (order[0], else the one listed as @image, else the first listed) with the gateway's order and
 * workflows beside it, or undefined when it serves none (404, an empty list) or cannot be asked now.
 * cached: only what was read before. Never fails.
 */
export async function imageCapabilities(provider, { env = process.env, transport = fetch, signal, cached = false, force = false } = {}) {
  // By the key the request sends (a saved key too, not only the environment's), as a digest: two
  // accounts on one gateway never share what each may use.
  const id = documentKey(provider, env)
  const saved = cachedConnect(provider, env)?.image
  const local = imageReads.get(id)
  const kept = saved && (!local || saved.at > local.at || saved.at === local.at && saved.denied) ? saved : local
  if (cached || kept && !force && Date.now() - kept.at < (kept.maxAgeMs ?? 60000)) {
    // An image helper may have fetched this before the Connect document arrived.
    if (!cached && kept && !saved) rememberImage(id, kept)
    return kept?.entry
  }
  const read = async () => {
    const asked = ++imageReadCount
    const at = Date.now()
    const headers = kept?.etag && kept.entry ? { "If-None-Match": kept.etag } : {}
    const response = await request(provider, "images/capabilities", undefined, env, 4000, transport, "metadata", signal, { headers })
      .catch((error) => [401, 403, 404, 405, 501].includes(error.status) ? { denied: error.status } : undefined)
    signal?.throwIfAborted()
    if (!response) return kept?.entry
    const unchanged = response.status === 304
    const body = response.denied ? { data: [], denied: response.denied } : unchanged ? { data: [] } : await response.json().catch(() => undefined)
    signal?.throwIfAborted()
    if (!Array.isArray(body?.data)) return kept?.entry
    const list = body.data.filter((item) => item && (!item.role || item.role === "@image") && typeof item.model === "string" && item.status !== "unavailable")
    const order = Array.isArray(body?.order) ? body.order.filter((model) => typeof model === "string") : []
    const first = list.find((item) => item.model === order[0]) ?? list.find((item) => item.role === "@image") ?? list[0]
    const entry = first ? { ...first, role: "@image", ...(order.length ? { order } : {}), ...(list.length > 1 ? { engines: list } : {}), ...(body?.workflows ? { workflows: body.workflows } : {}) } : undefined
    const latest = imageReads.get(id)
    if (latest && latest.asked > asked) return latest.entry
    const etag = unchanged ? kept.etag : response.headers?.get("etag")
    const age = response.headers ? capabilityAge(response) : undefined
    const maxAgeMs = age ?? (unchanged ? kept.maxAgeMs : undefined)
    const snapshot = { at, entry: unchanged ? kept.entry : entry, ...(etag ? { etag } : {}), ...(maxAgeMs !== undefined ? { maxAgeMs } : {}), ...body.denied ? { denied: body.denied } : {}, known: !body.denied || [401, 403].includes(body.denied) }
    const saved = age === null ? { at, maxAgeMs: 0, known: false } : snapshot
    imageReads.set(id, { ...saved, asked })
    rememberImage(id, saved)
    return snapshot.entry
  }
  return provider.apiKeyEnv ? shareDiscovery(transport, signal, [id, "images", kept?.etag], read) : read()
}

/**
 * The role (image, video, mesh) as the gateways set up here offer it to this key: { providerID,
 * provider, name, chain, serves, state, capabilities? } from the first gateway whose connect document
 * or media capabilities list it (main's gateway first), or { missing } saying why not. A document this process read within its max
 * age is used again; a gateway that cannot answer now is judged by the last document read from it.
 * recheck: the media capabilities are asked again whatever their age. cached: judged only by the documents this process holds (read here, or from the cache file:
 * src/nurel-connect.js useConnectCache), never asking a gateway, as a launch does.
 */
export async function connectRole(registry, role, { env = process.env, transport = fetch, cached = false, recheck = false, requireFresh = false, signal } = {}) {
  signal?.throwIfAborted()
  const mainGateway = registry.main?.split("/")[0]
  const gateways = Object.entries(registry.providers).filter(([, provider]) => provider.kind === "nurel")
    .toSorted((a, b) => Number(b[0] === mainGateway) - Number(a[0] === mainGateway))
  const serve = `the inference server behind it must serve a${/^[aeiou]/.test(role) ? "n" : ""} ${role} model as the @${role} role`
  if (!gateways.length) return { missing: `No Nurel Connect gateway is set up here (nurelcode connect URL) to offer @${role}; ${serve}.` }
  const reads = await Promise.all(gateways.map(async ([providerID, provider]) => {
    const fresh = cached || connectRefreshDelay(provider, env) > 0 ? cachedConnect(provider, env) : undefined
    const read = fresh ?? (cached ? { error: new Error("NurelCode has not read its connect document yet") }
      : await readConnect(provider, env, transport, { timeoutMs: 4000, signal }).catch((error) => {
        signal?.throwIfAborted()
        return cachedConnect(provider, env) ?? { error }
      }))
    // A video role may be listed only by the gateway's video capabilities, read beside its document.
    // recheck: asked again whatever their age (a 304 while unchanged), as a take is, since the key's
    // engine order may have changed in another process.
    const media = !cached && read.doc && MEDIA_ROLES.includes(role)
      ? await refreshMedia(provider, env, transport, { signal, force: recheck, requireFresh, timeoutMs: requireFresh ? 15000 : undefined }) : undefined
    const mesh = !cached && read.doc && role === "mesh" ? await refreshMesh(provider, env, transport, { signal, force: recheck }) : undefined
    const image = !cached && read.doc && role === "image" ? await imageCapabilities(provider, { env, transport, signal, force: recheck }) : undefined
    const current = cachedConnect(provider, env, read) ?? read
    return { providerID, provider, name: current.doc?.gateway?.name ?? provider.gateway?.name ?? gatewayRoot(provider.baseURL), ...current,
      ...(mesh ? { mesh } : {}), ...(image ? { image: { entry: image } } : {}), ...(requireFresh || media ? { media } : {}) }
  }))
  signal?.throwIfAborted()
  const listed = (read) => {
    if (MEDIA_ROLES.includes(role) && read.mediaDenied) return false
    if (["mesh", "image"].includes(role) && read[role]?.known && !read[role].entry) return false
    return Array.isArray(read.doc?.roles?.[role]) && read.doc.roles[role].length > 0
  }
  const offered = (read) => ["mesh", "image"].includes(role) ? read[role]?.entry : read.media?.[role]
  const found = reads.find((read) => listed(read) || offered(read))
  if (!found) return { missing: [`${reads.length === 1 ? `The Nurel Connect gateway ${reads[0].name} does not list` : "No configured Nurel Connect gateway lists"} @${role} for your key: ${serve}.`,
    ...reads.filter((read) => read.error).map((read) => `${read.name} could not be read: ${read.error.message}`),
    ...reads.flatMap((read) => {
      const denied = MEDIA_ROLES.includes(role) ? read.mediaDenied : read[role]?.denied
      return [401, 403].includes(denied) ? [`${read.name}: @${role} is not permitted for this key (HTTP ${denied}).`] : []
    })].join("\n") }
  // A media role the gateway's capabilities list (src/nurel-connect.js readMedia) comes with what its
  // model takes: sizes, seconds, presets and its prompt guide.
  const media = offered(found)
  if (!listed(found)) {
    // mesh.engine names the backend, while older offers put "up" or "ready" here.
    const named = role === "mesh" && media.object === "mesh.engine" && media.engine === media.model
    const state = named ? "listed" : media.engine ?? "ready"
    return { providerID: found.providerID, provider: found.provider, name: found.name, chain: [media.model], serves: media.model, state, capabilities: media }
  }
  const entry = connectModels(found.doc, found.provider.models).find((item) => item.model.gateway.role === role)?.model.gateway
  return { providerID: found.providerID, provider: found.provider, name: found.name, chain: found.doc.roles[role], serves: entry?.serves, state: entry?.state, ...(media ? { capabilities: media } : {}) }
}

/**
 * Reads again the image, video and mesh capabilities of every gateway set up here whose connect document
 * this process holds, as a launch does once it checked them, so capability-only media roles back
 * their plugins from the next reload. Never fails.
 */
export async function refreshGatewayMedia(registry, { env = process.env, transport = fetch, signal } = {}) {
  const gateways = Object.values(registry.providers).filter((provider) => provider.kind === "nurel" && cachedConnect(provider, env))
  const unique = new Map(gateways.map((provider) => [documentKey(provider, env), provider]))
  await Promise.all([...unique.values()].flatMap((provider) => [
    imageCapabilities(provider, { env, transport, signal, force: true }),
    refreshMedia(provider, env, transport, { signal, force: true }),
    refreshMesh(provider, env, transport, { signal, force: true }),
  ].map((read) => read.catch(() => undefined))))
}

/**
 * A role-backed plugin's state (video, mesh): ready while a gateway set up here lists the role for
 * this key, its backing { role, provider, serves }; otherwise it needs a model, and the detail names
 * the role the inference server must serve.
 */
export async function roleState({ registry: file, workspace, env = process.env, transport = fetch, cached = false } = {}, role) {
  const { NO_REGISTRY, readRegistry } = await import("./media.js")
  const registry = await readRegistry(file, workspace)
  if (!registry) return { state: "needs-model", detail: `${NO_REGISTRY}\nIt then needs a Nurel Connect gateway whose inference server serves @${role}.` }
  const found = await connectRole(registry, role, { env, transport, cached })
  if (found.missing) return { state: "needs-model", detail: found.missing }
  return { state: "ready", detail: `Nurel Connect's @${role} on ${found.name}${found.serves ? ` answers with ${found.serves} (${found.state})` : ""}.`,
    backing: { role: `@${role}`, provider: found.providerID, ...(found.serves ? { serves: found.serves } : {}) } }
}

/**
 * One generation job on a gateway role, as the video and mesh contracts define it: POST /v1/ROUTE
 * with body returns { id, status }; GET /v1/JOBS/ID (JOBS is ROUTE unless named: an edit posted to
 * videos/edits is polled under videos) reports its status (queued, in_progress, completed, failed or
 * cancelled), progress (0-100), queue_position and eta_seconds until it ends; GET /v1/JOBS/ID/content
 * returns the result, streamed into file (at most maxBytes). The POST carries an Idempotency-Key, so
 * asking again after a full queue (429, after the Retry-After it names) never makes a second job.
 * Polls after delayMs, half as long again each time up to maxDelayMs, within limitMs; progress(job)
 * hears each answer. signal (the tool call stopped) or the limit cancels the job on the gateway
 * (DELETE /v1/JOBS/ID), so it stops using the card. Resolves { id, status, progress, seconds, bytes,
 * job } where job is the last status the gateway gave (its resolved size, seconds and seed). Every
 * request names agent to the gateway. In workspace, the request's key is kept by what identity (body
 * unless given: a body naming an upload's id, new each time, gives one naming the upload's content).
 */
export async function runJob({ provider, route, body, file, env = process.env, transport = fetch, agent, signal, limitMs, progress = () => {}, delayMs = 1000, maxDelayMs = 10000, maxBytes, what = "job", jobs = route, workspace, identity = body }) {
  const started = Date.now()
  // The job's deadline, released once the job ends, however it ends.
  const bound = timeBound(limitMs)
  const limit = bound.signal
  const stop = signal ? AbortSignal.any([signal, limit]) : limit
  // stop owns the job deadline; a second request timer shortened to that same
  // deadline can fire first and disguise the job limit as a connection error.
  const ask = (path, payload, timeoutMs = 30000, options) => request(provider, path, payload, env, timeoutMs, transport, agent, stop, options)
  // In a project, the key is kept until the job is collected (src/media-journal.js): the same request
  // asked again after NurelCode restarted mid-job gets the job the gateway already has.
  const { jobDone, jobKey, requestHash } = await import("../media-journal.js")
  const hash = requestHash(route, identity)
  const kept = workspace ? await jobKey(workspace, hash).catch(() => undefined) : undefined
  const key = kept?.key ?? randomUUID()
  const ended = (error, job) => {
    if (signal?.aborted) return new Error(`Cancelled while the ${what} ${job?.id ?? "request"} ran${job?.id ? "; NurelCode asked the gateway to stop it" : ""}.`)
    if (limit.aborted || Date.now() >= started + limitMs) return new Error(`The ${what} ${job?.id ?? "request"} did not finish within ${Math.round(limitMs / 100) / 10} s${job?.status ? ` (last: ${status(job)})` : ""}${job?.id ? "; NurelCode asked the gateway to stop it" : ""}.`)
    return error
  }
  // A job left behind (stopped, out of time, or its result unusable) is cancelled; one that ended is not.
  const cancel = (job) => {
    if (!job?.id || ["completed", "failed", "cancelled", "expired"].includes(job.status)) return
    void request(provider, `${jobs}/${encodeURIComponent(job.id)}`, undefined, env, 10000, transport, agent, undefined, { method: "DELETE" }).then((response) => response.body?.cancel(), () => {})
  }
  const disconnected = (error) => ["ETIMEDOUT", "ECONNRESET", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_BODY_TIMEOUT"].includes(error?.cause?.cause?.code ?? error?.cause?.code ?? error?.code)
  // A full queue (429) is waited out as the gateway asks, within the job's time.
  const create = async () => {
    let disconnects = 0
    for (;;) {
      const created = await ask(route, body, 120000, { headers: { "Idempotency-Key": key } }).then(json).catch((error) => error)
      if (!(created instanceof Error)) return created
      const full = created.status === 429
      const broken = disconnected(created) || [502, 503, 504].includes(created.status)
      if (stop.aborted || !full && (!broken || disconnects++ >= 4)) throw ended(created)
      const wait = Math.max(0.05, created.retryAfter ?? (full ? 10 : 2 ** disconnects)) * 1000
      if (Date.now() + wait >= started + limitMs) throw ended(created)
      progress(full ? { status: "waiting", queue: "full", retryAfter: wait / 1000 } : { status: "reconnecting" })
      await delay(wait, undefined, { signal: stop }).catch((error) => { throw ended(error) })
    }
  }
  // A lost status response does not stop the render. Retry only reads, with
  // the same job ID. After a prolonged outage keep the journal key for resume.
  const state = { job: undefined, disconnected: false }
  const read = async (job, suffix = "", timeout) => {
    for (let attempt = 0; ; attempt++) {
      const reply = await ask(`${jobs}/${encodeURIComponent(job.id)}${suffix}`, undefined, timeout)
        .then((response) => suffix ? saveBody(response, file, maxBytes, stop) : json(response)).catch((error) => error)
      if (!(reply instanceof Error)) return reply
      const transient = disconnected(reply) || [408, 429, 500, 502, 503, 504].includes(reply.status) || /^Cannot reach /.test(reply.message)
      if (!transient || stop.aborted || Date.now() >= started + limitMs) throw ended(reply, job)
      const wait = Math.max((reply.retryAfter ?? 0) * 1000, Math.min(maxDelayMs, delayMs * 2 ** attempt))
      if (attempt >= 5 || Date.now() + wait >= started + limitMs) {
        state.disconnected = Boolean(workspace)
        throw reply
      }
      progress({ ...job, status: "reconnecting" })
      await delay(wait, undefined, { signal: stop }).catch((error) => { throw ended(error, job) })
    }
  }
  try {
    const created = await create()
    if (typeof created?.id !== "string" || !/^[\w.-]{1,128}$/.test(created.id)) throw new Error(`The gateway accepted the ${what} without a usable id (it answered ${JSON.stringify(created).slice(0, 200)})`)
    state.job = created
    progress(created)
    const poll = async (job, wait, since = performance.now()) => {
      if (job.status === "completed") return job
      if (["failed", "cancelled", "expired"].includes(job.status)) throw new Error(`The ${what} ${job.id} ${job.status}${job.error?.message ? `: ${job.error.message}` : typeof job.error === "string" ? `: ${job.error}` : ""}`)
      await delay(wait, undefined, { signal: stop }).catch((error) => { throw ended(error, job) })
      const next = await read(job)
      if (next?.id !== undefined && next.id !== job.id) throw new Error(`The gateway answered for ${next.id} when asked about the ${what} ${job.id}`)
      const current = { ...next, id: job.id }
      const now = performance.now()
      const changed = ["status", "progress", "phase"].some((field) => current[field] !== job[field])
      const updated = changed ? now : since
      state.job = jobProgress(current, now - updated)
      progress(state.job)
      return poll(current, Math.min(maxDelayMs, wait * 1.5), updated)
    }
    const done = await poll(created, delayMs)
    const bytes = await read(done, "/content", 300000)
    if (workspace) await jobDone(workspace, hash)
    return { id: done.id, status: done.status, ...(Number.isFinite(done.progress) ? { progress: done.progress } : {}), seconds: Math.round((Date.now() - started) / 100) / 10, bytes, job: done, created, ...(kept?.resumed ? { resumed: true } : {}) }
  } catch (error) {
    if (state.disconnected && !stop.aborted) throw error
    cancel(state.job)
    // A job that failed or was stopped is not resumed: asking again is a new job. One cut off by the
    // process ending never reaches here, and is; nor is one that completed but whose result was lost on
    // the way (the key is kept, so asked again the gateway answers with that job, not a new one).
    // So is one whose creation's answer was lost (no job known, no refusal): the gateway may have it.
    // A result over the cap is let go too: asked again, the same key would collect the same result.
    const refused = error?.status >= 400 && error.status < 500 && ![408, 429].includes(error.status)
    const unknown = !state.job && !refused
    if (workspace && (signal?.aborted || error?.oversize || !(state.job?.status === "completed" || unknown))) await jobDone(workspace, hash)
    throw error
  } finally { bound.clear() }
}

// A gateway can keep reporting "2 seconds left" during a long final stage.
// Only change the display. Keep polling the original job to its real deadline.
export function jobProgress(job, unchangedMs) {
  if (job.status !== "in_progress" || !Number.isFinite(job.eta_seconds) || job.eta_seconds <= 0
    || unchangedMs < Math.max(30000, job.eta_seconds * 2000)) return job
  return { ...job, eta_seconds: null, unchangedSeconds: Math.floor(unchangedMs / 1000) }
}

/** A job's status in a few words, as the tool's running state shows it: in_progress 40% (about 12 s left), queued (2nd in line). */
export function status(job) {
  if (job.status === "waiting" && job.queue === "full") return `the gateway's queue is full; asking again in ${Math.round(job.retryAfter)} s`
  // The gateway's phase of a running job (generating, validating, ...) and, for a queued one, what it
  // waits for: a long wait then reads as the mesh or the card checks ahead of it, not as slowness.
  const phase = job.status === "in_progress" && typeof job.phase === "string" && job.phase ? ` ${job.phase.replaceAll("_", " ")}` : ""
  const waiting = job.status === "queued" && WAITING[job.waiting_for] ? `waiting for ${WAITING[job.waiting_for]}` : ""
  const line = Number.isSafeInteger(job.queue_position) && job.queue_position > 0 ? `${ordinal(job.queue_position)} in line` : ""
  const eta = Number.isFinite(job.eta_seconds) && job.eta_seconds > 0 ? `about ${Math.round(job.eta_seconds)} s left` : ""
  const said = [line || eta, waiting, job.unchangedSeconds && `progress unchanged for ${job.unchangedSeconds} s`].filter(Boolean).join(", ")
  // A mesh job's progress is a fraction (0-1), a video job's a percentage.
  const percent = Number.isFinite(job.progress) ? Math.round(job.progress < 1 && !Number.isInteger(job.progress) || (job.progress === 1 && (phase || job.object === "mesh" || job.status === "completed")) ? job.progress * 100 : job.progress) : undefined
  return `${job.status ?? "unknown"}${phase}${percent !== undefined ? ` ${percent}%` : ""}${said ? ` (${said})` : ""}`
}

// What a queued job waits for, as the gateway names it.
const WAITING = { mesh: "a mesh generating on the card", card_check: "the card's checks after a mesh", engine_restart: "the engine to restart", engine: "the engine (down or fenced)", gpu: "the card" }

function ordinal(number) {
  const tens = number % 100
  return `${number}${tens >= 11 && tens <= 13 ? "th" : ["th", "st", "nd", "rd"][number % 10] ?? "th"}`
}

// A response body written to file as it arrives, refused past maxBytes. The pipeline owns the file's
// stream: a write that fails (a full disk), even while waiting for it to drain, rejects here, as does
// signal, and the body is cancelled; only our own partial file can be removed for another attempt.
async function saveBody(response, file, maxBytes, signal) {
  const written = { bytes: 0 }
  const output = await open(file, "wx", 0o600).catch(async (error) => {
    await response.body?.cancel().catch(() => {})
    throw error
  })
  await pipeline(response.body, async function* (chunks) {
    for await (const chunk of chunks) {
      written.bytes += chunk.length
      if (written.bytes > maxBytes) throw Object.assign(new Error(`The result is larger than ${Math.round(maxBytes / 1024 / 1024)} MB; NurelCode did not keep it`), { oversize: true })
      yield chunk
    }
  }, output.createWriteStream(), { signal }).catch(async (error) => {
    await rm(file, { force: true })
    throw error
  })
  return written.bytes
}
