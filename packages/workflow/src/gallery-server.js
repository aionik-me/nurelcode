import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { createReadStream } from "node:fs"
import { access, readdir, stat } from "node:fs/promises"
import http from "node:http"
import net from "node:net"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import { Worker } from "node:worker_threads"
import { gzipSync } from "node:zlib"
import { fileLinks } from "./file-links.js"
import { galleryAction, shotInfo } from "./gallery-actions.js"
import { regionAction } from "./gallery-region-actions.js"
import { subscribeGallery } from "./gallery-watch.js"
import { galleryModel, knownZone, listPage, parseQuery, takesOf } from "./gallery-model.js"
import { drawnInFull, findShots, galleryAssets, galleryCards, galleryControls, galleryList, galleryPage, galleryProgress, shownShots } from "./gallery-page.js"
import { readLibrary } from "./image-library.js"
import { clipFile, groupShots, listShots, readShotMotion, screenshotsFolder, shotFile, shotIndex } from "./screenshots.js"
import { teamStore } from "./team-store.js"
import { fileHash, videoUses } from "./video-use.js"
import { webLook } from "./web-look.js"

// The review gallery: a web page NurelCode serves on demand to show this project's screenshots at
// full size where the terminal cannot (over SSH, without an image protocol). Its shots newest
// first, oldest first or by task, each task with its reviews' verdicts and findings (a shot they
// cite as screens: <id> linked), every frame at full size and a shot's frames as a strip. It
// listens on the loopback address, at a port the system picks, and on one network address of this
// machine only while the user shares it there (o over SSH in /screens). Each listener answers only requests addressed to
// its own host that carry its own random token (a share mints one, gone with it), serves only GET and HEAD, and serves no file
// but this project's screenshots (src/screenshots.js shotFile). The same listeners serve the Files
// panel's download links and folder managers (src/file-links.js), each with a token of its own instead.
// A share is read-only unless the user shared it writable (the Files panel's share, for its
// managers): a manager's changes are refused there, as anyone on the network may have read its
// token off plain HTTP. The theater's actions, which can write to an agent's session, are taken on
// the loopback listener only, whatever the share.
// The page (src/gallery-page.js) draws its first shots and fetches the rest as the reader scrolls
// (/cards), finds shots (/search), lines up a task's views (/progress), asks for another view or
// filter's list (/list, src/gallery-model.js). A live /events signal prompts a conditional
// /data request for the current revision. The cards
// show thumbnails (/thumb) a worker makes (src/gallery-thumb.js), off the terminal UI's thread.

const SHOT_ID = /^view-\d+-[0-9a-f]{8}$/
// The thumbnails the gallery keeps in memory; frames never change under their names.
const THUMB_BYTES = 48 * 1024 * 1024
// Also bound tiny thumbnails and negative results, which cost no image bytes.
const THUMB_ENTRIES = 2048
// The connections one listener of the gallery holds at once.
export const CONNECTIONS = 64
// The thumbnail workers that may die in a row before frames are served whole for good.
const THUMB_DEATHS = 3
const IMMUTABLE = "private, max-age=31536000, immutable"

/**
 * Starts the gallery for `workspace`. Resolves { url, port, token, share, unshare, close }: url,
 * with its token, names localhost so it works here and through `ssh -L PORT:localhost:PORT`.
 * share(address, { writable }) serves the same page on that address of this machine too (an IPv4
 * address, never every interface or a name), for a browser on another machine, with a token of
 * its own: on the gallery's port when it is free there, else one the system picks. It is
 * read-only unless writable. It resolves { host, port, url, writable }, and while it runs, asked
 * again the same, resolves the same share; asked for another address or mode, it refuses.
 * unshare() stops it, discarding its token, and allows another;
 * close() permanently stops the gallery, including shares still starting or stopping, and every
 * file link with it. `links` is the file links' options (src/file-links.js fileLinks); the links
 * themselves are resolved as `links`.
 */
export async function startGallery({ workspace, host = "127.0.0.1", port = 0, links: options }) {
  const token = randomBytes(24).toString("base64url")
  const links = fileLinks(options)
  // What every listener's pages share: the theme in use, the latest data read and its tag, the
  // motion records checked on read (records never change) and the thumbnails.
  const view = { look: options?.look, onAction: options?.onAction, data: undefined, revision: undefined, motions: new Map(), thumbs: thumbnails() }
  const local = await listen({ workspace, token, links, view, hosts: ["localhost", "127.0.0.1", "[::1]"], writable: true, actions: true }, host, port).catch(async (error) => {
    await Promise.all([links.close(), view.thumbs.close()])
    throw error
  })
  const shared = { current: undefined, closed: false, closing: undefined }
  // A cancelled share may still be binding when its replacement starts. Keep it until stopped,
  // independently of the current slot, so close also drains those retiring listeners.
  const shares = new Set()
  const stopShare = (entry) => {
    entry.cancelled = true
    return entry.stopping ??= entry.started.then((server) => server.close(), () => {}).finally(() => shares.delete(entry))
  }
  const unshare = () => {
    const entry = shared.current
    shared.current = undefined
    return entry ? stopShare(entry) : Promise.resolve()
  }
  const share = (address, { writable = false } = {}) => {
    if (shared.closed) return Promise.reject(new Error("The review gallery has closed"))
    if (!net.isIPv4(address ?? "") || address === "0.0.0.0") return Promise.reject(new Error(`The review gallery is shared on one address of this machine, not ${JSON.stringify(address ?? "")}`))
    const running = shared.current?.context
    if (running && (running.hosts[0] !== address || running.writable !== writable)) {
      return Promise.reject(new Error(`The review gallery is already shared on ${running.hosts[0]}, ${running.writable ? "writable" : "read-only"}: stop that share first`))
    }
    if (!shared.current) {
      const context = { workspace, token: randomBytes(24).toString("base64url"), links, view, hosts: [address], writable }
      const entry = { context, started: undefined, stopping: undefined, cancelled: false }
      shares.add(entry)
      shared.current = entry
      entry.started = listen(context, address, local.port)
        .catch((error) => error.code === "EADDRINUSE" && !entry.cancelled && !shared.closed ? listen(context, address, 0) : Promise.reject(error))
        .then((server) => {
          if (entry.cancelled || shared.closed) return server.close().then(() => { throw new Error("The review gallery share has stopped") })
          return { host: address, port: server.port, url: `http://${address}:${server.port}/?t=${context.token}`, writable, close: server.close }
        }).catch((error) => {
          if (shared.current === entry) shared.current = undefined
          shares.delete(entry)
          throw error
        })
    }
    const entry = shared.current
    return entry.started.then((started) => {
      // Even an already running share delivers its address in a later microtask.
      if (entry.cancelled || shared.closed) throw new Error("The review gallery share has stopped")
      return { host: started.host, port: started.port, url: started.url, writable: started.writable }
    })
  }
  return { url: `http://localhost:${local.port}/?t=${token}`, port: local.port, token, share, unshare, links,
    close: () => {
      shared.closed = true
      shared.current = undefined
      return shared.closing ??= Promise.all([local.close(), ...[...shares].map(stopShare), links.close(), view.thumbs.close()]).then(() => undefined)
    } }
}

// One listener of the gallery: host:port, answering only requests addressed to context.hosts.
async function listen(context, host, port) {
  // A large upload over a slow link takes longer than node's default of 5 minutes a request.
  const server = http.createServer({ requestTimeout: 0 }, (request, response) => {
    void answer(request, response, context).catch((error) => {
      if (!response.headersSent) send(response, 500, "text/plain; charset=utf-8", `The gallery could not read the screenshots: ${error.message}`)
      else response.destroy()
    })
  })
  // With no time limit a request, the connections a listener holds are bounded instead: a browser
  // opens a handful; past CONNECTIONS a new one is closed at once.
  server.maxConnections = CONNECTIONS
  server.listen(port, host)
  await new Promise((resolve, reject) => {
    server.once("listening", resolve)
    server.once("error", reject)
  })
  // A failed accept later (too many open files) must not end the TUI that serves the gallery.
  server.on("error", () => {})
  return { port: server.address().port, close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()) }) }
}

/**
 * Everything the page shows: every shot, newest first (src/screenshots.js listShots, with the checks
 * of its frames, checks, and its first frame's pixel size, picture, from the image library, and for a
 * video its use: whether the project holds it now, src/video-use.js), the
 * same shots grouped by task and review round (groupShots, with each task's current title and
 * state), and each task's reviews, oldest first, with their verdicts and findings when the team's
 * records have them.
 */
export async function galleryData(workspace) {
  const [library, listed, continuity] = await Promise.all([
    readLibrary(workspace).catch(() => undefined),
    listShots(workspace),
    import("./continuity.js").then((module) => module.continuityByShot(workspace), () => new Map()),
  ])
  const visible = new Set(listed.map((shot) => shot.id))
  // The library outlives the gallery. Index only present frames. A single
  // check can link several frames of a shot, but is displayed just once.
  const checked = new Map()
  const sizes = new Map()
  for (const record of library?.records.values() ?? []) {
    for (const link of record.shots) {
      if (!visible.has(link.id)) continue
      sizes.set(link.frame, record)
      if (!record.check) continue
      if (!checked.has(link.id)) checked.set(link.id, new Map())
      checked.get(link.id).set(record.check.at, record.check)
    }
  }
  // Which video is the one in the project, by content: a take copied or renamed by hand still counts.
  const uses = await videoUses(workspace, listed, async (shot) => {
    const clip = shot.clip ? await clipFile(workspace, shot.clip) : undefined
    return clip && !(clip instanceof Error) ? fileHash(clip) : undefined
  }).catch(() => new Map())
  // In the order things were made (madeAt, else when recorded), newest first: a take's review ending
  // late, or a look at an old still, does not move it.
  const made = (shot) => Number.isFinite(shot.madeAt) ? shot.madeAt : shot.at
  const shots = listed.toSorted((a, b) => made(b) - made(a) || b.at - a.at).map((shot) => {
    const checks = [...checked.get(shot.id)?.values() ?? []]
    const size = sizes.get(shot.frames[0].name)
    return { ...shot, ...checks.length ? { checks } : {}, ...size ? { picture: { width: size.width, height: size.height } } : {}, ...uses.has(shot.id) ? { use: uses.get(shot.id) } : {}, ...continuity.has(shot.id) ? { continuity: continuity.get(shot.id) } : {} }
  })
  const ids = [...new Set(shots.map((shot) => shot.task?.id).filter(Boolean))]
  const team = ids.length && await access(path.join(workspace, ".nurel", "team", "manifest.json")).then(() => true, () => false)
  const store = team ? await teamStore(workspace, { initialize: false }).catch(() => undefined) : undefined
  const tasks = store ? (await Promise.all(ids.map((id) => store.task(id).catch(() => undefined)))).filter(Boolean) : []
  const reviews = Object.fromEntries(await Promise.all(tasks.map(async (task) => [task.id, await Promise.all([...new Set([...task.reviewHistory, task.reviewID].filter(Boolean))]
    .map(async (id) => {
      const review = await store.records("reviews").read(`${id}.json`).catch(() => undefined)
      const verdict = await store.records("review-verdicts").read(`${id}.json`).catch(() => undefined)
      return { id, round: Number.isSafeInteger(review?.round) ? review.round : null, reviewer: review?.reviewer?.agent ?? null,
        verdict: typeof verdict?.approved === "boolean" ? { approved: verdict.approved, findings: typeof verdict.findings === "string" ? verdict.findings : "", at: verdict.createdAt ?? null } : null }
    }))])))
  // Each film: its storyboard (whether it is a draft) and which take was chosen for each shot.
  const { draftReason, listStoryboards, readChoices } = await import("./storyboard.js")
  const boards = await listStoryboards(workspace)
  const plans = [...new Set([...boards.map((board) => board.plan), ...shots.map((shot) => shot.plan?.plan).filter((plan) => typeof plan === "string" && plan.trim()).map((plan) => plan.trim())])]
  // A damaged storyboard is left out, its takes shown without it; the other films stay.
  const films = (await Promise.all(plans.map(async (plan) => {
    const board = boards.find((item) => item.plan === plan)
    const draft = board ? draftReason(board) : undefined
    return { plan, ...(board ? { board } : {}), ...(draft ? { draft } : {}), choices: await readChoices(workspace, plan) }
  }).map((film) => film.catch(() => undefined)))).filter(Boolean)
  return { shots, groups: groupShots(shots, tasks), reviews, films }
}

async function answer(request, response, { workspace, token, links, view, hosts, writable, actions }) {
  const url = new URL(request.url ?? "/", "http://localhost")
  // A file link carries its own token in its path, and answers only at its listener's host too.
  if (links.serves(url.pathname)) return hosts.includes(hostName(request.headers.host)) ? links.answer(request, response, url, { writable }) : send(response, 403, "text/plain; charset=utf-8", `Open the link at ${hosts[0]}.`)
  const given = Buffer.from(url.searchParams.get("t") ?? "")
  const expected = Buffer.from(token)
  // The token is the gallery's only key: the page and every picture need it. A page reached under
  // another host name than its listener's (a rebinding attack) is refused too.
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return send(response, 403, "text/plain; charset=utf-8", "This gallery needs the address NurelCode gave, with its token.")
  if (!hosts.includes(hostName(request.headers.host))) return send(response, 403, "text/plain; charset=utf-8", `Open the gallery at ${hosts[0]}.`)
  // The theater's actions (src/gallery-actions.js): JSON posted by the gallery's own page only.
  if (url.pathname === "/action" && !actions) return send(response, 403, "text/plain; charset=utf-8", "NurelCode shares the review gallery here read-only: its actions are taken on the machine NurelCode runs on.")
  if (url.pathname === "/action") return answerAction(request, response, { workspace, view })
  if (!["GET", "HEAD"].includes(request.method)) return send(response, 405, "text/plain; charset=utf-8", "The gallery is read-only.", { allow: "GET, HEAD" })
  if (url.pathname === "/events") return galleryEvents(request, response, workspace, view)
  const app = /^\/app\.([0-9a-f]{20})\.(js|css)$/.exec(url.pathname)
  if (app) return sendAsset(request, response, app[1], app[2])
  if (url.pathname === "/info") {
    const info = await shotInfo(workspace, url.searchParams.get("id") ?? "")
    // A film shot's take carries its shot's takes, for the theater's Choose and previous/next.
    const takes = info ? takesOf((await currentData(workspace, view)).model, info.id) : undefined
    if (takes) info.film = takes
    if (actions && info?.motionPreview) {
      const { approvalFor } = await import("./plugins/video/preview.js")
      info.approval = await approvalFor(workspace, info).catch(() => undefined) ?? { status: "stale" }
    }
    return info ? send(response, 200, "application/json", JSON.stringify(info), { "cache-control": "no-store" }) : send(response, 404, "text/plain; charset=utf-8", "Not found")
  }
  if (url.pathname === "/") return answerPage(response, url, { workspace, token, view })
  if (url.pathname === "/data") {
    const index = await currentRevision(workspace, view)
    const etag = `"${index.tag}"`
    if (request.headers["if-none-match"] === etag) return send(response, 304, "application/json", "", { etag })
    return send(response, 200, "application/json", JSON.stringify({ etag, count: index.ids.length, ids: index.ids }), { etag, "cache-control": "no-cache" })
  }
  if (url.pathname === "/cards") {
    const ids = (url.searchParams.get("ids") ?? "").split(",").filter((id) => SHOT_ID.test(id)).slice(0, 60)
    const current = await currentData(workspace, view)
    const motions = await readMotions(workspace, view, shownShots(current.value, { ids }))
    return send(response, 200, "text/html; charset=utf-8", galleryCards({ data: current.value, model: current.model, ids, token, motions }), { "x-gallery-revision": `"${current.tag}"` })
  }
  if (url.pathname === "/list") return answerList(request, response, url, { workspace, token, view })
  if (url.pathname === "/progress") {
    const data = (await currentData(workspace, view)).value
    const key = url.searchParams.get("g") ?? ""
    const motions = await readMotions(workspace, view, shownShots(data, { group: key }))
    return send(response, 200, "text/html; charset=utf-8", galleryProgress({ data, key, token, motions }))
  }
  if (url.pathname === "/search") return send(response, 200, "application/json", JSON.stringify({ ids: findShots((await currentData(workspace, view)).value, (url.searchParams.get("q") ?? "").slice(0, 200)) }))
  const clip = /^\/clip\/([^/]+)$/.exec(url.pathname)
  if (clip) {
    const file = await clipFile(workspace, safeDecode(clip[1]))
    return file instanceof Error ? send(response, 404, "text/plain; charset=utf-8", "Not found") : sendClip(request, response, file)
  }
  // A storyboard's still (the Assets view): only an image inside .nurel/storyboards.
  if (url.pathname === "/still") {
    const { stillFile } = await import("./storyboard.js")
    const still = await stillFile(workspace, url.searchParams.get("f") ?? "")
    return still instanceof Error ? send(response, 404, "text/plain; charset=utf-8", "Not found") : send(response, 200, still.mime, still.bytes, { "cache-control": "no-cache", "x-content-type-options": "nosniff" })
  }
  const picture = /^\/(shot|thumb)\/([^/]+)$/.exec(url.pathname)
  const name = picture ? safeDecode(picture[2]) : ""
  const file = picture ? await shotFile(workspace, name) : new Error("Not found")
  if (file instanceof Error) return send(response, 404, "text/plain; charset=utf-8", "Not found")
  const thumb = picture[1] === "thumb" ? await view.thumbs.get(name, file) : undefined
  if (thumb) return send(response, 200, thumb.mime, thumb.bytes, { "cache-control": IMMUTABLE })
  return sendFrame(response, file)
}

// An invalidation carries no filenames or session data. The authenticated
// page still asks for the current revision, so a reconnect needs no backlog.
function galleryEvents(request, response, workspace, view) {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store, no-transform",
    "x-accel-buffering": "no", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" })
  if (request.method === "HEAD") return response.end()
  const write = (data) => {
    if (response.destroyed || response.writableEnded) return
    if (!response.write(data)) response.destroy()
  }
  const stop = subscribeGallery(workspace, () => {
    view.revision = undefined
    write("data: {}\n\n")
  })
  const heartbeat = setInterval(() => write(": keepalive\n\n"), 20000)
  heartbeat.unref?.()
  response.once("close", () => {
    clearInterval(heartbeat)
    stop()
  })
  write(": ready\n\n")
}

// One action of the theater. Only a POST of JSON from the page the gallery served (its Origin is the
// address the request came to) is taken, so no other page can act through a link or a form; what
// it does to the project is the user's to ask. view.onAction (the NurelCode screen's) takes what is
// said to an agent.
async function answerAction(request, response, { workspace, view }) {
  if (request.method !== "POST") return send(response, 405, "text/plain; charset=utf-8", "Actions are posted.", { allow: "POST" })
  if (request.headers.origin !== `http://${request.headers.host}`) return send(response, 403, "text/plain; charset=utf-8", "Actions come from the gallery's own page.")
  if (!/^application\/json\b/.test(request.headers["content-type"] ?? "")) return send(response, 415, "text/plain; charset=utf-8", "Actions are JSON.")
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > 32 * 1024 * 1024) return send(response, 413, "text/plain; charset=utf-8", "That is too large for an action.")
    chunks.push(chunk)
  }
  const body = (() => { try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) } catch { return undefined } })()
  const action = body?.kind === "region" ? regionAction : galleryAction
  const done = await action({ workspace, body, deliver: view.onAction }).then((result) => ({ ok: true, ...result }), (error) => ({ ok: false, message: error.message }))
  view.revision = view.loading = undefined
  return send(response, done.ok ? 200 : 400, "application/json", JSON.stringify(done), { "cache-control": "no-store" })
}

// The page, read fresh, as the query in its address asks: its data, the motion records of the shots
// it draws in full and the theme in use. Server-Timing tells how long reading and drawing took.
async function answerPage(response, url, { workspace, token, view }) {
  const started = performance.now()
  const index = await currentRevision(workspace, view)
  // Overlap a browser's first worker startup with reading the gallery. No
  // screenshot is read until a thumbnail is actually requested.
  if (index.ids.length && response.req.method === "GET" && response.req.headers["sec-fetch-dest"] === "document") view.thumbs.prepare()
  const current = await currentData(workspace, view, index)
  const data = current.value
  const present = new Set(index.ids)
  ;[...view.motions.keys()].filter((id) => !present.has(id)).forEach((id) => view.motions.delete(id))
  const all = url.searchParams.get("all") === "1"
  const query = parseQuery(url.searchParams, current.model.home)
  const zone = zoneOf(response.req)
  const page = listPage(current.model, query, { hits: hitsOf(data, query), zone, size: all ? Infinity : undefined })
  const full = drawnInFull(page, all)
  const motions = await readMotions(workspace, view, shownShots(data, { ids: [...full] }))
  const look = await webLook(view.look?.())
  const read = performance.now()
  // The controls show the query the list was drawn for: a focus the filters hid clears them.
  const html = galleryPage({ data, model: current.model, page, query: parseQuery(new URLSearchParams(page.query), current.model.home), full, token, workspace, look, motions, tag: `"${index.tag}"`, zone })
  const drawn = performance.now()
  return send(response, 200, "text/html; charset=utf-8", html, { "server-timing": `read;dur=${(read - started).toFixed(1)}, html;dur=${(drawn - read).toFixed(1)}`,
    "content-security-policy": `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; media-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` })
}

// The page's script or style (src/gallery-page.js galleryAssets) at its content hash, kept by the
// browser for good: a changed asset has a new hash, so an old address never names new content. Only
// the current hash answers. The token stays in the query like every other route's: the assets are
// the same for every gallery, so a cache entry per token costs one fetch per gallery started. Each
// is packed once, not per request.
const packedAssets = new Map()
function sendAsset(request, response, hash, ext) {
  const asset = galleryAssets()[ext]
  if (asset.hash !== hash) return send(response, 404, "text/plain; charset=utf-8", "Not found")
  if (!packedAssets.has(ext)) packedAssets.set(ext, { plain: Buffer.from(asset.text), packed: gzipSync(asset.text) })
  const bodies = packedAssets.get(ext)
  const gzip = acceptsGzip(request.headers["accept-encoding"])
  return send(response, 200, asset.type, gzip ? bodies.packed : bodies.plain, { "cache-control": "private, max-age=31536000, immutable", vary: "accept-encoding", ...gzip ? { "content-encoding": "gzip" } : {} })
}

// A view or filter's list (src/gallery-model.js listPage) from the model of the data's current
// revision, as JSON: the revision it was drawn from, its page's HTML, counts and the query as the
// page's address writes it. A first page draws its first cards in full; a later page placeholders.
async function answerList(request, response, url, { workspace, token, view }) {
  const started = performance.now()
  const current = await currentData(workspace, view)
  const query = parseQuery(url.searchParams, current.model.home)
  const page = listPage(current.model, query, { hits: hitsOf(current.value, query), zone: zoneOf(request) })
  const full = drawnInFull(page)
  const motions = await readMotions(workspace, view, shownShots(current.value, { ids: [...full] }))
  const html = galleryList({ data: current.value, model: current.model, page, full, token, motions })
  return send(response, 200, "application/json", JSON.stringify({ revision: `"${current.tag}"`, home: current.model.home, query: page.query, html, ids: page.ids, cursor: page.cursor, next: page.next,
    shown: page.shown, total: page.total, focus: page.focus, counts: page.counts,
    ...page.cursor === 0 ? { controls: galleryControls(current.value, current.model, page) } : {} }), { "server-timing": `list;dur=${(performance.now() - started).toFixed(1)}` })
}

// The data the page was drawn from, and its model, while the gallery's revision stays the same;
// read again when anything it shows changed, so a card or list fetched later shows it.
async function currentData(workspace, view, fresh) {
  const index = fresh ?? await currentRevision(workspace, view)
  // Opening the page rechecks project files (such as copied videos) outside
  // the revision. Requests for the same in-flight snapshot share the read.
  if (view.loading?.tag === index.tag) return view.loading.read
  if (!fresh && view.data?.tag === index.tag) return view.data
  const read = galleryData(workspace).then((value) => {
    const current = { tag: index.tag, value, model: galleryModel(value) }
    if (view.loading?.read === read) view.data = current
    return current
  }).finally(() => { if (view.loading?.read === read) view.loading = undefined })
  view.loading = { tag: index.tag, read }
  return read
}

// The revision as the routes read it: one read (a stat of every record) serves every request that
// arrives while it runs, as a page asks for its cards, list and data together. Once it is done the
// next request reads again, so a change is seen at once; an action's own change too (answerAction).
function currentRevision(workspace, view) {
  if (view.revision) return view.revision
  const read = galleryRevision(workspace).finally(() => { if (view.revision === read) view.revision = undefined })
  view.revision = read
  return read
}

/**
 * The gallery's revision: { ids, tag }, the shots newest first (src/screenshots.js shotIndex) and a
 * hash of everything the gallery's lists and cards are drawn from that changes in place: the
 * screenshots folder's names and each record's (and raw trace's) time and size, and the time and
 * size of the image library's index (.nurel/images/index.jsonl: picture sizes and image checks), of
 * each storyboard (.nurel/storyboards), each continuity bible (.nurel/continuity) and each
 * team task, review and verdict, whose statuses and findings the cards show. A status or choice
 * that changes with no new screenshot changes it too.
 */
export async function galleryRevision(workspace, { capturesOnly = false } = {}) {
  const folder = await screenshotsFolder(workspace, { create: false })
  const names = folder ? (await readdir(folder)).sort() : []
  const index = await shotIndex(workspace, { names })
  const nurel = path.join(workspace, ".nurel")
  const stamps = await Promise.all([folder ? stampNames(folder, names.filter((name) => name.endsWith(".json"))) : [],
    stamped(path.join(nurel, "continuity")),
    ...capturesOnly ? [] : [stampNames(path.join(nurel, "images"), ["index.jsonl"]),
      ...["storyboards", "team/tasks", "team/reviews", "team/review-verdicts"].map((name) => stamped(path.join(nurel, name)))]])
  return { ids: index.ids, tag: createHash("sha256").update(index.tag).update(stamps.flat().join("\n")).digest("base64url").slice(0, 27) }
}

// Each entry of a folder `wanted` names, with its time and size; none while the folder is missing.
async function stamped(folder) {
  return stampNames(folder, (await readdir(folder).catch(() => [])).sort())
}

function stampNames(folder, names) {
  return Promise.all(names.map((name) => stat(path.join(folder, name)).then((info) => `${folder}/${name} ${info.mtimeMs} ${info.size}`, () => `${folder}/${name} gone`)))
}

// The ids a query's search finds, or undefined when it searches for nothing.
function hitsOf(data, query) {
  return query.q ? new Set(findShots(data, query.q)) : undefined
}

// The reader's time zone, which its page keeps in a cookie for the days of the timeline; UTC until then.
function zoneOf(request) {
  const zone = /(?:^|;\s*)gallery_tz=([^;]*)/.exec(request?.headers.cookie ?? "")?.[1]
  const name = zone ? safeDecode(zone) : ""
  return knownZone(name) ? name : "UTC"
}

// Each traced shot's motion evidence checked on read (src/screenshots.js readShotMotion), once per
// shot: its record and raw trace are written once and never change.
async function readMotions(workspace, view, shots) {
  const traced = shots.filter((shot) => shot.trace !== undefined)
  traced.filter((shot) => !view.motions.has(shot.id)).forEach((shot) => view.motions.set(shot.id, readShotMotion(workspace, shot)
    .catch((error) => ({ ok: false, reason: error.message, line: `motion: unknown (malformed: ${error.message})` }))))
  return new Map(await Promise.all(traced.map(async (shot) => [shot.id, await view.motions.get(shot.id)])))
}

/**
 * The cards' thumbnails: made by a worker (src/gallery-thumb.js, or `script`) and kept in memory up
 * to THUMB_BYTES, the oldest dropped first. get(name, file) resolves { bytes, mime }, or undefined
 * for a picture the worker cannot shrink, or while it cannot run: the frame is served as it is. A
 * worker that dies is started again on the next request, the frames it lost tried again, until
 * THUMB_DEATHS die in a row with no thumbnail between them.
 */
export function thumbnails(script = new URL("./gallery-thumb.js", import.meta.url)) {
  const state = { worker: undefined, deaths: 0, closed: false, next: 0, pending: new Map(), running: new Map(), kept: new Map(), bytes: 0 }
  // One decoder can prefetch the next file. Posting every job immediately
  // makes the worker read an entire gallery of full-resolution PNGs at once.
  const dispatch = () => {
    if (state.closed || state.running.size >= 2) return
    for (const [name, job] of state.pending) {
      if (job.sent) continue
      job.sent = true
      const id = state.next++
      state.running.set(id, name)
      state.worker.postMessage({ id, file: job.file })
      if (state.running.size >= 2) break
    }
  }
  // A worker's error is followed by its exit: each worker is counted once.
  const lost = (worker) => {
    if (state.worker !== worker) return
    state.worker = undefined
    state.deaths += 1
    state.pending.forEach((job) => job.resolve(undefined))
    state.pending.clear()
    state.running.clear()
  }
  const start = () => {
    // The worker needs none of the process's own flags (an --input-type of a script would refuse its file).
    const worker = new Worker(script, { execArgv: [] })
    worker.unref()
    worker.on("message", (message) => {
      if (state.worker !== worker || state.closed) return
      const name = state.running.get(message.id)
      const job = state.pending.get(name)
      if (!job) return
      state.running.delete(message.id)
      state.pending.delete(name)
      state.deaths = 0
      const thumb = message.bytes ? { bytes: Buffer.from(message.bytes), mime: message.mime } : undefined
      state.kept.set(name, thumb)
      state.bytes += thumb?.bytes.length ?? 0
      while (state.bytes > THUMB_BYTES || state.kept.size > THUMB_ENTRIES) {
        const oldest = state.kept.keys().next().value
        state.bytes -= state.kept.get(oldest)?.bytes.length ?? 0
        state.kept.delete(oldest)
      }
      job.resolve(thumb)
      dispatch()
    })
    worker.on("error", () => lost(worker))
    worker.on("exit", () => lost(worker))
    return worker
  }
  const prepare = () => {
    if (state.closed || state.deaths >= THUMB_DEATHS) return
    return state.worker ??= startOrFail(start, () => { state.deaths = THUMB_DEATHS })
  }
  return {
    prepare,
    get(name, file) {
      if (state.kept.has(name)) return Promise.resolve(state.kept.get(name))
      if (state.pending.has(name)) return state.pending.get(name).promise
      if (state.pending.size >= CONNECTIONS * 2 || !prepare()) return Promise.resolve(undefined)
      const job = { ...Promise.withResolvers(), file }
      state.pending.set(name, job)
      dispatch()
      return job.promise
    },
    close() {
      state.closed = true
      state.kept.clear()
      state.bytes = 0
      return state.worker?.terminate().then(() => undefined) ?? Promise.resolve()
    },
  }
}

// A runtime without worker threads, or one that refuses this worker's file, serves frames whole.
function startOrFail(start, fail) {
  try {
    return start()
  } catch {
    fail()
    return undefined
  }
}

// Full-resolution frames and fallback thumbnails can be large. Stream with
// backpressure and close the file on disconnect, including on mobile.
export async function sendFrame(response, file, cache = IMMUTABLE) {
  const { size } = await stat(file)
  if (response.destroyed) return
  response.writeHead(200, { "content-type": "image/png", "content-length": size, "cache-control": cache,
    "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "x-frame-options": "DENY",
    "content-security-policy": "default-src 'none'; frame-ancestors 'none'" })
  if (response.req.method === "HEAD") return response.end()
  await pipeline(createReadStream(file), response)
}

// A video shot's clip, streamed, with the byte ranges a player asks for to seek.
export async function sendClip(request, response, file, cache = IMMUTABLE) {
  const size = (await stat(file)).size
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range ?? "")
  const start = range?.[1] ? Number(range[1]) : range?.[2] ? Math.max(0, size - Number(range[2])) : 0
  const end = range?.[1] && range[2] ? Math.min(size - 1, Number(range[2])) : size - 1
  if (range && (start >= size || start > end)) return send(response, 416, "text/plain; charset=utf-8", "Range not satisfiable", { "content-range": `bytes */${size}` })
  response.writeHead(range ? 206 : 200, { "content-type": "video/mp4", "content-length": end - start + 1, "accept-ranges": "bytes", "cache-control": cache,
    "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", ...(range ? { "content-range": `bytes ${start}-${end}/${size}` } : {}) })
  if (request.method === "HEAD") return response.end()
  if (!response.destroyed) await pipeline(createReadStream(file, { start, end }), response)
}

function send(response, status, type, body, headers = {}) {
  const packed = typeof body === "string" && body.length > 1024 && acceptsGzip(response.req?.headers["accept-encoding"]) ? gzipSync(body) : undefined
  const sent = packed ?? body
  response.writeHead(status, { "content-type": type, "content-length": Buffer.byteLength(sent), "cache-control": "no-store", "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff", "x-frame-options": "DENY",
    "content-security-policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    ...packed ? { "content-encoding": "gzip", vary: "accept-encoding" } : {}, ...headers })
  response.end(response.req?.method === "HEAD" ? undefined : sent)
}

function acceptsGzip(header) {
  const encodings = String(header ?? "").split(",").map((value) => value.split(";").map((part) => part.trim()))
  // An explicit gzip entry (including its old x-gzip alias) takes precedence over * at quality zero.
  const chosen = encodings.find((entry) => ["gzip", "x-gzip"].includes(entry[0].toLowerCase())) ?? encodings.find((entry) => entry[0] === "*")
  if (!chosen) return false
  const quality = chosen.slice(1).find((parameter) => /^q\s*=/i.test(parameter))
  if (quality === undefined) return true
  const match = /^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)\s*$/i.exec(quality)
  return Boolean(match && Number(match[1]) > 0)
}

function hostName(header) {
  const value = String(header ?? "")
  return value.startsWith("[") ? value.slice(0, value.indexOf("]") + 1) : value.split(":")[0]
}

function safeDecode(text) {
  try {
    return decodeURIComponent(text)
  } catch {
    return ""
  }
}
