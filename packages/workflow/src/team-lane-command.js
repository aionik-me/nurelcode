import path from "node:path"
import { completeLane, laneFile, laneSetAsideCommand, readLane, sweepLane } from "./team-transport.js"
import { logTeam } from "./team-log.js"

// Standalone operator commands use durable metadata, never another process's
// empty native status map as proof that an old request has stopped.
export function quarantinedLanes(store) {
  return store.withStoreLock(async (transaction) => {
    const found = []
    for (const name of (await store.records("lanes").list({ namesOnly: true })).filter((name) => /^[a-f0-9]{64}\.json$/.test(name))) {
      const inspected = await Promise.resolve().then(async () => {
        const raw = await transaction.readRecord(`lanes/${name}`)
        if (typeof raw?.key !== "string" || laneFile(raw.key) !== `lanes/${name}`)
          throw new Error("Invalid generation lane filename")
        return { lane: sweepLane(await readLane(transaction, raw.key)) }
      }).catch((error) => ({ error: String(error?.message ?? error).slice(0, 300) }))
      if (inspected.error) {
        found.push({ file: name, status: "damaged", detail: inspected.error, setAside: laneSetAsideCommand(name) })
        continue
      }
      const lane = inspected.lane
      const leases = lane.leases.filter((entry) => entry.state === "unknown")
      // lastCheck: what the last automatic check of a slots lane found missing (src/team-reminders.js laneSettled).
      if (leases.length) found.push({ lane: lane.key, baseURL: lane.baseURL, slot: lane.slot, reconcile: lane.reconcile,
        ...lane.lastReconcileError ? { lastCheck: lane.lastReconcileError } : {},
        leases: leases.map((entry) => ({ token: entry.token, sessionID: entry.sessionID, taskID: entry.taskID,
          directory: entry.directory, modelReference: entry.modelReference, pid: entry.pid,
          nativeUserID: entry.nativeUserID, nativeAssistantID: entry.nativeAssistantID, reason: entry.outcome })) })
    }
    return found
  })
}

export async function resetGenerationLane(store, { lane: key, token, assumeStopped }) {
  if (assumeStopped !== true) throw new Error("Lane reset requires --assume-stopped; remote completion is unproven")
  if (typeof key !== "string" || !key || key.length > 1024 || typeof token !== "string"
    || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(token))
    throw new Error("Lane reset requires an exact --lane key and --token UUID from --lanes")
  const result = await store.withStoreLock(async (transaction) => {
    const lane = await readLane(transaction, key)
    if (!lane) throw new Error("Generation lane not found; inspect team reconcile --lanes")
    const completed = lane.completed.find((entry) => entry.token === token)
    if (completed) return { lane: key, token, status: "already-settled", outcome: completed.outcome }
    // Normalize a copy for dead-owner discovery, but persist only this token's
    // settlement. Sibling leases, queue entries and task budgets stay intact.
    const lease = sweepLane(structuredClone(lane)).leases.find((entry) => entry.token === token)
    if (!lease || lease.state !== "unknown") throw new Error("Only an exact quarantined (unknown) generation can be reset")
    const outcome = "operator reset (remote completion unproven)"
    await completeLane(transaction, lane, lease, outcome)
    return { lane: key, token, status: "reset", outcome, remoteCompletionVerified: false, lease }
  })
  if (result.status !== "reset") return result
  // The user's decision, with who made it and when (the entry's time), on the team timeline.
  const lease = result.lease
  await logTeam(store.directory, { type: "note", ...lease.taskID ? { task: lease.taskID } : {}, from: "user",
    detail: `The user reset ${lease.taskID ? `task ${lease.taskID}'s` : `session ${lease.sessionID}'s`} model request ${token} on lane ${key} with --assume-stopped: they assume it stopped; NurelCode did not verify that the server stopped generating it` })
  return { lane: key, token, status: "reset", outcome: result.outcome, remoteCompletionVerified: false }
}

// A lane record that cannot be read stops every request on its server and may hide quarantined work
// there, so it is never guessed at. Once the user has made sure nothing runs on that server
// (--assume-stopped), it is set aside (src/team-store.js setAsideRecord): its bytes kept, the lane starts
// empty. Named by its key, or by the file --lanes lists, for a record whose key cannot be read.
export async function setAsideLane(store, { lane, assumeStopped }) {
  if (assumeStopped !== true) throw new Error("Setting a lane record aside requires --assume-stopped: make sure nothing runs on that server first")
  if (typeof lane !== "string" || !lane || lane.length > 1024) throw new Error("Lane set-aside requires an exact --lane key, or the damaged file --lanes lists")
  const file = /^[a-f0-9]{64}\.json$/.test(lane) ? lane : path.basename(laneFile(lane))
  const result = await store.setAsideRecord("lanes", file, async (transaction) => {
    const failure = await Promise.resolve().then(async () => {
      const raw = await transaction.readRecord(`lanes/${file}`)
      if (typeof raw?.key !== "string" || laneFile(raw.key) !== `lanes/${file}`) throw new Error("Invalid generation lane filename")
      await readLane(transaction, raw.key)
    }).then(() => undefined, (error) => error)
    if (!failure) throw new Error(`Generation lane ${lane} can be read, so it stays; reset one quarantined request with --token (team reconcile --lanes lists them)`)
    return failure
  }, { label: "generation lane record" })
  return { lane, status: "set aside", detail: `its record could not be read (${result.reason}); kept as ${result.target}` }
}
