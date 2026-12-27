import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { getPriority } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { alive, HOST, processMark, withLock } from "./lock.js"
import { nurelFolders } from "./folders.js"
import { loadRegistry } from "./registry.js"
import { machineSettings } from "./machine-config.js"
import { matchesTaskPattern } from "./team-worktree.js"
import { runBoundedCommand } from "./team-command.js"
import { bashTimeoutMs, writePart } from "./engine/index.js"

// A waiter refreshes its record every poll; one not seen for this long has gone.
const STALE_MS = 60000
// A slot outlives its command's own bound by this much: process-group cleanup, then release.
const HOLD_GRACE_MS = 60000
// A long run (a full suite) waits behind short ones (affected tests, smoke, checks) until it has
// waited this long; then it takes its turn in order of arrival.
export const LONG_WAIT_MS = 20 * 60000
// The runtime's Bash tool kills a command after its timeout plus 100 ms, then forcefully 3 s later.
const BASH_TIMEOUT_MS = bashTimeoutMs()
const BASH_KILL_MS = 3100
const pools = new Map()

// One pool of heavy-command slots per machine, shared by every NurelCode process and project on
// it: records under the user's NurelCode config folder, changed only under its cross-process lock.
// Its size and the commands that count as heavy come from the shared registry, read each time,
// so machine set applies to the next command. One object per registry and folder in a process,
// so every Instance hands the review driver the same run function.
export function machinePool({ registry, directory = path.join(nurelFolders().config, "machine", "heavy-slots"), pollMs = 1000 }) {
  const key = JSON.stringify([registry, directory, pollMs])
  if (!pools.has(key)) pools.set(key, openPool({ registry, directory, pollMs }))
  return pools.get(key)
}

function openPool({ registry, directory, pollMs }) {
  // A registry that cannot be read right now (mid hand edit) still paces with the defaults.
  const settings = () => loadRegistry(registry).then(machineSettings, () => machineSettings({}))
  const file = path.join(directory, "slots.json")
  // Dead owners, expired slots and gone waiters drop out on every change.
  const transact = async (change) => {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    return withLock(path.join(directory, "slots.lock"), async () => {
      const now = Date.now()
      const next = change((await readEntries(file)).filter((entry) => current(entry, now)), now)
      await writeEntries(file, next.entries)
      return next
    }, { timeoutMs: 15000 })
  }
  const release = (id) => transact((entries) => ({ entries: entries.filter((entry) => entry.id !== id) }))
  // Waits its turn (admission below) until a slot is free. Abort and the until bound end the wait
  // and remove the waiter; a returned slot is held until released or expired (holdMs). long marks
  // a full suite.
  const acquire = async ({ command, project, until: bound, holdMs: hold, signal, onWait, long = false }) => {
    // Bounds computed from a length in seconds (a film's 16.542 s, times 20,000) carry a fraction:
    // whole milliseconds are kept, the wait rounded down and the hold up. Missing ones are refused.
    if (!(Number.isFinite(bound) || bound === Infinity) || !(Number.isFinite(hold) && hold > 0)) throw new Error("A machine slot needs a wait bound and a hold time")
    const until = bound === Infinity ? bound : Math.floor(bound)
    const holdMs = Math.ceil(hold)
    const mine = { id: randomUUID(), pid: process.pid, host: HOST, ...processMark(), state: "waiting", command: summary(command), project: project ?? null, requestedAt: Date.now(), long: Boolean(long) }
    try {
      for (;;) {
        signal?.throwIfAborted()
        const size = (await settings()).heavySlots
        const turn = await transact((entries, now) => {
          const others = entries.filter((entry) => entry.id !== mine.id)
          const running = others.filter((entry) => entry.state === "running").length
          const waiting = [...others, { ...mine, seenAt: now }]
          const ahead = queueOrder(waiting.filter((entry) => entry.state === "waiting"), now).findIndex((entry) => entry.id === mine.id)
          const admitted = admission(waiting, size, now).has(mine.id)
          return { admitted, ahead, running, size,
            entries: [...others, admitted ? { ...mine, state: "running", startedAt: now, expiresAt: now + holdMs } : { ...mine, seenAt: now }] }
        })
        if (turn.admitted) return { id: mine.id, release: () => release(mine.id) }
        if (Date.now() >= until) throw Object.assign(new Error(`Not run: the machine's heavy-command slots stayed full for ${duration(until - mine.requestedAt)} (${turn.running} of ${size} in use, ${turn.ahead} waiting ahead); try again or ask main`), { code: "NUREL_HEAVY_SLOTS_FULL" })
        await onWait?.(turn)
        await setTimeout(Math.max(1, Math.min(pollMs, until - Date.now())), undefined, { signal })
      }
    } catch (error) {
      await release(mine.id).catch(() => undefined)
      // An aborted wait ends with its caller's reason, not the timer's generic AbortError.
      throw signal?.aborted ? signal.reason : error
    }
  }
  const inspect = async () => {
    const size = (await settings()).heavySlots
    return transact((entries) => ({ entries, size, directory,
      running: entries.filter((entry) => entry.state === "running").sort((left, right) => left.startedAt - right.startedAt),
      waiting: queueOrder(entries.filter((entry) => entry.state === "waiting"), Date.now()) }))
  }
  // The same picture read without the lock and never written, for a watch that looks often.
  const peek = async () => {
    const size = (await settings()).heavySlots
    const now = Date.now()
    const entries = (await readEntries(file)).filter((entry) => current(entry, now))
    return { size, running: entries.filter((entry) => entry.state === "running").sort((left, right) => left.startedAt - right.startedAt),
      waiting: queueOrder(entries.filter((entry) => entry.state === "waiting"), now) }
  }
  // A slot for a heavy command (or one the caller marks heavy), held until released or until its
  // deadline plus a grace period; a light command gets one that holds nothing. A command bounded by its
  // own run instead (runMs, a checkout's setup) waits for a slot however long the slots stay full, and
  // holds it for that run and the grace from when it is granted. Callers that journal a command as
  // running take it first, so a restart during the wait leaves nothing unconfirmed. onWait is called
  // after each turn that did not get a slot.
  const slot = async ({ command, project, deadline, runMs, signal, heavy = false, long = false, onWait }) => {
    if (!heavy && !heavyCommand(command, (await settings()).heavy)) return { release: async () => {} }
    return acquire({ command, project, until: runMs ? Infinity : deadline, holdMs: (runMs ?? deadline - Date.now()) + HOLD_GRACE_MS, signal, onWait, long })
  }
  // runBoundedCommand at the machine's lower priority, for setup and review commands, without the
  // registry's provider keys.
  const run = async (options, observers) => runBoundedCommand({ registry, ...options, command: niceCommand(options.command, (await settings()).nice) }, observers)
  // Both, for a command with no journal of its own (a council member's sandbox setup). A slot that
  // cannot be released here expires with its hold time.
  const runInSlot = async (options) => {
    const held = await slot({ command: options.command, project: options.directory, deadline: options.deadline, signal: options.signal })
    try { return await run(options) } finally { await held.release().catch(() => undefined) }
  }
  return { directory, settings, acquire, release, inspect, peek, slot, run, runInSlot }
}

const order = (left, right) => left.requestedAt - right.requestedAt || left.id.localeCompare(right.id)

// Which waiters may take a slot now. Short runs go first; a long run (a full suite) goes behind
// them until it has waited LONG_WAIT_MS, then in order of arrival. Long runs never take the last
// slot, so a short gate never waits behind full suites alone: three hour-long suites once held
// every slot while a gate of one test waited a quarter of an hour, and tasks approved hours
// earlier sat unmerged. With one slot a long run may take it, as nothing can be held back. An
// entry without long comes from an older NurelCode, which admits itself first come first served:
// it counts as long, so the lane holds while such processes run, though they may fill it.
export function admission(entries, size, now) {
  const running = entries.filter((entry) => entry.state === "running")
  const counts = { free: size - running.length, long: Math.max(1, size - 1) - running.filter(isLong).length }
  const admitted = new Set()
  for (const entry of queueOrder(entries.filter((item) => item.state === "waiting"), now)) {
    if (counts.free <= 0) break
    if (isLong(entry) && counts.long <= 0) continue
    admitted.add(entry.id)
    counts.free--
    if (isLong(entry)) counts.long--
  }
  return admitted
}

const isLong = (entry) => entry.long !== false

function queueOrder(waiting, now) {
  const waitsBehind = (entry) => isLong(entry) && now - entry.requestedAt < LONG_WAIT_MS ? 1 : 0
  return [...waiting].sort((left, right) => waitsBehind(left) - waitsBehind(right) || order(left, right))
}

// Only ESRCH proves a pid gone (alive); another host's process is never judged from here.
const current = (entry, now) => alive(entry.pid, entry.host, entry) && (entry.state === "running" ? entry.expiresAt > now : now - entry.seenAt < STALE_MS)

// The pool only paces work: a damaged record is dropped instead of stopping every heavy
// command on the machine.
async function readEntries(file) {
  const state = parse(await readFile(file, "utf8").catch((error) => { if (error.code === "ENOENT") return ""; throw error }))
  return (state?.version === 1 && Array.isArray(state.entries) ? state.entries : []).filter((entry) => typeof entry?.id === "string"
    && Number.isSafeInteger(entry.pid) && typeof entry.host === "string" && typeof entry.command === "string" && Number.isSafeInteger(entry.requestedAt)
    && (entry.state === "running" ? Number.isSafeInteger(entry.startedAt) && Number.isSafeInteger(entry.expiresAt) : entry.state === "waiting" && Number.isSafeInteger(entry.seenAt)))
}

function parse(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

async function writeEntries(file, entries) {
  const temporary = `${file}.${randomUUID()}.tmp`
  await writeFile(temporary, JSON.stringify({ version: 1, entries }), { mode: 0o600 })
  await rename(temporary, file).catch(async (error) => { await rm(temporary, { force: true }); throw error })
}

const summary = (command) => String(plainCommand(command)).replace(/\s+/g, " ").trim().slice(0, 200)
const duration = (ms) => ms >= 60000 ? `${Math.round(ms / 6000) / 10} min` : `${Math.round(ms / 1000)} s`

// Whether a Bash line runs a heavy command: any of its simple commands matches a pattern.
export function heavyCommand(command, patterns) {
  if (typeof command !== "string") return false
  const commands = simpleCommands(plainCommand(command))
  return patterns.some((pattern) => commands.some((item) => matchesTaskPattern(item, pattern)))
}

// The simple commands of a Bash line: split at unquoted ; & | newlines, parentheses and backticks
// (so && || $( ) too), each without leading assignments, env/time/timeout/nice/command/exec/nohup/
// sudo, the shell keywords and grouping before it ({, !, if, then, else, elif, do, while, until) and
// a path on its program: "cd pkg && CI=1 ./node_modules/.bin/vitest run" yields "cd pkg" and
// "vitest run". A command inside a quoted string (bash -c "npm test") is not seen.
export function simpleCommands(command) {
  return commandSegments(command).map(program).filter(Boolean)
}

// A Bash line's simple commands as written, wrappers and all: split as simpleCommands splits them.
export function commandSegments(command) {
  const parts = [""]
  let quote = ""
  for (let index = 0; index < command.length; index++) {
    const character = command[index]
    if (!quote && ";&|\n()`".includes(character)) { parts.push(""); continue }
    // An escaped character never ends a quote or a command.
    const escaped = character === "\\" && quote !== "'" ? command[++index] ?? "" : ""
    if (!escaped && (character === "'" || character === "\"") && (!quote || quote === character)) quote = quote ? "" : character
    parts[parts.length - 1] += character + escaped
  }
  return parts
}

const WRAPPER = /^(?:[A-Za-z_]\w*=(?:'[^']*'|"(?:[^"\\]|\\.)*"|[^\s'"])*\s*|(?:\{|!|if|then|else|elif|do|while|until)\s+|(?:env|time|command|exec|nohup|sudo)(?:\s+-\S*)*\s+|timeout(?:\s+-\S*)*\s+\d\S*\s+|nice(?:\s+-n\s*-?\d+|\s+-\d+)?\s+)/

function program(segment) {
  const named = segment.trim().replace(/^[^\s=]*\//, "")
  const bare = named.replace(WRAPPER, "")
  return bare === named ? bare.replace(/\s+/g, " ") : program(bare)
}

// A lower priority for a whole Bash line: the shell renices itself first, and everything it
// starts inherits that. The line itself is unchanged after the prefix, so it runs in the same
// shell with its cd, &&, pipes and assignments, and the runtime still checks each of its
// commands; without renice the prefix fails silently and the line runs as before.
export function niceStatement(nice) {
  // Linux renice takes an absolute target by default. The shell inherits this
  // process's priority, so pass the lowered value even on an already niced host.
  const priority = process.platform === "linux" && process.env.POSIXLY_CORRECT === undefined
    ? Math.min(19, Math.max(0, getPriority() + nice)) : nice
  return `renice -n ${priority} -p $$ >/dev/null 2>&1`
}
const NICE_PREFIX = /^renice -n \d+ -p \$\$ >\/dev\/null 2>&1; /

export function niceCommand(command, nice) {
  if (typeof command !== "string" || !nice) return plainCommand(command)
  return `${niceStatement(nice)}; ${plainCommand(command)}`
}

// A command as the agent wrote it: one it sends again with the prefix it saw is run once.
export function plainCommand(command) {
  return typeof command === "string" && NICE_PREFIX.test(command) ? plainCommand(command.replace(NICE_PREFIX, "")) : command
}

// A scheduling and review hint only. Every command in a batch must be a recognized
// inspection before a tool call can count as a look at unchanged work.
export function inspectionCommand(value) {
  const command = plainCommand(value)
  if (typeof command !== "string") return false
  // Recognize diagnostic stderr handling before splitting on shell operators.
  // Never strip arbitrary redirection, substitutions or output paths.
  const probe = command.replace(/[ \t]+2>(?:&1|\/dev\/null)(?=\s|[;|&]|$)/g, " ").replace(/\|\|\s*true\s*$/, "")
  if (/[<>$`]/.test(probe)) return false
  const commands = commandSegments(probe).map((item) => item.trim()).filter(Boolean)
  return commands.length > 0 && commands.every((item) => {
    if (/^nurelcode\s+help(?:\s+[\w-]+)*$/.test(item) || /^(?:node|python3)\s+--version$/.test(item)) return true
    if (/^sed\s+-n\s+(['"]?)\d+(?:,\d+)?p\1$/.test(item)) return true
    if (/\s--(?:output|pre)(?:=|\s|$)/.test(item)) return false
    return /^(?:pwd|ls|cat|head|tail|wc|grep|rg|which|git\s+(?:status|show|log|ls-files))(?:\s|$)/.test(item)
  })
}

// A restricted Bash policy denies every command it does not list, the prefix included: these
// native rules allow it for nice values 1-99.
export const NICE_RULES = ["renice -n ? -p $$ >/dev/null 2>&1", "renice -n ?? -p $$ >/dev/null 2>&1"]

// Whether the runtime's Bash tool runs a POSIX shell here: $SHELL, or its fallback for fish and nu.
function posixShell(env = process.env, platform = process.platform) {
  if (platform === "win32") return false
  const name = path.basename(env.SHELL ?? "")
  return !name || ["fish", "nu", "bash", "dash", "ksh", "sh", "zsh"].includes(name)
}

// Pacing for an agent's Bash calls. before() sets the args' command to run at lower priority and,
// when the command the agent wrote is heavy, first waits for a machine slot; after() frees the
// slot and puts back the command as written. The runtime shares one args object across before,
// execute and after, so it keys the call. The hook gets no abort signal or metadata callback: the
// call's settled part (aborted, failed) ends a wait or frees the slot, and the waiting note and
// the restored command are written to the call's own part.
export function heavyBash({ pool, client, directory }) {
  const held = new Map()
  const waits = new Map()
  const paced = new WeakMap()
  const key = (sessionID, messageID, callID) => JSON.stringify([sessionID, messageID ?? null, callID])
  // The current assistant message holds the running call.
  const toolPart = async (sessionID, callID) => {
    const response = await client.session.messages({ path: { id: sessionID }, query: { directory, limit: 1 } })
    return response.data?.[0]?.parts?.find((part) => part.type === "tool" && part.callID === callID)
  }
  // Changes the call's stored running state, unless it has settled meanwhile. Best effort: a
  // part that cannot be written never blocks the command.
  const amend = async (sessionID, callID, change) => {
    const part = await toolPart(sessionID, callID)
    const state = part?.state?.status === "running" && change(part.state)
    if (state) await writePart(client, { ...part, state }, directory)
  }
  // A slot that cannot be released here expires with its hold time.
  const free = async (id) => {
    const slot = held.get(id)
    held.delete(id)
    await slot?.release().catch(() => undefined)
  }
  return {
    async before(args, { sessionID, messageID, callID, written = args.command, until = Infinity, project, nice = true }) {
      const settings = await pool.settings()
      const run = nice && posixShell() ? niceCommand(args.command, settings.nice) : args.command
      const call = { sessionID, callID, id: undefined }
      if (heavyCommand(written, settings.heavy)) {
        const located = messageID ?? (await toolPart(sessionID, callID).catch(() => undefined))?.messageID
        const id = key(sessionID, located, callID)
        const controller = new AbortController()
        const note = { title: undefined, writing: Promise.resolve() }
        waits.set(id, controller)
        try {
          const slot = await pool.acquire({ command: written, project, signal: controller.signal, until: Math.min(until, Date.now() + settings.waitMs),
            holdMs: (Number.isSafeInteger(args.timeout) && args.timeout >= 0 ? args.timeout : BASH_TIMEOUT_MS) + BASH_KILL_MS + HOLD_GRACE_MS,
            onWait: (turn) => {
              const title = `waiting for a test slot (${turn.ahead} ahead)`
              if (title === note.title) return
              note.title = title
              note.writing = note.writing.then(() => amend(sessionID, callID, (state) => state.title !== title
                && { ...state, title, metadata: { ...state.metadata, output: title, description: state.input?.description } })).catch(() => undefined)
            } })
          // The command's own output replaces the note; none may land after it starts.
          await note.writing
          await free(id)
          held.set(id, slot)
          call.id = id
        } catch (error) {
          // The runtime fails an aborted call's part; a note written just after must not leave it running.
          if (controller.signal.aborted && note.title) await note.writing.then(() => amend(sessionID, callID, (state) => state.title === note.title
            && { status: "error", input: state.input, error: "Tool execution aborted", metadata: { ...state.metadata, interrupted: true }, time: { start: state.time.start, end: Date.now() } }))
            .catch(() => undefined)
          throw error
        } finally { waits.delete(id) }
      }
      args.command = run
      paced.set(args, call)
    },
    async after(args) {
      const call = paced.get(args)
      if (!call) return
      paced.delete(args)
      if (call.id !== undefined) await free(call.id)
      // The runtime completes a call with the input it stored when the command started.
      const command = plainCommand(args.command)
      args.command = command
      await amend(call.sessionID, call.callID, (state) => state.input?.command !== command && { ...state, input: { ...state.input, command } }).catch(() => undefined)
    },
    async settled(part) {
      if (part?.type !== "tool" || part.tool !== "bash" || !["completed", "error"].includes(part.state?.status)) return
      const id = key(part.sessionID, part.messageID, part.callID)
      waits.get(id)?.abort(new Error("The Bash call ended while it waited for a machine slot"))
      // An interrupted command may still be running; after() frees its slot once it stops.
      if (part.state.metadata?.interrupted !== true) await free(id)
    },
  }
}
