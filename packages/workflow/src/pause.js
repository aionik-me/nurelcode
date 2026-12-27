import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { withLock } from "./lock.js"

// A literal "/pause ..." the user types: arm a pause before a todo step, list the armed
// pauses, or clear them. Only the first line names the step; anything else is chat.
export function parsePause(text) {
  const command = text?.match(/^\/pause(?:[ \t]+([^\r\n]*))?[ \t]*(?:\r?\n[\s\S]*)?$/)
  if (!command) return
  const step = command[1]?.trim() ?? ""
  if (!step) return { action: "list" }
  if (/^(off|clear)$/i.test(step)) return { action: "clear" }
  return { action: "arm", step }
}

// A literal "/team pause [reason]", "/team resume", "/team more", or "/team build <request>" the
// user types. pause, resume, and more manage the coding team and are never a /pause step's
// go-ahead; build opens a build request and follows ordinary owner input for /pause.
export function parseTeamCommand(text) {
  const build = text?.match(/^\/team[ \t]+build(?:[ \t\r\n]+([\s\S]*))?[ \t]*$/)
  if (build) return { action: "build", request: build[1]?.trim() ?? "" }
  const command = text?.match(/^\/team[ \t]+(pause|resume|more)(?:[ \t]+([^\r\n]*))?[ \t]*(?:\r?\n[\s\S]*)?$/)
  if (!command) return
  if (command[1] === "pause") return { action: "pause", reason: command[2]?.trim() || undefined }
  return { action: command[1] }
}

// In a headless launch (`run MESSAGE`), the runtime wraps a positional argument containing spaces
// in surrounding double quotes (escaping inner quotes). Undo that exact wrapping ONLY when the
// unwrapped candidate matches the launcher's one-way SHA-256 digest of a recognized positional
// `/team` command; never expose raw prompt text in config or unwrap stdin / quoted prose.
export function unwrapHeadlessCommand(text, expectedDigest) {
  if (typeof text !== "string" || typeof expectedDigest !== "string" || !expectedDigest) return text
  if (text.length < 2 || !text.startsWith('"') || !text.endsWith('"')) return text
  const inner = text.slice(1, -1)
  for (const candidate of [inner.replace(/\\"/g, '"'), inner.replace(/\\"/g, '"').replace(/\\\\/g, "\\"), inner]) {
    if (createHash("sha256").update(candidate).digest("hex") === expectedDigest) return candidate
  }
  return text
}

// Whether two step wordings are the same step, ignoring case and spacing.
export function sameStep(a, b) {
  return fold(a) === fold(b)
}

function fold(value) {
  return value.trim().replace(/\s+/g, " ").toLowerCase()
}

// The todo the user meant: its 1-based number, else exact wording, else a fragment found
// in exactly one step.
export function matchStep(todos, step) {
  if (!todos.length) throw new Error("there is no todo list yet; ask the coordinator to plan the steps first")
  if (/^\d+$/.test(step.trim()) && todos[Number(step) - 1]) return todos[Number(step) - 1]
  const exact = todos.filter((todo) => fold(todo.content) === fold(step))
  const found = exact.length ? exact : todos.filter((todo) => fold(todo.content).includes(fold(step)))
  if (found.length === 1) return found[0]
  if (found.length > 1) throw new Error(`"${step}" matches ${found.length} todo steps; use more of the step's wording or its number`)
  throw new Error(`No todo step matches "${step}"`)
}

// Armed pauses and the current hold, per coordinator session, in .nurel/pauses.json.
export async function pauseStore(workspace) {
  const root = await realpath(workspace)
  const state = path.join(root, ".nurel")
  await mkdir(state, { recursive: true })
  await writeFile(path.join(state, ".gitignore"), "*\n", { flag: "wx" }).catch(() => {})
  const file = path.join(state, "pauses.json")
  const load = async () => {
    const text = await readFile(file, "utf8").catch((error) => { if (error.code === "ENOENT") return undefined; throw error })
    if (text === undefined) return { version: 1, sessions: {} }
    const record = JSON.parse(text)
    const valid = (session) => Array.isArray(session?.armed) && session.armed.every((item) => typeof item === "string")
      && (session.held === null || (typeof session.held?.content === "string" && Number.isSafeInteger(session.held.at)))
    if (record?.version !== 1 || !record.sessions || typeof record.sessions !== "object" || Array.isArray(record.sessions) || !Object.values(record.sessions).every(valid))
      throw new Error("Invalid pause state")
    return record
  }
  // Damaged state stops the coordinator's work rather than silently forgetting a pause;
  // the user resets it from the chat, and the damaged file is kept aside.
  const read = () => load().catch(() => { throw new Error(`Pause state ${file} is unreadable; type /pause off to reset it (the damaged file is kept aside)`) })
  const session = (record, id) => record.sessions[id] ?? { armed: [], held: null }
  const update = (id, change) => withLock(`${file}.lock`, async () => {
    const record = await read()
    const value = change(record.sessions[id] = structuredClone(session(record, id)))
    const temporary = `${file}.${randomUUID()}.tmp`
    await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
      .then(() => rename(temporary, file)).catch(async (error) => { await rm(temporary, { force: true }); throw error })
    return value
  }, { timeoutMs: 15000 })
  return {
    state: async (id) => session(await read(), id),
    armed: async (id) => session(await read(), id).armed,
    held: async (id) => session(await read(), id).held,
    arm: (id, content) => update(id, (current) => { if (!current.armed.includes(content)) current.armed.push(content) }),
    clear: (id) => update(id, (current) => { current.armed = []; current.held = null }),
    reset: () => withLock(`${file}.lock`, async () => {
      await rename(file, `${file}.damaged-${Date.now()}`).catch((error) => { if (error.code !== "ENOENT") throw error })
    }, { timeoutMs: 15000 }),
    hold: (id, content) => update(id, (current) => { current.held = { content, at: Date.now() } }),
    // The user's next message is the go-ahead: the held step, or the armed step the
    // coordinator stopped before on its own, may now start.
    release: (id, standing) => update(id, (current) => {
      const content = current.held?.content ?? standing
      current.held = null
      current.armed = current.armed.filter((item) => content === undefined || !sameStep(item, content))
      return content
    }),
  }
}
