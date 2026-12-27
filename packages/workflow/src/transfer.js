import { execFile, spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { createReadStream, existsSync } from "node:fs"
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { pipeline } from "node:stream"
import { alive } from "./lock.js"
import { controlSocketPath } from "./socket-path.js"

// The connection ssh shares among a transfer's streams has its socket in ~/.ssh, the user's alone, or
// where a long home folder leaves no room for it there, in a short folder of the user's own
// (src/socket-path.js): a Unix socket's path may not pass 104 bytes on macOS.
const CONTROL = "nurel-ssh-%C"

// Transfers: files and folders between this machine and others over rsync and SSH, fast first.
// Several rsync streams share the files (largest first), one multiplexed SSH connection per host
// carries them with a fast cipher and no compression (it only pays on slow links), an interrupted
// transfer resumes from its partial files, and a checksum pass verifies every file at the end,
// sending again whatever differs. Each transfer is a record in .nurel/transfers/<id>.json.

const STATES = ["planned", "running", "verifying", "done", "failed", "cancelled"]
const PARTIAL = ".nurel-partial"
// One file this big going to another machine is split into byte ranges sent over parallel SSH
// streams: a single stream is held to one core's encryption.
export const RANGE_MIN = 256 * 1024 * 1024
const MIB = 1024 * 1024

// The rsync to use: NUREL_RSYNC, else rsync 3.x where installed (Homebrew), else the system's.
// modern: rsync 3.1 or later (whole-transfer progress, faster checksums); older ones still resume
// and verify. Asked without blocking: the transfer tools run inside the runtime, whose event loop
// carries every session's stream.
export async function rsyncEngine(env = process.env) {
  const candidates = [env.NUREL_RSYNC, "/opt/homebrew/bin/rsync", "/usr/local/bin/rsync", "/usr/bin/rsync", "rsync"].filter(Boolean)
  for (const binary of candidates) {
    if (binary.includes("/") && !existsSync(binary)) continue
    const stdout = await new Promise((resolve) => execFile(binary, ["--version"], { encoding: "utf8", timeout: 5000, maxBuffer: 1024 * 1024 }, (error, out) => resolve(error ? undefined : out)))
    if (stdout === undefined) continue
    const version = /version (\d+)\.(\d+)/.exec(stdout)
    const openrsync = /openrsync/.test(stdout)
    return { binary, version: version ? `${version[1]}.${version[2]}` : "unknown", modern: !openrsync && Boolean(version) && (Number(version[1]) > 3 || Number(version[1]) === 3 && Number(version[2]) >= 1) }
  }
  throw new Error("No rsync found: install rsync (macOS ships one in /usr/bin), or set NUREL_RSYNC")
}

// A location is a local path or host:path (user@host:path). Hosts must be ones this machine's SSH
// knows (~/.ssh/config, sshHosts) or that the caller allows.
export function parseLocation(text, { hosts = [] } = {}) {
  if (typeof text !== "string" || !text.trim()) throw new Error("A transfer needs a source and a destination")
  const remote = /^(?:([\w.-]+)@)?([\w.-]+):(.*)$/.exec(text)
  if (!remote || path.isAbsolute(text) && !text.includes(":")) return { local: path.resolve(text), text: path.resolve(text) }
  const host = remote[2]
  if (!hosts.includes(host)) throw new Error(`Unknown host ${host}: add it to ~/.ssh/config (Host ${host}) first, so its user, key and port are yours to set`)
  return { host, user: remote[1], path: remote[3] || ".", text }
}

export async function sshHosts(file = path.join(homedir(), ".ssh", "config")) {
  return configHosts(await readFile(file, "utf8").catch((error) => { if (error.code === "ENOENT") return ""; throw error }))
}

/** The hosts an SSH config names, patterns left out: the hosts a transfer may name. */
export function configHosts(text) {
  return [...text.matchAll(/^\s*Host\s+(.+)$/gim)].flatMap((match) => match[1].split(/\s+/)).filter((host) => host && !/[*?!]/.test(host))
}

// The plan: every file under a local source with its size, and the streams that will carry them.
export async function planTransfer({ source, destination, streams = 4, excludes = [] }, options = {}) {
  const hosts = options.hosts ?? await sshHosts()
  const from = parseLocation(source, { hosts })
  const to = parseLocation(destination, { hosts })
  if (!from.local) throw new Error("Transfers start from this machine for now: give a local source")
  const info = await stat(from.local).catch(() => undefined)
  if (!info) throw new Error(`Nothing to transfer: ${from.local} does not exist`)
  const files = info.isDirectory() ? await walk(from.local, excludes) : [{ name: path.basename(from.local), size: info.size }]
  const count = Math.max(1, Math.min(16, Math.floor(streams), files.length))
  const buckets = Array.from({ length: count }, () => ({ bytes: 0, files: [] }))
  // Largest first into the lightest stream: the streams finish close together.
  for (const file of [...files].sort((a, b) => b.size - a.size)) {
    const lightest = buckets.reduce((best, bucket) => bucket.bytes < best.bytes ? bucket : best)
    lightest.files.push(file.name)
    lightest.bytes += file.size
  }
  return { source: from, destination: to, folder: info.isDirectory(), files: files.length, bytes: files.reduce((sum, file) => sum + file.size, 0),
    streams: buckets.filter((bucket) => bucket.files.length), excludes, requestedStreams: Math.max(1, Math.min(16, Math.floor(streams))) }
}

// Runs a plan to the end: the streams in parallel, then the checksum pass, sending again what
// differs (twice at most). update(record) hears of each change; signal cancels.
// A large single file to another machine: ranges written in parallel into one partial file there,
// then both sides' SHA-256 compared before it takes its name. Finished ranges are kept in the
// record, so running it again sends only the rest (resume: that record, which runTransfer finds).
// ssh: the program to run (tests use a stand-in).
export async function runRangeTransfer(plan, { workspace, update = () => {}, signal, streams = 4, id = randomUUID().slice(0, 8), ssh = process.env.NUREL_SSH ?? "ssh", resume } = {}) {
  const folder = path.join(workspace, ".nurel", "transfers")
  await mkdir(folder, { recursive: true })
  await mkdir(path.join(homedir(), ".ssh"), { recursive: true, mode: 0o700 })
  const control = `ControlPath=${await controlSocketPath(CONTROL)}`
  const local = plan.source.local
  const size = plan.bytes
  // Paths go single-quoted, so the shell there expands no ~: ssh runs each command from the home
  // folder, which ~/ names, and ~user/ is reached with cd, whose word that shell expands as it does
  // rsync's remote path. Other paths go as written.
  const tilde = /^~([A-Za-z0-9._-]*)(?:\/(.*))?$/s.exec(plan.destination.path)
  const home = tilde?.[1] ? `cd ~${tilde[1]} && ` : ""
  const remote = `${(tilde ? tilde[2] || "." : plan.destination.path).replace(/\/?$/, "/")}${path.basename(local)}`
  const partial = `${remote}.nurel-partial`
  const target = `${plan.destination.user ? `${plan.destination.user}@` : ""}${plan.destination.host}`
  // A resumed copy keeps its ranges' size, so the ranges it finished are the same bytes.
  const part = resume?.part ?? Math.ceil(size / Math.max(1, streams) / MIB) * MIB
  const ranges = Array.from({ length: Math.ceil(size / part) }, (_, index) => ({ index, offset: index * part, length: Math.min(part, size - index * part) }))
  const record = resume ? { ...resume, pid: process.pid, error: undefined, finishedAt: undefined }
    : { version: 1, id, pid: process.pid, source: plan.source.text, destination: plan.destination.text, files: 1, bytes: size, streams: ranges.length, part,
      engine: "ssh ranges", state: "running", startedAt: Date.now(), attempts: 0, ranges: [] }
  // Range completions share this record. Publish their snapshots in order while
  // the file streams themselves stay parallel.
  const writes = { pending: Promise.resolve() }
  const save = (change) => {
    Object.assign(record, change)
    const snapshot = { ...record }
    const saved = writes.pending.then(async () => {
      const temporary = path.join(folder, `${snapshot.id}.json.${randomUUID()}.tmp`)
      await writeFile(temporary, `${JSON.stringify(snapshot, null, 2)}\n`)
      await rename(temporary, path.join(folder, `${snapshot.id}.json`))
      update({ ...snapshot })
      return snapshot
    })
    // The caller observes each failure; the queue must still save failure state.
    writes.pending = saved.catch(() => {})
    return saved
  }
  const quoted = (value) => `'${String(value).replaceAll("'", "'\\''")}'`
  const remoteRun = (command, input) => new Promise((resolve, reject) => {
    const child = spawn(ssh, ["-o", "ControlMaster=auto", "-o", control, "-o", "ControlPersist=60", "-o", "Compression=no", target, `${home}${command}`],
      { stdio: [input ? "pipe" : "ignore", "pipe", "pipe"], signal })
    const out = []
    const err = []
    child.stdout.on("data", (chunk) => out.push(chunk))
    child.stderr.on("data", (chunk) => err.push(chunk))
    child.once("error", reject)
    child.once("close", (code) => code === 0 ? resolve(Buffer.concat(out).toString()) : reject(new Error(`${target}: ${Buffer.concat(err).toString().trim().slice(0, 400) || `exited ${code}`}`)))
    // An ssh that ends mid-range (a dropped link) breaks its pipe, and a local read that fails would
    // give dd an early end it takes for the whole range: either ends ssh, and so the range, failed.
    if (input) pipeline(input(), child.stdin, (error) => { if (error) child.kill() })
  })
  try {
    await save({ state: "running", attempts: record.attempts + 1 })
    // The partial file at its full size first (dd writes ranges into it in place).
    if (!record.ranges.length) await remoteRun(`mkdir -p ${quoted(path.posix.dirname(partial))} && dd if=/dev/zero of=${quoted(partial)} bs=1 count=0 seek=${size} 2>/dev/null`)
    const local256 = new Promise((resolve, reject) => {
      const hash = createHash("sha256")
      createReadStream(local).on("data", (chunk) => hash.update(chunk)).once("error", reject).once("end", () => resolve(hash.digest("hex")))
    })
    const completed = await Promise.allSettled(ranges.filter((range) => !record.ranges.includes(range.index)).map(async (range) => {
      await remoteRun(`dd of=${quoted(partial)} bs=1048576 seek=${range.offset / MIB} conv=notrunc 2>/dev/null`,
        () => createReadStream(local, { start: range.offset, end: range.offset + range.length - 1 }))
      await save({ ranges: [...record.ranges, range.index].sort((a, b) => a - b) })
    }))
    const failed = completed.find((range) => range.status === "rejected")
    if (failed) throw failed.reason
    await save({ state: "verifying" })
    const remote256 = (await remoteRun(`(sha256sum ${quoted(partial)} 2>/dev/null || shasum -a 256 ${quoted(partial)}) | cut -d' ' -f1`)).trim()
    if (remote256 !== await local256) {
      await remoteRun(`rm -f ${quoted(partial)}`).catch(() => undefined)
      return await save({ state: "failed", verified: false, ranges: [], error: "The copy's SHA-256 differs from the source's; its partial file was removed, so running it again starts over", finishedAt: Date.now() })
    }
    await remoteRun(`mv -f ${quoted(partial)} ${quoted(remote)}`)
    return await save({ state: "done", verified: true, sha256: remote256, finishedAt: Date.now() })
  } catch (error) {
    return await save({ state: signal?.aborted ? "cancelled" : "failed", error: String(error.message ?? error).slice(0, 2000), finishedAt: Date.now() })
  }
}

export async function runTransfer(plan, { workspace, engine: named, update = () => {}, signal, deleteExtra = false, bandwidth, id = randomUUID().slice(0, 8), ssh } = {}) {
  // One big file to another machine goes in parallel ranges; everything else through rsync. An
  // unfinished copy of the same file to the same place (failed, cancelled, or its process gone) goes
  // on from the ranges it finished.
  if (!plan.folder && plan.destination.host && plan.bytes >= RANGE_MIN && !deleteExtra && !bandwidth) {
    const unfinished = (await listTransfers(workspace)).find((record) => record.engine === "ssh ranges" && record.source === plan.source.text
      && record.destination === plan.destination.text && record.bytes === plan.bytes && Number.isSafeInteger(record.part) && record.ranges?.length
      && record.state !== "done" && (["failed", "cancelled"].includes(record.state) || !alive(record.pid)))
    return runRangeTransfer(plan, { workspace, update, signal, id: unfinished?.id ?? id, ssh, streams: plan.requestedStreams ?? 4, resume: unfinished })
  }
  const engine = named ?? await rsyncEngine()
  const folder = path.join(workspace, ".nurel", "transfers")
  await mkdir(folder, { recursive: true })
  await mkdir(path.join(homedir(), ".ssh"), { recursive: true, mode: 0o700 })
  const control = `ControlPath=${await controlSocketPath(CONTROL)}`
  const record = { version: 1, id, pid: process.pid, source: plan.source.text, destination: plan.destination.text, files: plan.files, bytes: plan.bytes, streams: plan.streams.length,
    engine: `${path.basename(engine.binary)} ${engine.version}`, state: "running", startedAt: Date.now(), attempts: 0 }
  const save = async (change) => {
    Object.assign(record, change)
    const temporary = path.join(folder, `${id}.json.${process.pid}.tmp`)
    await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`)
    await rename(temporary, path.join(folder, `${id}.json`))
    update({ ...record })
    return { ...record }
  }
  await save({})
  const lists = await Promise.all(plan.streams.map(async (stream, index) => {
    const file = path.join(folder, `${id}.stream-${index}.list`)
    await writeFile(file, `${stream.files.join("\n")}\n`)
    return file
  }))
  const base = baseArgs(plan, engine, { deleteExtra, bandwidth, control })
  const [source, target] = endpoints(plan)
  try {
    // The first pass trusts size and time; a file the checksum pass finds different is sent again
    // by checksum, so one damaged in place (same size and time) is caught too.
    const retry = path.join(folder, `${id}.retry.list`)
    lists.push(retry)
    for (let attempt = 1; attempt <= 3; attempt++) {
      await save({ state: "running", attempts: attempt })
      if (attempt === 1) await Promise.all(lists.slice(0, -1).map((list) => rsync(engine, [...base, `--files-from=${list}`, source, target], signal)))
      else await rsync(engine, [...base, "--checksum", `--files-from=${retry}`, source, target], signal)
      await save({ state: "verifying" })
      // One file's source is its folder: the check reads that file alone, or its siblings would be found missing and sent.
      const differing = (await rsync(engine, [...base, "--checksum", "--dry-run", "--itemize-changes", ...plan.folder ? [] : [`--files-from=${lists[0]}`], source, target], signal))
        .split("\n").filter((line) => /^[<>ch.*][fLDS]/.test(line)).map((line) => line.slice(line.indexOf(" ") + 1)).filter(Boolean)
      if (!differing.length) return await save({ state: "done", verified: true, finishedAt: Date.now() })
      await writeFile(retry, `${differing.join("\n")}\n`)
      await save({ differing: differing.length })
    }
    return await save({ state: "failed", verified: false, error: "Files still differ after three attempts", finishedAt: Date.now() })
  } catch (error) {
    return await save({ state: signal?.aborted ? "cancelled" : "failed", error: String(error.message ?? error).slice(0, 2000), finishedAt: Date.now() })
  } finally {
    await Promise.all(lists.map((list) => rm(list, { force: true })))
  }
}

export async function listTransfers(workspace) {
  const folder = path.join(workspace, ".nurel", "transfers")
  const names = (await readdir(folder).catch(() => [])).filter((name) => name.endsWith(".json"))
  const records = await Promise.all(names.map((name) => readFile(path.join(folder, name), "utf8").then(JSON.parse).catch(() => undefined)))
  return records.filter((record) => record?.version === 1 && STATES.includes(record.state)).sort((a, b) => b.startedAt - a.startedAt)
}

export function formatPlan(plan) {
  const ranged = !plan.folder && plan.destination.host && plan.bytes >= RANGE_MIN
  const streams = ranged ? `${plan.requestedStreams ?? 4} parallel byte-range streams` : `${plan.streams.length} stream${plan.streams.length === 1 ? "" : "s"}`
  return `${plan.files} file${plan.files === 1 ? "" : "s"}, ${bytes(plan.bytes)} from ${plan.source.text} to ${plan.destination.text} in ${streams}`
}

export function formatTransfer(record) {
  const took = record.finishedAt ? ` in ${seconds(record.finishedAt - record.startedAt)}` : ""
  const rate = record.finishedAt && record.state === "done" ? ` (${bytes(record.bytes / Math.max(1, (record.finishedAt - record.startedAt) / 1000))}/s)` : ""
  return `${record.id}  ${record.state}${record.verified ? ", verified" : ""}  ${bytes(record.bytes)} · ${record.files} files · ${record.streams} streams${took}${rate}  ${record.source} → ${record.destination}${record.error ? `\n    ${record.error}` : ""}`
}

function baseArgs(plan, engine, { deleteExtra, bandwidth, control }) {
  // Partial files resume an interrupted copy: delta mode uses one as the basis, so a huge file
  // picks up where it stopped (new files are sent whole either way).
  const ssh = ["ssh", "-o", "ControlMaster=auto", "-o", control, "-o", "ControlPersist=60",
    "-o", "Compression=no", "-c", "aes128-gcm@openssh.com,chacha20-poly1305@openssh.com,aes128-ctr"].join(" ")
  return ["-a", "--partial", `--partial-dir=${PARTIAL}`, "-e", ssh,
    ...(bandwidth ? [`--bwlimit=${bandwidth}`] : []),
    ...(deleteExtra ? ["--delete"] : []),
    ...plan.excludes.flatMap((pattern) => ["--exclude", pattern])]
}

// rsync copies a folder's contents when its source ends in a slash, and a file to the target path.
function endpoints(plan) {
  const where = (location) => location.local ?? `${location.user ? `${location.user}@` : ""}${location.host}:${location.path}`
  const source = plan.folder ? `${where(plan.source).replace(/\/?$/, "/")}` : path.dirname(where(plan.source)) + "/"
  const target = plan.folder ? `${where(plan.destination).replace(/\/?$/, "/")}` : `${where(plan.destination).replace(/\/?$/, "/")}`
  return [source, target]
}

function rsync(engine, args, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(engine.binary, args, { stdio: ["ignore", "pipe", "pipe"], signal })
    const out = []
    const err = []
    child.stdout.on("data", (chunk) => out.push(chunk))
    child.stderr.on("data", (chunk) => err.push(chunk))
    child.once("error", reject)
    child.once("close", (code) => code === 0 ? resolve(Buffer.concat(out).toString())
      : reject(new Error(`rsync exited ${code}: ${Buffer.concat(err).toString().trim().split("\n").slice(-3).join(" ").slice(0, 600)}`)))
  })
}

async function walk(root, excludes, prefix = "") {
  const entries = await readdir(path.join(root, prefix), { withFileTypes: true })
  const found = await Promise.all(entries.map(async (entry) => {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name
    if (excludes.some((pattern) => matchesGlob(name, pattern) || matchesGlob(entry.name, pattern)) || entry.name === PARTIAL) return []
    if (entry.isDirectory()) return walk(root, excludes, name)
    if (!entry.isFile()) return []
    return [{ name, size: (await stat(path.join(root, name))).size }]
  }))
  return found.flat()
}

function matchesGlob(value, pattern) {
  return new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`).test(value)
}

function bytes(value) {
  const units = ["B", "KB", "MB", "GB", "TB"]
  const power = Math.min(units.length - 1, Math.floor(Math.log(Math.max(1, value)) / Math.log(1024)))
  return `${(value / 1024 ** power).toFixed(power ? 1 : 0)} ${units[power]}`
}

const seconds = (ms) => ms < 60000 ? `${(ms / 1000).toFixed(1)} s` : `${(ms / 60000).toFixed(1)} min`
