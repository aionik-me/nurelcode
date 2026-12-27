import { createServer } from "node:http"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { once } from "node:events"
import { readFile } from "node:fs/promises"
import { cssVars, WEB_GROUNDS, webLook } from "../web-look.js"
import { voiceClient } from "./client.js"

// Only the foreground terminal can open this page. The Mac companion forwards
// the loopback service as usual. A forwarded HTTP port can differ from ours.
// The private capability travels in the fragment and never in a request path.
export async function startVoice({ look, connect, active, insert, latest, onClose, lifetime = 15 * 60000 }) {
  const key = randomBytes(32).toString("base64url")
  const bearer = Buffer.from("Bearer " + key)
  const [html, css, theme] = await Promise.all([readFile(new URL("index.html", import.meta.url)), readFile(new URL("style.css", import.meta.url), "utf8"), webLook(look)])
  const files = new Map([
    ["/", ["text/html", html]],
    ["/style.css", ["text/css", ":root{" + cssVars(theme.current) + "}" + WEB_GROUNDS + css]],
    ["/client.js", ["text/javascript", "(" + voiceClient + ")(window)"]],
  ])
  const requests = new Set()
  const inserted = new Set()
  const server = createServer({ requestTimeout: 30000 }, (req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent && !res.destroyed) res.writeHead(400).end()
      else res.destroy()
    })
  })
  server.maxConnections = 12
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const port = server.address().port
  const timer = setTimeout(close, lifetime)
  timer.unref?.()
  function close() {
    if (!server.listening) return
    clearTimeout(timer)
    requests.forEach((request) => request.abort())
    server.close()
    server.closeAllConnections()
    onClose?.(port)
  }

  async function handle(req, res) {
    const host = req.headers.host
    if (!/^(?:127\.0\.0\.1|localhost):\d{1,5}$/.test(host) || req.headers.origin && req.headers.origin !== "http://" + host)
      return res.writeHead(403).end()
    res.setHeader("Cache-Control", "no-store")
    res.setHeader("Referrer-Policy", "no-referrer")
    res.setHeader("X-Content-Type-Options", "nosniff")
    res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; media-src blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
    res.setHeader("Permissions-Policy", "camera=(), geolocation=(), microphone=(self)")
    const asset = files.get(req.url)
    if (asset && req.method === "GET") return res.writeHead(200, { "Content-Type": asset[0] + "; charset=utf-8" }).end(asset[1])
    const auth = Buffer.from(req.headers.authorization ?? "")
    if (req.method !== "POST" || auth.length !== bearer.length || !timingSafeEqual(auth, bearer)) return res.writeHead(403).end()
    if (!active()) return res.writeHead(410).end()
    // A single authenticated stream ends with the terminal session. There
    // is no polling, and an open tab doesn't occupy a speech request slot.
    if (req.url === "/session") {
      res.writeHead(200, { "Content-Type": "text/plain" })
      res.write("active\n")
      return
    }
    if (req.url === "/end") {
      res.once("finish", close)
      return res.writeHead(204).end()
    }
    if (requests.size >= 3) return res.writeHead(429).end()
    const controller = new AbortController()
    requests.add(controller)
    const signal = controller.signal
    res.once("close", () => { if (!res.writableFinished) controller.abort() })
    const send = (data, status = 200) => {
      if (signal.aborted) return
      if (!active()) return res.writeHead(410).end()
      if (Buffer.isBuffer(data)) return res.writeHead(status, { "Content-Type": "audio/wav" }).end(data)
      return res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data))
    }
    try {
      if (req.url === "/capabilities") return send(await connect.capabilities(signal))
      if (req.url === "/reply") {
        const text = latest()
        return send({ text: text.slice(0, 16384), truncated: text.length > 16384 })
      }
      if (!["/insert", "/speak", "/transcribe"].includes(req.url)) return res.writeHead(404).end()
      const audio = req.url === "/transcribe"
      const limit = audio ? 8 * 1024 * 1024 : 100000
      if (Number(req.headers["content-length"]) > limit) return res.writeHead(413).end()
      const type = req.headers["content-type"] ?? ""
      if (!(audio ? type.startsWith("audio/") : type === "application/json")) return res.writeHead(415).end()
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > limit) return res.writeHead(413).end()
        chunks.push(chunk)
      }
      if (signal.aborted || !active()) return res.writeHead(410).end()
      const bytes = Buffer.concat(chunks)
      if (audio) return send({ text: await connect.transcribe({ bytes, mime: type }, signal) })
      const input = JSON.parse(bytes.toString("utf8"))
      if (typeof input?.text !== "string" || !input.text.trim() || input.text.length > 16384 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(input.text))
        return res.writeHead(400).end()
      if (req.url === "/speak") return send(await connect.speak({ text: input.text, voice: input.voice }, signal))
      if (typeof input.id !== "string" || !/^[\da-f-]{36}$/.test(input.id)) return res.writeHead(400).end()
      if (!inserted.has(input.id)) {
        if (!insert(input.text.trim())) return send({ error: "Return to the same chat prompt and close any dialogs, then try again." }, 409)
        inserted.add(input.id)
      }
      return send({ inserted: true })
    } catch (error) {
      // Voice adapter messages are bounded and exclude provider bodies. A
      // syntax error or a terminal failure must never echo the user's text.
      const message = error.message?.startsWith("Connect ") ? error.message : "Voice request failed. Check availability and try again."
      if (!signal.aborted) send({ error: message }, 422)
    } finally {
      requests.delete(controller)
    }
  }

  return { port, url: "http://127.0.0.1:" + port + "/#" + key, close }
}
