import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { effortProfile } from "./effort-policy.js"
import { modelIdentity } from "./model-identity.js"
import { timedFetch } from "./timeout-signal.js"
import { currentKey } from "./keys.js"
import { projectCache, projectCacheKey, projectHeaders, validScope } from "./project-scope.js"

// A nurel gateway (connect contract nurel.connect/v1): one URL and one key per person for every
// model of a fleet. NurelCode reads what this person may use from the gateway's connect document
// and keeps it as a provider of kind nurel: each role (@main, @coder, @reviewer) as a model the
// gateway resolves on every request, with the budget of the model answering for it now, and each
// alias the gateway offers. The gateway places every request itself: a nurel provider has no
// slots, slot leases or context probes. A library, not a plugin.

export const CONNECT_SCHEMA = "nurel.connect/v1"
// The variable a gateway key is saved under unless the user names another.
export const GATEWAY_KEY = "NUREL_CONNECT_KEY"
// The roles every gateway offers, in the order NurelCode lists them.
export const GATEWAY_ROLES = ["main", "coder", "reviewer", "creative"]
export const GATEWAY_STATES = ["ready", "busy", "loading", "standby", "offline"]
// busy only means a request queues.
const USABLE = ["ready", "busy"]
// A gateway state as the connection record has it: usable is ready, loading and standby wait, the
// rest cannot serve.
const connectionState = (state) => USABLE.includes(state) ? "ready" : ["loading", "standby"].includes(state) ? state : "unavailable"
// What a connect document is reread for when nothing says it changed sooner (refresh.max_age_s).
export const GATEWAY_MAX_AGE_S = 60

// The gateway's own address: its base URL without /v1 or a trailing slash.
export function gatewayRoot(url) {
  return url.replace(/\/+$/, "").replace(/\/v1$/, "")
}

/**
 * GET /nurel/v1/hello needs no key: it says a URL is a nurel gateway before NurelCode asks for one.
 * Any other answer (a model server's 404, a refusal, silence) means it is not one: undefined.
 */
export async function gatewayHello(url, transport = fetch, timeoutMs = 4000) {
  const response = await timedFetch(transport, timeoutMs)(`${gatewayRoot(url)}/nurel/v1/hello`, { redirect: "error" }).catch(() => undefined)
  if (!response?.ok) {
    await response?.body?.cancel().catch(() => {})
    return undefined
  }
  const hello = await response.json().catch(() => undefined)
  return hello?.schema === CONNECT_SCHEMA && typeof hello.gateway?.id === "string" ? hello : undefined
}

// The connect documents read in this process, by gateway, account and project: their ETag makes a reread that
// finds nothing new a 304, and their rev is what a response's X-Nurel-Rev is compared with.
const documents = new Map()
// The file this process keeps them in for the next one (useConnectCache), and its writes, in order.
const disk = { file: undefined, scope: undefined, writes: Promise.resolve() }

/**
 * Backs scoped discovery with a private project cache. Unscoped discovery uses the registry cache. The
 * documents saved there are taken up now, each unless this process holds a newer one, so a launch
 * can judge what a gateway offers (its roles, for the plugins they back) without asking it; and every
 * document read from a gateway from here on is saved there for the next process. Each is kept by
 * gateway and a hash of the key and project scope, never their raw values; its age is its own, so a refresh falls due as
 * it would have. A file that cannot be read gives nothing.
 */
export async function useConnectCache(file, env = process.env) {
  const id = projectHeaders(env)["X-Nurel-Project"]
  if (id) {
    file = projectCache(env, id)
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  }
  disk.file = file
  const scope = id && projectCacheKey(id)
  disk.scope = scope
  const saved = await readFile(file, "utf8").then(JSON.parse).catch(() => undefined)
  for (const [key, entry] of Object.entries(saved?.documents ?? {})) {
    if (entry?.doc?.schema !== CONNECT_SCHEMA || !Array.isArray(entry.doc.models) || !Number.isFinite(entry.at)) continue
    if (key.split("\0")[2] !== scope) continue
    const state = documents.get(key) ?? { sequence: 0, failures: 0 }
    if (state.transient && state.at >= entry.at) continue
    // The media roles read last (refreshMedia), here or by another process, go with whichever document is kept.
    const held = state.read
    const media = newestMedia(held, entry)
    const mesh = newestSnapshot("mesh", entry.mesh, held?.mesh)
    const image = newestSnapshot("image", entry.image, held?.image)
    if ((state.at ?? 0) >= entry.at) {
      if (media.mediaAt === held?.mediaAt && media.mediaDenied === held?.mediaDenied && mesh === held?.mesh && image === held?.image) continue
      const { media: _media, mediaAt: _at, mediaEtag: _etag, mediaDenied: _denied, mediaMaxAgeMs: _age, ...rest } = held
      state.read = { ...rest, ...media, ...(mesh ? { mesh } : {}), ...(image ? { image } : {}) }
      continue
    }
    // An in-flight read must still own the same state when it settles.
    Object.assign(state, { transient: undefined, read: { doc: entry.doc, etag: entry.etag, ...media, ...(mesh ? { mesh } : {}), ...(image ? { image } : {}) },
      at: entry.at, checkedAt: performance.now() - (Date.now() - entry.at) })
    documents.set(key, state)
  }
}

/** Resolves once the cache file writes asked for so far are done. */
export function connectCacheWritten() {
  return disk.writes
}

// Writes what this process holds to the cache file, keeping what other processes saved there that
// is newer, through a new file renamed into place. A write that fails loses the cache, nothing else.
function saveConnectCache() {
  const file = disk.file
  const scope = disk.scope
  disk.writes = disk.writes.then(async () => {
    const saved = (await readFile(file, "utf8").then(JSON.parse).catch(() => undefined))?.documents ?? {}
    const held = Object.fromEntries([...documents].filter(([key, state]) => {
      if (key.split("\0")[2] !== scope) return false
      const prior = saved[key]
      if (state.transient) {
        if (prior?.at <= state.at) delete saved[key]
        return false
      }
      return state.read && (state.at > (prior?.at ?? 0) || (state.read.mediaAt ?? 0) > (prior?.mediaAt ?? 0)
        || state.read.mediaDenied && state.read.mediaAt === prior?.mediaAt
        || ["mesh", "image"].some((role) => state.read[role] && state.read[role].at >= (prior?.[role]?.at ?? 0)))
    })
      .map(([key, state]) => {
        // Each endpoint is read independently. A new mesh result must not roll back another
        // process's newer text document or video capabilities when it saves the shared cache.
        const document = state.at >= (saved[key]?.at ?? 0) ? { ...state.read, at: state.at } : saved[key]
        const media = newestMedia(state.read, saved[key])
        const mesh = newestSnapshot("mesh", state.read.mesh, saved[key]?.mesh)
        const image = newestSnapshot("image", state.read.image, saved[key]?.image)
        return [key, { at: document.at, doc: document.doc, ...(document.etag ? { etag: document.etag } : {}),
          ...media, ...(mesh ? { mesh } : {}), ...(image ? { image } : {}) }]
      }))
    const temporary = `${file}.${randomUUID()}.tmp`
    await writeFile(temporary, `${JSON.stringify({ version: 1, documents: { ...saved, ...held } })}\n`, { mode: 0o600 })
    await rename(temporary, file).catch(async (error) => { await rm(temporary, { force: true }); throw error })
  }).catch(() => {})
}

/**
 * The connect document of the person whose key provider.apiKeyEnv names: { doc, etag, media? }, in its
 * thinking view (THINKING_VIEW): the same document with each offer's thinking policy. A 304 answers
 * with the copy read before. Gateway errors become the messages gatewayMessage writes. media: the
 * media roles the gateway's capabilities listed when last read (refreshMedia).
 */
export async function readConnect(provider, env = process.env, transport = fetch, { timeoutMs = 8000, signal } = {}) {
  signal?.throwIfAborted()
  const key = documentKey(provider, env)
  if (!documents.has(key)) documents.set(key, { sequence: 0, failures: 0 })
  const state = documents.get(key)
  const sequence = ++state.sequence
  const cached = state.read
  return gatewayRequest(provider, "connect", { env, transport, timeoutMs, signal, query: `?view=${THINKING_VIEW}`, headers: cached?.etag ? { "If-None-Match": cached.etag } : {} }).then(async (response) => {
    const doc = response.status === 304 && cached ? cached.doc : await response.json().catch(() => undefined)
    signal?.throwIfAborted()
    if (doc?.schema !== CONNECT_SCHEMA || !Array.isArray(doc.models) || !doc.roles || typeof doc.roles !== "object")
      throw new Error(`The nurel gateway at ${gatewayRoot(provider.baseURL)} sent a connect document NurelCode cannot read (schema ${doc?.schema ?? "missing"}; it reads ${CONNECT_SCHEMA})`)
    // The response header carries role defaults without changing the v1 body.
    // Never accept one outside the intersection of the advertised fallback levels.
    // Validators cover the document body. A fresh qualification can arrive on
    // a 304. Never mutate the shared document while newer reads may be pending.
    const costs = response.headers.get("x-nurel-prefix-changes")
    const names = costs && costs.length <= 4096 ? await Promise.resolve().then(() => JSON.parse(costs)).catch(() => undefined) : undefined
    const qualified = Array.isArray(names) && names.every((name) => typeof name === "string" && name.length > 0)
    if (response.status !== 304) {
      const header = response.headers.get("x-nurel-role-efforts")
      if (header && header.length <= 4096) {
        const policy = await Promise.resolve().then(() => JSON.parse(header)).catch(() => undefined)
        if (policy && typeof policy === "object" && !Array.isArray(policy)) doc.roleEfforts = policy
      }
    }
    // Keep newer capability reads that settled while the text request was in flight.
    if (sequence < (state.applied ?? 0)) {
      if (state.transient) throw new Error("A newer private Connect response superseded this request")
      return state.read
    }
    const noStore = capabilityAge(response) === null
    if (response.status === 304 && state.transient) throw new Error("A private Connect document needs a fresh response")
    const settled = response.status === 304 && cached ? state.read : { ...state.read, doc, etag: response.headers.get("etag") ?? undefined }
    const updated = qualified ? { ...settled, doc: { ...doc, prefixCosts: names } } : settled
    // Hand this answer to its own caller only. A WeakSet lets a pending model
    // sync verify it still owns the latest read without retaining the response.
    const result = noStore ? { doc: updated.doc } : updated
    Object.assign(state, { read: noStore ? {} : updated, transient: noStore ? new WeakSet([result]) : undefined, refreshSeconds: updated.doc.refresh?.max_age_s,
      applied: sequence, checkedAt: performance.now(), at: Date.now() })
    if (sequence === state.sequence) Object.assign(state, { retryAt: undefined, failures: 0 })
    if (disk.file) saveConnectCache()
    return result
  }).catch((error) => {
    if ([401, 403].includes(error.status) && sequence >= (state.applied ?? 0)) {
      // Losing authorization revokes cached capabilities even if an older,
      // successful request finishes later.
      Object.assign(state, { read: undefined, transient: new WeakSet(), applied: sequence, at: Date.now(), answers: undefined })
      if (disk.file) saveConnectCache()
    }
    if (!signal?.aborted && sequence === state.sequence) {
      state.failures++
      state.retryAt = performance.now() + Math.min(60000, 1000 * 2 ** Math.min(state.failures - 1, 6))
    }
    throw error
  })
}

// The media models a gateway serves beside its chat models, by role (video, video-edit, ...): GET
// /v1/videos/capabilities lists each with the role it answers (@video), its tasks, sizes, seconds,
// presets, LoRAs and prompt guide. Asked with the ETag of the copy held (etag), a 304 says it is
// unchanged. Resolves { media: { [role]: entry } | null (it lists none or has no such endpoint),
// etag?, maxAgeMs? }, { unchanged: true, maxAgeMs? }, or undefined when it could not be asked now.
// Never fails.
export async function readMedia(provider, env = process.env, transport = fetch, { timeoutMs = 4000, signal, etag, route = "videos" } = {}) {
  return shareDiscovery(transport, signal, [documentKey(provider, env), route, etag, timeoutMs],
    () => fetchMedia(provider, env, transport, { timeoutMs, signal, etag, route }))
}

// Share the parsed result, never the consumable Response. A later recheck must be
// able to observe a revocation even if the original request is still pending.
const discovery = new WeakMap()
export function shareDiscovery(transport, signal, scope, read) {
  signal?.throwIfAborted()
  const active = discovery.get(transport) ?? new Map()
  discovery.set(transport, active)
  const key = JSON.stringify(scope)
  const prior = active.get(key)
  if (prior && prior.signal === signal) return prior.result
  const item = { signal, result: read() }
  active.set(key, item)
  queueMicrotask(() => {
    if (active.get(key) === item) active.delete(key)
  })
  return item.result
}

export function capabilityAge(response) {
  const control = response.headers.get("cache-control") ?? ""
  if (/\bno-store\b/i.test(control)) return null
  if (/\bno-cache\b/i.test(control)) return 0
  const age = /(?:^|,)\s*max-age\s*=\s*"?(\d+)/i.exec(control)?.[1]
  return age === undefined ? undefined : Math.min(MEDIA_MAX_AGE_MS, Number(age) * 1000)
}

async function fetchMedia(provider, env, transport, { timeoutMs, signal, etag, route }) {
  const key = currentKey(provider.apiKeyEnv, env)
  if (!key) return undefined
  const response = await timedFetch(transport, timeoutMs, signal)(`${gatewayRoot(provider.baseURL)}/v1/${route}/capabilities`,
    { redirect: "manual", headers: { Authorization: `Bearer ${key}`, ...projectHeaders(env), "X-Nurel-Agent": `nurelcode-${process.pid}/metadata`, ...(etag ? { "If-None-Match": etag } : {}) } }).catch(() => undefined)
  if (!response) return undefined
  const age = capabilityAge(response)
  const maxAgeMs = age === null ? { noStore: true } : age === undefined ? {} : { maxAgeMs: age }
  if (response.status === 304 && etag) return { unchanged: true, ...maxAgeMs }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    if ([401, 403].includes(response.status)) return { media: null, denied: response.status, known: true }
    return [404, 405, 501].includes(response.status) ? { media: null } : undefined
  }
  const body = await response.json().catch(() => undefined)
  if (!Array.isArray(body?.data)) return undefined
  // A role may have several engines (@video: a fast one and a controlled one): the first is the one a
  // plain request runs on, and every one is listed (engines) with what it takes. What the gateway says
  // about all of them (routing, motion_mask, warnings) goes with each.
  const listed = body.data.filter((entry) => typeof entry?.role === "string" && /^@[a-z][\w-]{0,31}$/.test(entry.role) && typeof entry.model === "string"
    && entry.status !== "unavailable" && (route !== "meshes" || entry.role === "@mesh" && (!Array.isArray(body.order) || body.order.includes(entry.model))))
  const shared = Object.fromEntries(["routing", "motion_mask", "first_frame_from_video", "keyframes_and_references", "warnings", "engine_guide"].filter((key) => body[key] !== undefined).map((key) => [key, body[key]]))
  if (typeof body.analysis?.available === "boolean") {
    const tracking = body.analysis.point_tracking
    shared.analysis = { available: body.analysis.available,
      ...(tracking ? { point_tracking: { max_subjects: tracking.max_subjects, max_frames_per_subject: tracking.max_frames_per_subject } } : {}) }
  }
  // The capabilities are the caller's: order is the key's engine chain (nurelcode connect roles set
  // video ...), enabled engines only, the first the one "@video" runs on (default_model, all a gateway
  // without order says). data[] keeps the gateway's table order, so the engines are put in the chain's,
  // those outside it last: "@video" never goes to them, though a take may name one.
  const order = Array.isArray(body.order) ? body.order.filter((model) => typeof model === "string") : typeof body.default_model === "string" ? [body.default_model] : []
  const rank = (entry) => order.includes(entry.model) ? order.indexOf(entry.model) : order.length
  const ordered = Array.isArray(body.order) ? { order, ...(typeof body.order_source === "string" ? { order_source: body.order_source } : {}) } : {}
  const media = mediaRoles(Object.fromEntries([...new Set(listed.map((entry) => entry.role))].map((role) => {
    const engines = listed.filter((entry) => entry.role === role).toSorted((a, b) => rank(a) - rank(b))
    return [role.slice(1), { ...engines[0], ...(engines.length > 1 ? { engines } : {}), ...(role === "@video" ? ordered : {}), ...(Object.keys(shared).length ? { gateway: shared } : {}) }]
  }))) ?? null
  return { media, ...(route === "meshes" ? { known: true } : {}), ...(response.headers.get("etag") ? { etag: response.headers.get("etag") } : {}), ...maxAgeMs }
}

function newestMedia(...reads) {
  const latest = reads.filter((read) => Number.isFinite(read?.mediaAt))
    .toSorted((a, b) => b.mediaAt - a.mediaAt || Number(Boolean(b.mediaDenied)) - Number(Boolean(a.mediaDenied)))[0]
  if (!latest) return {}
  const mediaAt = latest.mediaAt
  if ([401, 403].includes(latest.mediaDenied)) return { mediaAt, mediaDenied: latest.mediaDenied }
  return { mediaAt, ...(Number.isFinite(latest.mediaMaxAgeMs) ? { mediaMaxAgeMs: latest.mediaMaxAgeMs } : {}), ...(mediaRoles(latest.media) ? { media: latest.media, ...(typeof latest.mediaEtag === "string" ? { mediaEtag: latest.mediaEtag } : {}) } : {}) }
}

// media as readMedia gives it, when it lists any role.
function mediaRoles(media) {
  return media && typeof media === "object" && Object.keys(media).length ? media : undefined
}

// The longest the media capabilities read are used before they are asked about again (the gateway's
// Cache-Control max-age, when shorter, decides; a recheck with their ETag costs a 304).
export const MEDIA_MAX_AGE_MS = 10 * 60000

/**
 * Reads a gateway's media capabilities again (readMedia) unless they were read within
 * MEDIA_MAX_AGE_MS, and keeps them with its connect document (and in the cache file) for this
 * process and the next. Resolves the media roles known now, by role. Needs the connect document read
 * first; never fails.
 */
export async function refreshMedia(provider, env = process.env, transport = fetch, { timeoutMs = 4000, signal, force = false, requireFresh = false } = {}) {
  const state = documents.get(documentKey(provider, env))
  if (!state?.read) return undefined
  const fresh = state.read.mediaAt !== undefined && Date.now() - state.read.mediaAt < (state.read.mediaMaxAgeMs ?? MEDIA_MAX_AGE_MS)
  if (fresh && !force && !requireFresh) return state.read.media
  const sequence = state.mediaSequence = (state.mediaSequence ?? 0) + 1
  const at = Date.now()
  const found = await readMedia(provider, env, transport, { timeoutMs, signal, etag: state.read.media ? state.read.mediaEtag : undefined })
  if (!state.read || requireFresh && !found) return undefined
  if (found === undefined || sequence < (state.mediaApplied ?? 0)) return state.read.media
  state.mediaApplied = sequence
  const { media: _media, mediaAt: _at, mediaEtag: _etag, mediaMaxAgeMs: _age, mediaDenied: _denied, ...read } = state.read
  const age = found.maxAgeMs ?? (found.unchanged ? _age : undefined)
  const kept = found.unchanged ? { media: state.read.media, mediaEtag: state.read.mediaEtag } : { ...(found.media ? { media: found.media } : {}), ...(found.etag && found.media ? { mediaEtag: found.etag } : {}) }
  state.read = found.noStore ? { ...read, mediaAt: at, mediaMaxAgeMs: 0 } : { ...read, ...kept, mediaAt: at, ...(found.denied ? { mediaDenied: found.denied } : {}), ...(age !== undefined ? { mediaMaxAgeMs: age } : {}) }
  if (disk.file) saveConnectCache()
  return kept.media
}

// Mesh has its own endpoint, ETag and per-key access. It is deliberately separate from the video
// snapshot: a video 304 cannot refresh mesh's age or restore mesh access after a 403.
export async function refreshMesh(provider, env = process.env, transport = fetch, { timeoutMs = 4000, signal, force = false } = {}) {
  signal?.throwIfAborted()
  const state = documents.get(documentKey(provider, env))
  if (!state?.read) return undefined
  const cached = state.read.mesh
  if (cached && !force && Date.now() - cached.at < (cached.maxAgeMs ?? 60000)) return cached
  const sequence = state.meshSequence = (state.meshSequence ?? 0) + 1
  // The start orders reads across processes too: a slow success must not outdate a later refusal.
  const at = Date.now()
  const found = await readMedia(provider, env, transport, { timeoutMs, signal, route: "meshes", etag: cached?.etag })
  signal?.throwIfAborted()
  if (!state.read) return undefined
  if (sequence < (state.meshApplied ?? 0)) return state.read.mesh
  if (found === undefined) return cached
  const entry = found.unchanged ? cached?.entry : found.media?.mesh
  const etag = found.unchanged ? cached?.etag : found.etag
  const mesh = { at, maxAgeMs: found.maxAgeMs ?? (found.unchanged ? cached?.maxAgeMs : undefined) ?? 60000, known: found.unchanged ? cached?.known === true : found.known === true,
    ...(entry ? { entry } : {}), ...(etag && entry ? { etag } : {}), ...(found.denied ? { denied: found.denied } : {}) }
  state.meshApplied = sequence
  state.read = { ...state.read, mesh: found.noStore ? { at, maxAgeMs: 0, known: false } : mesh }
  if (disk.file) saveConnectCache()
  return mesh
}

// The image endpoint also works without a Connect document. Persist only after
// a document has been authenticated, scoped to the same gateway and account.
export function rememberImage(key, image) {
  const state = documents.get(key)
  if (!state?.read) return
  state.read = { ...state.read, image: newestSnapshot("image", image, state.read.image) }
  if (disk.file) saveConnectCache()
}

// The newer independently read snapshot wins, including one that revoked readiness.
function newestSnapshot(role, ...snapshots) {
  return snapshots.filter((entry) => entry && Number.isFinite(entry.at) && (!entry.entry || entry.entry.role === `@${role}` && typeof entry.entry.model === "string"))
    .toSorted((a, b) => b.at - a.at || Number(Boolean(b.denied)) - Number(Boolean(a.denied)))[0]
}

// Cache-only reads used by the registry writer and the root's next refresh timer. A successful
// 304 renews the advertised age too; failures back off without discarding the last document.
export function cachedConnect(provider, env = process.env, current) {
  const state = documents.get(documentKey(provider, env))
  if (state?.transient) return state.transient.has(current) ? { ...current, ...state.read } : undefined
  return state?.read
}

export function connectRefreshDelay(provider, env = process.env) {
  const state = documents.get(documentKey(provider, env))
  if (state?.retryAt !== undefined) return Math.max(0, state.retryAt - performance.now())
  if (!state?.read) return 0
  const age = state.read.doc?.refresh?.max_age_s ?? state.refreshSeconds
  return Math.max(0, state.checkedAt + Math.min(2147483647, Math.max(1000,
    (Number.isFinite(age) && age > 0 ? age : GATEWAY_MAX_AGE_S) * 1000)) - performance.now())
}

// The rev of the connect document this process read last for a provider, if it read one.
export function knownRev(provider, env = process.env) {
  return cachedConnect(provider, env)?.doc.rev
}

/**
 * Keeps what a response for a role said answered it (X-Nurel-Model) at the gateway's rev then
 * (X-Nurel-Rev), for roleServing. A response without a rev cannot be ordered against a document
 * and is not kept. True when it differs from what this process kept for the role before.
 */
export function noteAnswer(provider, role, model, rev, env = process.env) {
  if (typeof model !== "string" || !model || !Number.isSafeInteger(rev)) return false
  const key = documentKey(provider, env)
  if (!documents.has(key)) documents.set(key, { sequence: 0, failures: 0 })
  const state = documents.get(key)
  const before = state.answers?.[role]
  state.answers = { ...state.answers, [role]: { model, rev } }
  return before?.model !== model || before?.rev !== rev
}

// The answers this process kept for a provider's roles (noteAnswer), by role.
export function roleAnswers(provider, env = process.env) {
  return documents.get(documentKey(provider, env))?.answers ?? {}
}

// GET /nurel/v1/roles: each role's chain, where it comes from (user, operator or default), the
// alias answering now and its budget.
export async function readRoles(provider, env = process.env, transport = fetch) {
  return (await gatewayRequest(provider, "roles", { env, transport })).json()
}

// PUT /nurel/v1/roles: the person's own choice for one role (aliases in order), or null to go back
// to the operator's or the gateway's default. Role choices belong to the key, not to a machine.
export async function setRoleChoice(provider, role, aliases, env = process.env, transport = fetch) {
  return (await gatewayRequest(provider, "roles", { env, transport, method: "PUT", body: { [role]: aliases } })).json()
}

// The live view must never read or replace the normal discovery document or its ETag.
export async function readCapacity(provider, env = process.env, transport = fetch) {
  const response = await gatewayRequest(provider, "connect", { env, transport, query: "?view=capacity", cache: "no-store", timeoutMs: 2000,
    headers: { "Cache-Control": "no-cache" } })
  const doc = await response.json()
  if (doc?.schema !== CONNECT_SCHEMA || !Array.isArray(doc.models) || !doc.roles || Array.isArray(doc.roles) || typeof doc.roles !== "object"
    || provider.gateway?.id && doc.gateway?.id !== provider.gateway.id)
    throw new Error("The gateway returned an invalid capacity view")
  return doc
}

// One authorized gateway request; an answer that is not OK (304 aside) throws its message. A
// redirect is never followed, so the key goes to no other address: it is answered here, because
// the runtime's fetch (Bun's) counts a 304 among the redirects redirect: "error" refuses.
async function gatewayRequest(provider, route, { env, transport, timeoutMs = 8000, signal, method = "GET", body, headers = {}, query = "", cache }) {
  const key = currentKey(provider.apiKeyEnv, env)
  if (!key) throw new Error(`Missing ${provider.apiKeyEnv}, your key for the nurel gateway at ${gatewayRoot(provider.baseURL)}: save it with nurelcode key set ${provider.apiKeyEnv}`)
  const url = `${gatewayRoot(provider.baseURL)}/nurel/v1/${route}${query}`
  const response = await timedFetch(transport, timeoutMs, signal)(url, { method, redirect: "manual", ...(cache ? { cache } : {}),
    headers: { Authorization: `Bearer ${key}`, ...projectHeaders(env), "X-Nurel-Agent": `nurelcode-${process.pid}/metadata`, ...(body ? { "Content-Type": "application/json" } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) })
    .catch((error) => { throw new Error(`Cannot reach the nurel gateway at ${gatewayRoot(provider.baseURL)}: ${error.cause?.code ?? error.message}`, { cause: error }) })
  if (response.ok || response.status === 304) return response
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {})
    throw Object.assign(new Error(`The nurel gateway at ${gatewayRoot(provider.baseURL)} redirects ${route} elsewhere; NurelCode does not send your key on to another address. Set the gateway up at its own address with nurelcode connect URL.`), { status: response.status })
  }
  const failure = await gatewayFailure(response)
  throw Object.assign(new Error(gatewayMessage(failure, provider)), { status: response.status, gatewayCode: failure.code })
}

// Keep unscoped installations' cache keys stable. Scoped discovery, including
// same-turn requests and conditional reads, never borrows another project's result.
export function documentKey(provider, env = process.env) {
  const hash = createHash("sha256").update(currentKey(provider.apiKeyEnv, env) ?? "").digest("hex").slice(0, 16)
  const project = projectHeaders(env)["X-Nurel-Project"]
  return `${gatewayRoot(provider.baseURL)}\0${hash}` + (project ? "\0" + projectCacheKey(project) : "")
}

// The codes of errors the gateway itself makes (connect kit section 8). An engine's own error passes
// through the gateway as the engine wrote it, and keeps its words here too.
export const GATEWAY_CODES = ["unauthorized", "forbidden", "model_not_found", "capability", "invalid_request", "bad_request", "lease_invalid", "lease_limit",
  "queue_timeout", "queue_capacity", "slots_leased", "fenced", "loading", "not_ready", "not_resident", "not_loaded", "unreachable", "health_stale", "suspended",
  "generation", "pool_empty", "upstream_error"]

/**
 * What a gateway error says: { status, code, message, retryAfter, dispatched, resident }, from
 * its OpenAI or Anthropic shaped body and its headers. Reads the body of the response given.
 */
export async function gatewayFailure(response) {
  const body = await response.json().catch(() => undefined)
  const error = body?.error ?? {}
  const retryAfter = gatewayRetryAfter(response)
  const dispatched = response.headers.get("x-nurel-dispatched")
  // A job the gateway made and still works on (an image past its wait): its id, from its document, else its header.
  const job = typeof body?.nurel?.id === "string" ? body.nurel.id : response.headers.get("x-nurel-image-id") ?? undefined
  return { status: response.status, code: typeof error.code === "string" ? error.code : undefined, message: typeof error.message === "string" ? error.message : undefined, ...(job ? { job } : {}),
    ...(retryAfter === undefined ? {} : { retryAfter }),
    ...(["true", "false"].includes(dispatched) ? { dispatched: dispatched === "true" } : {}),
    ...(Array.isArray(body?.resident?.aliases) ? { resident: body.resident.aliases.filter((alias) => typeof alias === "string") } : {}) }
}

// The gateway's stated delay in seconds. Missing/invalid hints stay absent; the retry path
// chooses its own default. Keep HTTP dates and numeric hints consistent with diagnostics.
export function gatewayRetryAfter(response, now = Date.now()) {
  const value = response.headers.get("retry-after")
  if (!value) return
  if (Number.isFinite(Number(value))) return Math.max(0, Number(value))
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.max(0, (date - now) / 1000) : undefined
}

/**
 * The user's next step for a gateway error, in one line (connect kit section 8). failure: what
 * gatewayFailure read, plus model (the model the request named) when known. Retrying belongs to the
 * request path, which resends only what the gateway marks X-Nurel-Dispatched: false; this only
 * says what the gateway asked for.
 */
export function gatewayMessage(failure, provider) {
  // The runtime retries an error whose text reads like a 5xx, so the text names the gateway by host
  // (a port such as 5000 would read as one), gives the gateway's code rather than the HTTP status,
  // and masks such numbers in the gateway's own message; the status itself stays on the response.
  const where = `the nurel gateway at ${new URL(gatewayRoot(provider.baseURL)).hostname}`
  const said = failure.message ? `: ${failure.message.replace(/\b5\d\d\b/g, "5xx")}` : ""
  const status = `${failure.code ?? "error"}${said}`
  const model = failure.model ?? "this model"
  const wait = failure.retryAfter !== undefined ? `; it asks to wait ${failure.retryAfter} s before trying again` : ""
  if (failure.status === 401) return `${upper(where)} refused the key in ${provider.apiKeyEnv} (${status}). Save your key with nurelcode key set ${provider.apiKeyEnv}, then restart NurelCode.`
  if (failure.status === 403) return `${upper(where)} does not allow this for your key (${status}): the key lacks the scope, or ${model} is not one you may use. Trying again will not help; ask the gateway's operator.`
  if (failure.code === "model_not_found") return `${upper(where)} does not offer ${model} to you (${status}). NurelCode rereads what it offers; use a role (@main, @coder, @reviewer) or a model nurelcode connect lists.`
  if (["not_resident", "not_loaded"].includes(failure.code)) return `${upper(model)} is not loaded on ${where} right now (${status}). Loaded: ${failure.resident?.length ? failure.resident.join(", ") : "none"}. `
    + `Use a role such as @coder, which the gateway sends to a model that is loaded${failure.resident?.length ? `, or one of those models` : ""}.`
  if (failure.code === "capability") return `No model behind ${model} on ${where} can do what this request needs, such as tools or images (${status}). Choose another role or model.`
  // A model behind the gateway acts only through tool calls, which the runtime runs once a call reached
  // it whole; a failure answered before any reply streamed ran none (src/model-outage.js).
  if (failure.status === 502) {
    if (failure.dispatched === true) return `A model behind ${where} failed after it received the request (${status}); no reply came back, so no tool of it ran.`
    if (failure.dispatched === false) return `${upper(where)} could not take this request (${status}); no model received it.`
    return `${upper(where)} cannot confirm whether a model received this request (${status}); no reply came back, so no tool of it ran.`
  }
  if (failure.status === 503) return `${upper(where)} could not take the request now (${status})${wait}.`
  if (failure.code === "lease_invalid") return `The placement this agent held on ${where} ended while the request waited (${status}); it takes a new one.`
  if (failure.code === "lease_limit") return `Your key holds as many placements on ${where} as it may (${status}); end agents you no longer use.`
  return `${upper(where)} answered ${status}.`
}

function upper(text) {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/**
 * The model serving a role of a gateway now, as every view says it and as its budget, effort levels
 * and thinking follow: the alias the latest response for the role named (answer: { model, rev },
 * noteAnswer) while that alias is in the role's chain and the response is not older than the connect
 * document (its rev not below doc.rev), otherwise the chain entry the document's states resolve to
 * (roleTarget). A response naming a model outside the chain (a pool's member) leaves the chain entry
 * serving. Undefined when the document offers nothing in the chain. Model sync saves what this says
 * in the registry (gatewayUpdates), so the views, which read the registry or a document beside it
 * (connectModels with the registry's models), all say the same.
 */
export function roleServing(doc, role, answer) {
  const chain = roleChain(doc, role)
  const newer = answer && !(Number.isSafeInteger(answer.rev) && Number.isSafeInteger(doc.rev) && answer.rev < doc.rev)
  // A gateway changes its models' states without a new rev: a model a response named (a fallback while
  // the first was busy) serves the role only while the document says it can answer. Once it is
  // offline, loading or on standby, the document's own choice serves again.
  const answered = newer ? chain.find((model) => model.alias === answer.model) : undefined
  return (answered && USABLE.includes(answered.state) ? answered : undefined) ?? roleTarget(chain, role)
}

/**
 * Whether a gateway model can answer now, by a connect document: an alias while its state is ready or
 * busy; a role (@role) while the entry of its chain it resolves to is (roleServing).
 */
export function modelServes(doc, id) {
  const model = id.startsWith("@") ? roleServing(doc, id.slice(1)) : doc.models.find((item) => item.alias === id)
  return USABLE.includes(model?.state)
}

/**
 * Who takes a request with images to a gateway role (@role) now, by a connect document and the
 * request's size in tokens: { serving, sees } with serving the entry answering the role now
 * (roleServing, answer as there) and sees "serving" when it reads images and holds the
 * conversation, "other" when only another entry does that is up or loading (the gateway would move
 * the request there: an image in it trades the role's model for that one), or "none". The gateway
 * skips an entry without vision or too small, and answers "unreachable" when the one left is
 * offline. Undefined for an alias, or a role the document does not offer.
 */
export function roleImages(doc, id, { tokens = 0, answer } = {}) {
  if (!id.startsWith("@") || !Array.isArray(doc.roles?.[id.slice(1)])) return undefined
  const takes = (model) => model.caps?.vision === true && !(Number.isFinite(model.context?.window) && model.context.window < tokens)
  const serving = roleServing(doc, id.slice(1), answer)
  if (serving && USABLE.includes(serving.state) && takes(serving)) return { serving: serving.alias, sees: "serving" }
  const other = roleChain(doc, id.slice(1)).some((model) => takes(model) && [...USABLE, "loading"].includes(model.state))
  return { serving: serving?.alias, sees: other ? "other" : "none" }
}

// A role's chain as the document offers it to this key: each alias it lists that it offers, in order.
function roleChain(doc, role) {
  const offered = new Map(doc.models.filter((model) => typeof model?.alias === "string" && model.caps?.embeddings !== true).map((model) => [model.alias, model]))
  return (Array.isArray(doc.roles?.[role]) ? doc.roles[role] : []).map((alias) => offered.get(alias)).filter(Boolean)
}

/**
 * The registry models for a gateway, from its connect document, as [{ name, model }] in order:
 * the roles first (main, coder, reviewer, then any other role the gateway offers), then its
 * aliases. A role's capabilities are its chain's (the gateway skips an entry that lacks what a
 * request needs), and its budget is that of the model serving it now (roleServing): the first entry
 * with tools that can serve and publishes a context, as the gateway resolves roles, unless a response
 * not older than the document named another entry of the chain (answers, by role); then
 * gateway.answered keeps that response's rev. current: the provider's models as the registry has
 * them, so a model keeps its registry name, a role without a published budget keeps the last one
 * known, and a role a response named stays served by that model until the document is newer
 * (answers defaults to what the registry saved). Embedding-only models are left out.
 */
export function connectModels(doc, current = {}, answers = savedAnswers(current)) {
  const offered = doc.models.filter((model) => typeof model?.alias === "string" && model.caps?.embeddings !== true)
  const known = (id) => Object.entries(current).find(([, model]) => model.id === id)
  // What runs behind an alias, whatever it is called (src/model-identity.js): its display name where
  // that differs from the alias, else the identity it had (the alias it was first seen as, which a
  // rename keeps), and the family the gateway names. Kept only where it says more than the alias does.
  const servedOf = (model) => {
    if (!model) return {}
    const identity = model.display && model.display !== model.alias ? model.display : known(model.alias)?.[1].served?.identity ?? model.alias
    const family = typeof model.family === "string" && /^[a-z0-9][a-z0-9._-]{0,47}$/i.test(model.family) ? model.family.toLowerCase() : undefined
    const served = { ...(identity !== model.alias && identity.length <= 200 && !/\p{C}/u.test(identity) ? { identity } : {}), ...(family ? { family } : {}) }
    return Object.keys(served).length ? { served } : {}
  }
  const strengthsOf = (model) => {
    const tags = model?.strengths ?? model?.caps?.strengths
    if (!Array.isArray(tags)) return {}
    const strengths = [...new Set(tags.filter((tag) => typeof tag === "string" && /^[a-z0-9-]{1,32}$/.test(tag)))].slice(0, 8)
    return strengths.length ? { strengths } : {}
  }
  const roles = [...GATEWAY_ROLES.filter((role) => Object.hasOwn(doc.roles, role)), ...Object.keys(doc.roles).filter((role) => !GATEWAY_ROLES.includes(role)).sort()]
  const entries = [
    ...roles.map((role) => {
      const chain = roleChain(doc, role)
      const serving = roleServing(doc, role, answers[role])
      // Only a response that names another model than the document resolves is worth keeping.
      const answered = serving !== roleTarget(chain, role) && Number.isSafeInteger(answers[role]?.rev) ? { answered: answers[role].rev } : {}
      const previous = known(`@${role}`)?.[1]
      const context = serving?.context ?? (previous?.context ? { window: previous.context, max_output: previous.serverOutput ?? previous.context } : undefined)
      return { id: `@${role}`, model: { id: `@${role}`, name: `@${role} · ${serving?.alias ?? "not serving"}`,
        tools: role === "creative" ? chain.length > 0 && chain.length === doc.roles[role].length && chain.every((model) => model.caps?.tools === true) : chain.some((model) => model.caps?.tools === true), vision: chain.some((model) => model.caps?.vision === true),
        ...budget(context), outputMode: "server", ...roleEffortOf(chain, serving, doc.roleEfforts?.[role], role, doc.prefixCosts), ...servedOf(serving),
        gateway: { role, ...strengthsOf(serving), ...(serving ? { serves: serving.alias, state: serving.state } : { state: "offline" }), ...answered, streams: streamsOf(serving),
          // Whether the model answering takes images now, another of the role does, or none (roleImages).
          ...chain.some((model) => model.caps?.vision === true) ? { images: roleImages(doc, `@${role}`, { answer: answers[role] }).sees } : {}, ...reasoningOf(serving), ...continuityOf(serving), ...thinkingOf(serving) } } }
    }),
    ...offered.map((model) => ({ id: model.alias, model: { id: model.alias, name: model.display ?? model.alias,
      tools: model.caps?.tools === true, vision: model.caps?.vision === true, ...budget(model.context), outputMode: "server", ...effortOf(model, doc.prefixCosts), ...servedOf(model),
      gateway: { ...strengthsOf(model), state: GATEWAY_STATES.includes(model.state) ? model.state : "offline", streams: streamsOf(model), ...reasoningOf(model), ...continuityOf(model), ...thinkingOf(model) } } })),
  ]
  const taken = new Set()
  return entries.map((entry) => {
    const name = known(entry.id)?.[0] ?? freeName(modelName(entry.id), taken, current)
    taken.add(name)
    return { name, model: entry.model }
  })
}

// The responses the registry keeps as having named a role's model (gateway.answered, their rev), as
// roleServing's answers by role. Another process may have seen them.
function savedAnswers(models) {
  return Object.fromEntries(Object.values(models).filter((model) => model.gateway?.role && typeof model.gateway.serves === "string" && Number.isSafeInteger(model.gateway.answered))
    .map((model) => [model.gateway.role, { model: model.gateway.serves, rev: model.gateway.answered }]))
}

// What NurelCode learned about a gateway model, which another model behind its name (a role served by
// another alias, an alias whose display name changed) leaves behind: reasoning seen in a reply, the
// probed thinking dialect and thinking cap. A model whose thinking or effort levels changed leaves them
// too. What the connect document publishes (effort levels, the output limit) is always its own: a
// field it no longer publishes goes.
const SERVED_FACTS = ["reasoningDetected", "thinkingDialect", "thinking"]
const PUBLISHED = ["effort", "serverOutput", "served"]

// The connect document's word for the effort level NurelCode asks a model for when the user set
// none (caps.reasoning.defaultEffort, one of caps.reasoning.efforts). Named once, so a rename on
// the gateway's side is a change here alone.
export const DEFAULT_EFFORT_CAP = "defaultEffort"

// The effort levels a gateway publishes for a model (connect v1: caps.reasoning.efforts; earlier
// gateways: caps.reasoning.levels, with default naming the server's own level), as the registry's
// model effort, with the level to ask for by default (recommended); nothing when it publishes none,
// so a known family's levels apply.
function effortOf(model, costs) {
  const reasoning = model?.caps?.reasoning
  const efforts = reasoning?.efforts ?? reasoning?.levels
  const named = (level) => typeof level === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(level) && level !== "default"
  if (!Array.isArray(efforts) || !efforts.length || efforts.some((level) => !named(level)) || new Set(efforts).size !== efforts.length) return {}
  // Names the engine maps to one of its levels (high -> xhigh) are levels a request may send too: the
  // gateway passes a level on unchanged.
  const aliases = Object.fromEntries(Object.entries(reasoning.aliases && typeof reasoning.aliases === "object" ? reasoning.aliases : {})
    .filter(([name, target]) => named(name) && !efforts.includes(name) && efforts.includes(target)))
  const levels = [...efforts, ...Object.keys(aliases)]
  const off = Array.isArray(reasoning.off) ? reasoning.off.filter((level) => efforts.includes(level)) : []
  return { effort: { levels, ...(reasoning.prefixChanges === true ? { prefixChanges: true } : Array.isArray(costs) ? { prefixChanges: costs.includes(model.alias) } : {}), ...(off.length ? { off } : {}), ...(Object.keys(aliases).length ? { aliases } : {}), ...(typeof reasoning.default === "string" && levels.includes(reasoning.default) ? { default: reasoning.default } : {}),
    ...(efforts.includes(reasoning[DEFAULT_EFFORT_CAP]) ? { recommended: reasoning[DEFAULT_EFFORT_CAP] } : {}) } }
}

// A role's effort levels: only those every model it can fall through to accepts (the gateway passes
// a level on unchanged, so one a fallback does not know would reach it as it is); none when any of
// them publishes none. Its default and aliases are the serving model's, kept where all accept them.
function roleEffortOf(chain, serving, preferred, role, costs) {
  // Offline entries cannot take this request. Retain busy, loading and unknown
  // fallbacks in the intersection. Recompute on each Connect sync.
  const candidates = USABLE.includes(serving?.state) ? chain.filter((model) => model.state !== "offline") : chain
  const all = candidates.map((model) => effortOf(model, costs).effort)
  if (!all.length || all.some((effort) => !effort)) return {}
  const own = effortOf(serving, costs).effort ?? all[0]
  const levels = own.levels.filter((level) => all.every((effort) => effort.levels.includes(level)))
  if (!levels.length) return {}
  const aliases = Object.fromEntries(Object.entries(own.aliases ?? {}).filter(([name]) => levels.includes(name)))
  // An automatic reduction must keep thinking on even if a fallback handles this request.
  const off = levels.filter((level) => all.some((profile) => profile.off?.includes(profile.aliases?.[level] ?? level)))
  const routine = ["main", "main-support"].includes(role) && levels.includes("low") && !off.includes("low")
    && all.every((profile) => !profile.aliases?.low)
  const recommended = levels.includes(preferred) && !off.includes(preferred) ? preferred : routine ? "low" : own.recommended
  return { effort: { levels, ...(own.prefixChanges !== undefined ? { prefixChanges: own.prefixChanges } : {}), ...(off.length ? { off } : {}), ...(Object.keys(aliases).length ? { aliases } : {}), ...(own.default && levels.includes(own.default) ? { default: own.default } : {}),
    ...(recommended && levels.includes(recommended) ? { recommended } : {}) } }
}

// Whether a gateway says a model thinks: connect v1's caps.reasoning.default, true for a thinking
// model (SGLang offers set it from their reasoning parser). Published effort levels say so too, as
// the model's effort profile (src/output-budget.js thinks).
function reasoningOf(model) {
  return model?.caps?.reasoning?.default === true ? { reasoning: true } : {}
}

// The connect document's earlier proposed word for a model's server-side thinking continuity,
// caps.context.continuity: an object such as { "mode": "server-compression", "version": 1 }. Named
// once, as DEFAULT_EFFORT_CAP is. The inference team's contract publishes each offer's thinking policy
// in the connect thinking view instead (THINKING_VIEW); this is still read and reported.
export const CONTINUITY_CAP = "continuity"

// What a gateway advertises about a model's server-side thinking continuity, kept as
// gateway.continuity (its mode and version) and reported beside the model's context strategy
// (src/context-strategy.js); nothing when it advertises none or something unreadable.
function continuityOf(model) {
  const value = model?.caps?.context?.[CONTINUITY_CAP]
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.mode !== "string" || !/^[a-z][a-z0-9-]{0,47}$/.test(value.mode)
    || !Number.isSafeInteger(value.version) || value.version < 1) return {}
  return { continuity: { mode: value.mode, version: value.version } }
}

// The connect document's view that adds each offer's thinking policy (models[].thinking, contract
// section 8, GET /nurel/v1/connect?view=thinking). The default view is the same document without it.
export const THINKING_VIEW = "thinking"

// An offer's thinking policy as the thinking view publishes it, kept as gateway.thinking: the modes this
// key may select on it (extend only where the gateway's live gates passed), the mode a request without
// a mode gets, the scopes, the ceilings a request is clamped to, the defaults, and how often progress
// comments come. Nothing for an offer without one (thinking is off there) or with no readable modes.
// Its proposal_default_effort is a proposal the contract says not to build on, and is not kept.
function thinkingOf(model) {
  const view = model?.[THINKING_VIEW]
  if (!view || typeof view !== "object" || Array.isArray(view)) return {}
  const word = (value) => typeof value === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(value)
  const words = (list) => Array.isArray(list) ? [...new Set(list.filter(word))].slice(0, 8) : []
  const tokens = (source, keys) => Object.fromEntries(keys.filter((key) => Number.isSafeInteger(source?.[key]) && source[key] > 0).map((key) => [key, source[key]]))
  const modes = words(view.modes)
  if (!modes.length) return {}
  const ceilings = tokens(view.ceilings, ["budget", "folds", "wall", "answer"])
  const defaults = { ...tokens(view.defaults, ["budget", "folds", "wall"]), ...Object.fromEntries(["scope", "loop"].filter((key) => word(view.defaults?.[key])).map((key) => [key, view.defaults[key]])) }
  const progress = view.report?.progress_s
  return { thinking: { ...Number.isSafeInteger(view.v) && view.v > 0 ? { version: view.v } : {}, modes, ...word(view.default_mode) ? { defaultMode: view.default_mode } : {},
    ...words(view.scopes).length ? { scopes: words(view.scopes) } : {}, ...Object.keys(ceilings).length ? { ceilings } : {}, ...Object.keys(defaults).length ? { defaults } : {},
    ...Number.isFinite(progress) && progress > 0 && progress <= 3600 ? { progress } : {} } }
}

// The chain entry a role's budget follows: one with tools that can serve now and publishes a
// window, else one with tools and a window, else the first.
function roleTarget(chain, role) {
  if (role === "vision") return chain.find((model) => model.caps?.vision === true && USABLE.includes(model.state))
    ?? chain.find((model) => model.caps?.vision === true) ?? chain[0]
  const tools = chain.filter((model) => model.caps?.tools === true)
  return tools.find((model) => USABLE.includes(model.state) && model.context?.window) ?? tools.find((model) => model.context?.window) ?? tools[0] ?? chain[0]
}

function budget(context) {
  if (!Number.isSafeInteger(context?.window) || context.window <= 0) return {}
  return { context: context.window, ...(Number.isSafeInteger(context.max_output) && context.max_output > 0 ? { serverOutput: Math.min(context.max_output, context.window) } : {}) }
}

// Parallel requests before the gateway queues, within what the team scheduler admits on a lane.
function streamsOf(model) {
  return Math.min(16, Math.max(1, Number.isSafeInteger(model?.concurrency?.streams) ? model.concurrency.streams : 1))
}

// A registry name for a gateway model: a role by its name, an alias in registry name characters.
function modelName(id) {
  const slug = id.replace(/^@/, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40)
  return /^[a-z]/.test(slug) ? slug : `model-${slug}`.replace(/-+$/, "").slice(0, 40)
}

function freeName(base, taken, current) {
  return Array.from({ length: 1000 }, (_, index) => `${base}${index ? `-${index}` : ""}`).find((name) => !taken.has(name) && !Object.hasOwn(current, name))
}

/**
 * How a gateway provider's models differ from its connect document, one update per model that
 * changed, appeared or left: { provider, alias, from, to, gateway: true, model (the entry to save,
 * or undefined to remove it), context, notes, stateOnly }. Settings the user gave a model
 * (strengths, generation, offered) stay. A model main, an agent or a council member uses stays
 * when the gateway stops offering it, marked offline, so the registry still loads and the change
 * is reported; one nothing uses goes. answers: what responses for each role said answered it
 * (roleAnswers), the newer of each and what the registry saved deciding which model serves the role
 * (roleServing). A role another model serves now leaves the previous model's learned facts behind.
 * Pure.
 */
export function gatewayUpdates(registry, providerID, doc, answers = {}) {
  const provider = registry.providers[providerID]
  const saved = savedAnswers(provider.models)
  const newest = Object.fromEntries([...new Set([...Object.keys(saved), ...Object.keys(answers)])]
    .map((role) => [role, (answers[role]?.rev ?? -1) >= (saved[role]?.rev ?? -1) ? answers[role] : saved[role]]))
  const used = new Set([registry.main, ...Object.values(registry.specialists).map((item) => item.model), ...Object.values(registry.council?.members ?? {}).map((member) => member.model)]
    .filter((reference) => typeof reference === "string" && reference.startsWith(`${providerID}/`)).map((reference) => reference.slice(providerID.length + 1)))
  const listed = connectModels(doc, provider.models, newest)
  const renames = renamedAliases(provider.models, listed)
  // A renamed model keeps its identity, and so does each role it serves.
  const kept = new Map([...renames].map(([name, gone]) => [listed.find((entry) => entry.name === name).model.id, modelIdentity(provider, gone.model)]))
  const fresh = listed.map((entry) => {
    const own = entry.model.gateway.role ? entry.model.gateway.serves : entry.model.id
    const identity = kept.get(own)
    if (!identity || identity === own) return entry
    return { ...entry, model: { ...entry.model, served: { ...entry.model.served, identity } } }
  })
  const changed = fresh.flatMap((entry) => {
    const gone = renames.get(entry.name)
    const before = provider.models[entry.name] ?? gone?.model
    if (!before) return [{ provider: providerID, alias: entry.name, from: null, to: entry.model.id, gateway: true, model: entry.model, context: entry.model.context, notes: ["the gateway offers it now"], stateOnly: false }]
    const switched = entry.model.gateway.role && before.gateway?.serves !== entry.model.gateway.serves
    const replaced = modelIdentity(provider, before) !== modelIdentity(provider, entry.model)
    const retyped = !replaced && (before.gateway?.reasoning !== entry.model.gateway.reasoning || !isDeepStrictEqual(before.effort, entry.model.effort))
    const left = [...PUBLISHED, ...replaced || retyped ? SERVED_FACTS : []]
    const served = { ...entry.model.served, ...replaced ? { replaced: modelIdentity(provider, before) } : before.served?.replaced ? { replaced: before.served.replaced } : {} }
    const after = { ...Object.fromEntries(Object.entries(before).filter(([key]) => !left.includes(key))), ...entry.model, ...Object.keys(served).length ? { served } : {},
      ...gone ? { formerly: [...before.formerly ?? [], gone.key].filter((name) => name !== entry.name).slice(-4) } : {} }
    const reference = `${providerID}/${gone?.key ?? entry.name}`
    const visionOff = before.vision === true && after.vision !== true
      ? { visionOff: Object.entries(registry.specialists).filter(([, item]) => item.enabled && item.kind === "vision" && item.model === reference).map(([name]) => name) } : {}
    const notes = [...gone ? [`renamed from ${before.id}: the same model, which ${list(usersOf(registry, reference)) || "nothing that uses it"} follow${usersOf(registry, reference).length === 1 ? "s" : ""}`] : [],
      ...replaced && !entry.model.gateway.role ? [`now runs ${modelIdentity(provider, after)} (was ${modelIdentity(provider, before)})`] : [],
      ...changeNotes(before, after).filter((note) => !gone || !note.startsWith("named "))]
    if (!notes.length && isDeepStrictEqual(before, after)) return []
    return [{ provider: providerID, alias: entry.name, from: before.id, to: after.id, gateway: true, model: after, context: after.context, notes,
      ...(switched ? { serves: { from: before.gateway?.serves ?? null, to: after.gateway.serves ?? null } } : {}),
      ...gone ? { renamed: gone.key } : {}, ...replaced ? { replaced: true, identity: { from: modelIdentity(provider, before), to: modelIdentity(provider, after) } } : {},
      ...retyped ? { retyped: { ...before.gateway?.reasoning !== after.gateway?.reasoning ? { thinks: after.gateway?.reasoning === true } : {}, ...isDeepStrictEqual(before.effort, after.effort) ? {} : { effort: true } } } : {}, ...visionOff,
      // A first record of what runs behind a name is no change to say.
      ...notes.length ? {} : { quiet: true },
      stateOnly: !gone && ["id", "name", "tools", "vision", "context", "serverOutput", "outputMode"].every((key) => before[key] === after[key]) && isDeepStrictEqual(before.served, after.served)
        && JSON.stringify({ ...before.gateway, state: undefined, images: undefined }) === JSON.stringify({ ...after.gateway, state: undefined, images: undefined }) }]
  })
  const renamed = new Set([...renames.values()].map((gone) => gone.key))
  const gone = Object.entries(provider.models).filter(([alias]) => !fresh.some((entry) => entry.name === alias) && !renamed.has(alias)).flatMap(([alias, model]) => {
    if (!used.has(alias)) return [{ provider: providerID, alias, from: model.id, to: null, gateway: true, model: undefined, context: model.context, notes: ["the gateway no longer offers it; removed"], stateOnly: false }]
    if (model.gateway?.state === "offline") return []
    return [{ provider: providerID, alias, from: model.id, to: model.id, gateway: true, model: { ...model, gateway: { ...model.gateway, streams: model.gateway?.streams ?? 1, state: "offline" } },
      context: model.context, notes: ["the gateway no longer offers it to your key; kept as offline because it is in use: move what uses it to a role"], stateOnly: false }]
  })
  return [...changed, ...gone]
}

// The aliases a gateway renamed, by new registry name: { key, model } of the alias gone from the
// document whose model one new alias serves. The same identity (a display name) says so; without one,
// the only new alias with exactly what a gone alias had (tools, images, budget, effort levels,
// thinking, streams and family) is it, when no other gone alias had that too. A model that was
// offline already, or a role, is not matched by what it had.
function renamedAliases(models, fresh) {
  const gone = Object.entries(models).filter(([key, model]) => !model.gateway?.role && !fresh.some((entry) => entry.name === key))
  const added = fresh.filter((entry) => !entry.model.gateway.role && !Object.hasOwn(models, entry.name))
  const signature = (model) => JSON.stringify([model.tools, model.vision, model.context, model.serverOutput, model.effort, model.gateway?.reasoning, model.gateway?.streams, model.served?.family])
  const same = (model, entry) => model.served?.identity && entry.model.served?.identity ? model.served.identity === entry.model.served.identity
    : model.gateway?.state !== "offline" && signature(model) === signature(entry.model)
  const candidates = gone.map(([key, model]) => ({ key, model, matches: added.filter((entry) => same(model, entry)) }))
  return new Map(candidates.filter((item) => item.matches.length === 1 && candidates.filter((other) => other.matches.includes(item.matches[0])).length === 1)
    .map((item) => [item.matches[0].name, { key: item.key, model: item.model }]))
}

// main, the agents and the council members on a model, by name.
function usersOf(registry, reference) {
  return [...registry.main === reference ? ["main"] : [], ...Object.entries(registry.specialists).filter(([, item]) => item.model === reference).map(([name]) => name),
    ...Object.entries(registry.council?.members ?? {}).filter(([, member]) => member.model === reference).map(([name]) => `council member ${name}`)]
}

function list(items) {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`
}

// What changed about one gateway model, in short phrases for a notice.
function changeNotes(before, after) {
  const tokens = (value) => value === undefined ? "unknown" : value.toLocaleString("en-US")
  const switched = after.gateway?.role && before.gateway?.serves !== after.gateway.serves
  return [
    switched && `now answers with ${after.gateway.serves ?? "nothing"} (was ${before.gateway?.serves ?? "nothing"})`,
    before.context !== after.context && `${tokens(after.context)} tokens of context (was ${tokens(before.context)})`,
    before.context === after.context && before.serverOutput !== after.serverOutput && `output up to ${tokens(after.serverOutput)} tokens (was ${tokens(before.serverOutput)})`,
    before.tools !== after.tools && (after.tools ? "takes tools now" : "no longer takes tools"),
    before.vision !== after.vision && (after.vision ? "takes images now" : "no longer takes images"),
    before.gateway?.streams !== after.gateway?.streams && `${after.gateway?.streams} parallel streams (was ${before.gateway?.streams ?? "unknown"})`,
    before.gateway?.state !== after.gateway?.state && `${after.gateway?.state} (was ${before.gateway?.state ?? "unknown"})`,
    before.gateway?.reasoning !== after.gateway?.reasoning && (after.gateway?.reasoning ? "thinks" : "no longer said to think"),
    // A first record of an offer's thinking policy is no change to say; one that changes or goes is.
    before.gateway?.thinking && JSON.stringify(before.gateway.thinking.modes) !== JSON.stringify(after.gateway?.thinking?.modes)
      && (after.gateway?.thinking ? `thinking modes ${after.gateway.thinking.modes.join(", ")} (was ${before.gateway.thinking.modes.join(", ")})` : "no longer publishes a thinking policy"),
    JSON.stringify(before.gateway?.continuity) !== JSON.stringify(after.gateway?.continuity) && (after.gateway?.continuity
      ? `advertises server thinking continuity (${after.gateway.continuity.mode}, version ${after.gateway.continuity.version})` : "no longer advertises server thinking continuity"),
    JSON.stringify(before.effort) !== JSON.stringify(after.effort) && `effort ${after.effort ? `${after.effort.levels.join(", ")}${after.effort.recommended ? `, asked for ${after.effort.recommended} by default` : ""}` : "levels removed"}`,
    !switched && before.name !== after.name && after.gateway?.role === undefined && `named ${after.name}`,
  ].filter(Boolean)
}

// One gateway update as the toast and the models sync command say it. Sessions follow a role another
// model serves from their next request: the request path sizes them by the model answering
// (src/nurel-leases.js) and the runtime takes up the rest once nothing runs (src/live-config-plugin.js).
export function describeGatewayChange(update) {
  const id = update.to ?? update.from
  const subject = `${update.provider}/${update.alias}${id !== update.alias ? ` (${id})` : ""}`
  const budget = update.notes.some((note) => /tokens of context/.test(note))
  const aside = update.visionOff?.length ? ` ${list(update.visionOff)} ${update.visionOff.length === 1 ? "is" : "are"} set aside: images go to main's own model or a description.` : ""
  return `${subject}: ${update.notes.join("; ")}.${(update.serves || update.renamed) && update.model ? " Running sessions follow it from their next request."
    : budget && update.model ? " New tasks use the new budget; restart NurelCode to apply it to sessions already running (run /compact first if a conversation is longer)." : ""}${aside}`
}

/**
 * What main is told once when another model serves a role: "@main is now served by flashnext (was
 * glm); context 256K, effort levels low, high, max (default max)." provider and model: the role's
 * as the registry has them now; from: the alias that served it before.
 */
export function roleSwitchNote(provider, model, from) {
  const levels = effortProfile(provider, model)
  const tokens = (count) => count >= 1048576 && count % 1048576 === 0 ? `${count / 1048576}M` : `${Math.round(count / 1024)}K`
  return `@${model.gateway.role} is now served by ${model.gateway.serves ?? "no model"} (was ${from ?? "no model"}); `
    + `${model.context ? `context ${tokens(model.context)}` : "no published context"}, `
    + `${levels ? `effort levels ${levels.levels.join(", ")}${levels.recommended ?? levels.default ? ` (default ${levels.recommended ?? levels.default})` : ""}` : "no effort levels"}`
    + `${model.gateway.images ? `, ${roleImagesText(model.gateway.images)}` : ""}.`
}

/**
 * What a role's images word (gateway.images, roleImages) means to the agent on it: whether it sees
 * the images in its conversation, and what to do when it does not.
 */
export function roleImagesText(images) {
  if (images === "serving") return "takes images"
  const instead = "earlier images reach you as their reference lines and captions; workflow_image_view describes one in words and workflow_image_check asks a vision model about it"
  return images === "other" ? `does not take images itself (another model of the role would take over the turn for them): ${instead}`
    : `no model of the role takes images now: ${instead}`
}

// Doctor's and the launch's check of a gateway: its hello, then this key's connect document.
export async function checkGateway(provider, env = process.env, transport = fetch) {
  if (!await gatewayHello(provider.baseURL, transport))
    throw new Error(`${gatewayRoot(provider.baseURL)} does not answer as a nurel gateway (GET /nurel/v1/hello); check that the gateway runs at that address`)
  return (await readConnect(provider, env, transport)).doc
}

// What doctor says about one model of a reachable gateway: nothing when it can serve with the
// budget the registry has, otherwise why it cannot or what changed. Never fatal.
export function gatewayModelNote(doc, models, model) {
  const fresh = connectModels(doc, models).find((entry) => entry.model.id === model.id)?.model
  if (!fresh) return `${model.id} is no longer offered to your key by the gateway; choose a role or another model (nurelcode connect lists them)`
  const tokens = (value) => value === undefined ? "no published" : value.toLocaleString("en-US")
  return [gatewayState(fresh), fresh.context !== model.context
    && `the gateway gives it ${tokens(fresh.context)} tokens of context now and the registry has ${tokens(model.context)}; model sync records the new budget`].filter(Boolean).join("; ")
}

// What a gateway model can do now, as the connection record and the model pickers show it, from the
// connect document (the source of truth for a gateway's models): ready (ready or busy), loading,
// standby (not loaded; requests wait until its operator loads it) or unavailable (offline, or no
// longer offered to this key: offered false), with the gateway's reason when it cannot serve. A role
// names the alias answering for it now (serves) and is named after it; gateway marks it as the gateway's.
// A model pinned by alias that cannot serve (standby, offline, no longer offered) still answers its
// agents while a role serves: their requests go to the agent's role at once (src/nurel-leases.js).
// That is state "fallback", with roles: each serving role and the alias answering it.
export function gatewayConnection(doc, models, model) {
  const entries = connectModels(doc, models)
  const fresh = entries.find((entry) => entry.model.id === model.id)?.model
  const state = fresh ? connectionState(fresh.gateway.state) : "unavailable"
  const roles = Object.fromEntries(entries.filter((entry) => entry.model.gateway.role && connectionState(entry.model.gateway.state) === "ready")
    .map((entry) => [entry.model.gateway.role, entry.model.gateway.serves]))
  const reason = fresh ? gatewayState(fresh) : `${model.id} is no longer offered to your key by the gateway; choose a role or another model (nurelcode connect lists them)`
  if (state !== "ready" && state !== "loading" && !model.id.startsWith("@") && Object.keys(roles).length)
    return { state: "fallback", gateway: true, name: fresh?.name ?? model.name ?? model.id, roles, reason, ...(fresh ? {} : { offered: false }) }
  if (!fresh) return { state: "unavailable", gateway: true, offered: false, reason }
  return { state, gateway: true, name: fresh.name, ...(fresh.gateway.serves ? { serves: fresh.gateway.serves } : {}),
    ...(state === "ready" ? {} : { reason }) }
}

// A gateway's models by what they can do now (gatewayConnection's states), for its line in Mission
// control's providers: the aliases it offers this key, roles left out (each is one of them).
export function gatewayCounts(doc) {
  return connectModels(doc).filter((entry) => !entry.model.gateway.role).map((entry) => connectionState(entry.model.gateway.state))
    .reduce((counts, state) => ({ ...counts, [state]: (counts[state] ?? 0) + 1 }), {})
}

// What a gateway model can do now, as doctor and the agent manager say it: nothing when it can
// serve, otherwise why requests wait or fail.
export function gatewayState(model) {
  const state = model.gateway?.state
  if (USABLE.includes(state) || state === undefined) return undefined
  if (model.gateway.role) return `${model.id} has no model that can serve it now${model.gateway.serves ? ` (${model.gateway.serves} is ${state})` : ""}; its requests wait or fail until the gateway's operator loads one`
  return { loading: `${model.id} is loading on the gateway; requests wait until it is ready`,
    standby: `${model.id} is not loaded on the gateway now (standby); its agents are answered by their role (@main, @coder, @reviewer) until it is`,
    offline: `${model.id} is offline on the gateway; its agents are answered by their role (@main, @coder, @reviewer) until it is back` }[state]
}

// Erasure is scoped to the authenticated account. A successful HTTP response
// alone says nothing about downstream workers, replicas or retained backups.
export async function eraseConnectProject(provider, id, env = process.env, transport = fetch) {
  const erase = await prepareConnectErasure(provider, id, env, transport)
  return erase()
}

// Check all configured gateways before the first irreversible operation.
export async function prepareConnectErasure(provider, id, env = process.env, transport = fetch, status) {
  if (provider.kind !== "nurel" || !validScope(id)) throw new Error("Invalid Connect project identity")
  const queued = Symbol("deletion queued")
  const route = `projects/${id}/history`
  const account = documentKey(provider, env)
  const request = async (method, timeoutMs = 30000) => {
    if (account !== documentKey(provider, env)) throw new Error("Connect credentials changed. Retry with the original account.")
    const response = await gatewayRequest(provider, route, { env, transport, method, cache: "no-store",
      timeoutMs, headers: { "X-Nurel-Project": id, "Idempotency-Key": id, "Cache-Control": "no-store" } })
    if (response.status !== 200 && !(method === "DELETE" && response.status === 202) || !/(?:^|,)\s*no-store\s*(?:,|$)/i.test(response.headers.get("cache-control") ?? "")) {
      await response.body?.cancel().catch(() => {})
      throw new Error("Connect project deletion is incomplete or could not be verified independently.")
    }
    const value = await response.json().catch(() => undefined)
    if (valid(value) && value.verification_blocker === "legacy_inference")
      throw Object.assign(new Error("An inference worker received requests without a project tag. Waiting or retrying cannot verify those requests. Keep the project identity and contact the gateway operator."), { code: "NUREL_ERASURE_LEGACY" })
    if (valid(value) && value.verification_blocker != null)
      throw Object.assign(new Error("The gateway cannot verify cleanup. Ask the gateway operator to resolve the reported blocker."), { code: "NUREL_ERASURE_BLOCKED" })
    if (response.status === 200) return value
    if (valid(value) && value.status === "pending" && !value.complete && !value.verified) return queued
    throw new Error("Connect project deletion is incomplete or could not be verified independently.")
  }
  const valid = (value) => value?.schema === "nurel.project-history/v1" && value.project === id
  const plan = await request("GET")
  if (!valid(plan) || plan.can_delete !== true) throw new Error("Connect has not confirmed project-scoped deletion support")
  status?.(plan.status)
  const final = (result) => valid(result) && result.status === "deleted" && result.remaining === 0
    && result.complete === true && result.verified === true
    && ["exchanges", "caches", "logs"].every((name) => result.stores?.[name] === 0)
    && Object.values(result.stores).every((count) => count === 0)
    && typeof result.receipt === "string" && Boolean(result.receipt.trim())
  return async (pending) => {
    let receipt = await request("DELETE")
    let observed
    if (receipt === queued) {
      pending?.()
      // GET only reads the fence. After an in-flight request drains, the
      // router and worker need another idempotent DELETE to finish cleanup.
      const { setTimeout } = await import("node:timers/promises")
      const until = Date.now() + 30000
      for (const delay of [500, 1000, 2000, 4000, 6000, 8000]) {
        if (until - Date.now() <= delay) break
        await setTimeout(delay)
        const progress = await request("GET", Math.max(1, until - Date.now()))
        if (!valid(progress) || progress.can_delete !== true)
          throw new Error("Connect deletion is incomplete or the project changed.")
        if (final(progress)) observed = progress
        if (!observed && (progress.status !== "pending" || progress.complete !== false || progress.verified === true))
          throw new Error("Connect deletion is incomplete or the project changed.")
        const remaining = until - Date.now()
        if (remaining <= 0) break
        receipt = await request("DELETE", remaining)
        if (observed || receipt !== queued) break
      }
      if (receipt === queued) throw Object.assign(new Error("Connect deletion is pending or incomplete."), { code: "NUREL_ERASURE_PENDING" })
    }
    const verified = await request("GET")
    if (!final(receipt) || !final(verified) || verified.receipt !== receipt.receipt
      || observed && observed.receipt !== receipt.receipt || plan.status === "deleted" && plan.receipt !== receipt.receipt)
      throw new Error("Connect deletion is pending or incomplete. Retry with the same project identity.")
    return receipt.receipt
  }
}
