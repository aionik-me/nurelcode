import { randomUUID } from "node:crypto"
import { link, lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { withLock } from "./lock.js"
import { loadRegistry } from "./registry.js"
import { teamRoster, rosterDigest, diffRoster, rosterNotice } from "./team-config.js"
import { partID } from "./message-parts.js"

const MARKER = "[Team roster v"
const ID = /^[\w-]{1,200}$/

// Each version is an immutable file, so a version number always names one roster.
// With existing: true, a roster seen before (such as a launch roster) keeps its version.
export async function recordRoster(workspace, roster, options = {}) {
  const { root, folder } = await rosterFolder(workspace)
  const versions = await ensureInside(root, path.join(folder, "versions"))
  const digest = rosterDigest(roster)
  return withLock(path.join(folder, "versions.lock"), async () => {
    const index = await reconcileIndex(folder, versions)
    const reuse = (options.existing ? index.digests[digest] : undefined) ?? (index.lastDigest === digest ? index.last : undefined)
    if (reuse) return readJson(path.join(versions, `${reuse}.json`))
    const entry = { version: index.last + 1, digest, at: new Date().toISOString(), roster }
    await publishOnce(path.join(versions, `${entry.version}.json`), entry)
    await writeJson(path.join(folder, "index.json"), { last: entry.version, lastDigest: digest, digests: { ...index.digests, [digest]: entry.version } })
    return entry
  }, { timeoutMs: 10000 })
}

// A crash can publish a version file before the index names it. The version files are
// the authority: adopt any newer complete ones into the index before writing.
async function reconcileIndex(folder, versions) {
  const index = await readJson(path.join(folder, "index.json")) ?? { last: 0, lastDigest: null, digests: {} }
  const numbers = (await readdir(versions)).filter((name) => /^\d+\.json$/.test(name)).map((name) => Number(name.slice(0, -5)))
  const newest = Math.max(index.last, ...numbers)
  if (newest === index.last) return index
  const adopted = { ...index, digests: { ...index.digests } }
  for (let version = index.last + 1; version <= newest; version++) {
    const entry = await readJson(path.join(versions, `${version}.json`))
    if (entry?.version !== version || typeof entry.digest !== "string") throw new Error(`Roster version ${version} is missing or damaged`)
    adopted.digests[entry.digest] = version
    adopted.last = version
    adopted.lastDigest = entry.digest
  }
  await writeJson(path.join(folder, "index.json"), adopted)
  return adopted
}

// A coordinator's new user message carries a note when the team differs from the last
// roster this session has confirmed seeing (initially its launch roster). Every note is
// frozen per message, so an exact retry carries the same text. A note counts as seen
// only once the runtime has stored it in its message, so a crash before that cannot
// silently consume a change.
export async function rosterAdmission(input, options, hook, output) {
  const messageID = hook.messageID ?? output.message?.id
  // A chat agent talks in the coordinator's session, so it gets the same roster notes.
  if (![options.coordinator ?? "nurel", ...(options.chatAgents ?? [])].includes(hook.agent) || output.message?.role !== "user" || !ID.test(hook.sessionID ?? "") || !ID.test(messageID ?? "")) return
  if (output.parts.some((part) => part.synthetic && part.type === "text" && part.text.startsWith(MARKER))) return
  const { root, folder } = await rosterFolder(options.workspace)
  const session = await ensureInside(root, path.join(folder, "sessions", hook.sessionID))
  const messages = await ensureInside(root, path.join(session, "messages"))
  const text = await withLock(path.join(session, "cursor.lock"), async () => {
    const frozen = await readJson(path.join(messages, `${messageID}.json`))
    const cursor = await readJson(path.join(session, "cursor.json")) ?? { confirmed: null, pending: null }
    if (frozen) {
      // A crash may have frozen this note before the cursor recorded it as pending.
      if (frozen.text && cursor.pending !== messageID && cursor.confirmed?.digest !== frozen.digest)
        await writeJson(path.join(session, "cursor.json"), { ...cursor, pending: messageID })
      return frozen.text ?? undefined
    }
    const before = JSON.stringify(cursor)
    if (cursor.pending) {
      const pending = await readJson(path.join(messages, `${cursor.pending}.json`))
      const stored = await noteStored(input, options, hook.sessionID, cursor.pending, pending?.text)
      // Unknown (a failed lookup) keeps the note pending; the change may be announced again.
      if (stored === true) cursor.confirmed = pending
      if (stored !== undefined) cursor.pending = null
    }
    const roster = teamRoster(await loadRegistry(options.registry, options.workspace))
    const digest = rosterDigest(roster)
    const baseline = cursor.confirmed ?? { digest: rosterDigest(options.launch), roster: options.launch }
    if (baseline.digest === digest) {
      // "No note" is frozen too: an exact retry never gains a note after a later change.
      await publishOnce(path.join(messages, `${messageID}.json`), { digest, version: null, text: null })
      if (JSON.stringify(cursor) !== before) await writeJson(path.join(session, "cursor.json"), cursor)
      return undefined
    }
    if (!cursor.confirmed) await recordRoster(options.workspace, options.launch, { existing: true })
    const recorded = await recordRoster(options.workspace, roster)
    const note = rosterNotice(recorded.version, diffRoster(baseline.roster, roster))
    await publishOnce(path.join(messages, `${messageID}.json`), { digest, version: recorded.version, roster, text: note })
    await writeJson(path.join(session, "cursor.json"), { ...cursor, pending: messageID })
    return note
  }, { timeoutMs: 10000 })
  if (text) output.parts.push({ id: partID(), sessionID: hook.sessionID, messageID, type: "text", text, synthetic: true })
}

// True only when the stored message holds the exact note, false when the message or the
// note is missing, undefined when the lookup itself failed.
async function noteStored(input, options, sessionID, messageID, text) {
  const response = await Promise.resolve()
    .then(() => input.client.session.message({ path: { id: sessionID, messageID }, query: { directory: options.workspace } }))
    .catch(() => undefined)
  if (response?.data) return Boolean(text) && (response.data.parts ?? []).some((part) => part.type === "text" && part.text === text)
  return response?.error?.name === "NotFoundError" ? false : undefined
}

// The canonical workspace and a contained .nurel/team/roster directory: any part may be
// a symlink, but nothing is ever created or written outside the workspace.
async function rosterFolder(workspace) {
  const root = await realpath(workspace)
  const state = await ensureInside(root, path.join(root, ".nurel"))
  await writeFile(path.join(state, ".gitignore"), "*\n", { flag: "wx" }).catch(() => {})
  return { root, folder: await ensureInside(root, path.join(state, "team", "roster")) }
}

// Creates one component at a time, checking each resolved component before descending,
// so a symlink out of the workspace is refused before anything is created through it.
async function ensureInside(root, directory) {
  const relative = path.relative(root, directory)
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error(`Team state ${directory} is outside the workspace`)
  // A folder that exists already (every message's case) is checked where it resolves, in one look.
  const existing = await realpath(directory).catch((error) => { if (error.code === "ENOENT") return undefined; throw error })
  if (existing !== undefined) {
    const resolved = path.relative(root, existing)
    if (resolved === ".." || resolved.startsWith(`..${path.sep}`) || path.isAbsolute(resolved)) throw new Error(`Team state ${directory} resolves outside the workspace`)
    return directory
  }
  let current = root
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment)
    const exists = await lstat(current).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error })
    if (!exists) await mkdir(current).catch((error) => { if (error.code !== "EEXIST") throw error })
    const resolved = path.relative(root, await realpath(current))
    if (resolved === ".." || resolved.startsWith(`..${path.sep}`) || path.isAbsolute(resolved)) throw new Error(`Team state ${current} resolves outside the workspace`)
  }
  return directory
}

async function readJson(file) {
  return readFile(file, "utf8").catch((error) => { if (error.code === "ENOENT") return undefined; throw error }).then((text) => text === undefined ? undefined : JSON.parse(text))
}

async function writeJson(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 })
    .then(() => rename(temporary, file))
    .catch(async (error) => { await rm(temporary, { force: true }); throw error })
}

// Complete content linked into place, failing if the file already exists.
async function publishOnce(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 })
  await link(temporary, file).finally(() => rm(temporary, { force: true }))
}
