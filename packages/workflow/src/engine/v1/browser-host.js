import { promptParts } from "./parts.js"
import { sessionUsage } from "../../usage.js"
import { event, messageID, runtimeEvents, serverAuthorization, servedStates, transcript } from "./server.js"

// The host API is machine-wide. Never forward a browser URL, directory, role or part.
export function browserHost({ url, password, workspace }) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url) || !password) throw new Error("Expected a local project host")
  const headers = { authorization: serverAuthorization(password), "content-type": "application/json" }
  const live = new Map()
  async function request(route, query, body, page) {
    const response = await fetch(url + route + "?" + new URLSearchParams({ directory: workspace, ...query }), {
      headers, redirect: "error", signal: page?.signal ?? AbortSignal.timeout(8000),
      ...body && { method: "POST", body: JSON.stringify(body) },
    })
    if (response.status === 404 && !body && route.startsWith("/session/ses_") && !route.endsWith("/message")) return
    if (!response.ok) throw new Error("Project host unavailable")
    if (page) page.before = response.headers.get("x-next-cursor")
    return response.status === 204 ? undefined : response.json()
  }
  const root = (session) => session?.directory === workspace && !session.parentID && !session.time?.archived && /^ses_[\w-]+$/.test(session.id)
  async function scoped(id) {
    if (!/^ses_[\w-]+$/.test(id)) return false
    const session = await request("/session/" + id)
    return session?.id === id && root(session)
  }
  return {
    scoped,
    // Called only with the session assigned by the selected coordinator's team view.
    // Keep tool names from the existing stream, never tool arguments or child text.
    activeTool(id) {
      return id && [...live.values()].findLast((call) => call.session === id)?.tool
    },
    // Subscribe once per paired bridge. Never expose the host stream to a browser.
    async *events(signal) {
      const response = await fetch(url + "/event?" + new URLSearchParams({ directory: workspace }), {
        headers: { ...headers, accept: "text/event-stream" }, signal, redirect: "error",
      })
      if (!response.ok || !response.headers.get("content-type")?.includes("text/event-stream")) {
        await response.body?.cancel()
        throw new Error("Host stream unavailable")
      }
      live.clear()
      yield { ready: true }
      for await (const raw of runtimeEvents(response.body, signal)) {
        if (raw.directory && raw.directory !== workspace) continue
        const item = event(raw)
        if (item?.kind === "partUpdated" && item.part?.type === "tool" && item.part.id && item.sessionID) {
          live.delete(item.part.id)
          if (["running", "pending"].includes(item.part.state?.status)) {
            live.set(item.part.id, { session: item.sessionID, tool: toolName(item.part.tool) })
            if (live.size > 128) live.delete(live.keys().next().value)
          }
        }
        if (["deleted", "idle", "error"].includes(item?.kind) || item?.status?.type === "idle")
          for (const [key, call] of live) if (call.session === item.sessionID) live.delete(key)
        const piece = transcript.streamedText(raw)
        if (piece && !item?.part?.ignored && !item?.part?.synthetic) yield { id: piece.sessionID, piece }
        else if (item?.kind === "messageUpdated") {
          const info = item.info
          if (info.role === "assistant" && !info.summary && !info.time?.completed)
            yield { id: item.sessionID, assistant: info.id }
          else yield { id: item.sessionID, refresh: true }
        } else if (item?.kind === "deleted" || item?.kind === "updated" && !root(item.info)) {
          yield { id: item.sessionID, removed: true }
        } else if (item?.kind === "partUpdated" && item.part?.type === "tool" || ["status", "idle", "error"].includes(item?.kind)) {
          yield { id: item.sessionID, refresh: true }
        } else if (/^(permission|question)\./.test(raw.type)) yield { id: raw.properties?.sessionID, refresh: true }
      }
    },
    async sessions() {
      const [sessions, states] = await Promise.all([request("/session", { roots: true, limit: 100 }), servedStates({ url, password, directory: workspace, signal: AbortSignal.timeout(8000) })])
      return sessions.filter(root).map((item) => ({ id: item.id, title: String(item.title).slice(0, 200), updated: item.time.updated,
        state: states[item.id] ?? "idle" }))
    },
    async chat(id, state, { activityOnly = false, voiceReceipt } = {}) {
      if (!await scoped(id)) return
      // Tool-only steps and hidden compaction replies can fill entire pages. Walk
      // runtime cursors only, reducing each page before requesting another.
      const page = { signal: AbortSignal.timeout(8000) }
      const history = []
      const cursors = new Set()
      for (let index = 0; index < (activityOnly ? 1 : 6); index++) {
        const rows = await request("/session/" + id + "/message", { limit: activityOnly ? 8 : 40, ...page.before && { before: page.before } }, undefined, page)
          .catch((error) => {
            if (!index) throw error
            return []
          })
        if (!rows.length) break
        history.unshift(...rows.filter(({ info }) => info?.sessionID === id && (info.role === "user" || info.role === "assistant" && info.summary !== true))
          .map(({ info, parts }) => {
            const text = parts.filter((part) => (!part.sessionID || part.sessionID === id) && part.type === "text" && !part.synthetic && !part.ignored)
              .map((part) => part.text).join("\n")
            const answerTo = info.agent === "nurel" && transcript.isFinished(info) ? info.parentID : undefined
            // Keep complete text only for the server's one-shot playback request.
            // A phone snapshot always uses the bounded display copy.
            return { answerTo, ...(voiceReceipt && answerTo === voiceReceipt && { voiceText: text }),
              info: { role: info.role, time: info.time, tokens: info.tokens, finish: info.finish, error: info.error?.name }, visible: Boolean(text), writing: parts.at(-1)?.type === "text",
              message: !activityOnly && text ? { id: info.id, role: info.role, text: text.slice(0, 24000), at: info.time.created, ...text.length > 24000 && { truncated: true } } : undefined,
              calls: parts.filter((part) => (!part.sessionID || part.sessionID === id) && part.type === "tool").map((part) => ({ tool: String(part.tool).slice(0, 64), status: part.state?.status })) }
          }))
        if (!page.before || cursors.has(page.before) || history.filter((row) => row.visible).length >= 12) break
        cursors.add(page.before)
      }
      const visible = history.map((row) => row.message).filter(Boolean)
      const result = activityOnly ? {} : { messages: visible.slice(-40), older: Boolean(page.before) || visible.length > 40 }
      const last = history.at(-1)
      if (!last) return result
      const start = history.findLastIndex((row) => row.info.role === "user" && row.visible)
      const turn = history.slice(Math.max(0, start))
      const calls = turn.flatMap((row) => row.calls)
      const tool = calls.findLast((part) => ["running", "pending"].includes(part.status))
      const busy = state !== "idle"
      // Confirm a completed public Main response, even if earlier turns paged out.
      if (!busy && last.answerTo && last.message && !last.calls.length
        && (start < 0 || history[start].message?.id === last.answerTo)) {
        last.message.answerTo = last.answerTo
        if (last.message.truncated) last.message.voiceComplete = true
        if (last.voiceText) result.voiceText = last.voiceText
      }
      const waiting = busy && tool && await Promise.all(["permission", "question"].map(async (route) => {
        const asks = await request("/" + route).catch(() => undefined)
        return Array.isArray(asks) && asks.some((ask) => ask.sessionID === id) && route
      })).then((checks) => checks.find(Boolean))
      const error = last.info.error
      const phase = waiting ? "Needs " + (waiting === "permission" ? "approval" : "an answer") + " in the terminal"
        : state === "retry" ? "Retrying"
        : error ? (error === "MessageAbortedError" ? "Stopped" : "Main failed · " + String(error).slice(0, 60))
        : busy && tool ? "Running " + toolName(tool.tool)
        : last.info.role === "user" ? "Waiting for Main"
        : busy ? last.writing ? "Writing" : "Thinking"
        : last.info.finish === "tool-calls" ? "Awaiting next step" : "Ready"
      // Use reported output and measured step durations, never reasoning text or tool arguments.
      const steps = turn.filter(({ info }) => info.role === "assistant" && info.tokens?.output > 0 && info.time.completed > info.time.created)
      const tokens = steps.reduce((sum, { info }) => sum + info.tokens.output, 0)
      const ms = steps.reduce((sum, { info }) => sum + info.time.completed - info.time.created, 0)
      const context = sessionUsage(history.map((row) => row.info), []).used
      return { ...result, activity: { phase, context, tool: busy && tool ? toolName(tool.tool) : undefined,
        partial: start < 0 && Boolean(page.before), recent: calls.slice(-8), calls: calls.length, tokens, rate: ms ? Math.round(tokens * 10000 / ms) / 10 : undefined,
        started: turn[0].info.time.created, ended: busy ? undefined : last.info.time.completed, failed: Boolean(error), waiting: Boolean(waiting) } }
    },
    async create() {
      const session = await request("/session", {}, {})
      if (!root(session)) throw new Error("Could not confirm the new session")
      return session.id
    },
    async send(id, text, spoken = false) {
      if (!await scoped(id)) return false
      const receipt = messageID()
      await request("/session/" + id + "/prompt_async", {}, { agent: "nurel", messageID: receipt, parts: promptParts(text, spoken) })
      return receipt
    },
  }
}

function toolName(name) {
  return String(name).slice(0, 64).replace(/^workflow_/, "").replaceAll("_", " ")
}
