import { execFile } from "node:child_process"
import { mkdir, readdir, readFile, realpath, rm, stat } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { HOST } from "./lock.js"
import { filesInUse } from "./processes.js"
import { runtimeFolders } from "./engine/index.js"
import { nurelFolders } from "./folders.js"

// What a runtime that ended abruptly (killed, its terminal gone, the machine's power cut) leaves
// behind, cleared by the next launch: the runtime's own locks before its runtime starts, and the
// native libraries Bun unpacks for every runtime start beside it. A library, not a plugin.

// The runtime's locks (its Flock) are folders locks/<sha1 of the key>.lock in its state folder, for a
// launched runtime NurelCode's own (runtimeFolders in src/engine/index.js), each holding meta.json
// ({ token, pid, hostname, createdAt }) and a heartbeat file their holder touches
// every 20 s; another process takes one only once that heartbeat is 60 s old. Its terminal UI takes
// plugin-meta's while it loads its plugins, so a runtime killed while holding it kept the next launch
// on "Loading plugins…" for up to a minute.
/**
 * Removes the runtime's locks whose local holder pid is gone. Each is broken as the runtime breaks
 * a stale lock, holding its breaker folder and checking the same token and dead pid again. Empty,
 * unreadable, foreign and live-pid locks stay for the runtime's own expiry policy. Resolves a line
 * for each lock removed, for the launch's startup timeline.
 */
export async function clearStaleLocks({ env = process.env } = {}) {
  const folders = runtimeFolders(env)
  if (!folders) return []
  const folder = path.join(folders.state.own, "locks")
  const names = (await readdir(folder).catch(() => [])).filter((name) => name.endsWith(".lock"))
  const cleared = await Promise.all(names.map(async (name) => {
    const lock = path.join(folder, name)
    const meta = await readFile(path.join(lock, "meta.json"), "utf8").then(JSON.parse).catch(() => undefined)
    // An empty folder may be a live acquisition paused before writing its heartbeat/metadata.
    // createdAt is wall-clock time, so it cannot establish that a live pid was reused either.
    if (!meta || meta.hostname !== HOST || !Number.isSafeInteger(meta.pid) || meta.pid <= 0
      || typeof meta.token !== "string" || !meta.token || !holderGone(meta.pid)) return []
    return await breakLock(lock, meta) ? [`cleared a stale runtime lock: its holder, pid ${meta.pid}, is gone`] : []
  }))
  return cleared.flat()
}

// The runtime's own way to break a stale lock: its breaker folder, made only by the one breaking it,
// then the lock as it was judged (the same dead holder and token) removed.
async function breakLock(lock, meta) {
  const breaker = `${lock}.breaker`
  if (!await mkdir(breaker, { mode: 0o700 }).then(() => true, () => false)) return false
  return readFile(path.join(lock, "meta.json"), "utf8").then(JSON.parse).catch(() => undefined)
    .then((current) => current?.token === meta.token && current.pid === meta.pid && current.hostname === HOST && holderGone(current.pid)
      && rm(lock, { recursive: true, force: true }).then(() => true))
    .finally(() => rm(breaker, { recursive: true, force: true }))
}

const execute = promisify(execFile)

// What a launch keeps in a temporary folder while it runs, each named with its launcher's pid (the
// one that made it: src/cli.js, src/tui-config.js, src/host.js): its live folder, its terminal UI's
// config folder, and its refusals, relaunch and run files. Its cleanup removes them; a launcher that
// crashed or was killed never did, and nothing else would.
const LAUNCH_FILES = /^(?:nurelcode-(?:live|refusals|relaunch|run)|nurel-tui)-(\d+)-/

/**
 * Removes from each of folders what a launch whose pid is no process now left there. A pid another
 * process has taken since keeps its launch's files until a later sweep. Resolves how many it removed.
 */
export async function sweepLaunchLeftovers(folders) {
  const left = (await Promise.all(folders.map(async (folder) => (await readdir(folder).catch(() => [])).flatMap((name) => {
    const pid = Number(LAUNCH_FILES.exec(name)?.[1])
    return pid > 0 && holderGone(pid) ? [path.join(folder, name)] : []
  })))).flat()
  // Another user's, in a shared /tmp, cannot be removed.
  const removed = await Promise.all(left.map((file) => rm(file, { recursive: true, force: true }).then(() => 1, () => 0)))
  return removed.reduce((sum, count) => sum + count, 0)
}

/**
 * Doctor's lines on this user's NurelCode processes that nothing started any more: their parent is
 * init (a launcher killed outright, a test run that never stopped its fixtures) and ps names them
 * nurelcode (NurelCode's launchers and its named runtime) or opencode (the runtime by its own name,
 * as test fixtures run it). A host its record names runs detached on purpose: it is named with
 * nurelcode host stop; the rest with kill. Empty when there are none, or ps cannot be read.
 */
export async function strayProcesses({ env = process.env, uid = process.getuid?.(), run = (file, args) => execute(file, args, { env: { ...process.env, LC_ALL: "C" }, timeout: 15000, maxBuffer: 64 * 1024 * 1024 }).then((result) => result.stdout) } = {}) {
  if (uid === undefined) return ""
  const listed = await run("ps", ["-U", String(uid), "-o", "pid=,ppid=,command="]).catch(() => "")
  // The Mac companion is a launcher launchd keeps running on purpose: never one to stop.
  const { LABEL } = await import("./companion-install.js")
  const companion = Number(/^\s*pid = (\d+)/m.exec(await run("launchctl", ["print", `gui/${uid}/${LABEL}`]).catch(() => ""))?.[1])
  const stray = listed.split("\n").flatMap((line) => {
    const fields = /^\s*(\d+)\s+(\d+)\s+(\S+)(.*)$/.exec(line)
    // A launcher shows its title alone; a runtime the path it was started by, never shown as it is.
    return fields?.[2] === "1" && Number(fields[1]) !== companion && ["nurelcode", "opencode"].includes(path.basename(fields[3])) ? [{ pid: Number(fields[1]), what: fields[3] === "nurelcode" ? "a launcher" : "a runtime" }] : []
  })
  if (!stray.length) return ""
  const { hostFiles } = await import("./host.js")
  const hosts = path.dirname(hostFiles("/", env).record)
  const records = await Promise.all((await readdir(hosts).catch(() => [])).filter((name) => name.endsWith(".json"))
    .map((name) => readFile(path.join(hosts, name), "utf8").then(JSON.parse).catch(() => undefined)))
  const hosted = new Map(records.filter((record) => Number.isSafeInteger(record?.pid) && typeof record.workspace === "string").map((record) => [record.pid, record.workspace]))
  const rest = stray.filter((item) => !hosted.has(item.pid))
  return `${[`NurelCode processes nothing started any more (${stray.length}):`,
    ...stray.map((item) => hosted.has(item.pid) ? `  pid ${item.pid}: the host for ${hosted.get(item.pid)}; nurelcode host stop ${/^[\w@%+=:,./-]+$/.test(hosted.get(item.pid)) ? hosted.get(item.pid) : `'${hosted.get(item.pid).replace(/'/g, "'\\''")}'`} stops it`
      : `  pid ${item.pid}: ${item.what}`),
    ...rest.length ? [`  Stop ${rest.length === 1 ? "it" : "them"} with: kill ${rest.map((item) => item.pid).join(" ")}`] : []].join("\n")}\n`
}

function holderGone(pid) {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    // Permissions or an unknown inspection failure are not proof that the holder exited.
    return error.code === "ESRCH"
  }
}

// Bun unpacks the native libraries the runtime loads into its temporary folder and leaves them
// behind. Older names are .<16 hex>-<8 digits>.<extension>; current names are
// .bun-<uid>-<hex>.<extension>, including hashes shorter than 16 digits. BUN_TMPDIR
// moves Bun's own temporary files, and only those, into NurelCode's folder: TMPDIR, so os.tmpdir() of
// the runtime, of the tools it runs and of NurelCode (the relaunch file and live folder the launcher
// and the runtime share), stays as it was. Commands the runtime runs inherit it, so a Bun program an
// agent runs unpacks there too. A BUN_TMPDIR the user set is kept, and never swept.
const UNPACKED = /^\.(?:[0-9a-f]{16}-\d{8}|bun-\d+-[0-9a-f]{1,16})\.(?:so|dylib|node)$/
// A library younger than this may be one a runtime starting now has written and not loaded yet.
const LOADING_MS = 60000

/** The runtime's temporary folder (BUN_TMPDIR) under NurelCode's cache, made private; undefined when it cannot be made. */
export async function runtimeTemp(env = process.env) {
  const folder = path.join(nurelFolders(env).cache, "runtime-tmp")
  return mkdir(folder, { recursive: true, mode: 0o700 }).then(() => folder, () => undefined)
}

/**
 * Removes the libraries Bun unpacked in folder that no live process has loaded or open, older than a
 * minute; nothing else there. Resolves { removed, bytes }; removes nothing when what is in use
 * cannot be told.
 */
export async function sweepRuntimeTemp(folder, { now = Date.now(), inUse = filesInUse } = {}) {
  // What is in use is told under the folder's real path.
  const real = await realpath(folder).catch(() => folder)
  const names = (await readdir(real).catch(() => [])).filter((name) => UNPACKED.test(name))
  const old = (await Promise.all(names.map(async (name) => ({ file: path.join(real, name), info: await stat(path.join(real, name)).catch(() => undefined) }))))
    .filter((item) => item.info && now - item.info.mtimeMs > LOADING_MS)
  if (!old.length) return { removed: 0, bytes: 0 }
  const open = await inUse(real)
  const unused = old.filter((item) => !open.has(item.file))
  await Promise.all(unused.map((item) => rm(item.file, { force: true })))
  return { removed: unused.length, bytes: unused.reduce((sum, item) => sum + item.info.size, 0) }
}
