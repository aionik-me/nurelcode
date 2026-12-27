import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import { withLock } from "./lock.js"

// The media jobs a project asked a gateway for and has not collected yet, by what was asked: a job's
// Idempotency-Key is kept here before it is sent, so the same request asked again (after NurelCode
// restarted mid-render, or a tool call that was stopped) carries the same key and the gateway answers
// with the job it already made or is making, instead of rendering it again. A collected job's entry is
// done: asking the same thing again after that is a new take, with a new key. Kept a day, as the
// gateway keeps keys. In the project at .nurel/media-jobs.json.

const KEEP_MS = 23 * 3600000

const FILE = (workspace) => path.join(workspace, ".nurel", "media-jobs.json")

/** What a request is, for the journal: its route and body, hashed. */
export function requestHash(route, body) {
  return createHash("sha256").update(route).update("\0").update(JSON.stringify(body)).digest("hex").slice(0, 32)
}

/**
 * The Idempotency-Key for a request (hash: requestHash) in workspace: the one kept for it when it was
 * asked before and not collected, else a new one, kept. { key, resumed }.
 */
export async function jobKey(workspace, hash) {
  return change(workspace, (jobs) => {
    const kept = jobs[hash]
    if (kept && !kept.done && Date.now() - kept.at < KEEP_MS) return { key: kept.key, resumed: true }
    const key = randomUUID()
    jobs[hash] = { key, at: Date.now() }
    return { key, resumed: false }
  })
}

/** Marks a request's job collected (or given up): the same request asked again is a new job. */
export async function jobDone(workspace, hash) {
  await change(workspace, (jobs) => {
    if (jobs[hash]) jobs[hash].done = Date.now()
  }).catch(() => {})
}

async function change(workspace, update) {
  const file = FILE(workspace)
  await mkdir(path.dirname(file), { recursive: true })
  return withLock(file, async () => {
    const text = await readFile(file, "utf8").catch(() => "{}")
    const read = (() => { try { return JSON.parse(text) } catch { return {} } })()
    const jobs = Object.fromEntries(Object.entries(read && typeof read === "object" ? read : {}).filter(([, item]) => Date.now() - Number(item?.at) < KEEP_MS))
    const result = update(jobs)
    const temporary = `${file}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`
    await writeFile(temporary, JSON.stringify(jobs), { mode: 0o600 })
    await rename(temporary, file)
    return result
  }, { timeoutMs: 30000, operation: "media jobs" })
}
