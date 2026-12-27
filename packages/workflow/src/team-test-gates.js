import { isDeepStrictEqual } from "node:util"
import { alive, HOST, machineOf, otherBoot, provenHere, thisMachine } from "./lock.js"
import timers from "node:timers/promises"
import { processGroupGone, validCommandResult } from "./team-command.js"
import { processStarted } from "./processes.js"

// How waiters keep their place in line. A waiter refreshes seenAt on its claim every time it asks for
// its turn: between turns it pauses minMs, doubling up to maxMs while the head of the line stays the
// same, and while it waits for a machine slot it asks every seenMs. A waiting claim not seen for
// staleMs has no waiter left.
export const TEST_GATE_WAIT = { staleMs: 30000, seenMs: 5000, minMs: 100, maxMs: 1600 }

// This process's waiters, by claim: the head of the line at its last turn, its next pause, and the
// wake that ends that pause early.
const waiters = new Map()

async function readGates(store) {
  return validateTestGateRecord(await store.records("test-gates").read("active.json") ?? { version: 1, claims: [] })
}

export function validateTestGateRecord(record) {
  if (record.version !== 1 || !Array.isArray(record.claims) || record.claims.length > 512
    || new Set(record.claims.map((claim) => claim.id)).size !== record.claims.length
    || record.claims.some((claim) => !/^[a-f0-9]{32}$/.test(claim.id ?? "")
      || !/^(?:review|approval)-[a-f0-9]{32}$/.test(claim.reviewID ?? "") || !/^task-[a-f0-9]{32}$/.test(claim.taskID ?? "")
      || !/^[a-f0-9]{64}$/.test(claim.identityHash ?? "") || !["waiting", "running", "unknown"].includes(claim.state)
      || !Number.isSafeInteger(claim.limit) || claim.limit < 1 || claim.limit > 16
      || !Number.isSafeInteger(claim.ownerPID) || claim.ownerPID < 1
      || !Number.isSafeInteger(claim.requestedAt) || !Number.isSafeInteger(claim.deadlineAt)
      || claim.seenAt !== undefined && !Number.isSafeInteger(claim.seenAt) || claim.host !== undefined && typeof claim.host !== "string"))
    throw new Error("Damaged workspace test gate claims; reconcile before starting more tests")
  return record
}

// Called only inside the short store transaction that publishes the check's
// running record. Neither elapsed time nor a dead owner proves a shell stopped.
// Not ready (still waiting for a machine slot) answers whether the claim is first in
// line with room, and keeps it waiting there, so a crashed waiter is dropped as before.
export async function reserveTestGate(store, claim, { ready = true } = {}) {
  // The caller may still hold the input from before admission stamped its default host.
  if (await readReset(store, claim.id, { host: HOST, ...claim }))
    throw new Error("This exact test gate was reset by an operator; its old waiter cannot dispatch")
  const prior = await readGates(store)
  const now = Date.now()
  const kept = []
  for (const current of prior.claims) {
    // Waiting means no command was admitted. Its original task deadline fences the old waiter, and
    // one whose process ended or that stopped asking for its turn leaves the line; a waiter that was
    // only paused adds its claim back in its old place. Age never releases a running or unknown claim.
    if (current.state === "waiting" && (current.deadlineAt <= now || current.id !== claim.id
      && (!alive(current.ownerPID, current.host, current) || now - (current.seenAt ?? current.requestedAt) > TEST_GATE_WAIT.staleMs))) continue
    if (await readReset(store, current.id, current)) continue
    const check = current.state !== "waiting" && await store.records(`review-checks/${current.reviewID}`).read("test.json")
    const completed = check && [check, ...(check.previousAttempts ?? [])].find((attempt) => attempt.id === current.id
      && attempt.identityHash === current.identityHash && (validCommandResult(attempt.result)
        || attempt.status === "failed" && attempt.failureKind === "not-started" && attempt.code === "NUREL_COMMAND_NOT_STARTED"))
    if (!completed) kept.push(current)
  }
  // A new claim supersedes the older waiting claims of its review: a check that asks again under a
  // new gate id may have left its earlier claim behind when that claim's cleanup did not finish.
  const claims = kept.some((current) => current.id === claim.id)
    ? kept.map((item) => item.id === claim.id && item.state === "waiting" ? { ...item, seenAt: now } : item)
    : [...kept.filter((item) => item.state !== "waiting" || item.reviewID !== claim.reviewID || item.identityHash !== claim.identityHash
      || item.requestedAt > claim.requestedAt || item.requestedAt === claim.requestedAt && item.id > claim.id), { host: HOST, ...claim, state: "waiting", seenAt: now }]
  const current = claims.find((current) => current.id === claim.id)
  if (current.state !== "waiting") throw new Error("Test gate already has an active or unconfirmed command")
  const active = claims.filter((item) => item.state !== "waiting")
  const first = waitingLine(claims)[0]
  const available = first.id === claim.id && active.length < Math.min(claim.limit, ...active.map((item) => item.limit))
  const written = claims.map((item) => item.id === claim.id && available && ready ? { ...item, state: "running" } : item)
  await store.records("test-gates").write("active.json", { version: 1, claims: written })
  const waiter = waiters.get(claim.id)
  waiters.set(claim.id, { head: first.id, delayMs: waiter?.head === first.id ? waiter.delayMs : TEST_GATE_WAIT.minMs })
  wakeHead(written)
  return available
}

// A waiter's pause before it asks for its turn again (TEST_GATE_WAIT). A claim leaving the gate in
// this process ends the pause of the waiter first in line at once (wakeHead); a waiter in another
// process finds out at its next turn.
export async function waitForTestGate(id, { until, signal }) {
  signal?.throwIfAborted()
  const waiter = waiters.get(id) ?? { delayMs: TEST_GATE_WAIT.minMs }
  await new Promise((resolve, reject) => {
    const settle = (error) => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
      waiters.set(id, { ...waiter, delayMs: Math.min(TEST_GATE_WAIT.maxMs, waiter.delayMs * 2) })
      if (error) return reject(error)
      resolve()
    }
    const abort = () => settle(signal.reason)
    const timer = setTimeout(() => settle(), Math.max(1, Math.min(waiter.delayMs, until - Date.now())))
    signal?.addEventListener("abort", abort, { once: true })
    waiters.set(id, { ...waiter, wake: () => settle() })
  })
}

const waitingLine = (claims) => claims.filter((item) => item.state === "waiting").sort((a, b) => a.requestedAt - b.requestedAt || a.id.localeCompare(b.id))

// Ends the pause of this process's waiter first in line when the gate has room for it.
function wakeHead(claims) {
  const active = claims.filter((item) => item.state !== "waiting")
  const first = waitingLine(claims)[0]
  if (first && active.length < Math.min(first.limit, ...active.map((item) => item.limit))) waiters.get(first.id)?.wake?.()
}

// A caller's definitive command completion frees capacity even when its source
// changed and the result cannot authorize a merge. Unknown cleanup retains it.
export async function finishTestGate(store, id, { stopped, detail } = {}) {
  waiters.delete(id)
  const current = await readGates(store)
  if (!current.claims.some((claim) => claim.id === id)) return
  const claims = current.claims.flatMap((claim) => {
    if (claim.id !== id) return [claim]
    return stopped || claim.state === "waiting" ? [] : [{ ...claim, state: "unknown", detail: String(detail ?? "Command completion is unconfirmed").slice(0, 1000) }]
  })
  await store.records("test-gates").write("active.json", { version: 1, claims })
  wakeHead(claims)
}

export function inspectTestGates(store) {
  return store.withStoreLock(async () => (await readGates(store)).claims)
}

export function resetTestGate(store, { id, assumeStopped }) {
  if (!/^[a-f0-9]{32}$/.test(id ?? "") || assumeStopped !== true)
    throw new Error("Test gate reset requires an exact --test-gate ID from --test-gates and --assume-stopped")
  return store.withStoreLock(async () => {
    const records = store.records("test-gate-resets")
    const gates = await readGates(store)
    const claim = gates.claims.find((item) => item.id === id)
    const prior = await readReset(store, id, claim)
    if (prior) return prior
    if (!claim) throw new Error("Test gate not found; inspect team reconcile --test-gates")
    const record = { version: 1, id, claim, at: Date.now(), status: "operator-reset", commandCompletionVerified: false,
      detail: "Operator assumes the original command has stopped; no process was inspected or signalled and no passing evidence was created" }
    // The reset receipt comes first so a stale waiter cannot rejoin after a crash.
    await records.publish(`${id}.json`, record)
    const claims = gates.claims.filter((item) => item.id !== id)
    await store.records("test-gates").write("active.json", { version: 1, claims })
    wakeHead(claims)
    return record
  })
}

// A running claim whose owner process ended holds the gate until its command is known to have
// stopped. The owner mark proves it ended; the command's group must be empty on this machine,
// or its check must prove this machine booted since it ran, ending every process of that boot.
// runBoundedCommand starts each command as its group's leader; same-boot descendants that left that
// group are outside this proof, as they are outside a completed run's. The receipt carries the
// evidence and the vanished attempt, and the check goes back to where it stood before that attempt,
// so the task's gate runs again: a first attempt starts over, and a retry runs again after the same
// verified failure, which keeps the one retry. Resolves to those receipts, and to the dead owners'
// running claims that cannot be proven stopped, each with why.
export async function reconcileTestGates(store) {
  const claims = (await readGates(store)).claims.filter((claim) => claim.state === "running")
  const outcomes = await Promise.all(claims.map(async (claim) => {
    // A full live mark needs no check read. Older claims can borrow only the mark of
    // the same running attempt, never one from another owner or a changed check.
    if (["boot", "start", "machine"].every((key) => claim[key] !== undefined) && alive(claim.ownerPID, claim.host, claim)) return {}
    const check = await store.records(`review-checks/${claim.reviewID}`).read("test.json").catch(() => undefined)
    const owner = sameRun(claim, check) ? { ...check, ...claim } : claim
    if (alive(claim.ownerPID, owner.host, owner)) return {}
    // An earlier reset (an operator's, or one of these cut short) already decided this claim.
    const reset = await readReset(store, claim.id, claim)
    if (reset) return { receipt: await store.withStoreLock(() => moveOut(store, claim, reset)) }
    const earlier = otherBoot(check) === true
    const unprovenReason = unproven(claim, check)
    if (unprovenReason) return { stranded: { claim, reason: unprovenReason } }
    // A group still running after its owner ended is stopped here when its leader is provably the
    // command (killOrphanGroup); otherwise it holds the gate until it ends or an operator resets it.
    const killed = earlier || await processGroupGone(check.processGroupPID) ? false : await killOrphanGroup(check)
    if (typeof killed === "string") return { stranded: { claim, reason: killed } }
    const at = Date.now()
    // This unmarked PID look labels the evidence only; the full owner mark above
    // authorizes reconciliation. An unrelated process can now use the same number.
    const ownerProof = otherBoot(owner) === true ? "earlier-boot" : alive(claim.ownerPID, HOST) ? "identity-changed" : "ESRCH"
    return { receipt: await store.withStoreLock(async () => {
      if (!isDeepStrictEqual((await readGates(store)).claims.find((item) => item.id === claim.id), claim)
        || !isDeepStrictEqual(await store.records(`review-checks/${claim.reviewID}`).read("test.json"), check)) return
      return moveOut(store, claim, { version: 1, id: claim.id, claim, at, status: "owner-gone", commandCompletionVerified: true,
        evidence: { host: HOST, ownerPID: claim.ownerPID, owner: ownerProof, processGroupPID: Number.isSafeInteger(check.processGroupPID) ? check.processGroupPID : null, processGroup: earlier ? "earlier-boot" : killed ? "killed" : "ESRCH", at }, check,
        detail: killed ? "Its recorded owner ended while its command still ran: NurelCode stopped the command's process group (its leader's start matched the record) and saw it empty; no test evidence was created. The check runs again"
          : "Its recorded owner ended and its command was proven stopped by its boot identity or empty process group; no process was signalled and no test evidence was created. The check runs again" })
    }) }
  }))
  return { reconciled: outcomes.flatMap((outcome) => outcome.receipt?.status === "owner-gone" ? [outcome.receipt] : []),
    stranded: outcomes.flatMap((outcome) => outcome.stranded ? [outcome.stranded] : []) }
}

// Stops the process group of a gate command whose owner ended, as runBoundedCommand would have at its
// deadline: SIGTERM, then SIGKILL, then a wait for the group to empty. Only a group whose leader
// still runs with the start its check recorded is signalled; a pid is reused once its process ends,
// and a group whose leader left cannot be told from a later one. Resolves true once the group is
// gone, or why it was not stopped.
async function killOrphanGroup(check) {
  const group = check.processGroupPID
  const still = `its command's process group ${group} still answers`
  if (!Number.isSafeInteger(check.processGroupStart))
    return `${still}: its check record names no start for the command (an older NurelCode started it), so NurelCode cannot tell it from a process that reuses that number`
  const started = await processStarted(group).catch(() => undefined)
  // Two readings of one process may differ by a second (src/processes.js).
  if (!Number.isSafeInteger(started) || Math.abs(started - check.processGroupStart) > 1000)
    return `${still}, but its leader is no longer the command that started it (the command, or a process that reuses that number, may still run)`
  const stopped = async (name) => {
    try { process.kill(-group, name) } catch {}
    for (const until = Date.now() + 2000; Date.now() < until; await timers.setTimeout(50)) if (await processGroupGone(group)) return true
    return false
  }
  return await stopped("SIGTERM") || await stopped("SIGKILL") || `${still} after NurelCode sent it SIGTERM and SIGKILL`
}

// One running attempt, agreeing on every owner field that the claim recorded.
function sameRun(claim, check) {
  return check?.id === claim.id && check.identityHash === claim.identityHash && check.status === "running" && check.ownerPID === claim.ownerPID
    && ["host", "boot", "start", "started", "machine"].every((key) => claim[key] === undefined || claim[key] === check[key])
}

// Why command completion is unproven. A prior boot of this same machine ends every
// process of that boot, even when the check recorded no command group.
function unproven(claim, check) {
  if (!sameRun(claim, check)) return "its check record does not show this run as running under the same owner"
  if (!Number.isSafeInteger(check.processGroupPID) && otherBoot(check) !== true) return "its check record names no process group for the command (an older NurelCode started it, or its process ended as the command started)"
  if (check.host !== HOST || !thisMachine(check)) return `its command ran on ${check.host === undefined ? "an unrecorded host" : machineOf(check)}, not this machine`
  if (!provenHere(check)) return "its check record names no machine (an older NurelCode started it), so a process group gone here cannot show its command stopped: "
    + "another machine with this host name may run it"
  return undefined
}

// Under the store lock. The receipt comes first; then an owner-gone check goes back to where it
// stood before the vanished attempt, and the claim leaves the gate. A crash between these steps is
// finished by the next reconcile while the claim remains.
async function moveOut(store, claim, receipt) {
  const resets = store.records("test-gate-resets")
  const gates = await readGates(store)
  const current = gates.claims.find((item) => item.id === claim.id)
  if (!current || !sameClaim(current, claim)) return undefined
  const prior = await readReset(store, claim.id, current)
  if (!prior && current.state !== "running") return undefined
  const decided = prior ?? validateReset(receipt, claim.id, current)
  if (!prior) await resets.publish(`${claim.id}.json`, decided)
  const folder = store.records(`review-checks/${claim.reviewID}`)
  const check = await folder.read("test.json")
  const previous = check?.previousAttempts ?? []
  if (decided.status === "owner-gone" && sameRun(decided.claim, check))
    await (previous.length ? folder.write("test.json", { ...previous[0], previousAttempts: [] }) : folder.remove("test.json"))
  const claims = gates.claims.filter((item) => item.id !== claim.id)
  await store.records("test-gates").write("active.json", { version: 1, claims })
  wakeHead(claims)
  return decided
}

// A receipt is a durable decision about one admitted command, never just a truthy file. Damaged
// receipts stay in place and block admission; replacing them would erase the unresolved decision.
async function readReset(store, id, claim) {
  const record = await store.records("test-gate-resets").read(`${id}.json`)
  return record === undefined ? undefined : validateReset(record, id, claim)
}

function validateReset(record, id, claim) {
  const error = new Error(`Damaged workspace test gate reset receipt ${id}; gate retained. Inspect test-gate-resets/${id}.json before reconciling`)
  if (!record || typeof record !== "object" || Array.isArray(record) || record.version !== 1 || record.id !== id || !record.claim
    || !Number.isSafeInteger(record.at) || record.at < 1 || typeof record.detail !== "string"
    || !["operator-reset", "owner-gone"].includes(record.status) || record.commandCompletionVerified !== (record.status === "owner-gone")) throw error
  validateTestGateRecord({ version: 1, claims: [record.claim] })
  if (record.claim.id !== id || claim && !sameClaim(record.claim, claim)) throw error
  if (record.status === "operator-reset") return record
  const check = record.check
  const evidence = record.evidence
  if (record.claim.state !== "running" || !sameRun(record.claim, check) || !evidence || evidence.host !== check.host || typeof evidence.host !== "string"
    || evidence.ownerPID !== record.claim.ownerPID || evidence.at !== record.at
    || !["ESRCH", "identity-changed", "earlier-boot"].includes(evidence.owner) || !["ESRCH", "killed", "earlier-boot"].includes(evidence.processGroup)
    || evidence.processGroupPID !== (Number.isSafeInteger(check.processGroupPID) ? check.processGroupPID : null)
    || evidence.processGroupPID !== null && (!Number.isSafeInteger(evidence.processGroupPID) || evidence.processGroupPID < 1)
    || ["ESRCH", "killed"].includes(evidence.processGroup) && evidence.processGroupPID === null) throw error
  return record
}

// State, heartbeat and a cleanup detail can change after publication; the admission cannot.
function sameClaim(a, b) {
  return ["id", "reviewID", "taskID", "identityHash", "ownerPID", "host", "boot", "start", "started", "machine", "limit", "requestedAt", "deadlineAt"].every((key) => a[key] === b[key])
}
