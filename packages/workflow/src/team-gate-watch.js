import { createHash } from "node:crypto"
import path from "node:path"
import { sendMail } from "./team-mail.js"
import { logTeam } from "./team-log.js"
import { passingGateRuns } from "./team-stats.js"
import { milliseconds, readStartCost, slowStarts, startCostLine } from "./start-cost.js"
import { reconcileTestGates } from "./team-test-gates.js"

const MINUTE = 60000

// A merge-gate test run is reported to main once it has run `factor` times the usual run (the
// median command time of the last 20 passing gate runs in this workspace) and at least floorMs;
// with fewer than minHistory passing runs to go by, after unknownMs. ceilingMs caps the limit: a run
// that holds every other task's merge for two hours is reported even where that is usual, since the
// usual can itself be the problem (a suite slowed by program starts takes hours every time). A task
// waiting for the gate longer than the same limit is reported too.
export const GATE_WATCH = { factor: 3, floorMs: 15 * MINUTE, unknownMs: 30 * MINUTE, ceilingMs: 120 * MINUTE, minHistory: 3 }

// durations: the command times of recent passing gate runs (passingGateRuns).
export function gateLimit(durations) {
  const usualMs = durations.length >= GATE_WATCH.minHistory ? median(durations) : undefined
  return { usualMs, runs: durations.length,
    limitMs: usualMs === undefined ? GATE_WATCH.unknownMs : Math.min(GATE_WATCH.ceilingMs, Math.max(GATE_WATCH.floorMs, GATE_WATCH.factor * usualMs)) }
}

// samples: the gate queue and the machine's free heavy-command slots, taken about once a minute by
// the watch ({ at, waiting, free }). The queue is regularly longer than one when half or more of the
// last half hour's samples, six at least, had two or more tasks waiting while a slot was free. The
// suggestion adds the typical extra demand that the free slots can take, never past the machine's
// heavy slots (each gate test holds one) or the setting's maximum of 16. Undefined: no change helps.
export function suggestConcurrency({ samples, current, heavySlots, now = Date.now() }) {
  const recent = samples.filter((sample) => sample.at > now - 30 * MINUTE && sample.at <= now)
  const backed = recent.filter((sample) => sample.waiting > 1 && sample.free > 0)
  if (recent.length < 6 || backed.length * 2 < recent.length) return undefined
  const extra = Math.floor(Math.min(median(backed.map((sample) => sample.waiting)), median(backed.map((sample) => sample.free))))
  const value = Math.min(16, heavySlots, current + extra)
  return value > current ? value : undefined
}

// The root's watch over its workspace's merge gate (src/team-test-gates.js). check() runs on the
// root's sweeps and reads one small record, the gate's claims; only once a claim has waited or run
// for floorMs does it read the gate's history. A notice is kept under gate-watch/, keyed by the claim
// holding the gate (the longest run, or the first in line when none runs), so each run is told once
// across sweeps, reloads and roots. A queue that backs up behind a run that is not slow is told at
// most once per limit, and only for a run not told yet; that run turning slow later is told again.
// Every coordinator with a task in the gate gets the notice as urgent team mail once it is attached
// (src/team-attach.js); until then it waits in the record. check() resolves to the coordinators it
// mailed, for the root to wake. startCost: the launch's program start measurement (src/start-cost.js).
const RESTART_GRACE_MS = 5 * MINUTE

export function createGateWatch({ store, machine, startCost, now = Date.now, platform = process.platform }) {
  // Right after a restart the gates a previous process left start again within seconds, so a
  // queue is not told in a watch's first RESTART_GRACE_MS: it once woke main for nothing.
  const memory = { samples: [], history: undefined, pending: undefined, started: now() }
  const records = store.records("gate-watch")
  const sample = async (claims, at) => {
    if (memory.samples.length && at - memory.samples.at(-1).at < MINUTE) return
    const waiting = claims.filter((claim) => claim.state === "waiting").length
    // The machine's slots matter only while tasks queue.
    const pool = waiting > 1 ? await machine?.peek().catch(() => undefined) : undefined
    memory.samples = [...memory.samples.filter((item) => at - item.at < 60 * MINUTE), { at, waiting, free: pool ? pool.size - pool.running.length : 0 }]
  }
  const assess = async (claims, at) => {
    if (!claims.some((claim) => at - claim.requestedAt >= GATE_WATCH.floorMs)) return
    if (!memory.history || at - memory.history.at >= 10 * MINUTE) memory.history = { at, durations: await passingGateRuns(store) }
    const limit = gateLimit(memory.history.durations)
    const runs = await gateRuns(store, claims, at)
    const waiting = claims.filter((claim) => claim.state === "waiting").sort((left, right) => left.requestedAt - right.requestedAt)
    const slow = runs[0]?.elapsedMs > limit.limitMs
    if (!slow && (at - memory.started < RESTART_GRACE_MS || !waiting.some((claim) => at - claim.requestedAt > limit.limitMs))) return
    const holder = runs[0]?.claim ?? waiting[0]
    // A run whose process ended was told as such (reconcile below), with what frees the gate.
    if (await records.read(`${holder.id}-owner-gone.json`).catch(() => undefined)) return
    const key = slow ? holder.id : `${holder.id}-queue`
    if (await records.read(`${key}.json`).catch(() => undefined)) return
    if (!slow && (await records.read(`${holder.id}.json`).catch(() => undefined) || at - ((await records.read("latest.json").catch(() => undefined))?.at ?? 0) < limit.limitMs)) return
    const pool = await machine?.peek().catch(() => undefined)
    const current = Math.min(...claims.map((claim) => claim.limit))
    const notice = await composeNotice({ store, key, kind: slow ? "slow" : "queue", claims, runs, waiting, limit, at, platform, pool, current,
      starts: startCost ? await readStartCost(startCost) : undefined,
      suggestion: pool ? suggestConcurrency({ samples: memory.samples, current, heavySlots: pool.size, now: at }) : undefined })
    const published = await store.withStoreLock(async () => {
      if (await records.read(`${key}.json`)) return false
      await records.publish(`${key}.json`, notice)
      await records.write("latest.json", notice)
      return true
    })
    if (!published) return
    memory.pending?.add(key)
    await logTeam(store.directory, { type: "note", task: notice.taskID, from: "root", detail: notice.summary })
  }
  // Notices with a coordinator still to tell, found once per root; older ones are removed.
  const pendingNotices = async () => {
    const names = (await records.list({ namesOnly: true }).catch(() => [])).filter((name) => name !== "latest.json")
    const found = await Promise.all(names.map(async (name) => {
      const notice = await records.read(name).catch(() => undefined)
      if (!Number.isSafeInteger(notice?.at) || now() - notice.at > 30 * 24 * 60 * MINUTE) return records.remove(name).catch(() => undefined)
      return Object.values(notice.coordinators ?? {}).some((entry) => entry.status === "pending") ? name.slice(0, -5) : undefined
    }))
    return new Set(found.filter(Boolean))
  }
  // A failed send is tried on two more sweeps. The delivery key keeps a retry, or another root,
  // from sending it twice.
  const send = async (sessionID, entry, notice) => {
    const sent = await Promise.resolve().then(async () => sendMail(store, await store.actor((await store.task(entry.taskID)).coordinator),
      { to: "coordinator", intent: "finding", urgent: true, body: notice.body },
      { noticeTask: entry.taskID, deliveryKey: createHash("sha256").update(`gate-watch:${notice.key}:${sessionID}`).digest("hex"),
        // Sent only while what it tells of is still in the gate.
        beforeSend: async () => ((await store.records("test-gates").read("active.json"))?.claims ?? []).some((claim) => claim.id === notice.claimID) }))
      .catch((error) => ({ error }))
    if (sent.id) return { status: "sent", messageID: sent.id }
    const tries = (entry.tries ?? 0) + 1
    return { status: tries >= 3 ? "failed" : "pending", tries, detail: String(sent.error?.message ?? sent.reason ?? "not delivered").slice(0, 300) }
  }
  const deliver = async (attached) => {
    memory.pending ??= await pendingNotices()
    const mailed = new Set()
    // A gate record that cannot be read says nothing of the queues: this pass is skipped rather than
    // every pending queue notice dropped as gone, which would never reach the coordinator.
    const active = await store.records("test-gates").read("active.json").then((record) => ({ record }), (error) => ({ error }))
    if (active.error) return mailed
    const claims = active.record?.claims ?? []
    for (const key of [...memory.pending]) {
      const notice = await records.read(`${key}.json`).catch(() => undefined)
      if (notice?.kind === "queue" && now() - memory.started < RESTART_GRACE_MS) continue
      // Whatever it told of (a queue, a slow run, a run whose owner ended) has left the gate: the task is
      // ready, merged or replaced, and main is not told to act on it.
      if (notice && !claims.some((claim) => claim.id === notice.claimID)) {
        await store.withStoreLock(async () => {
          const saved = await records.read(`${key}.json`)
          if (saved) await records.write(`${key}.json`, { ...saved, coordinators: Object.fromEntries(Object.entries(saved.coordinators ?? {})
            .map(([sessionID, entry]) => [sessionID, entry.status === "pending" ? { ...entry, status: "dropped", detail: `the ${notice.kind === "queue" ? "queue" : "run"} it told of had gone` } : entry])) })
        })
        memory.pending.delete(key)
        continue
      }
      for (const [sessionID, entry] of Object.entries(notice?.coordinators ?? {}).filter(([sessionID, entry]) => entry.status === "pending" && attached(sessionID))) {
        const outcome = await send(sessionID, entry, notice)
        await store.withStoreLock(async () => {
          const saved = await records.read(`${key}.json`)
          if (saved?.coordinators?.[sessionID]?.status !== "pending") return
          await records.write(`${key}.json`, { ...saved, coordinators: { ...saved.coordinators, [sessionID]: { ...saved.coordinators[sessionID], ...outcome } } })
        })
        if (outcome.status === "sent") mailed.add(sessionID)
      }
      const saved = await records.read(`${key}.json`).catch(() => undefined)
      if (!Object.values(saved?.coordinators ?? {}).some((entry) => entry.status === "pending")) memory.pending.delete(key)
    }
    return mailed
  }
  // attached(sessionID): whether that coordinator is attached now.
  const check = async ({ attached }) => {
    const at = now()
    const claims = await activeClaims(store)
    await sample(claims, at)
    await assess(claims, at)
    return deliver(attached)
  }
  // On root start and on each sweep, before the root resumes reviews: a gate run whose NurelCode
  // process ended leaves the gate by itself when its command provably stopped, and its task's check
  // runs again (reconcileTestGates). One that cannot be proven stays, and is told once, like the
  // notices above, with the command that frees it.
  const reconcile = async () => {
    const outcome = await reconcileTestGates(store)
    for (const receipt of outcome.reconciled)
      await logTeam(store.directory, { type: "note", task: receipt.claim.taskID, from: "root", detail: `The merge gate freed the gate test of task ${receipt.claim.taskID}: its recorded NurelCode owner had ended and its command was proven stopped, so the test runs again` })
    for (const stranded of outcome.stranded) {
      const key = `${stranded.claim.id}-owner-gone`
      if (await records.read(`${key}.json`).catch(() => undefined)) continue
      const notice = await composeOwnerGone({ store, key, ...stranded, claims: await activeClaims(store), at: now() })
      const published = await store.withStoreLock(async () => {
        if (await records.read(`${key}.json`)) return false
        await records.publish(`${key}.json`, notice)
        await records.write("latest.json", notice)
        return true
      })
      if (!published) continue
      memory.pending?.add(key)
      await logTeam(store.directory, { type: "note", task: notice.taskID, from: "root", detail: notice.summary })
    }
  }
  return { check, reconcile }
}

// What nurelcode doctor and team stats report of the gate: the usual run and the limit the watch
// uses, the longest current run, and the queue.
export async function gateHealth(store, { now = Date.now() } = {}) {
  const claims = await activeClaims(store)
  const runs = await gateRuns(store, claims, now)
  const task = runs[0] && await store.task(runs[0].claim.taskID).catch(() => undefined)
  // Merges that wait on uncommitted work in the main checkout (src/team-checkout.js).
  const queue = store.records("integration-queue")
  const dirty = (await Promise.all((await queue.list({ namesOnly: true }).catch(() => [])).map((name) => queue.read(name).catch(() => undefined))))
    .filter((request) => request?.status === "dirty")
  const operation = dirty.find((request) => request.checkout?.kind === "operation")
  return { ...gateLimit(await passingGateRuns(store)), running: runs.length, waiting: claims.length - runs.length,
    ...(dirty.length ? { blocked: { waiting: dirty.length, detail: (operation ?? dirty[0]).detail, ...(operation ? { operation: true } : {}) } } : {}),
    concurrency: claims.length ? Math.min(...claims.map((claim) => claim.limit)) : undefined,
    longest: runs[0] ? { taskID: runs[0].claim.taskID, agent: task?.agent, elapsedMs: runs[0].elapsedMs, state: runs[0].claim.state } : undefined }
}

// starts: a program start measurement (src/start-cost.js); gate: gateHealth, when the project has a team.
export function formatHealth({ starts, gate }) {
  return ["Health",
    `  Program starts: ${starts ? startCostLine(starts) : "not measured"}`,
    ...(gate ? [
      `  Gate median: ${gate.usualMs === undefined ? `not known yet (${gate.runs} of ${GATE_WATCH.minHistory} passing runs recorded)` : `${span(gate.usualMs)} over the last ${gate.runs} passing runs`}; main is told of a gate run after ${span(gate.limitMs)}`,
      `  Longest current gate run: ${gate.longest ? `${span(gate.longest.elapsedMs)} (${gate.longest.agent ?? "a coder"}, ${gate.longest.taskID}${gate.longest.state === "unknown" ? ", completion unconfirmed" : ""})` : "none"}`,
      `  Gate queue: ${gate.waiting} waiting, ${gate.running} running${gate.concurrency ? `, ${gate.concurrency} at a time` : ""}`,
      ...(gate.blocked ? [`  Merges: ${gate.blocked.waiting} ready task${gate.blocked.waiting === 1 ? " waits" : "s wait"} on the main checkout${gate.blocked.operation ? "" : " (other tasks keep merging)"}: ${gate.blocked.detail ?? "the main checkout refused the merge"}`] : [])] : []),
    ""].join("\n")
}

// Read without the store lock: the watch only looks, and the record is always replaced whole.
async function activeClaims(store) {
  const record = await store.records("test-gates").read("active.json").catch(() => undefined)
  return record?.version === 1 && Array.isArray(record.claims) ? record.claims.filter((claim) => /^[a-f0-9]{32}$/.test(claim?.id ?? "")
    && /^task-[a-f0-9]{32}$/.test(claim.taskID ?? "") && Number.isSafeInteger(claim.requestedAt) && Number.isSafeInteger(claim.limit)) : []
}

// The claims holding the gate (running, or with their command's completion unconfirmed), longest
// first, each with how long its command has run: from its running check record, or from its
// request when that cannot be read.
async function gateRuns(store, claims, at) {
  const runs = await Promise.all(claims.filter((claim) => claim.state !== "waiting").map(async (claim) => {
    const check = /^(?:review|approval)-[a-f0-9]{32}$/.test(claim.reviewID ?? "") ? await store.records(`review-checks/${claim.reviewID}`).read("test.json").catch(() => undefined) : undefined
    return { claim, elapsedMs: at - (check?.id === claim.id && Number.isSafeInteger(check.startedAt) ? check.startedAt : claim.requestedAt),
      ...(typeof check?.plan?.command === "string" ? { command: check.plan.command } : {}) }
  }))
  return runs.sort((left, right) => right.elapsedMs - left.elapsedMs)
}

// The notice main reads (body) and the user sees (title, summary, causes), with the numbers behind
// it: what holds the gate and for how long against the usual run, the queue, and the likely causes
// (program starts measured at launch, the machine's heavy-command slots, the test command itself),
// then what main can do. coordinators: each coordinator with a task in the gate, by session, with
// the task the notice is mailed about.
async function composeNotice({ store, key, kind, claims, runs, waiting, limit, at, platform, pool, current, starts, suggestion }) {
  const tasks = new Map(await Promise.all([...new Set(claims.map((claim) => claim.taskID))].map(async (id) => [id, await store.task(id).catch(() => undefined)])))
  const holder = runs[0]?.claim ?? waiting[0]
  const task = tasks.get(holder.taskID)
  const name = (claim) => `${tasks.get(claim.taskID)?.agent ?? "a coder"}'s task ${claim.taskID} ("${(tasks.get(claim.taskID)?.title ?? "").replace(/\s+/g, " ").slice(0, 200)}")`
  const usual = limit.usualMs === undefined ? `no passing gate run is recorded here yet to compare with, so main is told after ${span(limit.limitMs)}`
    : `its passing runs here usually take ${span(limit.usualMs)} (the median of the last ${limit.runs}), so main is told after ${span(limit.limitMs)}`
  const queue = waiting.length ? `${waiting.length} task${waiting.length === 1 ? " waits" : "s wait"} for the gate (the oldest for ${span(at - waiting[0].requestedAt)}), and the workspace runs ${current} gate test${current === 1 ? "" : "s"} at a time (team.testConcurrency).`
    : "No other task waits for the gate."
  const head = kind === "slow"
    ? `Automatic team notice: the pre-merge test gate is slow. The gate test of ${name(holder)} has ${holder.state === "unknown" ? "held the gate, its command's completion unconfirmed," : "run"} for ${span(runs[0].elapsedMs)} (since ${clock(at - runs[0].elapsedMs)}); ${usual}. ${queue}`
    : `Automatic team notice: tasks are queueing for the pre-merge test gate. ${queue} ${runs.length ? `Running now: the gate test of ${name(holder)}, for ${span(runs[0].elapsedMs)}; ${usual}.` : `No gate test is running: ${name(holder)}, first in line, waits for one of the machine's heavy-command slots.`}`
  const slowStart = starts && slowStarts(starts).length > 0
  const busy = pool && (pool.running.length >= pool.size || pool.waiting.length > 0)
  // A tiered gate runs its plan's command, which may be fewer tests than the full suite.
  const command = runs[0]?.command ?? task?.snapshot?.team?.test
  const causes = [
    ...(starts ? [slowStart ? `Slow program starts: at launch (${clock(starts.at)}) ${startCostLine(starts)}, where under 50 ms is usual. The test command pays this for every process it starts. NurelCode already puts Apple's git first on the PATH of the commands it runs${platform === "darwin" ? "; adding the user's terminal app under System Settings > Privacy & Security > Developer Tools stops macOS checking each start" : ""}.`
      : `Program starts are normal (${startCostLine(starts)} at launch, ${clock(starts.at)}), so they are not the cause.`] : []),
    ...(pool ? [`Machine heavy-command slots: ${pool.running.length} of ${pool.size} in use${pool.waiting.length ? `, ${pool.waiting.length} command${pool.waiting.length === 1 ? "" : "s"} waiting for one` : ""}${pool.running.length ? ` (${pool.running.slice(0, 3).map((entry) => `${entry.command} in ${entry.project ? path.basename(entry.project) : "a project"} for ${span(at - entry.startedAt)}`).join("; ")})` : ""}.${busy ? " Gate tests wait for these slots, as do coders' heavy commands." : ""}`] : []),
    ...(command ? [`The test command itself: \`${command.replace(/\s+/g, " ").slice(0, 300)}\`. ${limit.usualMs === undefined ? "With no passing run to compare, check how long it takes when run by hand." : "Check whether it now hangs, waits for input, a server or a lock, or starts far more processes than before."}`] : []),
  ]
  const free = pool ? pool.size - pool.running.length : 0
  const steps = [
    ...(suggestion ? [`Raise team.testConcurrency from ${current} to ${suggestion}: in the last half hour tasks regularly queued for the gate while ${free} of the machine's ${pool.size} heavy slots were free. Ask the user to run \`nurelcode team set --test-concurrency ${suggestion}\`; tasks started afterwards use it.`]
      : waiting.length ? [`If tasks keep queueing, a higher team.testConcurrency runs more gate tests at once: \`nurelcode team set --test-concurrency N\`, at most the machine's ${pool ? `${pool.size} ` : ""}heavy slots; tasks started afterwards use it.`] : []),
    "Check `nurelcode team stats` (or workflow_team_stats) for how many gate minutes each task cost.",
    ...(kind === "slow" && holder.state === "unknown" ? [`Its command's completion is unconfirmed: once the user has made sure it stopped, \`nurelcode team reconcile --test-gate ${holder.id} --assume-stopped\` frees the gate.`]
      : kind === "slow" ? [`If the run is stuck, cancel its task with workflow_task_cancel and start a replacement from its branch${task?.branch ? ` ${task.branch}` : ""}; the gate frees its turn once the command stops.`] : []),
    "Have coders run workflow_task_test on their final commit before they submit: the gate reuses a passing run on that exact commit instead of running the tests again.",
    "Tell the user what you found and what you suggest.",
  ]
  const title = kind === "slow" ? "Merge gate slow" : "Merge gate backed up"
  const summary = kind === "slow"
    ? `${title}: ${task?.agent ?? "a coder"}'s gate test has run ${span(runs[0].elapsedMs)} (usual ${limit.usualMs === undefined ? "unknown" : span(limit.usualMs)}); ${waiting.length} task${waiting.length === 1 ? "" : "s"} waiting`
    : `${title}: ${waiting.length} tasks waiting, the oldest for ${span(at - waiting[0].requestedAt)}${runs.length ? ` (usual run ${limit.usualMs === undefined ? "unknown" : span(limit.usualMs)})` : ", no gate test running"}`
  const worst = starts && slowStarts(starts).toSorted((left, right) => right.ms - left.ms)[0]
  const coordinators = Object.fromEntries([holder, ...waiting, ...runs.map((run) => run.claim)].map((claim) => tasks.get(claim.taskID)).filter(Boolean).toReversed()
    .map((item) => [item.coordinator.sessionID, { taskID: item.id, status: "pending", tries: 0 }]))
  return { version: 1, key, kind, claimID: holder.id, taskID: holder.taskID, at, title, summary,
    causes: [...(worst ? [`Program starts are slow: ${worst.name} takes ${milliseconds(worst.ms)} per start`] : []),
      ...(busy ? [`Machine heavy slots: ${pool.running.length} of ${pool.size} in use${pool.waiting.length ? `, ${pool.waiting.length} waiting` : ""}`] : []),
      ...(suggestion ? [`Suggested team.testConcurrency: ${suggestion} (now ${current})`] : [])],
    body: `${head}\n\nLikely causes:\n${causes.map((line) => `- ${line}`).join("\n")}\n\nNext steps:\n${steps.map((line) => `- ${line}`).join("\n")}`,
    coordinators }
}

// The notice for a gate run whose NurelCode process ended while NurelCode cannot prove its command
// stopped (reason): what holds the gate, the queue behind it, and the operator reset that frees it.
async function composeOwnerGone({ store, key, claim, reason, claims, at }) {
  const waiting = claims.filter((item) => item.state === "waiting").sort((left, right) => left.requestedAt - right.requestedAt)
  const tasks = new Map(await Promise.all([...new Set([claim, ...waiting].map((item) => item.taskID))].map(async (id) => [id, await store.task(id).catch(() => undefined)])))
  const task = tasks.get(claim.taskID)
  const check = await store.records(`review-checks/${claim.reviewID}`).read("test.json").catch(() => undefined)
  const startedAt = check?.id === claim.id && Number.isSafeInteger(check.startedAt) ? check.startedAt : claim.requestedAt
  const command = task?.snapshot?.team?.test
  const queue = waiting.length ? `${waiting.length} task${waiting.length === 1 ? " waits" : "s wait"} for the gate (the oldest for ${span(at - waiting[0].requestedAt)}).` : "No other task waits for the gate yet."
  const title = "Merge gate stuck"
  const summary = `${title}: ${task?.agent ?? "a coder"}'s gate test lost its NurelCode process and may still run; ${waiting.length} task${waiting.length === 1 ? "" : "s"} waiting`
  const steps = [
    `Ask the user to make sure the command no longer runs${command ? ` (\`${command.replace(/\s+/g, " ").slice(0, 300)}\` in ${check?.directory ?? "the task's review checkout"})` : ""}, then to run \`nurelcode team reconcile --test-gate ${claim.id} --assume-stopped\`. That frees the gate for the waiting tasks.`,
    `The reset records the user's assumption and no test result, so this task's own check stays unconfirmed: cancel it with workflow_task_cancel and start a replacement from its branch${task?.branch ? ` ${task.branch}` : ""}.`,
    "Tell the user what you found and what you suggest.",
  ]
  const coordinators = Object.fromEntries([claim, ...waiting].map((item) => tasks.get(item.taskID)).filter(Boolean).toReversed()
    .map((item) => [item.coordinator.sessionID, { taskID: item.id, status: "pending", tries: 0 }]))
  return { version: 1, key, kind: "owner-gone", claimID: claim.id, taskID: claim.taskID, at, title, summary, causes: [`NurelCode cannot prove the command stopped: ${reason}`],
    body: `Automatic team notice: the pre-merge test gate is held by a run whose recorded NurelCode owner (pid ${claim.ownerPID}) has ended. The gate test of ${task?.agent ?? "a coder"}'s task ${claim.taskID} ("${(task?.title ?? "").replace(/\s+/g, " ").slice(0, 200)}") started at ${clock(startedAt)}, and NurelCode cannot prove its command stopped: ${reason}. ${queue}\n\nNext steps:\n${steps.map((line) => `- ${line}`).join("\n")}`,
    coordinators }
}

function span(ms) {
  const minutes = Math.round(ms / MINUTE)
  if (ms < MINUTE) return `${Math.max(0, Math.round(ms / 1000))} s`
  return minutes < 120 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

function clock(at) {
  return new Date(at).toTimeString().slice(0, 5)
}

function median(values) {
  const sorted = values.toSorted((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}
