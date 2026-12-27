import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { constants, copyFile, link, open, readFile, realpath, rename, rm, stat, statfs } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

// The runtime's session store read directly, read-only, for NurelCode's host commands (src/host.js):
// which sessions this machine has and where, without starting the runtime or reading any message.
// Its tables and columns are the runtime's, so they stay in this generation. Only node builtins are
// imported: a Node.js that still needs --experimental-sqlite runs this module alone as a child.

// Busy sessions are among those written lately; older ones are never asked about.
const RECENT_MS = 24 * 3600000

/**
 * The newest root sessions in the database `file` (runtimeDatabase's active one), not archived, in
 * `directory` when it is given: { sessions: [{ id, title, directory, updated }], children: [{ id,
 * root, directory }] }, children being the sessions under them written in the last day, wherever
 * they run (a coder's worktree). A missing database has none.
 */
export async function storedSessions(file, { limit = 30, directory, now = Date.now() } = {}) {
  const where = `parent_id IS NULL AND time_archived IS NULL${directory === undefined ? "" : " AND directory = ?"}`
  const scope = directory === undefined ? [limit] : [directory, limit]
  const [sessions, children] = await read(file, [
    [`SELECT id, title, directory, time_updated AS updated FROM session WHERE ${where} ORDER BY time_updated DESC LIMIT ?`, scope],
    [`WITH RECURSIVE roots(id) AS (SELECT id FROM session WHERE ${where} ORDER BY time_updated DESC LIMIT ?),
      tree(id, root, directory, updated) AS (
        SELECT s.id, s.parent_id, s.directory, s.time_updated FROM session s JOIN roots r ON s.parent_id = r.id
        UNION ALL SELECT s.id, t.root, s.directory, s.time_updated FROM session s JOIN tree t ON s.parent_id = t.id)
      SELECT id, root, directory FROM tree WHERE updated > ?`, [...scope, now - RECENT_MS]],
  ])
  return { sessions: sessions.map((row) => ({ ...row, title: titled(row.title) })), children: children.map((row) => ({ ...row })) }
}

/** One session by its id: { id, title, directory, parentID, archived }, or undefined when there is none. */
export async function storedSession(file, id) {
  const [rows] = await read(file, [["SELECT id, title, directory, parent_id AS parentID, time_archived AS archived FROM session WHERE id = ?", [id]]])
  return rows[0] && { ...rows[0], title: titled(rows[0].title), archived: rows[0].archived !== null && rows[0].archived !== undefined }
}

// The tables and columns NurelCode reads here: runtime verify checks a runtime's database still has
// them (missingColumns), since a runtime that renamed one would leave host list and the session
// commands reading nothing, or failing.
export const STORE_COLUMNS = Object.freeze({
  session: ["id", "parent_id", "title", "directory", "time_updated", "time_archived"],
  message: ["session_id", "data"],
  part: ["session_id", "data"],
  // Each session's event history, which sizes and a prune's plan measure.
  event: ["aggregate_id", "data"],
  // The schema changes applied, which the database guard compares with a runtime's (storedMigrations).
  migration: ["id"],
})

/** Which of STORE_COLUMNS the database `file` lacks, each as table.column: [] when it has every one. */
export async function missingColumns(file) {
  const tables = Object.keys(STORE_COLUMNS)
  const found = await read(file, tables.map((table) => ["SELECT name FROM pragma_table_info(?)", [table]]))
  return tables.flatMap((table, index) => STORE_COLUMNS[table].filter((column) => !found[index].some((row) => row.name === column)).map((column) => `${table}.${column}`))
}

/**
 * The schema migrations the database `file` has had applied, by name ("20260622202450_simplify_session_input"):
 * the runtime records each in its migration table as it applies it, when it opens the database. [] for
 * a database without that table.
 */
export async function storedMigrations(file) {
  const [table] = await read(file, [["SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'migration'", []]])
  if (!table.length) return []
  const [rows] = await read(file, [["SELECT id FROM migration ORDER BY id", []]])
  return rows.map((row) => row.id)
}

/**
 * The schema migrations the runtime `executable` would apply, by name, read from its binary without
 * starting it: the runtime embeds each as `{id:"NAME",up(...` (measured on 1.19.4 and 1.19.6, 38 each).
 * Its npm launcher (a Node.js script) is followed to the binary its platform's package installed.
 * Undefined when they cannot be read (no binary, none found): a caller cannot tell then.
 */
export async function runtimeMigrations(executable) {
  const real = await realpath(executable).catch(() => undefined)
  if (!real) return undefined
  const binary = (await stat(real)).size > 1048576 ? real
    : path.join(path.dirname(path.dirname(path.dirname(real))), `opencode-${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`, "bin", process.platform === "win32" ? "opencode.exe" : "opencode")
  const content = await readFile(binary).catch(() => undefined)
  if (!content) return undefined
  const marker = Buffer.from('{id:"20')
  const found = new Set()
  for (let at = content.indexOf(marker); at >= 0; at = content.indexOf(marker, at + 1)) {
    const name = /^\{id:"(\d{14}_[A-Za-z0-9_-]+)",up\(/.exec(content.subarray(at, at + 160).toString("latin1"))?.[1]
    if (name) found.add(name)
  }
  return found.size ? [...found].sort() : undefined
}

/**
 * Copies the database `file` to `target` as it is, for going back to (guardDatabase in src/runtime.js):
 * under SQLite's exclusive lock, which it gets only while no other connection has the file open, its
 * write-ahead log folded in first, so the copy is the whole database in one file. A clone where the disk
 * makes one (APFS, Btrfs) takes no room and no time; otherwise it first checks the disk has room for it
 * and `reserve` bytes more, says so when not, and copies, saying how far along it is every few seconds.
 * Written under a temporary name, synced and then renamed: a copy that stopped part way is never taken
 * for a snapshot, and the next one removes it. Rejects saying why when it cannot take one. `clone`
 * false copies even where the disk could clone.
 */
export async function snapshotStore(file, target, { log = () => {}, reserve = 256 * 1048576, clone = true } = {}) {
  const sqlite = quietly(() => process.getBuiltinModule("node:sqlite"))
  if (!sqlite) throw new Error(`a snapshot of the session database needs Node.js 22.13 or later (this is ${process.version})`)
  const partial = `${target}.partial`
  await rm(partial, { force: true })
  const database = new sqlite.DatabaseSync(file)
  try {
    database.exec("PRAGMA busy_timeout = 2000; PRAGMA locking_mode = EXCLUSIVE")
    const locked = attempt(() => database.exec("PRAGMA wal_checkpoint(TRUNCATE); BEGIN IMMEDIATE; COMMIT"))
    if (locked) throw new Error(`another process has it open (${locked})`)
    await copyWhole(file, partial, { log, reserve, clone })
    await Promise.all(["-wal", "-shm"].map((suffix) => rm(`${target}${suffix}`, { force: true })))
    await rename(partial, target)
  } finally {
    database.close()
    await rm(partial, { force: true })
  }
}

// Copies `from` to `to`: a clone when the disk makes one (and `clone` allows), else a copy once it has
// room, synced to disk.
async function copyWhole(from, to, { log, reserve, clone }) {
  const size = (await stat(from)).size
  if (clone && await copyFile(from, to, constants.COPYFILE_FICLONE_FORCE).then(() => true, () => false)) return
  const free = await statfs(path.dirname(to)).then((info) => info.bavail * info.bsize)
  if (free < size + reserve) throw new Error(`it needs ${gigabytes(size + reserve)} free beside the database and ${gigabytes(free)} is`)
  log(`Copying ${gigabytes(size)}…`)
  const [source, copy] = await Promise.all([open(from, "r"), open(to, "w", 0o600)])
  try {
    const buffer = Buffer.allocUnsafe(16 * 1048576)
    const said = { at: Date.now() }
    for (let done = 0; done < size;) {
      const { bytesRead } = await source.read(buffer, 0, buffer.length, done)
      if (!bytesRead) break
      await copy.write(buffer, 0, bytesRead)
      done += bytesRead
      if (Date.now() - said.at < 5000) continue
      said.at = Date.now()
      log(`  ${gigabytes(done)} of ${gigabytes(size)} (${Math.floor(done / size * 100)}%)…`)
    }
    await copy.sync()
  } finally {
    await Promise.all([source.close(), copy.close()])
  }
}

const gigabytes = (bytes) => bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.ceil(bytes / 1e6)} MB`

/**
 * Every session in the database `file`, archived and child sessions too: [{ id, parentID, directory,
 * title, updated, archived }]. With `sizes`, each also has `bytes`: what its messages, their parts and
 * its event history (which holds every streamed update of a reply, most of a large database) take,
 * read from every row, so it takes minutes on a database of many gigabytes: it is read SIZE_PAGE sessions
 * at a time, through each table's session index, and `progress(measured, total)` hears after each page.
 */
export async function storedTree(file, { sizes = false, progress = () => {} } = {}) {
  const [rows, events] = await read(file, [
    ["SELECT id, parent_id AS parentID, directory, title, time_updated AS updated, time_archived AS archived FROM session", []],
    // Older runtimes have no event history.
    ["SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'event'", []],
  ])
  const pages = sizes ? Array.from({ length: Math.ceil(rows.length / SIZE_PAGE) }, (_, index) => rows.slice(index * SIZE_PAGE, (index + 1) * SIZE_PAGE).map((row) => row.id)) : []
  const measured = await pages.reduce(async (done, ids, index) => {
    const before = await done
    const marks = ids.map(() => "?").join(", ")
    const found = await read(file, [["message", "session_id"], ["part", "session_id"], ...events.length ? [["event", "aggregate_id"]] : []]
      .map(([table, column]) => [`SELECT ${column} AS id, SUM(LENGTH(CAST(data AS BLOB))) AS bytes FROM ${table} WHERE ${column} IN (${marks}) GROUP BY ${column}`, ids]))
    progress(Math.min(rows.length, (index + 1) * SIZE_PAGE), rows.length)
    return [...before, ...found.flat()]
  }, Promise.resolve([]))
  const bytes = new Map()
  for (const row of measured) bytes.set(row.id, (bytes.get(row.id) ?? 0) + Number(row.bytes ?? 0))
  return rows.map((row) => ({ ...row, parentID: row.parentID ?? undefined, title: titled(row.title), archived: row.archived !== null && row.archived !== undefined,
    ...sizes ? { bytes: bytes.get(row.id) ?? 0 } : {} }))
}

// How many sessions storedTree measures in one read: a few seconds of a large database each.
const SIZE_PAGE = 50

/** The database `file`'s pages: { pageSize, pages, free } (free: pages it holds empty, which compaction gives back). */
export async function storedPages(file) {
  const [[size], [count], [free]] = await read(file, [["PRAGMA page_size", []], ["PRAGMA page_count", []], ["PRAGMA freelist_count", []]])
  return { pageSize: Number(size?.page_size ?? 0), pages: Number(count?.page_count ?? 0), free: Number(free?.freelist_count ?? 0) }
}

/**
 * Rewrites the database `file` to hold only what it uses, giving the space of deleted sessions back to
 * the disk. It loses no write, whatever another process does: it holds SQLite's own exclusive lock on
 * the file throughout (any SQLite connection waits for it, or fails, instead of writing), and gets none
 * while another connection has the file open. Under that lock the write-ahead log is folded in, a
 * compacted copy is written beside it, checked and locked the same way, and the copy takes the file's
 * place in one rename, only when the file did not change meanwhile and `openedBy(file)`
 * (src/processes.js) names no other process. A process that opened the old file in the instant before
 * the rename, which would go on writing to a file no name reaches once the locks go, is looked for
 * after it: the old file then takes its name back, and one that opened the copy meanwhile is named.
 * Resolves { after: bytes } once compacted, or { kept: why } with the file as it was and no copy left.
 */
export async function compactStore(file, { openedBy }) {
  const sqlite = quietly(() => process.getBuiltinModule("node:sqlite"))
  if (!sqlite) throw new Error(`compacting the session database needs Node.js 22.13 or later (this is ${process.version})`)
  const copy = `${file}.compact`
  // Second names for the old file and the copy while one takes the other's place: who has each open.
  const old = `${file}.before-compact`
  const compacted = `${file}.compacted`
  const clear = () => Promise.all([...["", "-wal", "-shm", "-journal"].map((suffix) => rm(`${copy}${suffix}`, { force: true })), rm(old, { force: true }), rm(compacted, { force: true })])
  await clear()
  const others = async (name) => (await openedBy(name).catch(() => undefined))?.filter((pid) => pid !== process.pid)
  const opened = (pids, what) => pids ? `process ${pids.join(", ")} ${what}` : `NurelCode cannot tell whether another process ${what} (lsof failed)`
  const database = new sqlite.DatabaseSync(file)
  // Its connections take their logs' names from the names they opened: the old file's while it is in
  // write-ahead mode is the new file's once they swap, so it leaves that mode first; the copy's stays
  // the copy's, which nothing else uses.
  const state = { copy: undefined, swapped: false }
  const outcome = await (async () => {
    try {
      // Exclusive locking mode: the first read takes the file's lock for good, which fails while any other
      // connection has the file open (each holds a shared lock on it in write-ahead mode).
      database.exec("PRAGMA busy_timeout = 2000; PRAGMA locking_mode = EXCLUSIVE")
      const locked = attempt(() => database.exec("PRAGMA wal_checkpoint(TRUNCATE); BEGIN IMMEDIATE; COMMIT"))
      if (locked) return { kept: `another process has it open (${locked})` }
      const marks = async () => String([database.prepare("PRAGMA data_version").get().data_version, (await stat(file)).size, (await stat(file)).mtimeMs])
      const before = await marks()
      database.prepare("VACUUM INTO ?").run(copy)
      state.copy = new sqlite.DatabaseSync(copy)
      const problem = checkCopy(state.copy, database.prepare("SELECT COUNT(*) AS n FROM session").get().n)
      if (problem) return { kept: `the compacted copy failed its check: ${problem}` }
      if (await marks() !== before) return { kept: "it changed while it was copied" }
      database.exec("PRAGMA journal_mode = DELETE")
      const holders = await others(file)
      if (holders?.length !== 0) return { kept: opened(holders, "has it open") }
      await Promise.all([link(file, old), link(copy, compacted)])
      await Promise.all(["-wal", "-shm"].map((suffix) => rm(`${file}${suffix}`, { force: true })))
      await rename(copy, file)
      state.swapped = true
      const late = await others(old)
      if (late?.length === 0) return { after: (await stat(file)).size }
      await rename(old, file)
      state.swapped = false
      const lost = await others(compacted)
      return { kept: `${opened(late, "opened it as it was replaced")}${lost?.length !== 0 ? `; ${opened(lost, "opened the compacted copy meanwhile, which is no longer the database: quit it before it writes")}` : ""}` }
    } finally {
      state.copy?.close()
      // A file kept goes back to the write-ahead mode the runtime keeps it in.
      if (!state.swapped) attempt(() => database.exec("PRAGMA journal_mode = WAL"))
      database.close()
    }
  })()
  await clear()
  return outcome
}

// Why the compacted copy open in `compacted` cannot take the database's place, or undefined: its
// integrity check, and the number of `sessions` the original holds. The copy stays locked for good.
function checkCopy(compacted, sessions) {
  compacted.exec("PRAGMA locking_mode = EXCLUSIVE")
  // The runtime keeps its database in write-ahead mode, which a copy does not carry.
  compacted.exec("PRAGMA journal_mode = WAL")
  const check = compacted.prepare("PRAGMA quick_check").all().map((row) => Object.values(row)[0])
  if (String(check) !== "ok") return `its check found ${check.slice(0, 3).join("; ")}`
  const counted = compacted.prepare("SELECT COUNT(*) AS n FROM session").get().n
  return counted === sessions ? undefined : `it holds ${counted} sessions, not ${sessions}`
}

// The message of what `step` threw, or undefined when it did not.
function attempt(step) {
  try {
    step()
    return undefined
  } catch (error) {
    return error.message
  }
}

// A session's title, or "" for the placeholder the runtime gives a session before naming it.
const titled = (title) => /^(?:New|Child) session - \d{4}-\d\d-\d\dT/.test(title) ? "" : title

// Each query's rows, in order, from one read-only connection.
async function read(file, queries) {
  if (!existsSync(file)) return queries.map(() => [])
  const sqlite = quietly(() => process.getBuiltinModule("node:sqlite"))
  if (!sqlite) return readInChild(file, queries)
  const database = new sqlite.DatabaseSync(file, { readOnly: true })
  try {
    // A runtime writing as this reads (folding its log in) holds it a moment, not for good.
    database.exec("PRAGMA query_only = 1; PRAGMA busy_timeout = 3000")
    return queries.map(([sql, parameters]) => database.prepare(sql).all(...parameters))
  } finally {
    database.close()
  }
}

// Node.js 22.13 and later load node:sqlite with a warning that it is experimental, written over the
// terminal (nurelcode host attach printed it above its UI after each reconnect): it is left out,
// every other warning kept.
function quietly(load) {
  const emit = process.emitWarning
  process.emitWarning = (warning, ...rest) => /\bSQLite\b/.test(String(warning?.message ?? warning)) ? undefined : emit.call(process, warning, ...rest)
  try {
    return load()
  } finally {
    process.emitWarning = emit
  }
}

// Node.js 22.5 to 22.12 has node:sqlite only behind --experimental-sqlite: this module, run alone
// with it, answers the same queries. Reads that may take long (storedTree's sizes) come in pages, each
// answered in full within minutes however large the database. A runtime's Bun is no Node.js to run it with: its own
// node:sqlite serves (measured on 1.19.4's Bun 1.4.4), and one without says so.
function readInChild(file, queries) {
  if (process.versions.bun) return Promise.reject(new Error(`the session database could not be read: this runtime's Bun ${process.versions.bun} has no node:sqlite`))
  return new Promise((resolve, reject) => execFile(process.execPath, ["--experimental-sqlite", "--disable-warning=ExperimentalWarning", fileURLToPath(import.meta.url), JSON.stringify({ file, queries })],
    { maxBuffer: 256 * 1048576, timeout: 10 * 60000 }, (error, stdout, stderr) => error ? reject(new Error(`the session database could not be read: ${stderr.trim() || (error.killed ? "no answer within 10 minutes" : error.message)}`)) : resolve(JSON.parse(stdout))))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const input = JSON.parse(process.argv[2])
  process.stdout.write(JSON.stringify(await read(input.file, input.queries)))
}
