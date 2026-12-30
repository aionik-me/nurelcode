import { BlockList } from "node:net"
import { createHash, randomBytes, randomInt } from "node:crypto"
import { once } from "node:events"
import { readFile } from "node:fs/promises"
import { createServer } from "node:http"
import path from "node:path"
import { browserHost } from "../engine/index.js"
import { isTest, kindOf, madeAt, viewOf } from "../gallery-model.js"
import { galleryRevision, sendClip, sendFrame, thumbnails } from "../gallery-server.js"
import { assessGoal, loadGoal } from "../goal.js"
import { continuityByShot } from "../continuity.js"
import { currentLook } from "../launch-screen.js"
import { clipFile, listShots, shotFile } from "../screenshots.js"
import { teamStore } from "../team-store.js"
import { readTeamView } from "../team-view.js"
import { missionTask } from "./mission.js"
import { avatarArt, cssVars, WEB_GROUNDS, webLook } from "../web-look.js"

import { phoneStream } from "./stream.js"
import { mobileClient } from "./client.js"
import { voiceControls } from "./voice-controls.js"
import { voiceTurns } from "../voice/turn.js"
import { speechGate } from "../voice/speech-gate.js"
import { echoCanceller, echoPeak } from "../voice/echo.js"
import { liveVoice } from "./live-voice.js"
import { talkBrief } from "./voice.js"
import { hostVoice, limitedBytes } from "./voice-connect.js"

const token = () => randomBytes(24).toString("base64url")
const asset = (name) => readFile(new URL(name, import.meta.url), "utf8")
const words = (value, limit = 500) => typeof value === "string" ? value.slice(0, limit) : ""

export async function openMobile(record, options, valid) {
  if (options.port !== undefined && (!/^\d+$/.test(options.port) || +options.port < 1 || +options.port > 65535)) throw new Error("Choose a port from 1 to 65535")
  const bridge = await mobileServer({ record, port: Number(options.port ?? 0), origin: options.origin, valid })
  process.stdout.write(`NurelCode · ${path.basename(record.workspace)}\nListening on 127.0.0.1:${bridge.port}\nOpen ${bridge.url}\nPair once within 10 minutes with this code\n${bridge.code}\nAnyone paired can direct Main. Ctrl+C disconnects the browser and leaves the host running.\n`)
  await once(bridge.server, "close")
}

export async function mobileServer({ record, port = 0, origin, phone, relay, changed, valid = async () => true }) {
  if (relay && (phone !== "127.0.0.1/32" || origin)) throw new Error("A phone relay requires a local pairing listener.")
  if (origin !== undefined && (!origin.startsWith("https://") || new URL(origin).origin !== origin)) throw new Error("Use an exact HTTPS origin without a path or trailing slash")
  const workspace = record.workspace
  const host = browserHost(record)
  const [page, style, look] = await Promise.all([asset("index.html"), asset("style.css"),
    currentLook({ workspace, measure: false }).catch(() => undefined).then(webLook)])
  const files = new Map([
    ["", ["text/html", page.replace("<!--main-->", avatarArt(look.team[0].idle.frames[0], "mascot")).replace("<!--finish-->", look.current.finish)]],
    ["style.css", ["text/css", `:root{${cssVars(look.current)}}\n${WEB_GROUNDS}\n${style}`]],
    ["client.js", ["text/javascript", `(${mobileClient})(window, ${voiceControls}, (win, host) => (${liveVoice})(win, host, ${speechGate}, ${echoCanceller}, ${echoPeak}), ${voiceTurns})`]],
  ])
  const thumbs = thumbnails()
  let listing
  const stream = phoneStream(host, workspace)
  const code = randomBytes(16).toString("hex")
  const cutoff = Date.now() + (phone ? 120000 : 600000)
  const [address, bits] = (phone ?? "127.0.0.1/32").split("/")
  const peers = new BlockList()
  peers.addSubnet(address, Number(bits))
  const pending = { reached: false, key: "", number: "", approved: false }
  const prefix = "/" + token() + "/"
  const session = { key: "", until: 0 }
  let turn
  let voice
  function forgetVoice() {
    turn = undefined
    voice?.abort()
  }
  const proof = relay && randomBytes(16).toString("hex")
  let bridge
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
    if (relay && !bridge) {
      if (req.url !== "/nurel-phone-probe" || req.method !== "GET") return fail(res, 403)
      return res.writeHead(200, { "X-Nurel-Bridge": proof, "Cache-Control": "no-store" }).end()
    }
    answer(req, res).catch(() => res.headersSent ? res.destroy() : fail(res, 503))
  })
  server.maxConnections = 64
  let timer
  server.once("close", () => {
    clearTimeout(timer)
    bridge?.close()
    void thumbs.close()
  })
  server.listen(port, address)
  await once(server, "listening")
  if (relay) {
    try {
      bridge = await relay(server.address().port, proof, stop)
      if (!server.listening) throw new Error("Phone relay disconnected.")
    } catch (error) {
      stop()
      throw error
    }
  }
  const base = new URL(bridge?.origin ?? origin ?? `http://${address}:${server.address().port}`)
  const cookie = `Path=${prefix}; HttpOnly; SameSite=Strict${origin ? "; Secure" : ""}`
  if (phone) timer = setTimeout(stop, Math.max(0, cutoff - Date.now())).unref()
  return { server, code, port: server.address().port, url: base.origin + prefix, cutoff, stop,
    status: () => !server.listening ? "closed" : session.key ? "connected" : pending.approved ? "approved" : pending.number || "waiting",
    approve(number) {
      if (!pending.key || number !== pending.number || Date.now() >= cutoff || !server.listening) return false
      pending.approved = true
      return true
    },
  }

  function stop() {
    forgetVoice()
    stream.stop()
    session.key = pending.key = ""
    clearTimeout(timer)
    if (server.listening) server.close()
    server.closeAllConnections()
  }

  async function speak(req, res, active, audio, body) {
    if (voice) return fail(res, 429)
    const controller = new AbortController()
    voice = controller
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)])
    res.once("close", () => controller.abort())
    try {
      if (audio) {
        const mime = req.headers["content-type"]?.split(";")[0].trim().toLowerCase()
        if (!/^audio\/(webm|ogg|wav|mp4|mpeg|m4a|x-m4a|x-wav|aac|flac)$/.test(mime)) return fail(res, 415)
        const limit = 8 * 1024 * 1024
        if (+req.headers["content-length"] > limit) return fail(res, 413)
        const bytes = await limitedBytes(req, limit)
        if (!bytes.length) return fail(res, 400)
        if (!active() || !await valid()) return fail(res, 401)
        const speech = await hostVoice(record)
        const text = await speech.transcribe({ bytes, mime }, signal, { allowSilence: true })
        if (!active() || !await valid()) return fail(res, 401)
        return json(res, { text })
      }
      // Consume a single device opt-in before any await. Reject a replay,
      // a free-form narration request or a turn superseded by desktop input.
      if (!turn?.receipt || body.id !== turn.id || body.receipt !== turn.receipt) return fail(res, 409)
      turn = undefined
      const selected = (await host.sessions()).find((item) => item.id === body.id)
      if (selected?.state !== "idle") return fail(res, 409)
      const reply = await host.chat(body.id, selected.state, { voiceReceipt: body.receipt })
      const last = reply?.messages.at(-1)
      if (!last || last.answerTo !== body.receipt || last.truncated && !reply.voiceText) return fail(res, 409)
      const input = talkBrief(reply.voiceText ?? last.text)
      if (!input) return res.writeHead(204).end()
      if (!active() || !await valid()) return fail(res, 401)
      const speech = await hostVoice(record)
      const mp3 = await speech.reply(input, signal)
      if (!active() || !await valid()) return fail(res, 401)
      return res.writeHead(200, { "Content-Type": "audio/mpeg" }).end(mp3)
    } finally {
      voice = undefined
    }
  }

  async function answer(req, res) {
    if (phone && !peers.check(req.socket.remoteAddress)) {
      // A routed LAN address can arrive via VPN. Only report a matching invite path.
      if (req.method === "GET" && req.url === prefix && !pending.outside && !pending.key && !session.until) {
        pending.outside = true
        changed?.("outside")
      }
      return res.writeHead(403, { "Content-Type": "text/plain", "Cache-Control": "no-store" })
        .end("This browser is outside the selected network. Check Wi-Fi or choose the matching network in /phone.")
    }
    res.setHeader("Cache-Control", "no-store")
    res.setHeader("Referrer-Policy", "no-referrer")
    res.setHeader("X-Content-Type-Options", "nosniff")
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin")
    res.setHeader("Permissions-Policy", "microphone=(self)")
    res.setHeader("Content-Security-Policy", "default-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
    // A camera or messaging app may launch a top-level browser navigation.
    // Permit only the public invitation shell. API calls still require the original origin checks.
    const navigation = req.method === "GET" && req.url === prefix && req.headers["sec-fetch-mode"] === "navigate"
      && req.headers["sec-fetch-dest"] === "document"
    if (req.headers.host !== base.host || (req.headers.origin && req.headers.origin !== base.origin)
      || (!navigation && !["none", "same-origin", undefined].includes(req.headers["sec-fetch-site"]))) return fail(res, 403)
    const post = req.method === "POST"
    const audio = post && req.url === prefix + "voice/transcribe"
    if (post && (req.headers.origin !== base.origin || (!audio && req.headers["content-type"] !== "application/json"))) return fail(res, 403)
    if (!post && !["GET", "HEAD"].includes(req.method)) return fail(res, 405)
    const url = new URL(req.url, base)
    if (!post && url.pathname === "/") return res.writeHead(302, { location: prefix }).end()
    if (!url.pathname.startsWith(prefix)) return fail(res, 404)
    const route = url.pathname.slice(prefix.length)
    if (!post && files.has(route)) {
      if (phone && !route && req.method === "GET" && !pending.reached && !pending.key && !session.until) {
        pending.reached = true
        changed?.("page")
      }
      const [mime, body] = files.get(route)
      return res.writeHead(200, { "Content-Type": mime + "; charset=utf-8" }).end(body)
    }
    const body = post && !audio ? await smallBody(req) : {}
    if (!body) return fail(res, 400)
    const owns = (key) => key && req.headers.cookie?.split(/;\s*/).includes("nc=" + key)
    if (post && (route === "pair" || (phone && route === "confirm"))) {
      if (!server.listening || session.until || Date.now() >= cutoff) return fail(res, 401)
      if (route === "pair") {
        if (pending.key || body.code !== code) return fail(res, 401)
        if (phone) {
          pending.key = token()
          pending.number = String(randomInt(100000, 1000000))
          changed?.(pending.number)
          res.setHeader("Set-Cookie", `nc=${pending.key}; ${cookie}; Max-Age=120`)
          return json(res, { number: pending.number })
        }
      }
      if (phone) {
        if (!owns(pending.key)) return fail(res, 401)
        if (!pending.approved) return json(res, { number: pending.number })
        pending.key = ""
        clearTimeout(timer)
        timer = setTimeout(stop, 8 * 3600000).unref()
      }
      session.key = token()
      changed?.("connected")
      session.until = Date.now() + 8 * 3600000
      res.setHeader("Set-Cookie", `nc=${session.key}; ${cookie}; Max-Age=28800`)
      return json(res, {})
    }
    // A mobile browser can suspend or reload the tab between scan and approval.
    // Only the provisional cookie holder may resume the existing confirmation.
    if (phone && route === "chat" && !post && owns(pending.key) && Date.now() < cutoff) return fail(res, 428)
    const active = () => Date.now() < session.until && owns(session.key)
    if (!active()) return fail(res, 401)
    if (post && route === "logout") {
      forgetVoice()
      stream.stop()
      session.key = ""
      if (phone) res.once("finish", stop)
      res.setHeader("Set-Cookie", `nc=; ${cookie}; Max-Age=0`)
      return json(res, {})
    }
    if (!await valid()) {
      forgetVoice()
      stream.stop()
      session.key = ""
      if (phone) res.once("finish", stop)
    }
    if (!active()) return fail(res, 401)
    if (post) {
      if (audio || route === "voice/reply") return speak(req, res, active, audio, body)
      if (route === "new") {
        forgetVoice()
        return json(res, { id: await host.create() })
      }
      if (route !== "send") return fail(res, 404)
      if (typeof body.id !== "string" || !words(body.text, 12000).trim() || body.text.length > 12000) return fail(res, 400)
      forgetVoice()
      const pendingVoice = body.speak === true && { id: body.id }
      if (pendingVoice) turn = pendingVoice
      const receipt = await host.send(body.id, body.text, Boolean(pendingVoice))
      if (receipt && pendingVoice && turn === pendingVoice && active()) turn.receipt = receipt
      return receipt ? json(res, { receipt }) : fail(res, 409)
    }
    if (route === "events" && req.method === "GET") {
      const id = url.searchParams.get("id")
      if (url.searchParams.get("view") === "gallery") {
        if (id !== null) return fail(res, 409)
        if (!res.destroyed) stream.gallery(res, active, valid)
        return
      }
      if (!id || !await host.scoped(id)) return fail(res, 409)
      if (!active()) return fail(res, 401)
      if (!res.destroyed) stream.listen(id, res, active, async () => await valid() && await host.scoped(id), url.searchParams.get("view") === "mission")
      return
    }
    if (route === "gallery") {
      const { tag } = await galleryRevision(workspace, { capturesOnly: true })
      if (!active()) return fail(res, 401)
      const etag = '"' + tag + '"'
      res.setHeader("ETag", etag)
      if (req.headers["if-none-match"] === etag) return res.writeHead(304).end()
      if (listing?.tag !== tag) {
        const read = gallery(workspace).finally(() => { if (listing?.read === read) listing = undefined })
        listing = { tag, read }
      }
      const shots = await listing.read
      if (!active()) return fail(res, 401)
      return json(res, { shots })
    }
    const media = /^(thumb|frame|clip)\/([^/]+)$/.exec(route)
    if (media) {
      const name = media[2]
      const file = await (media[1] === "clip" ? clipFile : shotFile)(workspace, name)
      if (file instanceof Error || path.basename(file) !== name) return fail(res, 404)
      if (media[1] === "clip") return sendClip(req, res, file, "no-store")
      const thumb = media[1] === "thumb" && await thumbs.get(name, file)
      if (!thumb) return sendFrame(res, file, "no-store")
      return res.writeHead(200, { "Content-Type": thumb.mime }).end(thumb.bytes)
    }
    if (!["mission", "chat"].includes(route)) return fail(res, 404)
    // Prefer work in flight on first connect. An explicit selection remains pinned.
    const sessions = (await host.sessions()).sort((a, b) => Number(a.state === "idle") - Number(b.state === "idle") || b.updated - a.updated)
    const id = url.searchParams.get("id") || sessions[0]?.id
    const selected = sessions.find((item) => item.id === id)
    if (id && !selected) return fail(res, 409)
    const detail = route === "mission" ? await mission(workspace, selected, host) : id ? await host.chat(id, selected.state) : { messages: [] }
    if (!detail) return fail(res, 409)
    return json(res, { project: path.basename(workspace), sessions, selected, ...detail }, req)
  }
}

async function smallBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 64 * 1024) return
    chunks.push(chunk)
  }
  return Promise.resolve().then(() => JSON.parse(Buffer.concat(chunks))).catch(() => undefined)
}

function json(res, value, req) {
  const body = JSON.stringify(value)
  if (req) {
    const tag = '"' + createHash("sha256").update(body).digest("base64url") + '"'
    res.setHeader("ETag", tag)
    if (req.headers["if-none-match"] === tag) return res.writeHead(304).end()
  }
  res.writeHead(200, { "Content-Type": "application/json" }).end(body)
}

function fail(res, status) {
  res.writeHead(status).end()
}

async function mission(workspace, selected, host) {
  const sessionID = selected?.id
  const [main, ledger, view] = await Promise.all([
    sessionID && host.chat(sessionID, selected.state, { activityOnly: true }),
    loadGoal(workspace).then((data) => data.goal ? assessGoal(workspace, data, { criteriaOnly: true }) : data).catch(() => undefined),
    sessionID && teamStore(workspace, { initialize: false }).then((store) => readTeamView(store, { sessionID }))
      .catch((error) => error.code === "ENOENT" ? { tasks: [] } : undefined)])
  if (sessionID && !main) return
  return {
    activity: main?.activity,
    goal: ledger?.goal && { title: words(ledger.goal.statement, 2000), status: words(ledger.goal.status),
      criteria: ledger.criteria.filter((item) => item.state !== "dropped").map((item) => ({ text: words(item.text), state: item.state })) },
    tasks: view?.tasks.map((task) => missionTask(task, host.activeTool)),
    omitted: view?.omitted || undefined,
    incomplete: !ledger || Boolean(sessionID && (!view || view.unavailable)),
  }
}

async function gallery(workspace) {
  const [shots, reviews] = await Promise.all([listShots(workspace), continuityByShot(workspace).catch(() => new Map())])
  // Share the desktop gallery's view identity without sending project paths to the browser.
  const groups = new Map()
  return shots.map((shot) => {
    const run = /^view-\d+-[0-9a-f]{8}$/.test(shot.journey?.first) ? shot.journey.first : shot.pending ? shot.id : undefined
    const key = JSON.stringify([shot.task?.id, shot.review?.id, shot.source, run || viewOf(shot)])
    if (!groups.has(key)) groups.set(key, shot.id)
    return {
      group: groups.get(key),
      id: shot.id, title: words(shot.title) || path.basename(words(shot.file)) || words(shot.question) || "Untitled",
      kind: kindOf(shot), test: isTest(shot), at: madeAt(shot), frames: shot.frames.map((item) => item.name),
      pending: shot.pending === true || undefined, run,
      labels: Array.isArray(shot.labels) ? shot.frames.map((_, index) => words(shot.labels[index], 80)) : undefined,
      stage: shot.integrationPreview?.check === "draft" ? "Draft" : shot.source === "preview" ? "Preview" : shot.source === "review" ? "Review" : undefined,
      review: shot.kind === "video" ? reviewOf(reviews.get(shot.id)) : undefined,
      clip: shot.clip === shot.id + ".mp4" ? shot.clip : undefined,
      description: words(shot.description, 1200), warning: words(shot.warning), agent: words(shot.agent),
    }
  })
}

function reviewOf(review) {
  if (review?.checked === "pending") return "In review"
  const open = review?.findings.filter((item) => item.status === "open") ?? []
  if (open.some((item) => item.severity === "major")) return "Needs fixes"
  if (review?.checked !== true) return "Unreviewed"
  return open.length ? "Reviewed with findings" : "Reviewed"
}
