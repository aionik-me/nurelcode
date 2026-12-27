import { createHash, randomUUID } from "node:crypto"
import timers from "node:timers/promises"
import { alive, isLocal } from "./lock.js"
import { logTeam } from "./team-log.js"
import { sendMail } from "./team-mail.js"
import { readReview } from "./team-review-record.js"
import { runGit } from "./team-worktree.js"
import { agentRole, TEAM_DEFAULTS } from "./team-config.js"
import { creditWindow } from "./team-budget.js"
import { physicalKey, resolveModel } from "./registry.js"
import { abortTurn, showToast } from "./engine/index.js"
import { inferenceCorrelation } from "./production-watch.js"
import { withTimeout } from "./timeout-signal.js"
import { ENDED } from "./task-states.js"

// A team pause, for a planned outage of the model servers (nurelcode team pause, /team pause) or an
// outage the root notices: the team winds down so that nothing calls the models until it resumes.
// While the team pauses, main dispatches nothing new, each coder at work is told to commit its work
// and stop (its turn is stopped after team.wrapUpMinutes, its changes kept in its worktree), and a
// running review finishes or, after the same time, is parked for review recovery to take up again.
// Once nothing is left winding down the team is paused: no turn, retry or wake starts and every
// model request of a coder, reviewer or council member waits. The record, in
// .nurel/team/pause/state.json, keeps the pause across restarts. On resume every paused task goes on
// from its last commit and worktree with a short note, and main hears what was in flight.
// A pause an outage brought on (by: "auto") leaves alone a coder or review already waiting out that
// outage (src/model-outage.js): its turn keeps waiting, held rather than wound down, and its next
// request waits for the resume; once a server answers (watched every RETURN_MS) the pause lifts itself.

const FILE = "state.json"
// How long a coder or review gets to wrap up, and how long every model server the team uses must
// be unreachable before the team pauses itself; team.wrapUpMinutes and team.outageMinutes change them.
export const WRAP_UP_MINUTES = TEAM_DEFAULTS.wrapUpMinutes
export const OUTAGE_MINUTES = TEAM_DEFAULTS.outageMinutes
// How often the root looks at the team's model servers while work is in flight or an outage paused it.
const OUTAGE_CHECK_MS = 30000
// How often the root looks for a server answering again while an outage paused the team.
const RETURN_MS = 2000
const PROBE_MS = 5000
// How long a stopped turn may take to settle before the root reads what it left.
const SETTLE_MS = 20000
const WORKING = new Set(["running", "fixing"])
// Entries the team still waits on before it is paused.
const WINDING = new Set(["wrapping-up", "reviewing"])
const STATUSES = new Set([...WINDING, "paused", "held"])

/**
 * The team's pause record, or undefined while the team runs. A record that cannot be read keeps the
 * team paused (nothing is safer while the models may be gone) and says so: a resume clears it.
 */
export async function readTeamPause(store) {
  const record = await store.records("pause").read(FILE).catch(() => null)
  if (record === undefined) return
  if (validPause(record)) return record
  return { version: 1, id: "pause-damaged", state: "paused", reason: "the pause record is damaged; resume the team to clear it", by: "user",
    at: 0, pausedAt: 0, wrapUpMs: WRAP_UP_MINUTES * 60000, tasks: {}, damaged: true }
}

/**
 * Pauses the team: records it as pausing, unless it already pauses or is paused. A pause asked for
 * while a resume has not been carried out yet keeps that pause, its start and its tasks.
 */
export function pauseTeam(store, { reason, by = "user", wrapUpMs = WRAP_UP_MINUTES * 60000 } = {}) {
  const words = typeof reason === "string" ? reason.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 300) : ""
  return store.withStoreLock(async () => {
    const current = await readTeamPause(store)
    // The user's pause over one an outage brought on is the user's from then on: no server answering
    // ends it, and it stops the turns waiting out the outage as any pause of the user's does.
    if (current && !current.damaged && current.state !== "resuming" && current.by === "auto" && by === "user") {
      const record = { ...current, by: "user", reason: words || current.reason }
      await store.records("pause").write(FILE, record)
      await logTeam(store.directory, { type: "note", from: "user", detail: `The team's pause is the user's now${record.reason ? ` (${record.reason})` : ""}: it lasts until the user resumes the team` })
      return { record, already: true }
    }
    if (current && !current.damaged && current.state !== "resuming") return { record: current, already: true }
    const record = current && !current.damaged
      ? { ...current, state: "pausing", reason: words || current.reason, resumeBy: undefined, resumeAt: undefined }
      : { version: 1, id: `pause-${randomUUID().replaceAll("-", "")}`, state: "pausing", reason: words || null, by, at: Date.now(), pausedAt: null, wrapUpMs, tasks: {} }
    await store.records("pause").write(FILE, record)
    await logTeam(store.directory, { type: "note", from: by === "auto" ? "root" : "user", detail: `The team is pausing${record.reason ? ` (${record.reason})` : ""}: nothing new starts, coders commit their work and stop` })
    return { record, already: false }
  })
}

/**
 * Asks for the resume, which the root carries out (see createPauseController): the record reads
 * resuming until every paused task has been sent on. An outage's own resume never ends a pause the
 * user asked for.
 */
export function resumeTeam(store, { by = "user", note } = {}) {
  return store.withStoreLock(async () => {
    const current = await readTeamPause(store)
    if (!current) return { resumed: false, reason: "The team is not paused" }
    if (current.damaged) {
      await store.records("pause").remove(FILE)
      await logTeam(store.directory, { type: "note", from: "user", detail: "The damaged team pause record was cleared; the team runs again" })
      return { resumed: true, record: undefined }
    }
    if (by === "auto" && current.by !== "auto") return { resumed: false, reason: "A pause the user asked for waits for the user's resume" }
    if (current.state === "resuming") return { resumed: true, record: current, already: true }
    // note: the main session whose chat asked for the resume hears what was in flight there, not by mail.
    const record = { ...current, state: "resuming", resumeBy: by, resumeAt: Date.now(), ...(note ? { resumeNote: note } : {}) }
    await store.records("pause").write(FILE, record)
    return { resumed: true, record }
  })
}

/**
 * Whether work of this actor waits for the resume: while the team is paused, everything but main's
 * own turns, which the user starts; while it pauses, every coder but one still wrapping up (running
 * reviews and consultations go on until the root parks them or the team is paused).
 */
export function pauseHolds(record, actor) {
  if (!record || record.state === "resuming" || actor.role === "coordinator") return false
  if (record.state === "paused") return true
  return actor.role === "coder" && record.tasks[actor.taskID]?.status !== "wrapping-up"
}

/** Waits, before a model request is admitted, while the team's pause holds this actor's work. */
export async function waitWhilePaused(store, actor, signal) {
  while (pauseHolds(await readTeamPause(store), actor)) await timers.setTimeout(1000, undefined, { signal })
}

/** Why something that would start new work does not, while the team pauses or is paused. */
export function pausedRefusal(record, what = "Nothing new starts") {
  const state = record.state === "paused" ? "paused" : "pausing"
  return `The team is ${state}${record.reason ? ` (${record.reason})` : ""}: ${what} until the user resumes it with /team resume or nurelcode team resume.`
}

/** Refuses new work while the team pauses or is paused; a resume in progress lets it start. */
export async function refuseWhilePaused(store, what) {
  const record = await readTeamPause(store)
  if (record && record.state !== "resuming") throw new Error(pausedRefusal(record, what))
}

/**
 * The root's part: winds the team down while it pauses, marks it paused once nothing is left
 * winding down, carries out a resume, and pauses and resumes the team for an outage (watchOutage).
 * current() is the last record step() read, for checks that cannot wait for a read.
 */
export function createPauseController({ store, broker, client, directory, reviews, onResumed = () => {}, probe = reachable, now = Date.now, returnMs = RETURN_MS }) {
  const state = { current: undefined, stepping: undefined, summaries: new Map(), returning: undefined, registry: undefined, stopped: false }
  const outage = createOutageWatch({ probe, now })
  const step = () => state.stepping ??= run().finally(() => { state.stepping = undefined })
  return {
    step,
    current: () => state.current,
    // What the last resume told each main session of, by session.
    summaries: () => state.summaries,
    // A task the pause stopped or holds: its interruption is the pause's, never a failure to report.
    holds: (taskID) => Boolean(state.current?.tasks[taskID]),
    watchOutage,
    // The root is gone: its watch for a server answering again ends.
    stop: () => { state.stopped = true },
  }

  async function run() {
    const record = state.current = await readTeamPause(store)
    if (!record || record.damaged) return record
    if (record.state === "resuming") return finishResume(record)
    if (record.state === "pausing") await windDown(record)
    return state.current = await readTeamPause(store)
  }

  async function windDown(record) {
    const active = await store.tasks({ activeOnly: true, readable: true })
    const fresh = await Promise.all(active.filter((task) => !record.tasks[task.id]).map(async (task) => [task.id, await classify(record, task)]))
    if (fresh.length) await patch(record.id, Object.fromEntries(fresh))
    const current = await readTeamPause(store)
    if (current?.id !== record.id || current.state !== "pausing") return
    const progressed = await Promise.all(Object.entries(current.tasks).filter(([, entry]) => WINDING.has(entry.status))
      .map(async ([id, entry]) => [id, await progress(current, id, entry).catch(() => entry)]))
    await patch(record.id, Object.fromEntries(progressed.filter(([id, entry]) => entry !== current.tasks[id])))
    const paused = await store.withStoreLock(async () => {
      const latest = await readTeamPause(store)
      if (latest?.id !== record.id || latest.state !== "pausing" || Object.values(latest.tasks).some((entry) => WINDING.has(entry.status))) return false
      await store.records("pause").write(FILE, { ...latest, state: "paused", pausedAt: now() })
      const counts = Object.values(latest.tasks).reduce((sum, entry) => ({ ...sum, [entry.outcome ?? entry.status]: (sum[entry.outcome ?? entry.status] ?? 0) + 1 }), {})
      await logTeam(store.directory, { type: "note", from: "root", detail: `The team is paused${latest.reason ? ` (${latest.reason})` : ""}; resumable with nurelcode team resume${Object.keys(counts).length
        ? `. In flight: ${Object.entries(counts).map(([what, count]) => `${count} ${OUTCOME_WORDS[what] ?? what}`).join(", ")}` : ""}` })
      return true
    })
    if (paused) toast(client, "Team paused · resumable · /team resume", "warning")
  }

  // What each active task is doing as the team starts to pause: a coder with a turn running wraps
  // up; a coder without one is paused as it stands; a running review gets to finish; everything
  // else (queued, submitted, at the merge gate, ready, merging) is held where it is.
  async function classify(record, task) {
    const base = { agent: task.agent, title: task.title.slice(0, 200), coordinator: task.coordinator.sessionID, state: task.state, since: now() }
    if (WORKING.has(task.state)) {
      const head = await headOf(task)
      if (record.by === "auto" && await waitingOut(store, task.id)) return { ...base, status: "held", outage: true, head }
      if (task.phase !== "interrupted" && await turnRunning(store, "runners", task.id)) return { ...base, status: "wrapping-up", head, told: null, working: true }
      return { ...base, status: "paused", head, ...await worktreeState(task, head) }
    }
    if (await reviewInFlight(task, task.reviewID)) return { ...base, status: "reviewing", reviewID: task.reviewID }
    return { ...base, status: "held" }
  }

  // A running review, or one admitted before the pause whose runner still sets up its checkout while
  // the task waits for review: held as it stood, the team would be paused under it, and its reviewer,
  // prompted then, would wait out the pause in its first model request while the review's time ran.
  async function reviewInFlight(task, reviewID) {
    return Boolean(reviewID) && task.reviewID === reviewID
      && (task.state === "reviewing" || task.state === "waiting-review" && await turnRunning(store, "review-runners", reviewID))
  }

  async function progress(record, id, entry) {
    const task = await store.task(id).catch(() => undefined)
    if (!task || ENDED.has(task.state)) return { ...entry, status: "paused", outcome: "ended", state: task?.state ?? "gone" }
    const late = now() >= entry.since + record.wrapUpMs
    if (entry.status === "reviewing") {
      if (!await reviewInFlight(task, entry.reviewID)) return { ...entry, status: "held", state: task.state, outcome: "reviewed" }
      if (record.by === "auto" && await waitingOut(store, entry.reviewID)) return { ...entry, status: "held", outage: true }
      if (!late) return entry
      return await parkReview(entry) ? { ...entry, status: "paused", outcome: "parked" } : entry
    }
    // A coder that submitted while wrapping up waits for its review like any submitted task.
    if (!WORKING.has(task.state)) return { ...entry, status: "held", state: task.state, ...await worktreeState(task, entry.head) }
    // One whose turn an outage ended since keeps waiting it out, untouched by an outage's pause.
    if (record.by === "auto" && await waitingOut(store, id)) return { ...entry, status: "held", outage: true, working: undefined }
    const runner = await store.records("runners").read(`${id}.json`).catch(() => undefined)
    const running = runner?.status === "active" && alive(runner.pid, runner.host)
    if (!running) {
      // A coder that ended its turn before it heard of the pause, with work not yet committed, is
      // asked once in a turn of its own while there is time.
      const left = await worktreeState(task, entry.head)
      if (broker && !entry.told && !late && left.outcome === "uncommitted") {
        const sent = await sendMail(store, await store.actor(task.coordinator), { to: id, intent: "request", urgent: true, body: wrapUpText(record) },
          { wake: broker?.wake, deliveryKey: createHash("sha256").update(`team-pause:${record.id}:${id}`).digest("hex") }).catch(() => undefined)
        if (sent?.wake?.delivered) return { ...entry, told: "mail" }
      }
      return { ...entry, status: "paused", state: task.state, ...left }
    }
    if (!late) return entry
    // Another NurelCode process runs this coder; its root stops it.
    if (!isLocal(runner)) return entry
    await patch(record.id, { [id]: { ...entry, stopping: true } })
    state.current = await readTeamPause(store)
    await abortTurn(client, task.sessionID, task.worktree)
    await settled(broker.wait(id))
    return { ...entry, status: "paused", stopping: undefined, stopped: true, state: task.state, ...await worktreeState(task, entry.head) }
  }

  // A review still running when the wrap-up time is up stops as a restart would stop it: review
  // recovery brings it back, or a fresh review of the same candidate, once the team resumes.
  async function parkReview(entry) {
    const runner = await store.records("review-runners").read(`${entry.reviewID}.json`).catch(() => undefined)
    if (runner?.status !== "active" || !alive(runner.pid, runner.host)) return true
    if (!isLocal(runner)) return false
    const source = await readReview(store, entry.reviewID, { active: false, deadline: false }).catch(() => undefined)
    if (!source?.review.sessionID) return false
    await abortTurn(client, source.review.sessionID, source.review.directory)
    await settled(reviews?.wait(entry.reviewID))
    return true
  }

  // The resume: each paused coder gets back the time the pause took where its deadline allows it,
  // its stopped turn resumes, and it hears that the team is back; reviews and everything held go on
  // through the root's usual recovery. Main hears what was in flight: by mail, or, where main's chat
  // asked for the resume (resumeNote), in the answer there (summaries()).
  async function finishResume(record) {
    const paused = Math.max(1, now() - record.at)
    const lines = new Map()
    for (const [id, entry] of Object.entries(record.tasks)) {
      const task = await store.task(id).catch(() => undefined)
      const words = await resumeTask(record, id, entry, task, paused).catch((error) => `could not be sent on: ${error.message}`)
      const line = `- ${entry.agent} · ${entry.title} (${id}): ${entryWords(entry)}; ${words}`
      lines.set(entry.coordinator, [...lines.get(entry.coordinator) ?? [], { id, line }])
    }
    const minutes = Math.max(1, Math.round(paused / 60000))
    const summaries = new Map([...lines].map(([sessionID, entries]) => [sessionID, `The team resumed after the pause${record.reason ? ` (${record.reason})` : ""}, which lasted ${minutes} min. In flight when it paused:\n${entries.map((entry) => entry.line).join("\n")}`]))
    for (const [sessionID, entries] of lines) {
      if (record.resumeNote === sessionID) continue
      const actor = await store.actor({ sessionID, directory: store.workspace }).catch(() => undefined)
      if (actor?.role !== "coordinator") continue
      await sendMail(store, actor, { to: "coordinator", intent: "update", urgent: true, body: summaries.get(sessionID) },
        { noticeTask: entries[0].id, deliveryKey: createHash("sha256").update(`team-resume:${record.id}:${sessionID}`).digest("hex") }).catch(() => undefined)
    }
    await store.withStoreLock(async () => {
      const latest = await readTeamPause(store)
      if (latest?.id === record.id && latest.state === "resuming") await store.records("pause").remove(FILE)
    })
    await logTeam(store.directory, { type: "note", from: record.resumeBy === "auto" ? "root" : "user", detail: `The team resumed after ${minutes} min${record.reason ? ` (${record.reason})` : ""}` })
    toast(client, "Team resumed", "success")
    state.current = undefined
    state.summaries = summaries
    await onResumed(record)
  }

  async function resumeTask(record, id, entry, task, paused) {
    if (!task || ENDED.has(task.state)) return `it is ${task?.state ?? "gone"}`
    if (!WORKING.has(task.state)) return entry.outcome === "parked" ? "its review resumes" : `it goes on from ${task.state}`
    // Credited at most once: the store keeps the pauses that gave the task time back (creditPause), and
    // the mark is written once the credit is: a resume run again after a crash neither loses nor doubles it.
    const credited = entry.credited ? undefined : await store.creditPause(id, { revision: task.revision, ms: paused, pause: record.id })
      .then(async (updated) => { await patch(record.id, { [id]: { credited: true } }); return updated }).catch(() => undefined)
    const current = await store.task(id)
    // Its time window gets the paused time back as well, whatever reviews it had (src/team-budget.js).
    if (!entry.windowCredited) await patch(record.id, { [id]: { windowCredited: true } }).then(() => creditWindow(store, id, paused)).catch(() => undefined)
    if (Date.now() >= current.deadlineAt) return `its time ran out during the pause; its work stays on branch ${task.branch}`
    const time = credited ? "; the pause did not count against its time" : ""
    const identity = { sessionID: task.coordinator.sessionID, directory }
    // A coder that was waiting out the outage goes on in its own turn; one a stop or the user's pause
    // interrupted since resumes it from its session. Nothing else is said to it.
    if (entry.outage) {
      if (current.phase !== "interrupted") return `its turn goes on from its wait for the model${time}`
      const resumed = await broker.resume(identity, id, { automatic: true }).catch((error) => ({ started: false, reason: error.message }))
      return resumed?.started ? `its turn continues from its session${time}` : `it continues once its turn can resume (${resumed?.reason ?? "no reason was recorded"})${time}`
    }
    // Only a coder the pause wound down is sent on; one that was idle or stopped before it goes on
    // as the root's usual reminders and recovery have it. One that left changes uncommitted hears which,
    // when it next runs.
    if (!entry.working && entry.dirty) await sendMail(store, await store.actor(task.coordinator), { to: id, intent: "request", body: idleResumedText(record, entry) },
      { deliveryKey: createHash("sha256").update(`team-resumed:${record.id}:${id}`).digest("hex") }).catch(() => undefined)
    if (!entry.working) return `it goes on as before the pause${time}`
    // The resume is NurelCode's, not main's: a history-blocked coder gets no fresh session past its bound.
    const resumed = current.phase === "interrupted" ? await broker.resume(identity, id, { automatic: true }).catch((error) => ({ started: false, reason: error.message })) : undefined
    await sendMail(store, await store.actor(task.coordinator), { to: id, intent: "request", urgent: true, body: resumedText(record, entry) },
      { wake: broker.wake, deliveryKey: createHash("sha256").update(`team-resumed:${record.id}:${id}`).digest("hex") })
    if (resumed && !resumed.started) return `it continues once its turn can resume (${resumed.reason ?? "no reason was recorded"})${time}`
    return `it continues from its last commit${time}`
  }

  // An outage pauses the team: while work is in flight and every model server or gateway the team
  // uses has been unreachable for team.outageMinutes, the team pauses itself instead of retrying;
  // once one answers again, that pause (never one the user asked for) resumes.
  async function watchOutage(registry) {
    state.registry = registry
    if (registry.team?.autoPause === false || now() - outage.checkedAt < OUTAGE_CHECK_MS) return
    const record = await readTeamPause(store)
    const automatic = record?.by === "auto" && record.state !== "resuming"
    if (record && !automatic) return
    if (automatic) watchReturn()
    if (!record && !(await store.tasks({ activeOnly: true, readable: true })).length) return outage.reset()
    const minutes = registry.team?.outageMinutes ?? OUTAGE_MINUTES
    const verdict = await outage.check(teamServers(registry), minutes * 60000)
    if (verdict === "down" && !record) {
      // A production step that could stop a model server, shortly before, is named; never as the cause.
      const after = await inferenceCorrelation(store.workspace, now() - minutes * 60000).catch(() => "")
      const paused = await pauseTeam(store, { by: "auto", reason: `every model server the team uses has been unreachable for ${minutes} min${after ? `.${after.replace(/\.$/, "")}` : ""}`,
        wrapUpMs: (registry.team?.wrapUpMinutes ?? WRAP_UP_MINUTES) * 60000 })
      watchReturn()
      return paused
    }
    if (verdict === "up" && automatic) return resumeTeam(store, { by: "auto" })
  }

  // While an outage's pause holds, a server is looked for every returnMs instead of with the root's
  // sweep (OUTAGE_CHECK_MS apart): the first to answer lifts the pause and the resume is carried out at
  // once, so the turns that waited out the outage go on within seconds of its end. Ends with the pause,
  // once it is the user's, or with the root.
  function watchReturn() {
    state.returning ??= (async () => {
      while (!state.stopped) {
        await timers.setTimeout(returnMs, undefined, { ref: false })
        const record = await readTeamPause(store)
        if (state.stopped || record?.by !== "auto" || record.state === "resuming" || state.registry?.team?.autoPause === false) return
        if (await outage.check(teamServers(state.registry), (state.registry.team?.outageMinutes ?? OUTAGE_MINUTES) * 60000) !== "up") continue
        await resumeTeam(store, { by: "auto" })
        // A step the root's sweep had under way may predate the resume: the second carries it out.
        await step()
        await step()
        return
      }
    })().catch(() => undefined).finally(() => { state.returning = undefined })
  }

  // Entry changes merge into the newest record of the same pause, so a coder told in its own tool
  // call (told) and the root's progress never overwrite each other.
  async function patch(id, entries) {
    if (!Object.keys(entries).length) return
    await store.withStoreLock(async () => {
      const latest = await readTeamPause(store)
      if (latest?.id !== id || latest.damaged) return
      const merged = (taskID, entry) => Object.fromEntries(Object.entries({ ...latest.tasks[taskID], ...entry, told: latest.tasks[taskID]?.told || entry.told })
        .filter(([, value]) => value !== undefined))
      await store.records("pause").write(FILE, { ...latest, tasks: { ...latest.tasks, ...Object.fromEntries(Object.entries(entries).map(([taskID, entry]) => [taskID, merged(taskID, entry)])) } })
    })
  }
}

/**
 * The wrap-up instruction a coder at work reads with its next tool result while the team pauses,
 * once per pause (the same tool call reads it again on a retry). Undefined when it has nothing to hear.
 */
export async function wrapUpNotice(store, taskID, callID) {
  const record = await readTeamPause(store)
  const entry = record?.state === "pausing" ? record.tasks[taskID] : undefined
  if (entry?.status !== "wrapping-up" || entry.told && entry.told !== callID) return
  if (!entry.told) await store.withStoreLock(async () => {
    const latest = await readTeamPause(store)
    if (latest?.id !== record.id || latest.tasks[taskID]?.status !== "wrapping-up" || latest.tasks[taskID].told) return
    await store.records("pause").write(FILE, { ...latest, tasks: { ...latest.tasks, [taskID]: { ...latest.tasks[taskID], told: callID } } })
  })
  return `[Urgent from NurelCode] ${wrapUpText(record)}`
}

/**
 * The pause as the team view shows it: its state and reason, how many coders and reviews are still
 * winding down, and each task's part.
 */
export function pauseView(record) {
  if (!record) return null
  const entries = Object.values(record.tasks)
  return { state: record.state, reason: record.reason, by: record.by, at: record.at, pausedAt: record.pausedAt, damaged: record.damaged === true,
    wrapping: entries.filter((entry) => entry.status === "wrapping-up").length, reviewing: entries.filter((entry) => entry.status === "reviewing").length,
    tasks: Object.fromEntries(Object.entries(record.tasks).map(([id, entry]) => [id, { status: entry.status, outcome: entry.outcome ?? null,
      stopped: entry.stopped === true, dirty: entry.dirty === true, commit: entry.commit ?? null, ...(entry.outage ? { outage: true } : {}) }])) }
}

/**
 * The pause in one line, for the sidebar, Mission control and the command line: winding down with
 * what is left, paused with how to resume, or resuming.
 */
export function pauseHeadline(view) {
  if (!view) return
  if (view.state === "resuming") return "Team resuming…"
  if (view.state === "paused") return "Team paused · resumable · nurelcode team resume"
  const left = [view.wrapping ? `${view.wrapping} coder${view.wrapping === 1 ? "" : "s"} wrapping up` : "", view.reviewing ? `${view.reviewing} review${view.reviewing === 1 ? "" : "s"} finishing` : ""].filter(Boolean)
  return `Team pausing…${left.length ? ` (${left.join(", ")})` : ""}`
}

/** A paused task's card label: what its coder or review did when the team paused. */
export function pauseLabel(entry) {
  if (entry.outage) return "paused · waiting for its model"
  if (entry.status === "wrapping-up") return "wrapping up"
  if (entry.status === "reviewing") return "review finishing"
  if (entry.outcome === "parked") return "paused · review parked"
  if (entry.status === "held") return entry.outcome === "reviewed" ? "paused · review done" : "paused · waiting"
  if (entry.stopped) return entry.outcome === "committed" ? "paused · WIP committed, turn stopped" : entry.dirty ? "paused · stopped, changes kept in worktree" : "paused · stopped, nothing to commit"
  return { committed: "paused · WIP committed", uncommitted: "paused · changes kept in worktree", ended: "paused · ended" }[entry.outcome] ?? "paused · nothing to commit"
}

/** The pause for the command line: its headline, its reason and each task's part. */
export function formatPause(record) {
  if (!record) return "The team is not paused.\n"
  const lines = [pauseHeadline(pauseView(record)), ...(record.reason ? [`Reason: ${record.reason}`] : [])]
  const entries = Object.entries(record.tasks)
  if (entries.length) lines.push("In flight:", ...entries.map(([id, entry]) => `  ${entry.agent} · ${entry.title} (${id}): ${entryWords(entry)}`))
  if (record.state === "pausing") lines.push(`Each coder at work commits its work and stops; one still working after ${Math.round(record.wrapUpMs / 60000)} min is stopped, its changes kept in its worktree.`)
  return `${lines.join("\n")}\n`
}

/** The model servers the team's coders and reviewers use, once each: { key, baseURL }. */
export function teamServers(registry) {
  const servers = new Map()
  for (const specialist of Object.values(registry.specialists ?? {})) {
    if (!specialist.enabled || !["coder", "reviewer"].includes(agentRole(specialist))) continue
    const selected = (() => { try { return resolveModel(registry, specialist.model, false) } catch { return undefined } })()
    if (!selected?.provider.baseURL) continue
    const key = physicalKey(selected.provider.baseURL)
    if (!servers.has(key)) servers.set(key, { key, baseURL: selected.provider.baseURL })
  }
  return [...servers.values()]
}

/**
 * How long each of the team's servers has been unreachable. check() says "down" once every server
 * has been unreachable for outageMs, and "up" once any answers.
 */
export function createOutageWatch({ probe = reachable, now = Date.now } = {}) {
  const down = new Map()
  const state = { checkedAt: 0 }
  return {
    get checkedAt() { return state.checkedAt },
    reset() { down.clear(); state.checkedAt = 0 },
    async check(servers, outageMs) {
      state.checkedAt = now()
      if (!servers.length) return
      const results = await Promise.all(servers.map(async (server) => [server.key, await Promise.resolve().then(() => probe(server.baseURL)).catch(() => false)]))
      for (const key of [...down.keys()]) if (!servers.some((server) => server.key === key)) down.delete(key)
      for (const [key, up] of results) {
        if (up) down.delete(key)
        if (!up && !down.has(key)) down.set(key, now())
      }
      if (results.some(([, up]) => up)) return "up"
      if (results.every(([key]) => now() - down.get(key) >= outageMs)) return "down"
    },
  }
}

// A server answers when any HTTP response comes back from its model list, even a refusal.
async function reachable(baseURL) {
  return withTimeout(PROBE_MS, async (signal) => {
    const response = await fetch(new URL("models", baseURL.endsWith("/") ? baseURL : `${baseURL}/`), { signal }).catch(() => undefined)
    await response?.body?.cancel().catch(() => undefined)
    return Boolean(response)
  })
}

function validPause(record) {
  return record.version === 1 && /^pause-[a-f0-9]{32}$/.test(record.id ?? "") && ["pausing", "paused", "resuming"].includes(record.state)
    && (record.reason === null || typeof record.reason === "string") && ["user", "auto"].includes(record.by)
    && Number.isSafeInteger(record.at) && (record.pausedAt === null || Number.isSafeInteger(record.pausedAt)) && Number.isSafeInteger(record.wrapUpMs)
    && record.tasks && typeof record.tasks === "object" && !Array.isArray(record.tasks)
    && Object.entries(record.tasks).every(([id, entry]) => /^task-[a-f0-9]{32}$/.test(id) && STATUSES.has(entry?.status) && typeof entry.agent === "string"
      && typeof entry.title === "string" && typeof entry.coordinator === "string" && Number.isSafeInteger(entry.since))
}

// Whether a coder's turn (by task id) or a review (by review id) waits out a model outage in a live
// process now, as its broker or review runner records it.
async function waitingOut(store, id) {
  const record = await store.records("outages").read(`${id}.json`).catch(() => undefined)
  return Boolean(record) && alive(record.pid, record.host)
}

async function turnRunning(store, folder, id) {
  const runner = await store.records(folder).read(`${id}.json`).catch(() => undefined)
  return runner?.status === "active" && alive(runner.pid, runner.host)
}

async function headOf(task) {
  return (await runGit(task.worktree, ["rev-parse", "HEAD"]).catch(() => undefined))?.toString("utf8").trim() || null
}

// What a paused coder left: a commit since the pause began (its WIP), changes not committed (kept in
// the worktree, the first CHANGED_FILES of them named in files), or neither.
async function worktreeState(task, head) {
  const commit = await headOf(task)
  const status = await runGit(task.worktree, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=normal"]).catch(() => undefined)
  const dirty = status !== undefined && status.length > 0
  const changed = dirty ? status.toString("utf8").split("\0").filter(Boolean).map((line) => line.slice(3)) : []
  return { commit, dirty, ...(dirty ? { files: [...changed.slice(0, CHANGED_FILES), ...changed.length > CHANGED_FILES ? [`and ${changed.length - CHANGED_FILES} more`] : []] } : {}),
    outcome: commit && head && commit !== head ? "committed" : dirty ? "uncommitted" : "nothing" }
}
const CHANGED_FILES = 20

function settled(work) {
  return Promise.race([Promise.resolve(work).then(() => true, () => true), timers.setTimeout(SETTLE_MS, false, { ref: false })])
}

function wrapUpText(record) {
  return `The team is pausing${record.reason ? ` (${record.reason})` : ""}. Finish the step in progress, commit your work with workflow_task_commit — WIP is fine, say what's left in the commit message — then stop and wait. If you changed nothing, just stop. Do not request a review or start anything new; you hear when the team resumes.`
}

function resumedText(record, entry) {
  const commit = entry.commit && entry.commit !== entry.head ? ` (${entry.commit.slice(0, 12)})` : ""
  return `The team resumed after the pause${record.reason ? ` (${record.reason})` : ""}. Continue your task from your last commit${commit} and your worktree as it is${entry.dirty ? ", which still has your uncommitted changes" : ""}: do what is left, then commit and submit as usual.${entry.stopped
    ? " Your turn was stopped when the pause's wrap-up time ran out, so your last step may be incomplete." : ""}${entry.files?.length ? ` Changed and not committed: ${entry.files.join(", ")}. Check them before you go on.` : ""}`
}

function idleResumedText(record, entry) {
  return `The team resumed after the pause${record.reason ? ` (${record.reason})` : ""}. Your worktree still has changes you had not committed when it paused: ${(entry.files ?? []).join(", ")}. Check them before you go on, then commit what is right with workflow_task_commit.`
}

const OUTCOME_WORDS = { committed: "WIP committed", nothing: "nothing to commit", uncommitted: "uncommitted changes kept in the worktree", held: "held",
  reviewed: "review finished", parked: "review parked", ended: "ended" }

function entryWords(entry) {
  if (entry.outage) return "waiting for its model"
  if (entry.status === "held") return entry.outcome === "reviewed" ? "its review finished" : `held while ${entry.state}`
  if (entry.outcome === "parked") return "its review was parked"
  const words = OUTCOME_WORDS[entry.outcome] ?? entry.outcome ?? entry.status
  return entry.stopped ? `stopped at the wrap-up time limit, ${words}` : words
}

function toast(client, message, variant) {
  return showToast(client, { title: "NurelCode", message, variant, duration: 8000 })
}
