import { randomUUID } from "node:crypto"
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { resolveModel } from "./registry.js"
import { alive } from "./lock.js"
import { nurelFolders } from "./folders.js"
import { processStarted } from "./processes.js"
import { launcherState } from "./signals.js"

// Slot pinning routes requests; it does not reserve the slot. A second local
// session pinned to the same slot evicts this conversation's prompt cache, so
// each launcher records itself in a per-slot directory (one file per pid, never
// overwriting another holder) and warns about every other live holder. Leases are
// per user and per server, so launches with different registries still see each other.
// Each record names its holder's start too (start: processStarted's, or a promise of it): macOS
// reuses pids soon on a busy machine, and a pid another process took since is no live holder.
export async function claimSlots(registry, workspace, { pid = process.pid, start, directory = path.join(nurelFolders().state, "slot-leases") } = {}) {
  const references = [registry.main, ...Object.values(registry.specialists).filter((item) => item.enabled && item.kind === "agent" && item.model).map((item) => item.model)]
  const leases = [...new Map(references.map((reference) => resolveModel(registry, reference, false)).filter((selected) => selected.model.slot !== undefined).map((selected) => {
    const host = new URL(selected.provider.baseURL).host
    return [`${host}/${selected.model.slot}`, { host, slot: selected.model.slot, directory: path.join(directory, `${host.replace(/[^A-Za-z0-9.-]/g, "_")}-slot-${selected.model.slot}`) }]
  })).values()]
  const started = leases.length ? await (start ?? processStarted(pid)) : undefined
  const warnings = []
  for (const lease of leases) {
    await mkdir(lease.directory, { recursive: true })
    // Publish complete before scanning: concurrent launchers must see at least
    // the first publisher, rather than all observing an empty directory.
    const temporary = path.join(lease.directory, `.${pid}.${randomUUID()}.tmp`)
    await writeFile(temporary, `${JSON.stringify({ pid, ...started === undefined ? {} : { start: started }, workspace, started: new Date().toISOString() })}\n`, { mode: 0o600 })
    await rename(temporary, path.join(lease.directory, `${pid}.json`))
    // The pid in the file name identifies a holder; its record may still be incomplete.
    const holders = (await Promise.all((await readdir(lease.directory)).filter((name) => /^\d+\.json$/.test(name)).map(async (name) => ({ workspace: "workspace unknown", ...await readLease(path.join(lease.directory, name)), file: path.join(lease.directory, name), pid: Number(name.slice(0, -5)) }))))
      .filter((holder) => holder.pid !== pid)
    // Holders that exited without releasing (crash, SIGKILL), or whose pid another process has taken
    // since, are removed, not reported. One whose start cannot be read counts as live.
    const ended = await Promise.all(holders.map(async (holder) => !alive(holder.pid)
      || holder.start !== undefined && ["gone", "replaced"].includes(await launcherState(`${holder.pid}:${holder.start}`))))
    await Promise.all(holders.filter((holder, index) => ended[index]).map((holder) => rm(holder.file, { force: true })))
    const live = holders.filter((holder, index) => !ended[index])
    if (live.length)
      warnings.push(`Slot ${lease.slot} on ${lease.host} is also pinned by nurelcode ${live.map((holder) => `pid ${holder.pid} (${holder.workspace})`).join(", ")}. Concurrent sessions evict each other's cached context, forcing a full prompt reread.`)
  }
  return {
    warnings,
    release: () => Promise.all(leases.map((lease) => rm(path.join(lease.directory, `${pid}.json`), { force: true }))),
  }
}

function readLease(file) {
  return readFile(file, "utf8").then(JSON.parse).then((record) => ({
    ...typeof record?.workspace === "string" ? { workspace: record.workspace } : {},
    ...Number.isFinite(record?.start) ? { start: record.start } : {},
  })).catch(() => ({}))
}
