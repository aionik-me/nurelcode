import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { appendFile, lstat, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { transcript } from "./engine/index.js"
import { trackSizes } from "./memory-sizes.js"

// Why an inference server re-read a prompt it had already processed. Each chat request's
// rendered prefix is fingerprinted (hashes only, never text): the system message(s) by section,
// the tools in order, the template settings and every message. The next request of the same
// session is compared with it, and the first place they part is the cause. Combined with the
// server's own cache counts, a re-read whose body still matched is the server's or the chat
// template's doing. A library: generation-runtime.js records, `nurelcode cache` reports.

// A re-read smaller than this is template re-rendering of the last reply or page rounding.
export const MISS_TOKENS = 2048
const PRUNED = "[Old tool result content cleared]"
// A pinned slot idle this long has usually served someone else meanwhile.
const IDLE_MS = 10 * 60 * 1000
const LOG = "cache-log.jsonl"
const LOG_BYTES = 8 * 1024 * 1024
const MAX_SESSIONS = 512
const MAX_BYTES = 4 * 1024 * 1024
// The last session each pinned slot served, across this process's Instances.
const SLOTS = new Map()
// Models whose server reported a nonzero cached_tokens in this process. Some servers always report
// 0; their usage counts say nothing about reuse until they show otherwise.
const REPORTING = new Set()

export const digest = (value) => createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value ?? null)).digest("base64url").slice(0, 12)

// Each tool definition's JSON text and digest, kept per definition object. The runtime offers the
// same tools on every request, and a session's frozen tools are the same objects from one request to
// the next (src/prefix-stability.js), so a frozen tool is serialized and hashed once rather than
// several times a request. Nothing edits a tool definition in place (a changed tool is a new object
// in a new list), so what an object serializes to stays what it was.
const PRINTS = new WeakMap()

/** A tool definition's JSON text (what digest hashes) and its digest, computed once per object. */
export function toolPrint(tool) {
  if (tool === null || typeof tool !== "object") return printOf(tool)
  if (!PRINTS.has(tool)) PRINTS.set(tool, printOf(tool))
  return PRINTS.get(tool)
}

function printOf(tool) {
  const text = typeof tool === "string" ? tool : JSON.stringify(tool ?? null)
  const hashed = { value: undefined }
  return { text, get digest() { return hashed.value ??= createHash("sha256").update(text).digest("base64url").slice(0, 12) } }
}

// Where a system message's parts begin: the runtime joins the agent prompt, its environment
// block, the skills list and each instruction file, in that order, into one message.
const MARKERS = [
  [/^You are powered by the model named /, () => "environment"],
  [/^Skills provide specialized instructions/, () => "skills"],
  [/^Instructions from: (.+)$/, (match) => `instructions ${path.basename(match[1])}`],
]

export function systemSections(text) {
  return text.split("\n").reduce((sections, line) => {
    const marker = MARKERS.map(([pattern, label]) => [pattern.exec(line), label]).find(([match]) => match)
    if (marker) return [...sections, { label: marker[1](marker[0]), lines: [line] }]
    sections.at(-1).lines.push(line)
    return sections
  }, [{ label: "agent prompt", lines: [] }]).filter((section, index) => index > 0 || section.lines.length)
    .map((section) => ({ label: section.label, text: section.lines.join("\n") }))
}

/**
 * The compact fingerprint of one outgoing chat request body. identity.served: the model a nurel
 * gateway says answered it (X-Nurel-Model), which can change under one registry model (a role).
 * @param {object} body the JSON body as sent
 * @param {{ reference?: string, slot?: number, agent?: string, served?: string }} identity
 */
export function fingerprint(body, identity = {}) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const start = Math.max(0, messages.findIndex((message) => message.role !== "system"))
  const history = messages.slice(start)
  return {
    reference: identity.reference, slot: identity.slot, agent: identity.agent, ...(identity.served ? { served: identity.served } : {}),
    system: messages.slice(0, start).map((message) => {
      const print = typeof message.content === "string" ? systemPrint(message.content) : [digest(message.content), []]
      return [print[0], print[1].map((section) => [...section])]
    }),
    tools: (Array.isArray(body.tools) ? body.tools : []).map((tool) => [tool?.function?.name ?? "", toolPrint(tool).digest]),
    template: body.chat_template_kwargs === undefined && body.reasoning_effort === undefined ? "" : digest([body.chat_template_kwargs, body.reasoning_effort]),
    keeps: body.chat_template_kwargs?.preserve_thinking === true || body.chat_template_kwargs?.clear_thinking === false,
    messages: history.map(encode),
    lastUser: history.findLastIndex((message) => message.role === "user"),
  }
}

// A session's system messages are the text it froze, the same from request to request
// (src/prefix-stability.js): the digests of the last few texts, and of their sections, are kept.
const SYSTEMS = new Map()
trackSizes("prefix-trace", { slots: SLOTS, reporting: REPORTING, systems: SYSTEMS })

function systemPrint(text) {
  if (!SYSTEMS.has(text)) {
    SYSTEMS.set(text, [digest(text), systemSections(text).map((section) => [section.label, digest(section.text)])])
    if (SYSTEMS.size > 16) SYSTEMS.delete(SYSTEMS.keys().next().value)
  }
  return SYSTEMS.get(text)
}

/**
 * Where `next` stops extending `previous`, the session's last request that the server
 * finished. cause "none" means the earlier request is an exact prefix. A gateway role answered by
 * another model than before is a model switch too, which names both, not a server's eviction.
 */
export function divergence(previous, next) {
  if (!previous) return { cause: "new-session" }
  if (previous.reference !== next.reference || previous.slot !== next.slot) return { cause: "model-switch" }
  if (previous.served && next.served && previous.served !== next.served) return { cause: "model-switch", detail: `${previous.served} → ${next.served}` }
  if (![previous.agent, next.agent].includes("compaction") && previous.agent !== next.agent) return { cause: "agent-switch" }
  const system = changedSystem(previous.system, next.system)
  if (system) return { cause: "system", detail: system }
  if (previous.template !== next.template) return { cause: "template-settings" }
  const tools = changedTools(previous.tools, next.tools)
  if (tools) return tools
  const index = previous.messages.findIndex((entry, position) => entry !== next.messages[position])
  // A summary request ends with its instruction; a request that continues before it extends it.
  if (index < 0 || previous.agent === transcript.summaryAgent && index === previous.messages.length - 1) return { cause: "none" }
  if (index >= next.messages.length) return { cause: "history-shortened", index }
  return { cause: previous.agent === transcript.summaryAgent ? "compaction" : messageChange(decode(previous.messages[index]), decode(next.messages[index]), next.messages.length < previous.messages.length), index }
}

/**
 * What a finished request cost: tokens of the previous prompt the server read again, and why.
 * Undefined counts mean the server did not report its cache use.
 * @param {{ previous?: object, next: object, change: object, record: object, gapMs?: number, slotShared?: boolean, reference?: string }} input
 */
export function cacheOutcome({ previous, next, change, record, gapMs, slotShared, reference }) {
  const server = record.server ?? {}
  const counted = Number.isSafeInteger(server.prompt_n) && Number.isSafeInteger(server.cache_n)
  if (record.cachedTokens > 0) remember(REPORTING, reference)
  const total = counted ? server.prompt_n + server.cache_n : record.inputTokens
  const reused = counted ? server.cache_n : REPORTING.has(reference) ? record.cachedTokens : undefined
  const lost = previous?.total && Number.isSafeInteger(reused) && Number.isSafeInteger(total) ? Math.max(0, Math.min(previous.total, total) - reused) : undefined
  const rate = counted && server.prompt_n > 0 && Number.isFinite(server.prompt_ms) ? server.prompt_ms / server.prompt_n : undefined
  return {
    ...(Number.isSafeInteger(total) ? { total } : {}), ...(Number.isSafeInteger(reused) ? { reused } : {}),
    ...(lost !== undefined ? { lost } : {}), ...(lost !== undefined && rate !== undefined ? { lostMs: Math.round(lost * rate) } : {}),
    ...change.cause === "none" && lost >= MISS_TOKENS ? serverCause(previous, next, gapMs, slotShared) : change,
  }
}

// The body matched, yet the server read it again: the template, the slot or the server dropped it.
function serverCause(previous, next, gapMs, slotShared) {
  const reasoned = previous.messages.slice(previous.lastUser + 1).some((entry) => decode(entry).reasoning)
  if (reasoned && next.lastUser >= previous.messages.length) return { cause: "template-reasoning", ...(next.keeps ? { detail: "switch sent" } : {}) }
  if (slotShared) return { cause: "slot-shared" }
  if (gapMs >= IDLE_MS) return { cause: "idle", detail: `${Math.round(gapMs / 60000)} min` }
  return { cause: "server" }
}

// The process-wide record of who a pinned slot served last; true when another session used it
// since `session` did.
export function claimSlot(url, slot, session) {
  if (slot === undefined) return false
  const key = `${new URL(url).host}#${slot}`
  const last = SLOTS.get(key)
  SLOTS.delete(key)
  SLOTS.set(key, session)
  if (SLOTS.size > 256) SLOTS.delete(SLOTS.keys().next().value)
  return last !== undefined && last !== session
}

function remember(set, value) {
  set.add(value)
  if (set.size > 256) set.delete(set.values().next().value)
}

function changedSystem(previous, next) {
  if (previous.length !== next.length) return "system message count"
  const index = previous.findIndex((message, position) => message[0] !== next[position][0])
  if (index < 0) return
  const before = previous[index][1]
  const after = next[index][1]
  const changed = after.find(([label, hash], position) => before[position]?.[0] !== label || before[position][1] !== hash)
    ?? before.find(([label], position) => after[position]?.[0] !== label)
  return changed?.[0] ?? "agent prompt"
}

function changedTools(previous, next) {
  const names = (tools) => tools.map(([name]) => name)
  if (names(previous).join("\n") !== names(next).join("\n")) {
    const same = names(previous).toSorted().join("\n") === names(next).toSorted().join("\n")
    if (same && previous.every(([name, hash]) => next.find(([other]) => other === name)?.[1] === hash)) return { cause: "tools-reordered" }
    const added = next.find(([name]) => !previous.some(([other]) => other === name))
    const removed = previous.find(([name]) => !next.some(([other]) => other === name))
    return { cause: "tools-changed", detail: added ? `added ${added[0]}` : removed ? `removed ${removed[0]}` : "order and definitions" }
  }
  const changed = next.find(([, hash], index) => previous[index][1] !== hash)
  return changed ? { cause: "tools-changed", detail: changed[0] } : undefined
}

function messageChange(before, after, shorter) {
  if (before.role !== after.role || shorter) return "history-rewritten"
  if (after.pruned && !before.pruned) return "tool-result-pruned"
  if (before.content === after.content && before.calls === after.calls)
    return before.reasoning && !after.reasoning ? "reasoning-removed" : !before.reasoning && after.reasoning ? "reasoning-added" : "reasoning-changed"
  return before.content === after.content ? "tool-calls-changed" : "message-edited"
}

// role|flags|content|reasoning|calls, with "" for an absent part.
function encode(message) {
  const role = { user: "u", assistant: "a", tool: "t" }[message.role] ?? "o"
  const pruned = message.role === "tool" && message.content === PRUNED ? "p" : ""
  return [role, pruned, digest([message.content, message.tool_call_id, message.name]),
    typeof message.reasoning_content === "string" && message.reasoning_content ? digest(message.reasoning_content) : "",
    Array.isArray(message.tool_calls) && message.tool_calls.length ? digest(message.tool_calls) : ""].join("|")
}

function decode(entry) {
  const [role, flags, content, reasoning, calls] = entry.split("|")
  return { role, pruned: flags.includes("p"), content, reasoning, calls }
}

/**
 * Per-session prefix state under .nurel/prefix-state: the stability record (what the session's
 * prompt was frozen to) and the trace (the last finished request's fingerprint and size). Hashes
 * name the files; failed IO loses an optimization or a diagnostic, never a turn.
 */
export function prefixState(workspace) {
  if (!workspace) return
  const root = path.join(workspace, ".nurel")
  const folder = path.join(root, "prefix-state")
  const name = (sessionID) => createHash("sha256").update(sessionID).digest("hex")
  const valid = (sessionID) => typeof sessionID === "string" && /^[\w-]{1,200}$/.test(sessionID)
  const writes = new Map()
  trackSizes("prefix-state", { writes })
  let saves = 0
  // Appends in the order requests finished, one at a time.
  let logged = Promise.resolve()
  const read = async (file) => {
    try {
      if (!(await lstat(root)).isDirectory() || !(await lstat(folder)).isDirectory()) return
      const handle = await open(path.join(folder, file), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      try {
        const info = await handle.stat()
        if (!info.isFile() || info.size > MAX_BYTES || (process.platform !== "win32" && info.mode & 0o077)) return
        return JSON.parse(await handle.readFile("utf8"))
      } finally { await handle.close() }
    } catch { return undefined }
  }
  const write = (file, value) => {
    const text = JSON.stringify(value)
    if (Buffer.byteLength(text) > MAX_BYTES) return Promise.resolve()
    const next = (writes.get(file) ?? Promise.resolve()).then(async () => {
      await mkdir(folder, { recursive: true, mode: 0o700 })
      if (!(await lstat(root)).isDirectory() || !(await lstat(folder)).isDirectory()) return
      await writeFile(path.join(root, ".gitignore"), "*\n", { flag: "wx", mode: 0o600 }).catch((error) => { if (error.code !== "EEXIST") throw error })
      const temporary = path.join(folder, `${randomUUID()}.tmp`)
      await writeFile(temporary, text, { flag: "wx", mode: 0o600 }).then(() => rename(temporary, path.join(folder, file)))
        .finally(() => rm(temporary, { force: true }).catch(() => {}))
      if (++saves % 50 === 0) await prune(folder)
    }).catch(() => {})
    writes.set(file, next)
    void next.finally(() => { if (writes.get(file) === next) writes.delete(file) })
    return next
  }
  const load = async (sessionID, kind) => {
    if (!valid(sessionID)) return
    const record = await read(`${name(sessionID)}.${kind}.json`)
    return record?.version === 1 && record.session === name(sessionID) ? record.value : undefined
  }
  const save = (sessionID, kind, value) => valid(sessionID) ? write(`${name(sessionID)}.${kind}.json`, { version: 1, session: name(sessionID), value }) : Promise.resolve()
  return {
    loadStability: (sessionID) => load(sessionID, "stability"),
    saveStability: (sessionID, value) => save(sessionID, "stability", value),
    loadTrace: (sessionID) => load(sessionID, "trace"),
    saveTrace: (sessionID, value) => save(sessionID, "trace", value),
    // A fork sends its parent's history, so it starts from its parent's frozen prompt and last request.
    async inherit(parentID, childID) {
      if (!valid(childID)) return
      await Promise.all(["stability", "trace"].map(async (kind) => {
        const value = await load(parentID, kind)
        if (value) await save(childID, kind, value)
      }))
    },
    log(entry) {
      logged = logged.then(async () => {
        await mkdir(root, { recursive: true, mode: 0o700 })
        if (!(await lstat(root)).isDirectory()) return
        const file = path.join(root, LOG)
        if ((await stat(file).catch(() => undefined))?.size > LOG_BYTES) await rename(file, path.join(root, "cache-log.1.jsonl"))
        await appendFile(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 })
      }).catch(() => {})
      return logged
    },
  }
}

async function prune(folder) {
  const files = (await readdir(folder)).filter((file) => /^[a-f0-9]{64}\.(stability|trace)\.json$/.test(file))
  if (files.length <= MAX_SESSIONS * 2) return
  const dated = await Promise.all(files.map(async (file) => [file, (await stat(path.join(folder, file)).catch(() => undefined))?.mtimeMs ?? 0]))
  await Promise.all(dated.sort((a, b) => b[1] - a[1]).slice(MAX_SESSIONS * 2).map(([file]) => rm(path.join(folder, file), { force: true }).catch(() => {})))
}

// The request log of the last `days` days, oldest first.
export async function readCacheLog(workspace, { days = 2, now = Date.now() } = {}) {
  const since = now - days * 24 * 60 * 60 * 1000
  const lines = (await Promise.all(["cache-log.1.jsonl", LOG].map((file) => readFile(path.join(workspace, ".nurel", file), "utf8").catch(() => "")))).join("\n").split("\n")
  return lines.flatMap((line) => {
    if (!line.trim()) return []
    try {
      const entry = JSON.parse(line)
      return entry?.v === 1 && Number.isSafeInteger(entry.at) && entry.at >= since && entry.at <= now ? [entry] : []
    } catch { return [] }
  })
}

export const CAUSES = {
  "template-reasoning": "template dropped earlier reasoning at a new user turn",
  "system": "system prompt changed",
  "template-settings": "chat template settings changed (effort or reasoning switch)",
  "tools-reordered": "tool order changed",
  "tools-changed": "tool definitions changed",
  "tool-result-pruned": "old tool result pruned",
  "reasoning-removed": "earlier reasoning removed",
  "reasoning-added": "earlier reasoning added back",
  "reasoning-changed": "earlier reasoning changed",
  "tool-calls-changed": "earlier tool call changed",
  "message-edited": "earlier message rewritten",
  "history-rewritten": "history rewritten (undo or revert)",
  "history-shortened": "history shortened",
  "compaction": "history replaced by a summary (expected)",
  "model-switch": "model or slot changed",
  "agent-switch": "another agent took over the session",
  "slot-shared": "pinned slot served another session in between",
  "idle": "evicted while the session was idle",
  "server": "prompt unchanged, server did not reuse it (eviction or slot change)",
  "new-session": "new session (first read)",
}

/**
 * The report `nurelcode cache` prints: misses by cause, the tokens of earlier prompts the
 * servers read again and the time that took, per agent, and the latest misses.
 */
export function cacheReport(entries, { days = 2 } = {}) {
  const measured = entries.filter((entry) => Number.isSafeInteger(entry.lost))
  const misses = measured.filter((entry) => entry.lost >= MISS_TOKENS && entry.cause !== "new-session")
  const group = (list, key) => Object.entries(Object.groupBy(list, key)).map(([name, items]) => ({ name, requests: items.length,
    tokens: items.reduce((sum, item) => sum + (item.lost ?? 0), 0), ms: items.reduce((sum, item) => sum + (item.lostMs ?? 0), 0) }))
    .sort((left, right) => right.tokens - left.tokens || right.requests - left.requests)
  return {
    days, requests: entries.length, measured: measured.length,
    promptTokens: entries.reduce((sum, entry) => sum + (entry.total ?? 0), 0), reusedTokens: entries.reduce((sum, entry) => sum + (entry.reused ?? 0), 0),
    misses: misses.length, lostTokens: misses.reduce((sum, entry) => sum + entry.lost, 0), lostMs: misses.reduce((sum, entry) => sum + (entry.lostMs ?? 0), 0),
    // A template drop despite the switch is told apart: that template has no way to keep reasoning.
    byCause: group(misses, (entry) => entry.cause === "template-reasoning" && entry.detail ? `${entry.cause} (${entry.detail})` : entry.cause),
    // Prompt changes on servers that do not report cache use: certain breaks of unknown size.
    unmeasured: group(entries.filter((entry) => entry.lost === undefined && !["new-session", "compaction", "server", "idle", "slot-shared"].includes(entry.cause)), (entry) => entry.cause),
    newSessions: entries.filter((entry) => entry.cause === "new-session").length,
    byAgent: group(misses, (entry) => `${entry.agent} (${entry.reference})`),
    recent: misses.slice(-10).reverse(),
  }
}

export function formatCacheReport(report) {
  if (!report.requests) return `No model requests recorded in the last ${report.days} day${report.days === 1 ? "" : "s"}. NurelCode records them while it runs.\n`
  const number = (value) => value.toLocaleString("en-US")
  const time = (ms) => !ms ? "-" : ms < 60000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 6000) / 10} min`
  const label = (entry) => `${CAUSES[entry.cause] ?? entry.cause}${entry.detail ? ` (${entry.detail})` : ""}`
  const cause = (name) => name.replace(/^([a-z-]+)/, (key) => CAUSES[key] ?? key)
  const local = (at) => { const date = new Date(at); return `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")} ${date.toTimeString().slice(0, 5)}` }
  const rows = (list) => list.map((row) => `  ${cause(row.name).padEnd(68)} ${String(row.requests).padStart(6)} ${number(row.tokens).padStart(13)} ${time(row.ms).padStart(9)}`)
  return [
    `Prompt cache over the last ${report.days} day${report.days === 1 ? "" : "s"}: ${number(report.requests)} requests, ${number(report.measured)} with the server's cache counts`,
    `Prompt tokens ${number(report.promptTokens)}, served from cache ${number(report.reusedTokens)}${report.promptTokens ? ` (${Math.round(report.reusedTokens / report.promptTokens * 100)}%)` : ""}`,
    `Misses: ${number(report.misses)} requests re-read ${number(report.lostTokens)} tokens of an earlier prompt (${time(report.lostMs)} of prefill)`, "",
    ...(report.byCause.length ? [`  ${"cause".padEnd(68)} ${"misses".padStart(6)} ${"tokens re-read".padStart(13)} ${"time".padStart(9)}`, ...rows(report.byCause), ""] : []),
    ...(report.unmeasured.length ? ["Prompt changes on servers that report no cache counts (each re-reads from the change on):",
      ...report.unmeasured.map((row) => `  ${cause(row.name).padEnd(68)} ${String(row.requests).padStart(6)}`), ""] : []),
    ...(report.byAgent.length ? ["By agent:", ...report.byAgent.map((row) => `  ${row.name.padEnd(48)} ${String(row.requests).padStart(5)} miss${row.requests === 1 ? "  " : "es"} ${number(row.tokens).padStart(13)} tokens ${time(row.ms).padStart(9)}`), ""] : []),
    ...(report.recent.length ? ["Latest misses:", ...report.recent.map((entry) => `  ${local(entry.at)}  ${entry.agent}  ${entry.session}  ${number(entry.lost)} tokens${entry.lostMs ? ` ${time(entry.lostMs)}` : ""}${entry.resumed ? " (resumed)" : ""}: ${label(entry)}`), ""] : []),
    `New sessions (first reads, not misses): ${number(report.newSessions)}. Run nurelcode cache -h for how to read this.`, "",
  ].join("\n")
}
