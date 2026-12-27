import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { RUNTIME } from "./engine/index.js"

// What NurelCode saw of a runtime whose strings it no longer recognises (src/compaction-checkpoint.js
// summaryDrift). Each such fallback is silent where it happens, so it is said to the user at once (the
// generation plugin's toast), recorded in the project's .nurel/runtime-drift.json and repeated by
// doctor. One record per reason and runtime version, newest last, at most MAX_RECORDS. A library.

const MAX_RECORDS = 16

export const runtimeDriftFile = (workspace) => path.join(workspace, ".nurel", "runtime-drift.json")

// Best effort, as a diagnostic: two writers at once keep one of their records.
export async function recordRuntimeDrift(workspace, { reason, runtime, at = Date.now() }) {
  const records = await readRuntimeDrift(workspace)
  const same = records.find((record) => record.reason === reason && record.runtime === runtime)
  const next = [...records.filter((record) => record !== same), { reason, runtime, first: same?.first ?? at, last: at, count: (same?.count ?? 0) + 1 }].slice(-MAX_RECORDS)
  const file = runtimeDriftFile(workspace)
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  await writeFile(path.join(path.dirname(file), ".gitignore"), "*\n", { flag: "wx", mode: 0o600 }).catch(() => {})
  const temporary = `${file}.${randomUUID()}.tmp`
  await writeFile(temporary, JSON.stringify({ version: 1, records: next }), { mode: 0o600 })
  await rename(temporary, file).finally(() => rm(temporary, { force: true }))
}

// The records, oldest first; none for a missing or unreadable file.
export async function readRuntimeDrift(workspace) {
  const saved = await readFile(runtimeDriftFile(workspace), "utf8").then(JSON.parse).catch(() => undefined)
  return saved?.version === 1 && Array.isArray(saved.records)
    ? saved.records.filter((record) => typeof record?.reason === "string" && Number.isSafeInteger(record.last) && Number.isSafeInteger(record.count)) : []
}

// One line per record, newest first, as the toast and doctor say it.
export function runtimeDriftLines(records) {
  return records.toReversed().map((record) => `Runtime ${record.runtime ?? "of unknown version"} changed what NurelCode reads: ${record.reason} (${record.count} time${record.count === 1 ? "" : "s"}, last ${new Date(record.last).toISOString()}). `
    + `Check it with nurelcode runtime verify, or re-run ./setup.sh to use the pinned runtime ${RUNTIME.version}.`)
}
