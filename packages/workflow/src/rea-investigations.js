import { constants } from "node:fs"
import { mkdir, lstat, open, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { createHash, randomUUID } from "node:crypto"
import path from "node:path"
import { alive, withLock } from "./lock.js"
import { cleanupReaContainer, openReaRuntime } from "./rea-runtime.js"
import { REA_DEFAULT_TIMEOUT_MS } from "./rea-settings.js"

// Audited against REA 6.4.0's canonical toolEffects. Phase one admits static
// JS/managed analysis and the evidence/unknown ledger, not runtime execution,
// network, device operations, extraction or arbitrary filesystem exports.
const STATIC_TOOLS = new Set([
  "binary_session", "analyze_javascript_application", "inspect_analysis_view", "trace_application_feature", "trace_javascript_semantics",
  "compare_application_versions", "compare_source_to_bundle", "compare_javascript_export_shapes",
  "build_reconstruction_obligation_ledger", "evaluate_reconstruction_coverage", "reconcile_javascript_runtime",
  "inspect_managed_artifact", "inspect_managed_members", "inspect_managed_native_boundaries", "compare_managed_members",
  "verify_managed_native_boundaries", "project_managed_application_graph", "get_evidence_bundle",
  "list_unknowns", "record_unknown", "update_unknown", "verify_unknown_resolution",
])

// Closed investigations whose cleanup was verified are pruned when the next one is admitted: those
// ended over KEEP.ms ago, then the oldest while their evidence passes KEEP.bytes (each can hold over a
// GB). nurelcode rea archive moves them out of the way by hand, kept.
const KEEP = { ms: 30 * 24 * 3600000, bytes: 2 * 1024 * 1024 * 1024 }
// Closed investigations this process remembers, so finishing one again answers its receipt and a call
// to it is refused; past this many the oldest is forgotten (a call to it then restarts from its bundle).
const REMEMBERED = 4096

// One native child owns one connection, ledger, deadline and writable directory.
// A restart imports an exported bundle only after verified container settlement.
// A dead process alone never proves its Docker container stopped.
export function reaInvestigations(options) {
  // The investigations open in this process (at most options.open, 64, at once), and the receipts of those it closed.
  const jobs = new Map()
  const closed = new Map()
  const keep = { ...KEEP, ...options.keep }
  const get = (sessionID) => {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(sessionID)) throw new Error("Invalid REA child session")
    if (closed.has(sessionID)) throw new Error("REA investigation is closed; its evidence files remain available")
    if (!jobs.has(sessionID)) {
      if (jobs.size >= (options.open ?? 64)) throw new Error("REA investigation limit reached for this harness process")
      const pending = start(sessionID).catch((error) => { if (jobs.get(sessionID) === pending) jobs.delete(sessionID); throw error })
      jobs.set(sessionID, pending)
    }
    return jobs.get(sessionID)
  }
  const start = async (sessionID) => {
    const root = await realpath(options.workspace)
    const id = `job-${createHash("sha256").update(sessionID).digest("hex").slice(0, 32)}`
    const directory = path.join(root, ".nurel", "rea", id)
    const stateFolder = path.join(root, ".nurel", "rea", "state")
    for (const folder of [path.join(root, ".nurel"), path.join(root, ".nurel", "rea"), stateFolder, directory]) {
      await mkdir(folder, { recursive: true, mode: 0o700 })
      if (!(await lstat(folder)).isDirectory()) throw new Error("REA investigation state must use real directories")
      if (folder === path.join(root, ".nurel")) await writeFile(path.join(folder, ".gitignore"), "*\n", { flag: "wx", mode: 0o600 }).catch((error) => { if (error.code !== "EEXIST") throw error })
    }
    const stateFile = path.join(stateFolder, `${id}.json`)
    const bundle = path.join(directory, "bundle.json")
    const job = { id, sessionID, root, directory, stateFile, bundle, started: Date.now(), calls: 0, bytes: 0, runtime: undefined, tools: [], closing: undefined }
    const owner = randomUUID().replaceAll("-", "")
    const previous = await withLock(path.join(stateFolder, "admission.lock"), async () => {
      // Never this session's own: a restart imports its bundle.
      const ended = (await closedJobs(stateFolder)).filter((item) => item.id !== id).toSorted((a, b) => b.at - a.at)
      const kept = ended.filter((item) => Date.now() - item.at <= keep.ms)
      const within = kept.filter((item, index) => kept.slice(0, index + 1).reduce((sum, each) => sum + each.bytes, 0) <= keep.bytes)
      await Promise.all(ended.filter((item) => !within.includes(item)).map(async (item) => {
        await rm(item.directory, { recursive: true, force: true })
        await rm(item.stateFile, { force: true })
      }))
      const files = (await readdir(stateFolder)).filter((file) => /^job-[a-f0-9]{32}\.json$/.test(file))
      if (files.length > 4096) throw new Error("REA investigation record limit reached; archive ended records before starting more")
      let active = 0
      for (const file of files) {
        const record = await readJSON(path.join(stateFolder, file), 32768)
        if (!record || record.status === "closed" && record.cleanup?.containerStopped === "verified") continue
        if (!Number.isSafeInteger(record.pid) || record.pid <= 0) throw new Error("REA owner record is damaged; inspect project investigation state")
        if (!alive(record.pid) || record.pid === process.pid && record.status === "quarantined") {
          const cleanup = { ...record.cleanup, ...await cleanupReaContainer(root, record.owner ?? record.cleanup?.owner, options.runtime) }
          await saveJSON(path.join(stateFolder, file), { ...record, status: cleanup.containerStopped === "verified" ? "closed" : "quarantined", cleanup })
          if (cleanup.containerStopped === "verified") continue
        }
        active++
      }
      const previous = await readJSON(stateFile, 32768)
      if (previous && (previous.sessionID !== sessionID || previous.status !== "closed" || previous.cleanup?.containerStopped !== "verified"))
        throw new Error(`Previous REA investigation has unverified cleanup. Inspect ${stateFile}; do not start a duplicate container.`)
      if (active >= 2) throw new Error("REA already has two active or unsettled containers in this project; finish or recover one first")
      await saveJSON(stateFile, { version: 1, sessionID, pid: process.pid, status: "opening", id, owner, container: `nurel-rea-${owner}` })
      return previous
    }, { timeoutMs: 30000 })
    try {
      job.runtime = await openReaRuntime(root, directory, options.settings, { ...options.runtime, owner })
      await saveJSON(stateFile, { version: 1, sessionID, pid: process.pid, status: "running", id, container: job.runtime.container, owner: job.runtime.owner })
      job.tools = (await job.runtime.client.listTools({ timeoutMs: remaining(job) })).filter((item) => STATIC_TOOLS.has(item.name))
      // The exported file is the canonical cross-connection boundary. Never reuse
      // ev_* references merely because an earlier child used the same target.
      if (previous?.exported === true) {
        if (!(await lstat(bundle)).isFile()) throw new Error("REA bundle must be a regular file")
        const imported = await job.runtime.client.callTool("import_evidence_bundle", { path: "/nurel-evidence/bundle.json" }, { timeoutMs: remaining(job) })
        if (imported.isError) throw new Error("REA could not restore the exported evidence bundle")
      }
      return job
    } catch (error) {
      const cleanup = job.runtime ? await job.runtime.close() : error.cleanup ?? { containerStopped: "unknown" }
      await saveJSON(stateFile, { version: 1, sessionID, pid: process.pid, id, owner, container: `nurel-rea-${owner}`,
        status: cleanup.containerStopped === "verified" ? "closed" : "quarantined", cleanup }).catch(() => {})
      throw error
    }
  }
  const remaining = (job) => {
    const milliseconds = (options.settings.timeoutMs ?? REA_DEFAULT_TIMEOUT_MS) - (Date.now() - job.started)
    if (milliseconds < 1) throw new Error("REA investigation deadline exceeded; finish this investigation before continuing")
    return milliseconds
  }
  const finish = (sessionID) => {
    if (closed.has(sessionID)) return Promise.resolve(closed.get(sessionID))
    const pending = jobs.get(sessionID)
    if (!pending) return Promise.resolve({ status: "not-started" })
    return pending.then((job) => job.closing ??= (async () => {
      let exported = false
      let exportError
      try {
        // A ledger grows with each call and what it recorded: its export is given time to match.
        const timeoutMs = Math.min(300000, 5000 + job.calls * 1000 + Math.ceil(job.bytes / 1048576) * 2000)
        const result = await job.runtime.client.callTool("export_evidence_bundle", { path: "/nurel-evidence/bundle.json", overwrite: true }, { timeoutMs })
        exported = result.isError !== true
        if (!exported) exportError = "REA refused the evidence export"
      } catch (error) { exportError = error.message }
      const cleanup = await job.runtime.close()
      const result = { version: 1, sessionID, pid: process.pid, id: job.id, status: cleanup.containerStopped === "verified" ? "closed" : "quarantined",
        exported, ...(exported ? { bundle: job.bundle } : {}), ...(exportError ? { exportError } : {}), cleanup, at: Date.now() }
      await saveJSON(job.stateFile, result)
      closed.set(sessionID, result)
      if (closed.size > REMEMBERED) closed.delete(closed.keys().next().value)
      jobs.delete(sessionID)
      return result
    })())
  }
  return {
    async catalog(sessionID, name, signal) {
      if (signal?.aborted) throw new Error("REA catalog request cancelled")
      const job = await get(sessionID)
      if (job.closing) throw new Error("REA investigation is closed; its evidence files remain available")
      remaining(job)
      if (name) {
        const item = job.tools.find((tool) => tool.name === name)
        if (!item) throw new Error("REA operation is not admitted in this static-analysis feature")
        // Output schemas can dwarf inputs; models need only the authoritative
        // input contract, not the server's full output definitions/catalog.
        return { name: item.name, description: String(item.description ?? "").slice(0, 2000), inputSchema: item.inputSchema, ...(item.annotations ? { annotations: item.annotations } : {}) }
      }
      return { investigation: job.id, workspace: { host: job.root, container: job.root, readOnly: true },
        tools: job.tools.map((item) => ({ name: item.name, description: String(item.description ?? "").slice(0, 500) })) }
    },
    async call(sessionID, name, args, signal) {
      if (signal?.aborted) throw new Error("REA operation cancelled before starting")
      if (!STATIC_TOOLS.has(name)) throw new Error("REA operation is not admitted in this static-analysis feature")
      if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("REA operation arguments must be a JSON object")
      const job = await get(sessionID)
      if (job.closing) throw new Error("REA investigation is closed; its evidence files remain available")
      if (!job.tools.some((tool) => tool.name === name)) throw new Error("REA server does not advertise the requested operation")
      if (++job.calls > 128) throw new Error("REA investigation operation budget exhausted")
      try {
        const result = await job.runtime.client.callTool(name, args, { signal, timeoutMs: remaining(job) })
        const record = randomUUID().replaceAll("-", "")
        const file = path.join(job.directory, `${record}.json`)
        const text = JSON.stringify(result)
        await writeFile(file, text + "\n", { flag: "wx", mode: 0o600 })
        job.bytes += Buffer.byteLength(text)
        const evidenceID = result.structuredContent?.evidence_id
        return { investigation: job.id, record, file, bytes: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex"),
          ...(typeof evidenceID === "string" && evidenceID.length <= 256 ? { evidence_id: evidenceID } : {}),
          bundlePath: job.bundle, bundleExported: false,
          ...(text.length <= 6000 ? { result } : { excerpt: text.slice(0, 6000), truncated: true, nextOffset: 6000 }) }
      } catch (error) {
        if (error.requiresClose || error.code?.startsWith("REA_") && error.code !== "REA_BUSY") {
          error.cleanup = await finish(sessionID).catch(() => ({ status: "unknown" }))
        }
        throw error
      }
    },
    async evidence(sessionID, record, offset = 0) {
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(sessionID) || !/^[a-f0-9]{32}$/.test(record) || !Number.isSafeInteger(offset) || offset < 0) throw new Error("Invalid REA evidence page")
      // Does not start a runtime merely to read a persisted response.
      const root = await realpath(options.workspace)
      const id = `job-${createHash("sha256").update(sessionID).digest("hex").slice(0, 32)}`
      for (const folder of [path.join(root, ".nurel"), path.join(root, ".nurel", "rea"), path.join(root, ".nurel", "rea", id)]) {
        const info = await lstat(folder).catch((error) => { if (error.code === "ENOENT") return; throw error })
        if (!info) throw new Error("Unknown REA evidence record for this child")
        if (!info.isDirectory()) throw new Error("REA evidence path must use real directories")
      }
      const value = await readJSON(path.join(root, ".nurel", "rea", id, `${record}.json`), 16 * 1024 * 1024)
      if (!value) throw new Error("Unknown REA evidence record for this child")
      const text = JSON.stringify(value)
      return { record, offset, total: text.length, excerpt: text.slice(offset, offset + 12000), ...(offset + 12000 < text.length ? { nextOffset: offset + 12000 } : {}) }
    },
    finish,
    async dispose() { return Promise.allSettled([...jobs.keys()].map(finish)) },
  }
}

/**
 * Moves every closed investigation whose cleanup was verified, its record and evidence, out of the
 * project's investigation state into .nurel/rea/archive/ID, where nothing counts or prunes it.
 * Resolves { archived, folder }.
 */
export async function archiveInvestigations(workspace) {
  const root = await realpath(workspace)
  const rea = path.join(root, ".nurel", "rea")
  const stateFolder = path.join(rea, "state")
  const info = await lstat(stateFolder).catch((error) => { if (error.code === "ENOENT") return; throw error })
  if (!info) return { archived: 0, folder: path.join(rea, "archive") }
  if (!info.isDirectory()) throw new Error("REA investigation state must use real directories")
  return withLock(path.join(stateFolder, "admission.lock"), async () => {
    const ended = await closedJobs(stateFolder)
    await mkdir(path.join(rea, "archive"), { recursive: true, mode: 0o700 })
    await Promise.all(ended.map(async (item) => {
      const folder = path.join(rea, "archive", item.id)
      await rename(item.directory, folder).catch(async (error) => { if (error.code !== "ENOENT") throw error; await mkdir(folder, { mode: 0o700 }) })
      await rename(item.stateFile, path.join(folder, "record.json"))
    }))
    return { archived: ended.length, folder: path.join(rea, "archive") }
  }, { timeoutMs: 30000 })
}

// The closed investigations of stateFolder whose container was verified stopped: { id, stateFile,
// directory (its evidence), at (when it ended, else when its record was written), bytes }.
async function closedJobs(stateFolder) {
  const files = (await readdir(stateFolder)).filter((file) => /^job-[a-f0-9]{32}\.json$/.test(file))
  const read = await Promise.all(files.map(async (file) => {
    const stateFile = path.join(stateFolder, file)
    const record = await readJSON(stateFile, 32768).catch(() => undefined)
    if (record?.status !== "closed" || record.cleanup?.containerStopped !== "verified") return []
    const id = file.slice(0, -".json".length)
    const directory = path.join(path.dirname(stateFolder), id)
    const sizes = await readdir(directory).then((names) => Promise.all(names.map((name) => lstat(path.join(directory, name)).then((item) => item.size, () => 0))), () => [])
    const at = Number.isFinite(record.at) ? record.at : (await stat(stateFile)).mtimeMs
    return [{ id, stateFile, directory, at, bytes: sizes.reduce((sum, size) => sum + size, 0) }]
  }))
  return read.flat()
}

async function saveJSON(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 })
    await rename(temporary, file)
  } finally { await rm(temporary, { force: true }).catch(() => {}) }
}

async function readJSON(file, maximum) {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch((error) => { if (error.code === "ENOENT") return; throw error })
  if (!handle) return
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > maximum) throw new Error("REA record is not a bounded regular file")
    const buffer = Buffer.alloc(info.size + 1)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    if (bytesRead !== info.size) throw new Error("REA record changed while reading")
    return JSON.parse(buffer.toString("utf8", 0, bytesRead))
  } finally { await handle.close() }
}
