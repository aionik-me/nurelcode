import { readdir } from "node:fs/promises"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { councilMembers, councilSettings } from "./council-config.js"
import { creativeModel, isOpenRouterGateway, physicalKey, resolveModel } from "./registry.js"
import { keyReady } from "./keys.js"
import { effortProfile, reachableEffort } from "./effort-policy.js"
import { agentRole, equivalentModels, laneKey, teamPolicy } from "./team-config.js"
import { laneRoom, liveLoad } from "./team-placement.js"
import { assessGoal, loadGoal } from "./goal.js"
import { readPlan, planState } from "./plan-record.js"
import { resolveTesting } from "./test-tiers.js"
import { listObjections, fileObjection } from "./objections.js"
import { startBoard, nextTurn, recordPost, reopen, removeMember, boardText } from "./council-board.js"
import { ANSWER, councilBrief, turnText } from "./council-brief.js"
import { sourceIdentity, createSandbox, settleSandbox, removeSandbox, findBwrap } from "./council-sandbox.js"
import { recordedObjections, openConsultation, readConsultation, listConsultations, updateConsultation, claimDriver, claimTurn, settleTurn, listTurns, listPosts, answerRequest, repairAnswers,
  reportObjectionID, ENDED_PHASES } from "./council-store.js"
import { laneFile, readLane, sweepLane } from "./team-transport.js"
import { logTeam } from "./team-log.js"
import { retryStatus, transcript } from "./engine/index.js"
import { gatewayOutage } from "./gateway-outage.js"
import { outageCleared, outageFailed, outageModel } from "./model-outage.js"
import { extendTimer, extendWithin } from "./reply-lifetime.js"
import { councilCredit } from "./extend-credit.js"

const RANK = { urgent: 0, normal: 1, background: 2 }
const MAX_REQUESTS = 3
const MAX_RETRIES = 2
// How many drives of a consultation may fail in a row, none of them taking a step, before it ends
// failed with the last error: one that fails at every drive (a record that no longer reads, a step
// that always throws) was re-driven by every sweep, and main never got a result.
const MAX_FAILURES = 3
const UNSETTLED = ["claimed", "dispatched"]
const PAGE = 40
// A cold member's session only narrows what its agent (src/config.js council) allows: the runtime
// applies these rules after the agent's, so an allow here would offer the member tools its agent
// denies. Whatever would still ask the user is refused (src/council-plugin.js MEMBER_ASK).
export const COLD_PERMISSION = ["edit", "task", "todowrite", "question", "external_directory"].map((permission) => ({ permission, pattern: "*", action: "deny" }))

// Drives council consultations in this process. One driver per consultation; every phase
// works from durable logical turns, so a restart adopts what already happened (a published
// post, a finished or cut-off turn) and never sends a completed input again.
//
// client: fork(sessionID, beforeMessageID) and create(title, permission) resolve { id } or
// { refused } for a definite refusal and throw when the outcome is unknown; title(id, title);
// prompt(id, { agent, model, messageID, text }) resolves { finish, error, text } when the turn
// ends and throws when the connection breaks; message(id, messageID) resolves the message, or
// null when the runtime definitely has none, and throws otherwise; messages(id, limit) resolves
// the newest messages; status(); abort(id); remove(id) deletes a session; mainState(sessionID)
// resolves { reference, used, inProgress }. notify may see an event again after a restart; the
// receiver keeps one per kind. created holds every session this engine made in this process.
// open takes optional frozen inputs (ledger, plan as readPlan returns it, source): a completion
// check passes the values its key was computed from, and the consultation is bound to them.
// leads are the agents main may run as; a fork runs as main's. inherit(mainID, forkID) gives a new
// fork main's per-session request records before its first prompt. capabilities: what NurelCode's
// ready plugins provide (src/plugins/catalog.js pluginCapabilities), for a fork's opening turn.
// now() reads the clock a member's turn time (turnMs) is judged by.
export function createCouncilEngine({ store, workspace, readRegistry, client, sandboxes = defaultSandboxes, notify = async () => {}, leads = ["nurel"], inherit = async () => {},
  bounded, capabilities, turnMs = 20 * 60000, waitMs = 30 * 60000, idleMs = 60000, pollMs = 2000, now = () => Date.now() }) {
  const running = new Map()
  const created = new Set()
  // A consultation whose record cannot be read is left out of every sweep, which drives the rest, and
  // the team log names it once per process: no step can run it until its record is restored.
  const unreadable = new Set()
  const damaged = (id, error) => {
    if (unreadable.has(id)) return
    unreadable.add(id)
    void logTeam(store.directory, { type: "note", from: "council", detail: `Consultation ${id} cannot be read (${String(error.message).slice(0, 160)}), so it is left out until its record is restored` })
      .catch(() => undefined)
  }
  const drive = (id) => {
    if (running.has(id)) return running.get(id)
    const work = run(id).catch((error) => logTeam(store.directory, { type: "note", from: "council", detail: `Consultation ${id} paused: ${error.message}` }))
      .finally(() => running.delete(id))
    running.set(id, work)
    return work
  }

  async function open(input) {
    const registry = await readRegistry()
    const settings = councilSettings(registry)
    const wanted = input.kind === "btw" ? [btwMember(registry)]
      : councilMembers(registry).filter((member) => member.enabled && (!input.members || input.members === "all" || input.members.includes(member.name)))
    if (!wanted.length) throw new Error("No council member is enabled; add members in /council")
    const main = await client.mainState(input.owner).catch(() => null)
    const team = Object.values(registry.specialists).some((item) => item.enabled && item.kind === "agent" && agentRole(item) === "coder")
    // What runs on each server now, so a cold member on a full one can run elsewhere, and the model
    // each cold member last ran while that session still exists, newest first.
    const load = team ? await liveLoad(store, registry).catch(() => new Map()) : new Map()
    const previous = new Map((team ? await listConsultations(store, { damaged }).catch(() => []) : []).filter((record) => record.kind !== "btw").flatMap((record) => record.members)
      .filter((item) => item.start === "cold" && item.sessionID && item.removed !== true).reverse().map((item) => [item.name, item.model]))
    const placed = wanted.map((member) => place(registry, member, main, input.urgency ?? "normal", settings, team, turnMs, leads, load, previous.get(member.name)))
    const members = placed.filter((member) => !member.skip)
    if (!members.length) throw new Error(`No council member can take part: ${placed.map((member) => `${member.name}: ${member.skip}`).join("; ")}`)
    const ledger = input.ledger !== undefined ? input.ledger : await loadGoal(workspace).catch(() => null)
    const assessed = ledger ? await assessGoal(workspace, ledger).catch(() => null) : null
    const plan = input.plan !== undefined ? input.plan : await readPlan(store, { history: 3 }).catch(() => null)
    // The panel supplies only IDs. Recover final answers from this owner's
    // side sessions, never from an in-progress stream or from another chat.
    const side = input.kind === "btw" && Array.isArray(input.previous) ? await Promise.all(input.previous.slice(-3)
      .filter(id => typeof id === "string" && /^btw-[a-f0-9]{8}$/.test(id))
      .map(id => readConsultation(store, id).catch(() => null))) : []
    const consultation = await openConsultation(store, { kind: input.kind ?? "council", owner: input.owner, question: input.question, urgency: input.urgency ?? "normal",
      origin: input.origin ?? "main", key: input.key ?? null, members, skipped: placed.filter((member) => member.skip).map((member) => ({ name: member.name, reason: member.skip })),
      source: input.source ?? await sandboxes.source(workspace), goal: goalReference(ledger), plan: plan?.head.number ?? null,
      // The setup is this project's (its .nurel/testing.json setup, else team.worktreeSetup), only
      // when the user turned sandboxSetup on.
      settings: { postsPerMember: settings.postsPerMember, stepsPerTurn: settings.stepsPerTurn, sandboxSetup: settings.sandboxSetup,
        // A testing.json setup the user has not allowed in this content does not run here: no one is asked.
        setup: settings.sandboxSetup ? await resolveTesting(workspace, { registrySetup: registry.team?.worktreeSetup ?? null, run: { keys: ["setup"] } })
          .then((resolved) => resolved.refusal ? null : resolved.setup.command, () => null) : null },
      // What a cold member's brief is built from, frozen at opening.
      context: { ...(input.kind === "btw" && {
          spoken: input.spoken === true,
          previous: side.filter(item => item?.kind === "btw" && item.owner === input.owner && item.phase === "reported" && typeof item.result?.answer === "string")
            .map(item => ({ question: item.question.slice(0, 500), answer: item.result.answer.slice(0, 1200) })),
        }), goal: assessed && { goal: assessed.goal, criteria: assessed.criteria.map((item) => ({ id: item.id, text: item.text, state: item.state })) },
        plan: plan?.head ?? null, planStatus: plan ? planState(plan.head, ledger).status : null,
        revisions: (plan?.history ?? []).filter((item) => item.kind === "revision").map((item) => ({ number: item.number, trigger: item.trigger, change: item.change, reason: item.reason })),
        tasks: (await store.tasks().catch(() => [])).map((task) => ({ id: task.id, agent: task.agent, state: task.state, title: task.title })),
        objections: (await listObjections(store, { listed: true, damaged: () => {} }).catch(() => [])).map((item) => ({ id: item.id, severity: item.severity, text: item.text })) } })
    void drive(consultation.id)
    return consultation
  }

  async function run(id) {
    const claimed = await claimDriver(store, id)
    if (!claimed) return
    const token = claimed.driver.token
    const steps = { opening, discussion, closing }
    // A step that returns moved the consultation on: the failed drives before it are no longer in a row.
    const loop = async (consultation) => {
      if (!steps[consultation.phase]) return consultation
      const next = await steps[consultation.phase](consultation, token)
      return loop(next.failures ? await updateConsultation(store, id, (record) => ({ ...record, failures: 0 }), { driver: token, ending: true }) : next)
    }
    // An ended consultation is claimed only while main has not been told: it is finished, not run.
    await Promise.resolve().then(async () => {
      const consultation = ENDED_PHASES.includes(claimed.phase) ? claimed : await loop(await recover(claimed, token))
      if (["reported", "failed"].includes(consultation.phase)) await finish(consultation)
    })
      .catch(async (error) => {
        const reason = String(error.message).slice(0, 300)
        const failed = `its driver failed ${MAX_FAILURES} times in a row; last: ${reason}`
        const current = await readConsultation(store, id).catch(() => undefined)
        const last = current && !current.finishedAt && !ENDED_PHASES.includes(current.phase) && (current.failures ?? 0) + 1 >= MAX_FAILURES
        // The failed ending keeps what members already answered, their posts and their reports'
        // objections, wherever those still read: the read that fails may be one of them.
        const posts = last ? await listPosts(store, id).catch(() => []) : []
        const objections = last ? await fileReports(current).catch(() => []) : []
        const saved = await updateConsultation(store, id, (record) => {
          if (record.finishedAt) return undefined
          const failures = (record.failures ?? 0) + 1
          return failures < MAX_FAILURES || ENDED_PHASES.includes(record.phase) ? { ...record, failures, reason: `Council paused: ${reason}` }
            : { ...endedRecord(record, "failed", failed, { posts, objections }), failures }
        }, { driver: token, ending: true }).catch(() => undefined)
        if (saved?.endedReason !== failed) throw error
        await finish(saved)
      })
  }

  // After a restart every dispatched turn is reconciled from its session. A published post is
  // adopted; a turn never sent goes back to claimed (and is sent with its original message id);
  // a finished turn without a post is no-post; a cut-off one is interrupted. An unreadable or
  // still-busy session leaves the turn dispatched, to be awaited, never re-sent.
  async function recover(consultation, token) {
    await repairAnswers(store, consultation.id, token, applyAnswer)
    const posts = await listPosts(store, consultation.id)
    for (const turn of (await listTurns(store, consultation.id)).filter((item) => item.status === "dispatched")) {
      const member = consultation.members.find((item) => item.name === turn.member)
      const observed = await reconcile(member, turn, posts)
      if (observed) await settleObserved(consultation, member, turn, token, observed, posts)
    }
    const current = await readConsultation(store, consultation.id)
    for (const member of current.members.filter((item) => item.status === "created")) await register(current, member, token)
    await announce(current, token)
    return updateConsultation(store, consultation.id, (record) => record.members.some((member) => member.status === "creating")
      ? { ...record, members: record.members.map((member) => member.status === "creating" ? { ...member, status: "unknown", note: "start uncertain after a restart; not retried" } : member) }
      : undefined, { driver: token })
  }

  // The turn's outcome from its session, or null while it cannot be known. Nothing settles while
  // the session is busy or its state unreadable, not even a published post. Only a definite
  // not-found for the turn's own message means it was never sent; a transcript that does not
  // prove the outcome settles nothing.
  async function reconcile(member, turn, posts, observedStatus) {
    const status = observedStatus === undefined ? await client.status().catch(() => null) : observedStatus
    if (!status || busy(status, member.sessionID)) return null
    if (posts.some((post) => post.turn === turn.n)) return { status: "posted" }
    const sent = await client.message(member.sessionID, turn.messageID).then((message) => Boolean(message), () => null)
    if (sent === null) return null
    if (!sent) return { status: "claimed" }
    const newest = (await client.messages(member.sessionID, 1).catch(() => null))?.at(-1)
    if (!newest) return null
    if (newest.info.id === turn.messageID) return { status: "interrupted" }
    if (newest.info.role !== "assistant" || newest.info.parentID !== turn.messageID) return null
    const error = transcript.errorMessage(newest.info)
    if (error) return { status: transcript.failure(newest.info)?.kind === "aborted" ? "interrupted" : "failed", error }
    return { status: transcript.isComplete(newest.info) && !transcript.isToolStep(newest.info) ? "no-post" : "interrupted" }
  }

  async function opening(consultation, token) {
    for (const member of consultation.members) await prepare(consultation.id, member.name, token)
    const current = await readConsultation(store, consultation.id)
    const ready = current.members.filter((member) => member.status === "ready")
    if (!ready.length) return end(current, token, "failed", "no council member could start")
    if (current.kind === "btw") {
      const answered = await settleMember(current, ready[0], "opening", turnText({ kind: "btw", question: current.question, side: current.context }), token, false)
      // A turn that failed answered nothing: the panel says why instead of showing an empty answer.
      return end(await readConsultation(store, current.id), token, answered.failed ? "failed" : "reported", answered.failed ? answered.reason : "answered", { answer: answered.answer ?? "" })
    }
    const outcomes = await Promise.all(ready.map((member) => settleMember(current, member, "opening", openingText(current, member), token)))
    const spoke = ready.filter((_, index) => outcomes[index].post)
    if (!spoke.length) return end(current, token, "failed", "no member answered")
    const applied = Math.max(0, ...(await listTurns(store, current.id)).map((turn) => turn.n))
    return updateConsultation(store, current.id, (record) => record.phase !== "opening" ? undefined
      : { ...record, phase: "discussion", reason: "Members are discussing the board", board: { ...startBoard(spoke.map((member) => member.name)), seen: {}, applied } }, { driver: token })
  }

  async function discussion(consultation, token) {
    const turns = (await listTurns(store, consultation.id)).filter((turn) => turn.kind === "discussion" && turn.n > consultation.board.applied)
    const pending = turns.find((turn) => UNSETTLED.includes(turn.status))
    if (pending) {
      await finishTurn(consultation, consultation.members.find((member) => member.name === pending.member), pending, token)
      return readConsultation(store, consultation.id)
    }
    if (turns.length) return apply(consultation, turns, token)
    const step = nextTurn(consultation.board, consultation.settings.postsPerMember)
    if (step.done) return updateConsultation(store, consultation.id, (record) => record.requests.some((request) => request.status === "open")
      ? { ...record, phase: "waiting", reason: "Waiting for main's investigation answers", waitingSince: Date.now(), endedReason: step.done }
        : { ...record, phase: "closing", reason: "Waiting for members' final reports", endedReason: step.done }, { driver: token })
    // A turn that starts a new cycle records the rotated board first, so its post counts in that
    // cycle; recomputed under the lock in case main's answer reopened the board meanwhile.
    if (step.board !== consultation.board) return updateConsultation(store, consultation.id, (record) => ({ ...record,
      board: nextTurn(record.board, record.settings.postsPerMember).board }), { driver: token })
    const member = consultation.members.find((item) => item.name === step.member)
    const letters = Object.fromEntries(consultation.members.map((item) => [item.name, item.letter]))
    const posts = await listPosts(store, consultation.id)
    // The member's session keeps every board turn it was sent and its own posts (its own calls), so
    // a turn carries only the posts after the ones it was last shown, and never its own. Earlier
    // turns are never rewritten, so its cached prefix holds. A compaction in its session since its
    // previous turn summarized what it had read: it gets the whole board again.
    const since = consultation.board.seen[member.name] ?? 0
    const whole = await compactedSince(consultation, member, (await listTurns(store, consultation.id)).findLast((turn) => turn.member === member.name && turn.dispatchedAt))
    const text = turnText({ kind: "discussion", letter: member.letter, description: member.description, view: whole ? "whole" : since ? "new" : "first",
      board: boardText(posts.filter((post) => whole || post.seq > since && post.member !== member.name), letters, whole ? member.name : undefined) })
    await finishTurn(consultation, member, await claimTurn(store, consultation.id, { member: member.name, kind: "discussion", text, shown: posts.at(-1)?.seq ?? 0, driver: token }), token)
    return readConsultation(store, consultation.id)
  }

  // Whether a summary replaced part of the member's session after `turn` (its previous turn) was
  // sent. The newest messages since then are read: a turn makes at most its step bound of replies, and
  // each compaction two messages. A session that cannot be read counts as not compacted: its summary,
  // if any, still holds what it had read.
  async function compactedSince(consultation, member, turn) {
    if (!turn) return false
    const messages = await client.messages(member.sessionID, 2 * (consultation.settings.stepsPerTurn ?? 40) + 10).catch(() => [])
    return messages.some((message) => transcript.isSummary(message.info) && (message.info.time?.created ?? 0) >= turn.dispatchedAt)
  }

  // Settled discussion turns fold into the board exactly once, in turn order: a post or an
  // interrupted turn counts (no post is a pass), a failed one removes the member.
  async function apply(consultation, turns, token) {
    const posts = await listPosts(store, consultation.id)
    const saved = await updateConsultation(store, consultation.id, (record) => turns.reduce((current, turn) => {
      if (turn.n <= current.board.applied) return current
      // A turn whose session never read idle has an unknown effect; even a post does not keep the member on the board.
      const post = turn.status === "unknown" ? null : posts.find((item) => item.turn === turn.n)
      const failed = !post && ["failed", "timed-out", "unknown"].includes(turn.status)
      const asked = post?.askLetter ? current.members.find((item) => item.letter === post.askLetter && item.name !== turn.member)?.name ?? null : null
      const board = failed ? removeMember(current.board, turn.member) : recordPost(current.board, turn.member, { pass: !post || post.pass === true, ask: asked })
      const request = post?.request && current.requests.length < MAX_REQUESTS
        ? { id: `req-${current.requests.length + 1}`, member: turn.member, letter: current.members.find((item) => item.name === turn.member).letter, ...post.request, status: "open", seq: post.seq } : null
      // What its text showed it counts as seen, also without a post: the member read it. A turn from
      // before turns recorded that falls back to its own post, which came after what it read.
      return { ...current, board: { ...board, seen: { ...current.board.seen, [turn.member]: turn.shown ?? post?.seq ?? current.board.seen[turn.member] ?? 0 }, applied: turn.n },
        requests: request ? [...current.requests, request] : current.requests }
    }, record), { driver: token })
    return announce(saved, token)
  }

  // Each investigation request wakes main once; one whose notice a crash cut off is announced
  // again on recovery.
  async function announce(consultation, token) {
    const request = consultation.requests.find((item) => item.status === "open" && !item.announced)
    if (!request) return consultation
    await notify(consultation, { kind: "request", request })
    return announce(await updateConsultation(store, consultation.id, (record) => ({ ...record,
      requests: record.requests.map((item) => item.id === request.id ? { ...item, announced: true } : item) }), { driver: token }), token)
  }

  // Members still on the board file their final positions.
  async function closing(consultation, token) {
    const board = consultation.board
    const active = consultation.members.filter((member) => member.status === "ready" && board?.order.includes(member.name) && !board.out.includes(member.name))
    await Promise.all(active.map((member) => settleMember(consultation, member, "closing", turnText({ kind: "closing", letter: member.letter, description: member.description }), token)))
    return end(await readConsultation(store, consultation.id), token, "reported", consultation.endedReason ?? "closed")
  }

  // Main answers an investigation request with findings, or declines it with a reason.
  async function reply(id, { request, text, decline }) {
    if (!decline && !text?.trim()) throw new Error("Reply with the findings, or decline with a reason")
    const answered = await answerRequest(store, id, { request, change: applyAnswer,
      content: { text: decline ? `Main declined ${request}: ${decline}` : `Answer to ${request}: ${text}`, declined: Boolean(decline) } })
    void drive(id)
    return answered.consultation
  }

  // The driver is replaced, so a late result of the old one can change nothing.
  async function cancel(id, reason) {
    const consultation = await updateConsultation(store, id, (record) => {
      if (ENDED_PHASES.includes(record.phase)) throw new Error(`Consultation ${id} has ended`)
      return { ...record, phase: "cancelled", reason: `Council cancelled: ${reason}`, endedReason: reason, driver: null }
    })
    await Promise.all(consultation.members.filter((member) => member.sessionID).map((member) => client.abort(member.sessionID).catch(() => undefined)))
    await cleanup(consultation)
    return readConsultation(store, id)
  }

  // Resumes consultations this process should drive or finish. A waiting one is reopened by an
  // answer whose request update a crash lost, or closed with its requests unanswered once
  // main has left them past the wait.
  async function sweep() {
    for (const consultation of await listConsultations(store, { damaged })) {
      if (running.has(consultation.id) || consultation.phase === "cancelled" || consultation.finishedAt) continue
      if (consultation.phase !== "waiting") {
        void drive(consultation.id)
        continue
      }
      const repaired = await repairAnswers(store, consultation.id, undefined, applyAnswer)
      const expired = repaired.phase === "waiting" && Date.now() - repaired.waitingSince > waitMs
      if (expired) await updateConsultation(store, consultation.id, (record) => record.phase !== "waiting" ? undefined : { ...record, phase: "closing", reason: "Main did not answer; collecting final reports",
        requests: record.requests.map((item) => item.status === "open" ? { ...item, status: "unanswered" } : item) })
      if (expired || repaired.phase !== "waiting") void drive(consultation.id)
    }
  }

  // Its setup may have left processes; they are stopped before it goes, and a sandbox they keep
  // alive stays, noted in the team log since no member record names it.
  async function discard(id, sandbox) {
    const settled = await sandboxes.settle(sandbox).catch((error) => ({ settled: false, reason: String(error.message).slice(0, 120) }))
    if (settled.settled) return sandboxes.remove(workspace, sandbox).catch(() => undefined)
    await logTeam(store.directory, { type: "note", from: "council", detail: `Consultation ${id} kept an unrecorded sandbox ${sandbox.path}: ${settled.reason ?? `processes ${settled.survivors?.join(", ") || "unknown"} still running`}` })
  }

  // Every effect (sandbox, session, title, registration) comes after a fenced read or write, so
  // after a cancel or a takeover nothing new is started.
  async function prepare(id, name, token) {
    const consultation = await fenced(id, token)
    const member = consultation.members.find((item) => item.name === name)
    if (member.status !== "pending") return
    await setMember(id, name, token, { reason: `Preparing ${member.letter}'s command sandbox` })
    // A side question only reads; a sandbox (a worktree checkout, maybe a setup command) would
    // only delay its answer.
    const sandbox = member.sandbox ?? (consultation.kind === "btw" ? { ready: false, reason: "a side question reads files and runs no commands" } : await makeSandbox(consultation, member))
    // A sandbox or session made while a cancel or another driver took the consultation is not
    // recorded, so nothing else would ever remove it.
    await setMember(id, name, token, { sandbox, status: "creating" }).catch(async (error) => {
      if (sandbox.path && !member.sandbox && await unrecorded(id, name, (item) => item.sandbox?.path === sandbox.path)) await discard(id, sandbox)
      throw error
    })
    const title = `Council ${member.letter} · ${member.name} · ${consultation.id}`
    const started = await startSession(consultation, member, title)
    if (started.unknown) return setMember(id, name, token, { status: "unknown", note: `start uncertain (${started.unknown}); not retried` })
    if (started.refused) return setMember(id, name, token, { status: "failed", note: `could not start: ${started.refused}` })
    // The session id is kept before anything else can fail, so it is never orphaned.
    const recorded = await setMember(id, name, token, { status: "created", sessionID: started.sessionID, start: started.start, agent: started.start === "fork" ? member.agent : "council", note: started.note ?? member.note })
      .catch(async (error) => {
        if (await unrecorded(id, name, (item) => item.sessionID === started.sessionID)) await client.remove(started.sessionID).catch(() => undefined)
        throw error
      })
    if (started.start === "fork") await client.title(started.sessionID, title).catch(() => undefined)
    await register(recorded, recorded.members.find((item) => item.name === name), token)
  }

  // True only when the record was read and its member does not hold what was made.
  async function unrecorded(id, name, held) {
    return readConsultation(store, id).then((record) => !held(record.members.find((item) => item.name === name)), () => false)
  }

  // The identity exists before any prompt, so no hook ever takes this session for main's.
  async function register(consultation, member, token) {
    await fenced(consultation.id, token)
    const registered = await store.registerCouncil({ sessionID: member.sessionID, directory: workspace,
      snapshot: { ...member.snapshot, consultation: consultation.id, owner: consultation.owner, start: member.start, agent: member.agent } })
      .then(() => null, (error) => String(error.message))
    await setMember(consultation.id, member.name, token, registered ? { status: "failed", note: `registration failed: ${registered.slice(0, 160)}` } : { status: "ready" })
  }

  // Only a definite fork refusal falls back to a cold session; an unknown outcome may have made
  // a session already, so nothing else is started for the member. A fork is titled later, once
  // its id is recorded.
  async function startSession(consultation, member, title) {
    // A child of main: the runtime's "continue the last session" skips child sessions.
    const create = () => client.create(title, COLD_PERMISSION, consultation.owner).then((value) => value.id ? { sessionID: made(value.id), start: "cold" } : { refused: String(value.refused) },
      (error) => ({ unknown: String(error.message).slice(0, 120) }))
    if (member.start !== "fork") return create()
    const main = await client.mainState(consultation.owner).catch(() => null)
    const forked = await client.fork(consultation.owner, main?.inProgress, member.agent).catch((error) => ({ unknown: String(error.message).slice(0, 120) }))
    if (forked.unknown) return forked
    if (forked.id) {
      made(forked.id)
      // Best effort: without them the fork still answers, only without main's cached context.
      await inherit(consultation.owner, forked.id).catch(() => undefined)
      return { sessionID: forked.id, start: "fork" }
    }
    const cold = await create()
    return cold.sessionID ? { ...cold, note: `cold start: fork refused (${String(forked.refused).slice(0, 120)})` } : cold
  }

  function made(sessionID) {
    created.add(sessionID)
    return sessionID
  }

  async function makeSandbox(consultation, member) {
    if (!consultation.source?.commit) return { ready: false, reason: `${consultation.source?.reason ?? "no Git commit"}: read-only council` }
    if (!await sandboxes.wrapAvailable()) return { ready: false, reason: "no command sandbox on this system: read-only council" }
    return sandboxes.create(workspace, { consultation: consultation.id, member: member.name, commit: consultation.source.commit,
      setup: consultation.settings.sandboxSetup ? consultation.settings.setup : null, ...(bounded ? { bounded } : {}) })
      .catch((error) => ({ ready: false, reason: `sandbox could not be created: ${String(error.message).slice(0, 200)}` }))
  }

  // A member's turn of one kind (opening or closing): the existing logical turn decides, and a
  // member that ends without its call gets one reminder turn.
  async function settleMember(consultation, member, kind, text, token, postRequired = true) {
    const turns = (await listTurns(store, consultation.id)).filter((turn) => turn.member === member.name && turn.kind === kind)
    const base = turns.find((turn) => !turn.reminder) ?? await claimTurn(store, consultation.id, { member: member.name, kind, text, driver: token })
    const first = await finishTurn(consultation, member, base, token)
    if (first.post || first.failed || !postRequired) return first
    const tool = kind === "closing" ? "workflow_council_report" : "workflow_council_post"
    const reminder = turns.find((turn) => turn.reminder)
      ?? await claimTurn(store, consultation.id, { member: member.name, kind, reminder: true, text: turnText({ kind: "reminder", letter: member.letter, tool }), driver: token })
    return finishTurn(consultation, member, reminder, token)
  }

  // A turn's outcome whatever state it is in: claimed is sent with its original message id,
  // dispatched is awaited, settled is read.
  async function finishTurn(consultation, member, turn, token) {
    if (turn.status === "claimed") return dispatch(consultation, member, turn, token)
    if (turn.status === "dispatched") return awaitTurn(consultation, member, turn, token, true)
    return outcome(consultation, turn)
  }

  async function dispatch(consultation, member, turn, token) {
    const dispatched = await settleTurn(store, consultation.id, turn.n, token, { status: "dispatched", dispatchedAt: now(),
      reason: turn.reminder ? `${member.letter}'s ${turn.kind} reminder sent: the previous turn ended without its post` : `Waiting for ${member.letter}'s ${turn.kind} post` })
    const controller = new AbortController()
    // A turn's time leaves out a healthy extend reply its member's gateway thinks through
    // (src/reply-lifetime.js): one long think is no turn past its time, and a hung reply is.
    const timer = extendTimer(member.sessionID, turnMs, controller.signal, { now }).then((due) => due ? { timedOut: true } : null)
    const observing = observeTurn(consultation, member, dispatched, token, controller.signal).catch((error) => ({ observationError: error }))
    // A turn the model behind a nurel gateway failed (src/model-outage.js) is sent again, with its own
    // message, while the turn has time: the request waits for the model in the team transport.
    const ask = async () => {
      try {
        for (;;) {
          const answer = await client.prompt(member.sessionID, { agent: member.agent, model: { providerID: member.snapshot.model.providerID, modelID: member.snapshot.model.alias },
            variant: member.start === "fork" ? member.variant ?? undefined : undefined, messageID: turn.messageID, text: turn.text, side: consultation.kind === "btw" })
          const outage = gatewayOutage(answer.error)
          if (!outage || controller.signal.aborted) return answer
          outageFailed(member.sessionID, outageModel(member.snapshot.model.reference, member.snapshot.model.provider), outage, { agent: member.agent })
        }
      } finally {
        outageCleared(member.sessionID)
      }
    }
    const result = await Promise.race([ask().catch((error) => ({ transport: String(error.message).slice(0, 200) })), timer, observing])
    controller.abort()
    if (result.observationError) throw result.observationError
    if (result.retryLimit) return stopTurn(consultation, member, dispatched, token, result.retryLimit)
    // A broken connection says nothing about the turn; the session does.
    if (result.transport) {
      await settleTurn(store, consultation.id, turn.n, token, { reason: `${member.letter}'s connection to the runtime was lost; checking the stored turn: ${result.transport}` })
      return awaitTurn(consultation, member, dispatched, token, false)
    }
    if (result.timedOut) return stopTurn(consultation, member, dispatched, token)
    // The turn is over only once its session reads idle; until then its effect is unknown.
    const idle = await waitIdle(member.sessionID)
    const post = (await listPosts(store, consultation.id)).find((item) => item.turn === turn.n) ?? null
    const status = !idle ? "unknown" : post ? "posted" : result.interrupted ? "interrupted" : result.error ? "failed" : "no-post"
    await settleTurn(store, consultation.id, turn.n, token, { status, reason: await turnReason(member, turn, status, result.error), postSeq: post?.seq ?? null,
      error: result.error ?? null, answer: result.text ? String(result.text).slice(0, 20000) : null })
    return outcome(consultation, turn)
  }

  // A dispatched turn is read from its session until it settles or its time runs out. One the
  // runtime definitely never received is sent with its own message id only after a restart
  // (resend); after a broken connection in this process the request may still arrive, so it
  // is never sent twice.
  async function awaitTurn(consultation, member, turn, token, resend) {
    const since = turn.dispatchedAt ?? now()
    const progress = { reason: turn.reason }
    const poll = async () => {
      const [status, posts] = await Promise.all([client.status().catch(() => null), listPosts(store, consultation.id)])
      const observed = await reconcile(member, turn, posts, status)
      if (observed?.status === "claimed" && resend) return dispatch(consultation, member, turn, token)
      if (observed && observed.status !== "claimed") {
        await settleObserved(consultation, member, turn, token, observed, await listPosts(store, consultation.id))
        return outcome(consultation, turn)
      }
      const retryLimit = await observeState(consultation, member, turn, token, progress, { status, posts, undelivered: observed?.status === "claimed" })
      if (retryLimit) return stopTurn(consultation, member, turn, token, retryLimit)
      // The turn's time leaves out the healthy extend time its job's durable credit holds (earned before
      // a restart too; src/extend-credit.js) and what this process saw since that credit's through. The
      // job, admitted at or after the dispatch, reads its credit from there.
      const credit = await councilCredit(store.records, { sessionID: member.sessionID, messageID: turn.messageID, admittedAt: since }).catch(() => ({ ms: 0, through: since }))
      if (now() - since - credit.ms - extendWithin(member.sessionID, credit.through, now()) > turnMs) return stopTurn(consultation, member, turn, token)
      await setTimeout(pollMs)
      return poll()
    }
    return poll()
  }

  // Abort acceptance is not settlement: the turn is timed out only once the session reads idle.
  // A post that landed meanwhile still counts; the posts decide.
  async function stopTurn(consultation, member, turn, token, failure) {
    await settleTurn(store, consultation.id, turn.n, token, { reason: `${failure ?? `${member.letter}'s turn reached its time limit`}; stopping it and waiting for idle` })
    await client.abort(member.sessionID).catch(() => undefined)
    const status = await waitIdle(member.sessionID) ? failure ? "failed" : "timed-out" : "unknown"
    const post = (await listPosts(store, consultation.id)).find((item) => item.turn === turn.n) ?? null
    await settleTurn(store, consultation.id, turn.n, token, { status, reason: await turnReason(member, turn, status, failure), error: failure ?? null, postSeq: post?.seq ?? null })
    return outcome(consultation, turn)
  }

  // Only active turns are observed. Reasons change on transitions, not on every
  // tick; existing timestamps let every UI age them without more disk writes.
  async function observeTurn(consultation, member, turn, token, signal) {
    const state = { reason: turn.reason }
    while (!signal.aborted) {
      await setTimeout(pollMs, undefined, { signal }).catch(() => undefined)
      if (signal.aborted) return
      const [status, posts] = await Promise.all([
        client.status(signal).catch(() => null), listPosts(store, consultation.id),
      ])
      if (signal.aborted) return
      const retryLimit = await observeState(consultation, member, turn, token, state, { status, posts, signal })
      if (retryLimit) return { retryLimit }
    }
  }

  // The same observation applies while the prompt connection is open or after
  // it broke: losing that connection must not restore an unbounded retry wait.
  async function observeState(consultation, member, turn, token, state, { status, posts, signal, undelivered }) {
    const lane = await store.withStoreLock((transaction) => readLane(transaction, member.snapshot.model.lane))
    if (signal?.aborted) return null
    if (lane) sweepLane(lane)
    const retry = retryStatus(status?.[member.sessionID])
    const old = lane?.leases.find((entry) => entry.sessionID === member.sessionID && entry.state === "unknown")
    const queued = lane?.queue.some((entry) => entry.sessionID === member.sessionID)
    const posted = posts.some((post) => post.turn === turn.n)
    const retryLimit = retry?.attempt > MAX_RETRIES
      ? `${member.letter}'s server request failed after ${retry.attempt} attempts; stopping this member: ${retry.message}` : null
    const reason = retryLimit ?? (old ? `${member.letter}'s previous generation is unverified; ${lane.reconcile === "manual" ? "server reconciliation is required" : "waiting for verified runtime and server completion"}`
      : posted ? `${member.letter}'s post was received; waiting for its turn to finish`
      : retry ? `${member.letter}'s server is retrying (${retry.attempt}/${MAX_RETRIES}): ${retry.message}`
      : undelivered ? `${member.letter}'s request has no confirmed delivery; waiting without sending it twice`
      : queued ? `${member.letter}'s ${turn.kind} turn is queued, waiting for server capacity`
      : !status ? `Waiting for readable runtime status for ${member.letter}'s ${turn.kind} turn`
      : `Waiting for ${member.letter}'s ${turn.kind} post; its request is running`)
    if (reason !== state.reason) {
      await settleTurn(store, consultation.id, turn.n, token, { reason })
      state.reason = reason
    }
    return retryLimit
  }

  async function turnReason(member, turn, status, error) {
    if (["failed", "timed-out", "unknown"].includes(status)) {
      const lane = await store.withStoreLock((transaction) => readLane(transaction, member.snapshot.model.lane)).catch(() => undefined)
      if (lane) sweepLane(lane)
      if (lane?.leases.some((entry) => entry.sessionID === member.sessionID && entry.state === "unknown"))
        return `${member.letter}'s ${turn.kind} turn ${status}; its previous generation is unverified: ${lane.reconcile === "manual" ? "server reconciliation is required" : "waiting for verified runtime and server completion"}${error ? ` (${String(error).slice(0, 200)})` : ""}`
    }
    if (error) return `${member.letter}'s ${turn.kind} turn ${status}: ${String(error).slice(0, 300)}`
    if (status === "posted") return `${member.letter}'s ${turn.kind} post was received`
    if (status === "no-post") return `${member.letter}'s ${turn.kind} turn ended without a post${turn.kind === "discussion" ? "; counted as a pass" : turn.reminder ? "; reminder already sent" : "; one reminder follows"}`
    if (status === "interrupted") return `${member.letter}'s ${turn.kind} turn was interrupted; its input will not be sent again`
    if (status === "unknown") return `${member.letter}'s ${turn.kind} outcome is unknown; waiting for verified runtime and server completion`
    if (status === "timed-out") return `${member.letter}'s ${turn.kind} turn reached its time limit and stopped`
    return `${member.letter}'s ${turn.kind} turn is ${status}`
  }

  async function waitIdle(sessionID) {
    const deadline = Date.now() + idleMs
    const check = async () => {
      const status = await client.status().catch(() => null)
      if (status && !busy(status, sessionID)) return true
      if (Date.now() > deadline) return false
      await setTimeout(pollMs)
      return check()
    }
    return check()
  }

  // A turn's end as read from its session, stored with its reason and post; one that ended without a
  // post keeps the member's final answer, whether recovery after a restart or polling found it.
  async function settleObserved(consultation, member, turn, token, observed, posts) {
    await settleTurn(store, consultation.id, turn.n, token, { ...observed, reason: await turnReason(member, turn, observed.status, observed.error),
      postSeq: posts.find((post) => post.turn === turn.n)?.seq ?? null, answer: observed.status === "no-post" ? await finalText(member, turn) : null })
  }

  async function finalText(member, turn) {
    const messages = await client.messages(member.sessionID, PAGE).catch(() => [])
    const last = messages.findLast((message) => message.info.role === "assistant" && message.info.parentID === turn.messageID)
    return last?.parts?.filter((part) => part.type === "text" && !part.synthetic).map((part) => part.text).join("\n").slice(0, 20000) ?? null
  }

  async function outcome(consultation, turn) {
    const settled = (await listTurns(store, consultation.id)).find((item) => item.n === turn.n)
    const post = settled.status === "unknown" ? null : (await listPosts(store, consultation.id)).find((item) => item.turn === turn.n) ?? null
    return { post, failed: !post && ["failed", "timed-out", "interrupted", "unknown"].includes(settled.status) ? settled.status : null, answer: settled.answer ?? null, reason: settled.reason }
  }

  // The report post is the outbox: its objections are filed under ids derived from it, so the
  // report tool and a restart each file one exactly once.
  async function fileReports(consultation) {
    const posts = (await listPosts(store, consultation.id)).filter((post) => post.kind === "closing")
    const filed = []
    for (const post of posts) for (const [index, objection] of recordedObjections(post).entries()) {
      filed.push((await fileObjection(store, { id: reportObjectionID(consultation.id, post.seq, index), consultation: consultation.id, member: post.member,
        text: objection.text, severity: objection.severity ?? "medium", evidence: objection.evidence ?? [] })).id)
    }
    return filed
  }

  async function end(consultation, token, phase, reason, extra = {}) {
    const objections = await fileReports(consultation)
    const posts = await listPosts(store, consultation.id)
    return updateConsultation(store, consultation.id, (record) => ENDED_PHASES.includes(record.phase) ? undefined : endedRecord(record, phase, reason, { posts, objections, extra }),
      { driver: token, ending: true })
  }

  // finishedAt is written last: a crash before it leaves the consultation for the next sweep,
  // which tells main and cleans up again.
  async function finish(consultation) {
    await notify(consultation, { kind: consultation.phase })
    await cleanup(consultation)
    await updateConsultation(store, consultation.id, (record) => record.finishedAt ? undefined : { ...record, finishedAt: Date.now() })
    await logTeam(store.directory, { type: "note", from: "council", detail: `Consultation ${consultation.id} ${consultation.phase}: ${consultation.endedReason}` })
  }

  // Each member is released once its session and sandbox are proven done; one still holding
  // work stays unreleased (a later cleanup tries again), and its note says why.
  async function cleanup(consultation) {
    for (const member of consultation.members.filter((item) => (item.sessionID || item.sandbox?.path) && item.released !== true)) {
      const kept = await release(member)
      // A released fork is deleted: it cannot be a child of main, so the runtime's "continue the
      // last session" would land in it. The board keeps every post. A side question's fork is the
      // /btw panel's to close.
      const removed = !kept && member.start === "fork" && consultation.kind !== "btw" && member.sessionID
        ? await client.remove(member.sessionID).then((why) => why === undefined, () => false) : false
      await updateConsultation(store, consultation.id, (record) => ({ ...record, members: record.members.map((item) => item.name !== member.name ? item
        : kept ? { ...item, released: false, note: item.note?.endsWith(`kept: ${kept}`) ? item.note : `${item.note ? `${item.note}; ` : ""}${item.sandbox?.path ? "sandbox" : "session"} kept: ${kept}` }
          : { ...item, released: true, ...removed ? { removed: true } : {} }) }))
    }
    return readConsultation(store, consultation.id)
  }

  // For an ended consultation: try again to release members an earlier cleanup kept.
  async function settle(id) {
    const consultation = await readConsultation(store, id)
    if (!ENDED_PHASES.includes(consultation.phase)) throw new Error(`Consultation ${id} has not ended`)
    return cleanup(consultation)
  }

  // A sandbox goes only once its member's session reads idle, no generation of it still holds
  // a lane, and every process it started has stopped. Otherwise it stays, and this says why.
  async function release(member) {
    if (member.sessionID && !await waitIdle(member.sessionID)) return "its session is still busy"
    if (member.sessionID && await openGeneration(store, member.sessionID).catch(() => true)) return "generation lease still open"
    if (!member.sandbox?.path) return null
    const settled = await sandboxes.settle(member.sandbox).catch((error) => ({ settled: false, reason: String(error.message).slice(0, 120) }))
    if (!settled.settled) return settled.reason ?? `processes ${settled.survivors?.join(", ") || "unknown"} still running`
    return sandboxes.remove(workspace, member.sandbox).then(() => null, (error) => `removal failed: ${String(error.message).slice(0, 120)}`)
  }

  // A fenced read: refused once the consultation ended or another driver took it.
  async function fenced(id, token) {
    return updateConsultation(store, id, () => undefined, { driver: token })
  }

  async function setMember(id, name, token, change) {
    return updateConsultation(store, id, (record) => ({ ...record, members: record.members.map((item) => item.name === name ? { ...item, ...change,
      reason: change.reason ?? change.note ?? (change.status ? `${item.letter}'s session is ${change.status}` : item.reason) } : item) }), { driver: token })
  }

  function openingText(consultation, member) {
    if (member.start === "fork") return turnText({ kind: "opening", letter: member.letter, description: member.description, question: consultation.question, source: consultation.source, sandbox: member.sandbox, capabilities })
    return `${councilBrief({ consultation, member, goal: consultation.context?.goal, plan: consultation.context?.plan, planStatus: consultation.context?.planStatus,
      revisions: consultation.context?.revisions, tasks: consultation.context?.tasks, objections: consultation.context?.objections, sandbox: member.sandbox })}\n\n${ANSWER}`
  }

  return { open, drive, reply, cancel, settle, sweep, running, created }
}

// The consultation ended in phase: its result is what each member last posted (posts) and the
// objections their reports filed.
function endedRecord(record, phase, reason, { posts = [], objections = [], extra = {} } = {}) {
  const last = (member) => posts.findLast((post) => post.member === member.name && post.kind === "closing") ?? posts.findLast((post) => post.member === member.name)
  const members = record.members.map((member) => ({ name: member.name, letter: member.letter, start: member.start, status: member.status, note: member.note,
    verdict: last(member)?.verdict ?? null, reported: posts.some((post) => post.member === member.name && post.kind === "closing"),
    sandbox: member.sandbox?.ready ? "ready" : member.sandbox?.reason ?? null }))
  const agreement = members.reduce((counts, member) => member.verdict ? { ...counts, [member.verdict]: (counts[member.verdict] ?? 0) + 1 } : counts, {})
  const unverified = !record.source?.commit || (record.source?.dirtyCount ?? 0) > 0
  return { ...record, phase, reason: `Council ${phase}: ${reason}`, endedReason: reason, result: { reason, members, agreement, objections, unverified, source: record.source, key: record.key, ...extra }, reportedAt: Date.now() }
}

// How main's answer post changes the consultation: in the reply, and again from the post when a
// crash lost that update. An answer gives every member one more post; a decline does not.
function applyAnswer(record, post) {
  const declined = post.declined === true
  const others = record.requests.some((item) => item.id !== post.answers && item.status === "open")
  return { ...record,
    requests: record.requests.map((item) => item.id === post.answers ? { ...item, status: declined ? "declined" : "answered", answerSeq: post.seq } : item),
    board: declined || !record.board ? record.board : reopen(record.board),
    phase: record.phase !== "waiting" ? record.phase : declined && !others ? "closing" : "discussion" }
}

function busy(status, sessionID) {
  return Boolean(status[sessionID]) && status[sessionID].type !== "idle"
}

// A generation the transport still holds for the session (queued, granted, dispatching or of
// unknown outcome) may still run in the sandbox.
async function openGeneration(store, sessionID) {
  return store.withStoreLock(async (transaction) => {
    const names = (await readdir(path.join(store.directory, "lanes"))).filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
    const lanes = await Promise.all(names.map(async (name) => {
      const key = (await transaction.readRecord(`lanes/${name}`)).key
      if (typeof key !== "string" || laneFile(key) !== `lanes/${name}`) throw new Error("Invalid generation lane filename")
      return sweepLane(await readLane(transaction, key))
    }))
    return lanes.some((lane) => [...lane.queue, ...lane.leases].some((entry) => entry.sessionID === sessionID))
  })
}

// Where a member can run, decided before any session exists. A member's turn time is the
// engine's, so its job deadline and the engine's timer agree. A fork runs as main's agent with
// main's variant: another agent has another system prompt and tool list, and a variant changes
// the request's options, so either would make the server read main's whole context again.
// A cold member keeps its previous lane while its session persists, even if that lane must queue.
// A fresh start uses its own server, or, when that is full, its model on
// another server with room (src/team-placement.js). A fork keeps main's model, whose cached context
// it reuses.
function place(registry, member, main, urgency, settings, team, turnMs, leads, load = new Map(), previous) {
  const skip = (reason) => ({ name: member.name, skip: reason })
  const own = resolveModel(registry, member.model, false)
  if (!own.model.id) return skip(`${member.model} has no upstream model id`)
  if (((member.spendCap ?? null) !== null || settings.dailySpendCap !== null) && own.provider.unmetered !== true)
    return skip("spend caps need the spend ledger, which is not available yet: remove the cap, or mark the provider unmetered if it is self-hosted")
  if (!keyReady(own.provider)) return skip(`needs ${own.provider.apiKeyEnv}`)
  const reason = member.start !== "fork" ? null : !main || main.reference !== member.model ? "cold start: main's session is on another model"
    : own.model.context && main.used > 0.7 * own.model.context ? "cold start: main's context is nearly full" : null
  const start = reason ? "cold" : member.start
  // A fork is main's own context on main's own model, server and slot, as main's next request would
  // be (src/council-config.js slotWorker): the lane rules keep other work off main's, never main's own.
  const lane = start === "fork" ? null : laneConflict(registry, own, team)
  if (lane) return skip(lane)
  // Members run in the root Instance, which knows only the models configured at launch.
  const launched = [registry.main, ...Object.values(registry.specialists).filter((item) => item.enabled && item.model).map((item) => item.model),
    ...councilMembers(registry).filter((other) => other.enabled).map((other) => other.model)]
  const equivalents = start === "fork" || !team ? [] : equivalentModels(registry, member.model).filter((other) => launched.includes(other) && !laneConflict(registry, resolveModel(registry, other, false), team))
  const room = (other) => laneRoom(registry, other, load)
  const retained = previous && (previous === member.model || equivalents.includes(previous)) ? previous : undefined
  const reference = start === "fork" || !team ? member.model
    : retained ?? (room(member.model) > 0 ? member.model : undefined)
      ?? equivalents.filter((other) => room(other) > 0).sort((a, b) => room(b) - room(a))[0] ?? member.model
  const selected = resolveModel(registry, reference, false)
  const policy = teamPolicy(registry, selected.provider)
  const host = (item) => physicalKey(item.provider.baseURL)
  const effort = reachableEffort(effortProfile(selected.provider, selected.model), member.effort)
  const description = creativeModel(selected)
    ? member.description + " For visual work review layout, interaction, accessibility and animation timing against supplied screenshots or frame evidence. State what remains unseen."
    : member.description
  return { name: member.name, description, model: reference, effort, avatar: member.avatar, color: member.color,
    start, agent: start !== "fork" ? "council" : leads.includes(main.agent) ? main.agent : "nurel", variant: start === "fork" ? main.variant ?? null : null,
    note: reason ?? (reference === member.model ? null : reference === previous ? `runs on ${host(selected)} again, where its last consultation ran`
      : `${host(own)} is full, so it runs on ${host(selected)} with the same model`),
    snapshot: { version: 1, role: "council", member: member.name, consultation: null, start: null, agent: null, owner: null, rank: RANK[urgency] ?? 1,
      model: { reference, providerID: selected.providerID, alias: selected.alias, upstreamID: selected.model.id,
        provider: { ...selected.provider, models: { [selected.alias]: selected.model } }, lane: laneKey(selected.provider, selected.model) },
      team: { concurrency: policy.concurrency, prefillLimit: policy.prefillLimit, reconcile: policy.reconcile },
      bounds: { modelRequests: settings.stepsPerTurn, timeoutMs: turnMs }, effort } }
}

// The team scheduler's worker-lane rules (workerResource), checked up front with a reason. Without
// a coding team there is no scheduler, so nothing keeps main's opening on its own server.
function laneConflict(registry, selected, team) {
  const main = resolveModel(registry, registry.main, false)
  const beside = (other) => physicalKey(other.provider.baseURL) === physicalKey(selected.provider.baseURL)
    && !(isOpenRouterGateway(other.provider, other.model) && isOpenRouterGateway(selected.provider, selected.model))
  const host = new URL(selected.provider.baseURL).host
  if (!team) return beside(main) ? "without a coding team nothing schedules main's server, so a member there could take main's opening; put this member on another server or enable a coder" : null
  if (beside(main) && main.model.slot !== undefined && (selected.model.slot === undefined || selected.model.slot === main.model.slot))
    return `it would run on main's slot ${laneKey(main.provider, main.model)}; choose a member on another slot or server`
  if (beside(main) && main.model.slot === undefined && selected.model.slot !== undefined)
    return `main's model on ${host} has no slot, so the server may give main any slot, this member's too; pin main's slot first with nurelcode slots configure`
  if (beside(main) && main.model.slot === undefined && teamPolicy(registry, selected.provider).concurrency <= 1)
    return `${host} runs one request at a time and that opening stays main's; raise its team concurrency or choose a member on another server`
  // Offered models and chat agents' models are coordinator lanes too, under the same rule.
  const lanes = [...Object.entries(registry.providers).flatMap(([id, provider]) => Object.entries(provider.models).filter(([, model]) => model.offered).map(([alias]) => `${id}/${alias}`)),
    ...Object.values(registry.specialists).filter((item) => item.enabled && agentRole(item) === "primary" && item.model).map((item) => item.model)]
  const coordinator = lanes.filter((reference) => reference !== registry.main).map((reference) => ({ reference, ...resolveModel(registry, reference, false) }))
    .find((other) => beside(other) && (other.model.slot === undefined || selected.model.slot === undefined || other.model.slot === selected.model.slot))
  return coordinator ? `it would share the coordinator model lane ${coordinator.reference}; choose a member on a worker or dedicated server` : null
}

function btwMember(registry) {
  return { name: "btw", enabled: true, description: "A side question answered from main's context", model: registry.main, effort: "default", avatar: null, color: null, forkContext: true, spendCap: null, start: "fork" }
}

// What a completion check is bound to: the goal and the revision of each active criterion.
export function goalReference(ledger) {
  return ledger?.goal ? { id: ledger.goal.id, revision: ledger.revision, criteria: Object.fromEntries(ledger.criteria.filter((item) => !item.dropped).map((item) => [item.id, item.rev])) } : null
}

// council-sandbox.js takes the sandbox path; the engine hands over the member's sandbox record.
const defaultSandboxes = {
  source: sourceIdentity,
  create: createSandbox,
  wrapAvailable: async () => process.platform === "darwin" || process.platform === "linux" && Boolean(await findBwrap()),
  settle: (sandbox) => settleSandbox(sandbox.path),
  remove: (workspace, sandbox) => removeSandbox(workspace, sandbox.path),
}
