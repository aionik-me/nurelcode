import { createHash, randomUUID } from "node:crypto"
import { access, realpath, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { pluginTool } from "./plugin-api.js"
import { teamStore } from "./team-store.js"
import { loadRegistry } from "./registry.js"
import { frozenInstance } from "./team-config.js"
import { councilSettings } from "./council-config.js"
import { effortOptions, effortProfile } from "./effort-policy.js"
import { assessGoal, goalSummary, loadGoal } from "./goal.js"
import { readPlan, planState } from "./plan-record.js"
import { EVIDENCE_CHARACTERS, OBJECTION_EVIDENCE, fileObjection, listObjections, pruneObjections } from "./objections.js"
import { createCouncilEngine, goalReference } from "./council-engine.js"
import { restrictCall } from "./council-hooks.js"
import { inheritPrefix } from "./fork-prefix.js"
import { findBwrap, sandboxCommand, sourceIdentity } from "./council-sandbox.js"
import { argumentList, parsed, objectionEntry, claimCompletion, heldConsultations, listConsultations, listPosts, listTurns, publishPost, pruneConsultations, readConsultation, reportObjectionID, settleCompletion, updateConsultation, ENDED_PHASES } from "./council-store.js"
import { evictStale } from "./stale-files.js"
import { logTeam } from "./team-log.js"
import { admittedRoot } from "./team-lineage.js"
import { heavyBash, machinePool, plainCommand } from "./machine-pool.js"
import { CAPABILITIES, EVENT_TYPES, deleteSession, hooks, replyPermission, sessionInfo, transcript, PIECE_EVENT } from "./engine/index.js"
import { startupTimed } from "./startup.js"
import { readTeamPause, refuseWhilePaused } from "./team-pause.js"

const engines = new Map()
const VERDICTS = ["support", "concerns", "object"]
const MAX_REQUESTS = 3
const MINUTE = 60000
// Completion checks one goal revision and plan may get, each on another source.
const COMPLETION_CHECKS = 3
// What one post or report may carry: room for a thorough answer, bounded so the board stays readable.
const POST = { text: 16000, points: 40, point: 1500, evidence: 30, proof: 4000, objections: 20 }
const URGENCIES = ["background", "normal", "urgent"]
const REQUEST_FILE = /^creq-[a-f0-9]{8}\.json$/
// The screens and the inline /btw publish this TUI command when they record a request.
const REQUEST_SIGNAL = /^nurel\.btw:creq-[a-f0-9]{8}$/
const TOASTS = { completion: "Completion check", user: "Council", btw: "Side question" }
const CLOSING_SHUT = "Your report belongs to your closing turn, which is not open; stop now"
// What a member is told when a call of its would have asked the user for permission.
const MEMBER_ASK = "A council member cannot ask the user for permission: nobody watches this session. Do without this call, or name what it would show in your post so main can check it."
const COMPLETION_QUESTION = "Completion check: main reports the work complete. Verify every acceptance criterion against the source you were given: run the tests, start the app on an uncommon free port and check it with workflow_app_view, and try the main flows. Object, with evidence, to anything that does not hold."

// The council in the runtime: main's council tools, the member tools bound to a member's
// current turn, the member policy on every tool call, refused permission prompts, durable wakes
// and the completion check. Task and review Instances never host council sessions.
// options.sandboxes replaces the engine's sandbox adapters (and the source identity); tests use it.
export default startupTimed("council-plugin", councilPlugin)

async function councilPlugin(input, options) {
  if (await frozenInstance(options.workspace, input.directory)) return {}
  const tool = await pluginTool(input)
  const z = tool.schema
  const workspace = await realpath(options.workspace)
  const coordinator = options.coordinator ?? "nurel"
  const leads = [coordinator, ...(options.chatAgents ?? [])]
  // Under allow-all (src/config.js forkAsks) main's agent asks nothing; a fork that runs as main gets
  // main's asks back as its session's own rules, so a member's prompt is still refused, never allowed.
  const client = councilClient(input.client, workspace, options.forkAsks ? { [coordinator]: options.forkAsks } : {})
  const source = options.sandboxes?.source ?? sourceIdentity
  const temporary = [await realpath(tmpdir()), "/private/tmp", "/tmp"]
  // Members' sandbox setup and commands share the machine's heavy-command slots with coders and reviews.
  const machine = machinePool({ registry: options.registry })
  const heavy = heavyBash({ pool: machine, client: input.client, directory: workspace })
  const state = { store: undefined, bwrap: undefined, members: new Map(), noted: new Set(), unreadable: new Set(), pruned: 0, assessed: null, sweeping: undefined, timer: undefined, swept: undefined, armed: false }
  const store = async () => state.store ??= await teamStore(workspace)
  // Reads only: a workspace that never used the council gets no team state. Only a missing
  // manifest means that; any other failure is an unreadable store, never an empty one.
  const existing = () => access(path.join(workspace, ".nurel", "team", "manifest.json"))
    .then(() => store(), (error) => { if (error.code === "ENOENT") return null; throw error })
  // An embedding host may own this cache; runtime Instances share the default.
  const cache = options.engines ?? engines
  const engine = async () => {
    const team = await store()
    if (!cache.has(workspace)) cache.set(workspace, createCouncilEngine({ store: team, workspace, client, sandboxes: options.sandboxes, leads, bounded: machine.runInSlot,
      inherit: (parentID, childID) => inheritPrefix({ workspace, parentID, childID, messages: (id) => client.messages(id) }),
      readRegistry: () => loadRegistry(options.registry, options.workspace), notify: (consultation, event) => wake(consultation, event), capabilities: options.capabilities }))
    return cache.get(workspace)
  }
  const createdHere = (sessionID) => cache.get(workspace)?.created.has(sessionID) === true
  // A council session is registered before its first prompt and never changes role, so an answer
  // read from a readable store is cached either way. An unreadable store answers unknown and
  // caches nothing: it must never pass for "not a member".
  const memberOf = async (sessionID) => {
    if (state.members.has(sessionID)) return state.members.get(sessionID)
    const found = await councilMember(sessionID).catch(() => ({ unknown: true }))
    if (!found?.unknown && !found?.partial) state.members.set(sessionID, found)
    return found
  }
  const councilMember = async (sessionID) => {
    const team = await existing()
    if (!team || !await team.isCouncil(sessionID)) return null
    const actor = await team.actor({ sessionID, directory: workspace })
    // A member whose consultation cannot be read is still a member, read-only until it can be.
    const consultation = await readConsultation(team, actor.consultation).catch(() => null)
    return { actor, member: consultation?.members.find((item) => item.name === actor.member) ?? null, partial: !consultation }
  }
  const lead = async (context) => {
    const found = leads.includes(context.agent) ? await memberOf(context.sessionID) : true
    if (found?.unknown) throw new Error("The team records could not be read, so the council is unavailable; check .nurel/team")
    if (found) throw new Error(`Only the ${coordinator} coordinator or a chat agent can use the council`)
  }
  // A post belongs to the member's current native turn: the assistant message running the call
  // must answer the member's dispatched turn, so a stale or foreign call never posts for it.
  const memberTurn = async (context, kinds) => {
    const found = await memberOf(context.sessionID)
    if (!found || found.unknown) throw new Error("Only a council member can post to the board")
    const team = await store()
    const consultation = await readConsultation(team, found.actor.consultation)
    if (ENDED_PHASES.includes(consultation.phase)) throw new Error(`Consultation ${consultation.id} has ended; stop now`)
    const posts = await listPosts(team, consultation.id)
    const turn = (await listTurns(team, consultation.id)).find((item) => item.member === found.actor.member && ["claimed", "dispatched"].includes(item.status) && !posts.some((post) => post.turn === item.n))
    if (!turn) throw new Error(kinds.includes("closing") ? CLOSING_SHUT : "It is not your turn on the board; stop now")
    const current = turn.status === "dispatched" ? await client.message(context.sessionID, context.messageID).catch(() => null) : null
    if (current?.info.role !== "assistant" || current.info.sessionID !== context.sessionID || !await continuesTurn(context.sessionID, current.info.parentID, turn.messageID))
      throw new Error("This post does not belong to your current turn; stop now")
    if (!kinds.includes(turn.kind)) throw new Error(kinds.includes("closing") ? CLOSING_SHUT : "This is your closing turn: file it with workflow_council_report")
    return { team, consultation, turn, member: consultation.members.find((item) => item.name === found.actor.member) }
  }
  // An automatic compaction inside the turn leaves the posting assistant answering the runtime's
  // own continuation user; its strict compaction chain must lead back to the turn's message.
  const continuesTurn = async (sessionID, parentID, turnMessageID) => parentID === turnMessageID
    || admittedRoot(await client.messages(sessionID).catch(() => []), parentID, new Set([turnMessageID])) === turnMessageID
  // While the store cannot be read, a session this process created is still refused; any other
  // session runs unchecked, and the team log says so once per session.
  const unchecked = async (sessionID) => {
    if (createdHere(sessionID)) throw new Error("Council policy could not be checked (the team records are unreadable), so this council session's call is refused")
    if (state.noted.has(sessionID)) return
    state.noted.add(sessionID)
    await logTeam(path.join(workspace, ".nurel", "team"), { type: "note", from: "council",
      detail: `Council policy could not be checked for ${sessionID}: the team records are unreadable, so its tool calls run unchecked` })
  }
  const toast = (title, message, variant = "info") => Promise.resolve()
    .then(() => input.client.tui.showToast({ body: { title, message: message.slice(0, 240), variant, duration: 8000 } })).catch(() => undefined)
  // A consultation whose record cannot be read is left out of every list here, so the rest still
  // advance and wake main, and the user is told once per process (the engine's sweep logs it too).
  const unreadable = (id) => {
    if (state.unreadable.has(id)) return
    state.unreadable.add(id)
    void toast("Council record unreadable", `Consultation ${id} cannot be read, so the council leaves it out; restore .nurel/team/council/${id}/consultation.json`, "warning")
  }
  const consultations = (team) => listConsultations(team, { damaged: unreadable })
  // The comms feed's entries: small, and never more than 200 characters of any text.
  const feed = (entry) => logTeam(path.join(workspace, ".nurel", "team"), { type: "council", ...entry })
  const open = async (request) => {
    // A paused team calls no model, so no consultation opens (src/team-pause.js).
    await refuseWhilePaused(await store(), "no council consultation starts")
    const consultation = await (await engine()).open(request)
    await feed({ event: "opened", consultation: consultation.id, detail: clip(consultation.question, 200) })
    return consultation
  }

  // Durable wakes: the consultation records each one (pending, sending, sent, refused or
  // uncertain), once per kind however often the engine reports it. A side question is the
  // user's own and never wakes main (skipped); the record still shows its toast once.
  async function wake(consultation, event) {
    const team = await store()
    const key = event.kind === "request" ? `request:${event.request.id}` : event.kind
    const text = wakeText(consultation, event)
    const token = randomUUID()
    const recorded = await updateConsultation(team, consultation.id, (record) => record.wakes?.[key] ? undefined
      : { ...record, wakes: { ...record.wakes, [key]: { status: consultation.origin === "btw" ? "skipped" : "pending", tries: 0, text, token } } })
    if (recorded.wakes[key].token === token) {
      if (TOASTS[consultation.origin] && event.kind !== "request")
        await toast(TOASTS[consultation.origin], text, event.kind === "failed" || consultation.result?.agreement?.object ? "warning" : "info")
      await feed(event.kind === "request"
        ? { event: "request", consultation: consultation.id, member: event.request.member, label: event.request.letter, detail: clip(event.request.question, 200) }
        : { event: "reported", consultation: consultation.id, detail: reportDetail(consultation, event) })
    }
    await deliver(team).catch(() => undefined)
  }

  // A wake goes only to an idle owner, at most once a minute per owner across Instances and
  // restarts. A refusal (a 4xx response) is tried three times; a server error or no answer may
  // have reached the runtime, so it is never repeated, and neither is a send a crash cut off.
  async function deliver(team) {
    const status = await client.status().catch(() => null)
    if (!status) return
    for (const consultation of await consultations(team)) {
      const due = Object.entries(consultation.wakes ?? {}).find(([, entry]) => entry.status === "pending" || entry.status === "refused" && entry.tries < 3)
      if (!due || Object.hasOwn(status, consultation.owner) && status[consultation.owner]?.type !== "idle") continue
      if (!await reserveMinute(team, consultation.owner)) continue
      const [key, entry] = due
      const attempt = randomUUID()
      const reserved = await updateConsultation(team, consultation.id, (record) => record.wakes[key].status !== entry.status || record.wakes[key].tries !== entry.tries ? undefined
        : { ...record, wakes: { ...record.wakes, [key]: { ...record.wakes[key], status: "sending", attempt, tries: entry.tries + 1 } } })
      if (reserved.wakes[key].attempt !== attempt) continue
      const outcome = await client.promptAsync(consultation.owner, coordinator, entry.text)
        .then((response) => !response?.error ? "sent" : definite(response) ? "refused" : "uncertain", () => "uncertain")
      await updateConsultation(team, consultation.id, (record) => record.wakes[key].attempt !== attempt ? undefined
        : { ...record, wakes: { ...record.wakes, [key]: { ...record.wakes[key], status: outcome } } })
    }
  }

  // The owner's last wake, shared by every Instance through the store, reserved before sending.
  function reserveMinute(team, owner) {
    return team.withStoreLock(async (transaction) => {
      const file = `council-wakes/${createHash("sha256").update(owner).digest("hex")}.json`
      const last = await transaction.readRecord(file, { optional: true })
      if (Date.now() - (last?.at ?? 0) < MINUTE) return false
      await transaction.writeRecord(file, { owner, at: Date.now() })
      return true
    })
  }

  // The automatic check of main's claim that the work is done. It needs a goal with active
  // criteria, and either a complete plan still signed off for that goal or every active criterion
  // met. One check is open per owner at a time; each key (owner, goal and criteria revisions,
  // plan version, exact source) gets one check, after the previous one ended, and never another.
  // A goal revision and plan get at most COMPLETION_CHECKS: a working tree that keeps changing under
  // met criteria would otherwise call the council again after every check.
  async function completion(team) {
    state.armed = false
    const registry = await loadRegistry(options.registry, options.workspace).catch(() => null)
    if (!registry || !councilSettings(registry).completionCheck) return
    const ledger = await loadGoal(workspace).catch(() => null)
    if (!ledger?.goal || !ledger.criteria.some((item) => !item.dropped)) return
    const plan = await readPlan(team, { history: 3 }).catch(() => null)
    const planDone = plan?.head.kind === "complete" && planState(plan.head, ledger).current
    const records = await consultations(team)
    const goal = goalReference(ledger)
    if (records.filter((item) => item.origin === "completion" && isDeepStrictEqual(item.goal, goal) && item.plan === (plan?.head.number ?? null)).length >= COMPLETION_CHECKS) return
    // Criteria not met at this revision stay unmet until the ledger changes (only their files changing
    // back could meet them), so their source is not read for them.
    if (!planDone && state.assessed?.revision === ledger.revision && !state.assessed.met) return
    // From here the check also follows the source, which no record the sweep compares shows.
    state.armed = true
    const owner = await newestCoordinator(team, client)
    if (!owner) return
    if (records.some((item) => item.origin === "completion" && item.owner === owner && !ENDED_PHASES.includes(item.phase))) return
    // The key, the consultation and its brief all come from these same values.
    const identity = await source(workspace)
    if (!planDone && !await criteriaMet(ledger, identity)) return
    const key = createHash("sha256").update(JSON.stringify({ owner, goal, plan: plan?.head.number ?? null,
      source: { commit: identity.commit, tree: identity.tree, dirty: identity.dirtyDigest } })).digest("hex")
    const claim = await claimCompletion(team, key)
    if (!claim.claimed) return abandoned(team, claim.record)
    const unverifiable = !identity.commit ? "this checkout has no Git commit to verify against"
      : identity.dirtyDigest === "too-many" ? "there are too many changed files (over 500) to bind a check to the exact source; commit them first"
      : identity.dirtyDigest === "unverifiable" ? "the checkout has file names git cannot hash, so the result could not be bound to the exact source" : null
    if (unverifiable) {
      await settleCompletion(team, key, null, unverifiable)
      return toast("Completion check cannot run", `The automatic completion check cannot run: ${unverifiable}.`, "warning")
    }
    const opened = await open({ owner, origin: "completion", key, urgency: "normal", question: COMPLETION_QUESTION, ledger, plan, source: identity })
      .then((consultation) => ({ id: consultation.id, reason: null }), (error) => ({ id: null, reason: String(error.message).slice(0, 300) }))
    await settleCompletion(team, key, opened.id, opened.reason)
    if (opened.reason) await toast("Completion check could not start", opened.reason, "warning")
  }

  // Assessing reads every evidence file, so it runs again only once the ledger or the source changed:
  // evidence holds only while its files are as it read them, so met on one source is not met on another.
  async function criteriaMet(ledger, identity) {
    const key = JSON.stringify([ledger.revision, identity.commit, identity.tree, identity.dirtyDigest])
    if (state.assessed?.key !== key) state.assessed = { key, revision: ledger.revision, met: await assessGoal(workspace, ledger).then((assessed) => {
      const summary = goalSummary(assessed)
      return summary.total > 0 && summary.met === summary.total
    }, () => false) }
    return state.assessed.met
  }

  // A claim whose consultation never opened belongs to a process that stopped in between (opening
  // takes seconds). It is reported once and never retried.
  async function abandoned(team, record) {
    if (record?.status !== "opening" || Date.now() - record.at < 5 * MINUTE) return
    await settleCompletion(team, record.key, null, "the completion check could not start: its process stopped before the consultation opened")
    await toast("Completion check could not start", "The completion check could not start: its process stopped before the consultation opened. It is not retried.", "warning")
  }

  // The screens' requests (council-requests/<id>.json, written by the TUI with the team store).
  // One failing request never holds up the others or the rest of the sweep.
  async function requests(team) {
    const folder = team.records("council-requests")
    const unsettled = { found: false }
    for (const name of (await folder.list({ namesOnly: true })).filter((item) => REQUEST_FILE.test(item))) await Promise.resolve().then(async () => {
      const request = await folder.read(name)
      if (request?.status === "pending" && !request.closeRequested || request?.status === "opening" || request?.closeRequested && !request.closed && request.kind === "btw") unsettled.found = true
      if (request?.status === "pending" && !request.closeRequested) return openRequest(team, name)
      if (request?.status === "opening" && Date.now() - (request.openingAt ?? 0) > 5 * MINUTE) return abandonedRequest(team, name, request)
      if (request?.closeRequested && !request.closed && request.kind === "btw") return closeRequest(team, name, request)
    }).catch(() => undefined)
    return unsettled.found
  }

  // Claimed under the store lock, so one Instance opens it. The consultation's key is the request
  // id, so a claim a crash cut off can still find what it opened.
  async function openRequest(team, name) {
    const token = randomUUID()
    const claimed = await changeRequest(team, name, (record) => record.status !== "pending" || record.closeRequested ? undefined
      : { ...record, status: "opening", token, openingAt: Date.now() })
    if (claimed.token !== token) return
    const problem = requestProblem(claimed, name) ?? (await team.isCouncil(claimed.owner).catch(() => true) ? "only main's session can own a request" : null)
    const opened = problem ? { reason: problem } : await open({ kind: claimed.kind, owner: claimed.owner, question: claimed.question, key: claimed.id,
      previous: claimed.previous, spoken: claimed.spoken,
      urgency: claimed.urgency ?? (claimed.kind === "btw" ? "background" : "normal"), origin: claimed.kind === "btw" ? "btw" : "user" })
      .then((consultation) => ({ id: consultation.id }), (error) => ({ reason: clip(error.message, 300) }))
    const saved = await changeRequest(team, name, (record) => record.status !== "opening" || record.token !== token ? undefined
      : { ...record, ...opened.id ? { status: "opened", consultation: opened.id } : { status: "refused", reason: opened.reason } })
    // A claim given up as stuck meanwhile was refused to the user, so its consultation does not run.
    if (opened.id && saved.consultation !== opened.id) await (await engine()).cancel(opened.id, "its request was given up").catch(() => undefined)
  }

  // Opening takes seconds; a claim still opening after five minutes belongs to a process that
  // stopped. It keeps the consultation it opened, if any, and is never opened again.
  async function abandonedRequest(team, name, request) {
    const made = (await consultations(team)).find((item) => item.key === request.id && item.origin !== "completion")
    await changeRequest(team, name, (record) => record.status !== "opening" || record.token !== request.token ? undefined
      : { ...record, ...made ? { status: "opened", consultation: made.id } : { status: "refused", reason: "could not start" } })
  }

  // The user closed a side question: a running one is cancelled (which cleans up before it
  // returns), and its fork is deleted unless pinned once the consultation has ended and been
  // cleaned up. Until every step holds, the next sweep tries again.
  async function closeRequest(team, name, request) {
    if (request.status === "opening") return
    if (request.status !== "opened") return changeRequest(team, name, (record) => record.closed ? undefined
      : { ...record, ...record.status === "pending" ? { status: "refused", reason: "closed by the user" } : {}, closed: true, closedAt: Date.now() })
    if (!ENDED_PHASES.includes((await readConsultation(team, request.consultation)).phase))
      await (await engine()).cancel(request.consultation, "closed by the user").catch(() => undefined)
    const finished = await readConsultation(team, request.consultation)
    if (finished.phase !== "cancelled" && !finished.finishedAt) return
    // Deleting a session is destructive: only once every member is released (session idle, no
    // generation holding a lane, sandbox settled and removed); otherwise the next sweep retries.
    const ended = await (await engine()).settle(request.consultation)
    if (ended.members.some((member) => member.sessionID && member.released !== true)) return
    const removed = request.pinned ? [] : await Promise.all(ended.members.filter((member) => member.sessionID).map((member) => Promise.resolve()
      .then(() => client.remove(member.sessionID)).then((why) => why === undefined, () => false)))
    if (removed.includes(false)) return
    await changeRequest(team, name, (record) => record.closed ? undefined : { ...record, closed: true, closedAt: Date.now() })
  }

  // gated: the timer's fallback pass, which runs only while something waits (an open consultation,
  // a wake to deliver, a request to settle, an armed completion check) or once the team's records,
  // the registry or the goal changed since the last pass. Idle, it costs one folder listing.
  const sweep = (gated = false) => {
    if (state.sweeping) return state.sweeping
    const work = (async () => {
      const team = await existing()
      // While the team pauses or is paused no consultation advances and nothing wakes main. Pausing
      // and resuming write the team's pause record, which changes the signature below.
      if (!team || await readTeamPause(team)) return
      // Taken before anything is read: a change while this pass runs makes the next tick pass again.
      const signature = (await Promise.all([team.signature(), ...[options.registry, path.join(workspace, ".nurel", "goal.json")]
        .map((file) => stat(file).then((info) => `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`, () => "none"))])).join("|")
      // An armed completion check alone follows the source, which no record shows: once a minute will do.
      if (gated && state.swept?.signature === signature && (!state.swept.waiting || state.swept.following && Date.now() - state.swept.at < MINUTE)) return
      await (await engine()).sweep()
      const unsettled = await requests(team).catch(() => true)
      await deliver(team)
      await completion(team)
      // Records done with long ago go, once a day: finished consultations, objections dealt with, and
      // completion claims and wake times nothing wrote for STALE_MS (src/stale-files.js).
      if (Date.now() - state.pruned > 24 * 60 * MINUTE) {
        state.pruned = Date.now()
        await Promise.all([pruneConsultations(team), pruneObjections(team), ...["council-completions", "council-wakes"].map((folder) => evictStale(path.join(team.directory, folder)))])
          .catch(() => undefined)
      }
      const busy = unsettled || (await consultations(team)).some((item) => item.phase !== "cancelled" && !item.finishedAt
        || Object.values(item.wakes ?? {}).some((entry) => entry.status === "pending" || entry.status === "refused" && entry.tries < 3))
      state.swept = { signature, waiting: busy || state.armed, following: !busy && state.armed, at: Date.now() }
    })().catch(() => undefined).finally(() => { state.sweeping = undefined; options.sweeps?.delete(work) })
    state.sweeping = work
    options.sweeps?.add(work)
    return work
  }
  state.timer = setInterval(() => void sweep(true), 10000)
  state.timer.unref?.()
  // options.council false (src/config.js): no member can take part in this launch, so main is not
  // offered the council, only the result of a consultation this workspace held earlier, which its
  // digest names.
  const held = options.council === false && await heldConsultations(workspace)
  const offered = (tools) => options.council !== false ? tools : held ? { workflow_council_result: tools.workflow_council_result } : {}

  return hooks({
    tools: offered({
      workflow_council_ask: tool({ description: "Ask the council (independent advisor models) a question: a design choice, a risky change, whether work is really done. They read the project, run checks in their own sandboxes, debate and report; it runs in the background and its result wakes you. Continue your work meanwhile.",
        args: { question: z.string().min(1).max(4000), members: z.array(z.string()).optional(), urgency: z.enum(["background", "normal", "urgent"]).optional() },
        async execute(args, context) {
          await lead(context)
          const consultation = await open({ owner: context.sessionID, question: args.question, members: args.members, urgency: args.urgency ?? "normal", origin: "main" })
          return JSON.stringify({ id: consultation.id, members: consultation.members.map((member) => ({ name: member.name, letter: member.letter, start: member.start, note: member.note })),
            skipped: consultation.skipped, note: "The council works in the background; its result wakes you.",
            // Without a commit no member sandbox can be checked out: the council still runs, read-only.
            ...consultation.source?.commit ? {} : { commands: `Members cannot run commands until the project has a Git commit (${consultation.source?.reason ?? "no Git commit"}): they read files and mark command-dependent points unverified. When checks matter, run workflow_git_init first (the user allows it) and ask again.` } })
        } }),
      workflow_council_result: tool({ description: "Read a consultation. By default a digest: its phase, open objections, each investigation request, the latest posts in short and what you must decide. post: a board post's seq for that post in full; detail: true for the whole record (every member, the board's last 40 posts, each objection with its evidence). Never waits.",
        args: { id: z.string(), post: z.number().int().optional(), detail: z.boolean().optional() },
        async execute(args, context) {
          await lead(context)
          const team = await existing()
          if (!team) throw new Error(`Unknown consultation ${args.id}`)
          const consultation = await readConsultation(team, args.id)
          const posts = await listPosts(team, args.id)
          // One damaged objection record, of any consultation, must not hide every consultation's result.
          const lost = []
          const objections = (await listObjections(team, { damaged: (id) => lost.push(id) })).filter((item) => item.consultation === args.id)
          const unreadable = lost.length ? { unreadable: `Objection${lost.length === 1 ? "" : "s"} ${lost.slice(0, 5).join(", ")}${lost.length > 5 ? ` (+${lost.length - 5} more)` : ""} cannot be read and ${lost.length === 1 ? "is" : "are"} left out; restore ${lost.length === 1 ? "it" : "them"} in .nurel/team/objections` } : {}
          if (ENDED_PHASES.includes(consultation.phase) && !consultation.read) await updateConsultation(team, args.id, (record) => ({ ...record, read: true }))
          const letters = Object.fromEntries(consultation.members.map((member) => [member.name, member.letter]))
          const full = (post) => ({ seq: post.seq, member: post.member, letter: post.member ? letters[post.member] : null, kind: post.kind, verdict: post.verdict ?? null,
            text: String(post.text ?? "").slice(0, POST.text), points: post.points ?? [], evidence: post.evidence ?? [], ask: post.askLetter ?? null, request: post.request ?? null, pass: post.pass === true })
          // The runtime hands arguments over unchecked: a seq or flag may arrive as text.
          if (args.post !== undefined && args.post !== null) {
            const post = posts.find((item) => item.seq === Number(args.post))
            if (!post) throw new Error(`${args.id} has no post ${args.post}; its posts are 1-${posts.length}`)
            return JSON.stringify({ id: consultation.id, post: full(post) })
          }
          if (args.detail === true || args.detail === "true") return fittedResult({ id: consultation.id, phase: consultation.phase, question: consultation.question, reason: consultation.endedReason ?? null,
            members: consultation.members.map((member) => ({ name: member.name, letter: member.letter, start: member.start, status: member.status, note: member.note })),
            requests: consultation.requests, result: consultation.result,
            objections: objections.map((item) => ({ id: item.id, member: item.member, severity: item.severity, text: item.text, evidence: item.evidence, status: item.status })),
            board: posts.slice(-40).map(full), ...unreadable })
          return JSON.stringify({ ...councilDigest(consultation, posts, objections, letters), ...unreadable })
        } }),
      workflow_council_reply: tool({ description: "Answer a council member's investigation request in a consultation: id is the consultation (council-…), request the request id (req-1); give the findings (yours, or a background agent's), or decline with a reason. The board then resumes.",
        args: { id: z.string().describe("The consultation id, such as council-0a1b2c3d"), request: z.string().describe("The request id, such as req-1"), text: z.string().max(20000).optional(), decline: z.string().max(2000).optional() },
        async execute(args, context) {
          await lead(context)
          const target = await replyTarget(await existing(), args)
          const consultation = await (await engine()).reply(target.id, { request: target.request, text: args.text, decline: args.decline })
          // Main holds its own answer in this call and each request from its wake: only what changed comes back.
          const open = consultation.requests.filter((item) => item.status === "open").map((item) => item.id)
          return JSON.stringify({ id: consultation.id, phase: consultation.phase, request: { id: target.request, status: consultation.requests.find((item) => item.id === target.request)?.status ?? null },
            ...open.length ? { open, next: `Answer ${open.join(", ")} too with workflow_council_reply.` } : {} })
        } }),
      workflow_council_post: tool({ description: `Council members only: your one post for this turn, then stop. verdict: support, concerns or object (required in your opening). points (at most ${POST.points}) and evidence (at most ${POST.evidence}); more are cut. ask: another member's letter to answer next. request: { question, scope }, an investigation for main to assign. pass: true when you have nothing new.`,
        args: { text: z.string().max(POST.text).optional(), verdict: z.enum(VERDICTS).optional(), points: z.array(z.string().max(POST.point)).max(POST.points).optional(),
          evidence: z.array(z.string().max(POST.proof)).max(POST.evidence).optional(), ask: z.string().describe("Another member's letter, such as B").optional(),
          request: z.object({ question: z.string().max(2000), scope: z.string().max(500).optional() }).optional(), pass: z.boolean().optional() },
        async execute(args, context) {
          const current = await memberTurn(context, ["opening", "discussion"])
          const given = postArguments(args)
          const others = current.consultation.members.filter((item) => item.name !== current.member.name)
          if (current.turn.kind === "opening" && !given.verdict) throw new Error("Your opening answer needs a verdict: support, concerns or object")
          if (!given.pass && !given.text) throw new Error('A post needs text (points alone are fine), or pass: true. Example: { "text": "The walls collide", "verdict": "concerns", "points": ["…"] }')
          // A member asked by name ("glimmer", "member B", "b") is asked by its letter; an ask that
          // names no other member is left out of the post, which says so, rather than refused.
          const wanted = given.ask?.trim().replace(/^member\s+/i, "").toLowerCase()
          const asked = wanted ? others.find((item) => item.letter.toLowerCase() === wanted || item.name.toLowerCase() === wanted) : undefined
          const notes = [...given.notes, ...given.ask && !asked ? [`ask "${clip(given.ask, 40)}" names no other member, so no one was asked; the members you can ask are ${others.map((item) => `${item.letter} (${item.name})`).join(", ") || "none"}`] : []]
          if (given.request && current.consultation.requests.length >= MAX_REQUESTS) throw new Error(`Investigation limit reached (${MAX_REQUESTS}); make your point without it`)
          await publishPost(current.team, current.consultation.id, { member: current.member.name, kind: current.turn.kind, turn: current.turn.n, content: { text: given.text,
            verdict: given.verdict, points: given.points, evidence: given.evidence, askLetter: asked?.letter ?? null, request: given.request, pass: given.pass } })
          await feed({ event: "post", consultation: current.consultation.id, member: current.member.name, label: current.member.letter,
            ...given.verdict ? { verdict: given.verdict } : {}, ...given.pass ? { pass: true } : {}, ...given.text ? { detail: clip(given.text, 200) } : {} })
          return `Posted as ${current.member.letter}${notes.length ? ` (${notes.join("; ")})` : ""}. Your turn ends here: stop now.`
        } }),
      workflow_council_report: tool({ description: "Council members only, in your closing turn: your final position, then stop. objections: what main must fix or overrule, each with evidence.",
        args: { text: z.string().max(POST.text), verdict: z.enum(VERDICTS), points: z.array(z.string().max(POST.point)).max(POST.points).optional(), evidence: z.array(z.string().max(POST.proof)).max(POST.evidence).optional(),
          objections: z.array(z.object({ text: z.string().max(2000), severity: z.enum(["high", "medium", "low"]).optional(), evidence: z.array(z.string().max(EVIDENCE_CHARACTERS)).max(OBJECTION_EVIDENCE).optional() })).max(POST.objections).optional() },
        async execute(args, context) {
          const current = await memberTurn(context, ["closing"])
          const given = postArguments(args)
          if (!given.text) throw new Error("Your report needs its text")
          if (!given.verdict) throw new Error("Your report needs a verdict: support, concerns or object")
          const objections = argumentList(args.objections, "objections", POST.objections, objectionEntry)
          const post = await publishPost(current.team, current.consultation.id, { member: current.member.name, kind: "closing", turn: current.turn.n,
            content: { text: given.text, verdict: given.verdict, points: given.points, evidence: given.evidence, objections } })
          const notes = given.notes.length ? ` (${given.notes.join("; ")})` : ""
          const who = { consultation: current.consultation.id, member: current.member.name, label: current.member.letter }
          await feed({ event: "post", ...who, verdict: given.verdict, detail: clip(given.text, 200) })
          // Filed now and again when the consultation ends; ids derived from the post make the second a no-op.
          for (const [index, objection] of objections.entries()) {
            await fileObjection(current.team, { id: reportObjectionID(current.consultation.id, post.seq, index), consultation: current.consultation.id, member: current.member.name,
              text: objection.text, severity: objection.severity ?? "medium", evidence: objection.evidence ?? [] })
            await feed({ event: "objection", ...who, detail: clip(`${objection.severity ?? "medium"}: ${objection.text}`, 200) })
          }
          return `Reported as ${current.member.letter}${objections.length ? ` with ${objections.length} objection${objections.length === 1 ? "" : "s"}` : ""}${notes}. Stop now.`
        } }),
    }),
    // Each member turn is one job with the turn's own message. Its deadline is the engine's bound
    // for the turn (dispatch plus turn time, less a second), however late this hook runs.
    userMessage: async (hook, output) => {
      if (output.message?.role !== "user") return
      const found = await memberOf(hook.sessionID)
      if (found?.unknown && createdHere(hook.sessionID)) throw new Error("This council session's records could not be read; it takes no turn until they can be")
      if (!found || found.unknown) return
      const team = await store()
      const turn = (await listTurns(team, found.actor.consultation)).find((item) => item.member === found.actor.member && item.messageID === output.message.id && ["claimed", "dispatched"].includes(item.status))
      if (!turn) throw new Error("This council session only takes turns from its consultation")
      const deadlineAt = (turn.dispatchedAt ?? 0) + found.actor.snapshot.bounds.timeoutMs - 1000
      if (deadlineAt <= Date.now()) throw new Error(`Council turn ${turn.n} ran past its time before it was admitted; it takes no more work`)
      await team.admitCouncilJob({ sessionID: hook.sessionID, messageID: output.message.id, deadlineAt })
    },
    // A member's effort applies after the effort plugin's, which keys effort by agent name.
    sampling: async (hook, output) => {
      const found = await memberOf(hook.sessionID)
      const level = found?.actor?.snapshot.effort
      if (!level || level === "default") return
      const model = found.actor.snapshot.model
      const profile = effortProfile(model.provider, model.provider.models[model.alias])
      if (!profile?.levels.includes(level)) return
      output.options = effortOptions(profile, level, output.options)
      if (profile.transport !== "openrouter" && !profile.kwargs?.[level]) output.options.reasoningEffort = level
    },
    beforeTool: async (call, output) => {
      const found = await memberOf(call.sessionID)
      if (found?.unknown) return unchecked(call.sessionID)
      if (!found) return
      const sandbox = found.member?.sandbox ?? null
      state.bwrap ??= findBwrap()
      const bwrap = await state.bwrap
      // A command sent again with the priority prefix it ran with is confined as written.
      if (call.tool === "bash") output.args.command = plainCommand(output.args.command)
      const written = output.args.command
      await restrictCall(call, output.args, { workspace, temporary, sandbox, side: found.actor.consultation.startsWith("btw-"),
        wrap: (command) => sandboxCommand({ command, sandbox: sandbox.path, gitAdmin: sandbox.gitAdmin, bwrap }) })
      if (call.tool === "bash") await heavy.before(output.args, { sessionID: call.sessionID, callID: call.callID, written, project: workspace })
    },
    afterTool: async (call) => heavy.after(call.args),
    directory: input.directory,
    onDispose: async () => { clearInterval(state.timer) },
    // Called for every event: a reply's every streamed piece returns at once, with no promise to make.
    onEvent: ({ event }) => event?.type === PIECE_EVENT ? undefined : (async () => {
      if (event?.type === "message.part.updated") await heavy.settled(event.properties?.part)
      if ([EVENT_TYPES.permissionAsked, EVENT_TYPES.permissionUpdated].includes(event?.type)) {
        const request = event.properties
        if (!request?.sessionID || !request.id) return
        const found = await memberOf(request.sessionID)
        // A member never asks the user, who does not watch its session: whatever would need a prompt
        // is refused at once, and the member is told why with the call's result. An ask the store
        // cannot place stays for the user, whose UI shows one no chat on screen shows (src/tui-app.jsx).
        if (found && (!found.unknown || createdHere(request.sessionID)))
          await replyPermission(input.client, request, "reject", { directory: workspace, message: MEMBER_ASK })
            .catch(() => undefined)
        return
      }
      // A request just recorded opens now instead of at the next sweep.
      if (event?.type === EVENT_TYPES.command && REQUEST_SIGNAL.test(event.properties?.command ?? "")) {
        const team = await existing().catch(() => null)
        if (team) await requests(team).catch(() => undefined)
        return
      }
      if (event?.type === "session.idle") await sweep()
    })(),
  })
}

function wakeText(consultation, event) {
  if (consultation.kind === "btw") return event.kind === "failed" ? `${consultation.id} could not answer: ${consultation.endedReason}` : `${consultation.id} answered: ${clip(consultation.result?.answer ?? "", 200)}`
  if (event.kind === "request") return `[Council] Member ${event.request.letter} asks for an investigation in ${consultation.id}: ${String(event.request.question).slice(0, 400)}. Answer with workflow_council_reply (findings, or decline with a reason).`
  const what = consultation.origin === "completion" ? `Completion check ${consultation.id}` : `Consultation ${consultation.id}`
  if (event.kind === "failed") return `[Council] ${what} could not run: ${consultation.endedReason}. Read it with workflow_council_result.`
  const agreement = consultation.result?.agreement ?? {}
  const objections = consultation.result?.objections?.length ?? 0
  return `[Council] ${what} reported: ${agreement.support ?? 0} support, ${agreement.concerns ?? 0} concerns, ${agreement.object ?? 0} object; ${objections} new objection${objections === 1 ? "" : "s"}${consultation.result?.unverified ? " (main's checkout had no commit or uncommitted changes, so command checks are unverified)" : ""}. Read it with workflow_council_result.`
}

// What main reads of a consultation by default: where it stands and what main must decide, each text
// in short. A board of long posts once ran past the runtime's own limit and main parsed the spilled
// file with a script; a post in full is one call away (post: seq), and so is the whole record.
function councilDigest(consultation, posts, objections, letters) {
  const open = objections.filter((item) => item.status === "open")
  const requests = consultation.requests.map((item) => ({ id: item.id, member: item.letter, status: item.status, question: clip(item.question, 200) }))
  const waiting = requests.filter((item) => item.status === "open")
  const verdicts = Object.fromEntries((consultation.result?.members ?? []).map((member) => [member.name, member.verdict]))
  return { id: consultation.id, phase: consultation.phase, question: clip(consultation.question, 300), ...consultation.endedReason ? { reason: clip(consultation.endedReason, 200) } : {},
    ...consultation.result?.agreement ? { agreement: consultation.result.agreement } : {},
    members: consultation.members.map((member) => `${member.letter} ${member.name} (${member.status}${verdicts[member.name] ? `, ${verdicts[member.name]}` : ""})`).join(" · "),
    objections: { open: open.length, total: objections.length, ...open.length ? { list: open.slice(0, 10).map((item) => `${item.id} ${item.severity} from ${item.member}: ${clip(item.text, 160)}`) } : {} },
    ...requests.length ? { requests } : {},
    posts: { count: posts.length, latest: posts.slice(-5).map((post) => ({ seq: post.seq, by: post.member ? letters[post.member] : post.kind === "investigation" ? "investigation" : "main", kind: post.kind,
      ...post.verdict ? { verdict: post.verdict } : {}, ...post.pass ? { pass: true } : { excerpt: clip(post.text, 240) } })) },
    decide: [
      ...waiting.map((item) => `Answer ${item.id} (member ${item.member}) with workflow_council_reply: findings, or decline with a reason.`),
      ...open.length ? [`Fix or overrule each open objection with workflow_objection_resolve (${open.slice(0, 10).map((item) => item.id).join(", ")}${open.length > 10 ? ", …" : ""}).`] : [],
      ...!waiting.length && !ENDED_PHASES.includes(consultation.phase) ? [`Nothing yet: the council is ${consultation.phase === "waiting" ? "waiting" : "still working"}; its result wakes you.`] : [],
      ...!open.length && ENDED_PHASES.includes(consultation.phase) ? ["Nothing: no objection of this consultation is open."] : [],
    ],
    more: "post: <seq> reads one post in full; detail: true the whole record." }
}

function reportDetail(consultation, event) {
  if (event.kind === "failed") return clip(`could not run: ${consultation.endedReason}`, 200)
  if (consultation.kind === "btw") return "answered"
  const agreement = consultation.result?.agreement ?? {}
  const objections = consultation.result?.objections?.length ?? 0
  return `${VERDICTS.filter((verdict) => agreement[verdict]).map((verdict) => `${agreement[verdict]} ${verdict}`).join(", ") || "no verdicts"}; ${objections} objection${objections === 1 ? "" : "s"}`
}

// A request as the screens write it; anything else is refused, never guessed at.
function requestProblem(request, name) {
  if (request.version !== 1 || `${request.id}.json` !== name || !["council", "btw"].includes(request.kind) || typeof request.question !== "string" || !request.question.trim()
    || request.question.length > 4000 || request.urgency !== undefined && !URGENCIES.includes(request.urgency) || typeof request.owner !== "string" || !/^[\w-]{1,200}$/.test(request.owner))
    return "the request is malformed"
}

function changeRequest(team, name, change) {
  return team.withStoreLock(async (transaction) => {
    const record = await transaction.readRecord(`council-requests/${name}`)
    const next = change(record)
    if (next === undefined) return record
    await transaction.writeRecord(`council-requests/${name}`, next)
    return next
  })
}

function clip(text, length) {
  const value = String(text ?? "")
  return value.length <= length ? value : `${value.slice(0, length - 1)}…`
}

// The owner of an automatic check: the newest coordinator whose session still exists. Each
// candidate is read again through the store's checks, so a record that mixes roles or names
// another session never becomes the owner. An unreadable newest session leaves ownership
// unknown until a later sweep; it never hands the check to an older coordinator.
async function newestCoordinator(team, client) {
  const records = team.records("actors")
  const actors = await Promise.all((await records.list({ namesOnly: true })).map((name) => records.read(name).catch(() => null)))
  const checked = await Promise.all(actors.filter((actor) => actor?.role === "coordinator")
    .map((actor) => team.actor({ sessionID: actor.sessionID, directory: team.workspace }).catch(() => null)))
  const coordinators = checked.filter((actor) => actor?.role === "coordinator").sort((a, b) => b.createdAt - a.createdAt)
  for (const actor of coordinators) if (await client.exists(actor.sessionID)) return actor.sessionID
  return null
}

// A definite refusal: the runtime answered with a 4xx status, so the request had no effect.
function definite(response) {
  return response?.response?.status >= 400 && response.response.status < 500
}

// The runtime calls the engine and the plugin need. A definite refusal is told apart from an
// unknown outcome (no response, or a server error), which must never be retried as new work.
// asks: by agent, the rules a fork running as that agent keeps as its session's own (the runtime
// applies them after the agent's).
function councilClient(client, directory, asks) {
  const query = { directory }
  const reason = (response) => String(response?.error?.data?.message ?? response?.error?.name ?? JSON.stringify(response?.error ?? "unknown")).slice(0, 200)
  const created = async (call) => {
    const response = await call()
    if (response.data?.id) return { id: response.data.id }
    if (definite(response)) return { refused: reason(response) }
    throw new Error(reason(response))
  }
  const messages = async (id, limit) => {
    const response = await client.session.messages({ path: { id }, query: { ...query, limit } })
    if (response.error) throw new Error(reason(response))
    return response.data ?? []
  }
  return {
    // A fork whose rules cannot be set is never prompted: deleted, it is a refused fork (the member
    // starts cold); one that cannot be deleted either is an unknown outcome.
    async fork(sessionID, before, agent) {
      const forked = await created(() => client.session.fork({ path: { id: sessionID }, query, body: before ? { messageID: before } : {} }))
      if (!forked.id || !asks[agent]) return forked
      const limited = await client.session.update({ path: { id: forked.id }, query, body: { permission: asks[agent] } }).catch((error) => ({ error: { name: String(error.message) } }))
      if (!limited?.error) return forked
      const removed = await deleteSession(client, forked.id, { directory })
      if (removed) throw new Error(`fork ${forked.id} kept no limits (${reason(limited)}) and was not deleted (${removed})`)
      return { refused: `its limits could not be set: ${reason(limited)}` }
    },
    create: (title, permission, parentID) => created(() => client.session.create({ query, body: { title, permission, ...parentID ? { parentID } : {} } })),
    title: (id, title) => client.session.update({ path: { id }, query, body: { title } }),
    // Undefined once the session is gone, else why not (deleteSession).
    remove: (id) => deleteSession(client, id, { directory }),
    exists: (id) => sessionInfo(client, id, { directory }).then(() => true, (error) => {
      if (error.code === "not_found") return false
      throw error
    }),
    // A side question's text is marked so the generation plugin keeps main's reasoning in its prefix.
    async prompt(id, { agent, model, variant, messageID, text, side }) {
      const response = await client.session.prompt({ path: { id }, query, body: { agent, model, ...variant ? { variant } : {}, messageID,
        parts: [{ type: "text", text, ...side ? { metadata: { nurelSide: true } } : {} }] } })
      if (response.error && !definite(response)) throw new Error(reason(response))
      return { error: response.error ? reason(response) : transcript.errorMessage(response.data?.info), interrupted: transcript.failure(response.data?.info)?.kind === "aborted",
        finish: response.data?.info?.finish ?? null,
        text: (response.data?.parts ?? []).filter((part) => part.type === "text" && !part.synthetic).map((part) => part.text).join("\n") }
    },
    // The message, or null only when the runtime definitely has none.
    async message(id, messageID) {
      const response = await client.session.message({ path: { id, messageID }, query })
      if (response.data) return response.data
      if (response.response?.status === 404) return null
      throw new Error(reason(response))
    },
    messages,
    async status(signal) {
      const response = await client.session.status({ query, ...signal ? { signal } : {} })
      if (response.error) throw new Error(reason(response))
      return response.data ?? {}
    },
    abort: (id) => Promise.resolve().then(() => client.session.abort({ path: { id }, query })).catch(() => undefined),
    // A consultation's wake is NurelCode's, never the user's reply or writing (synthetic).
    promptAsync: (id, agent, text) => client.session.promptAsync({ path: { id }, query, body: { agent, parts: [{ type: "text", text, synthetic: true }] } }),
    // A fork runs as main's agent with main's variant. The runtime takes both from the session's
    // latest user message; past a long turn, a step's own record of them (a summary's runs as the
    // compaction agent, so it does not count).
    async mainState(sessionID) {
      const recent = await messages(sessionID, 20)
      const assistants = recent.filter((message) => message.info.role === "assistant")
      const last = assistants.findLast((message) => message.info.time?.completed) ?? assistants.at(-1)
      const tokens = last?.info.tokens
      const user = recent.findLast((message) => message.info.role === "user")?.info
      const step = assistants.findLast((message) => !message.info.summary && message.info.agent !== transcript.summaryAgent)?.info
      return { reference: last ? `${last.info.providerID}/${last.info.modelID}` : null, used: tokens ? tokens.input + (tokens.cache?.read ?? 0) + tokens.output : 0,
        inProgress: assistants.findLast((message) => !message.info.time?.completed)?.info.id, agent: user?.agent ?? step?.agent ?? null,
        variant: (user ? user.model?.variant : step?.variant) ?? null }
    },
  }
}

// A consultation as workflow_council_result's whole record shows it (detail: true), within the
// runtime's whole-output limit. Past it the runtime showed main only the output's head, which for one
// long JSON line was nothing, and saved the rest to a file whose single line grep then refused
// ("Ripgrep JSON record exceeded 65536 bytes"). Every verdict stays. Past the limit the question,
// requests and objections keep their start (open objections first); older posts lose their points
// and evidence and keep the start of their text, then the oldest go, each counted; last, objections
// beyond what fits go, counted. post: N still shows any post in full.
function fittedResult(result) {
  const budget = CAPABILITIES.toolOutputBytes - 4096
  const fits = (value) => Buffer.byteLength(JSON.stringify(value)) <= budget
  if (fits(result)) return JSON.stringify(result)
  const brief = (post) => ({ seq: post.seq, member: post.member, letter: post.letter, kind: post.kind, verdict: post.verdict, text: clip(post.text, 300), shortened: true })
  const objections = result.objections.toSorted((a, b) => Number(b.status === "open") - Number(a.status === "open"))
    .map((item) => ({ ...item, text: clip(item.text, 600), evidence: item.evidence.slice(0, 3).map((entry) => clip(entry, 300)) }))
  const base = { ...result, question: clip(result.question, 1000), objections,
    requests: result.requests.map((item) => ({ ...item, question: clip(item.question, 300), scope: clip(item.scope, 200) })) }
  const shortened = result.board.map((_, count) => ({ ...base, board: result.board.map((post, index) => index < count + 1 ? brief(post) : post) })).find(fits)
  if (shortened) return JSON.stringify({ ...shortened, note: "Long texts are cut and older posts shortened (shortened: true) to fit the output; the newest posts are whole. post: N shows a post in full." })
  const briefs = result.board.map(brief)
  const kept = briefs.map((_, dropped) => ({ ...base, board: briefs.slice(dropped + 1), omitted: dropped + 1 })).find(fits)
  if (kept) return JSON.stringify({ ...kept, note: `Long texts are cut, the ${kept.omitted} oldest posts left out and the rest shortened to fit the output. post: N shows a post in full.` })
  const bare = objections.map((_, cut) => ({ ...base, objections: objections.slice(0, objections.length - cut - 1), objectionsOmitted: cut + 1, board: [], omitted: briefs.length })).find(fits)
    ?? { ...base, objections: [], objectionsOmitted: objections.length, board: [], omitted: briefs.length }
  return JSON.stringify({ ...bare, note: `Long texts are cut, every post and the last ${bare.objectionsOmitted} objections left out to fit the output; workflow_plan_status lists the objections and post: N shows a post.` })
}

// A member's post arguments as they are recorded, checked here because the runtime does not check
// them against the schema, with notes on what was cut or read another way: a post refused for its
// size or shape costs a whole model request at a large context, so what can be kept is (the first
// points, a request whose question sits in another field).
function postArguments(args) {
  if (args.text !== undefined && typeof args.text !== "string") throw new Error("text must be text")
  if (args.verdict !== undefined && args.verdict !== null && !VERDICTS.includes(args.verdict)) throw new Error("verdict must be support, concerns or object")
  if (args.ask !== undefined && args.ask !== null && typeof args.ask !== "string") throw new Error("ask takes a member's letter")
  const notes = []
  const cut = (value, limit, label) => {
    if (value.length <= limit) return value
    notes.push(`${label} cut to ${limit} of its ${value.length} characters`)
    return `${value.slice(0, limit - 1)}…`
  }
  const list = (value, label, max, limit) => {
    const given = typeof value === "string" ? value.trim() ? parsed(value) ?? [value] : [] : value ?? []
    if (!Array.isArray(given)) throw new Error(`${label} must be a list of text`)
    if (given.length > max) notes.push(`kept the first ${max} of ${given.length} ${label}`)
    return given.slice(0, max).map((entry, index) => cut(typeof entry === "string" ? entry : JSON.stringify(entry), limit, `${label} entry ${index + 1}`))
  }
  const written = typeof args.request === "string" ? args.request.trim() : undefined
  const decoded = written ? parsed(written) : undefined
  const raw = written === undefined ? args.request ?? null : !written ? null
    : decoded && typeof decoded === "object" ? decoded : { question: typeof decoded === "string" ? decoded : written }
  // The question may come in another field (text, query, investigation) or as the scope alone.
  const question = raw && typeof raw === "object" ? [raw.question, ...Object.values(raw), raw.scope].find((value) => typeof value === "string" && value.trim() && value !== raw.scope)
    ?? (typeof raw.scope === "string" && raw.scope.trim() ? raw.scope : undefined) : undefined
  if (raw !== null && !question) throw new Error("request needs a question: { question, scope }, both text")
  // Points without text are the post: they become its text, one bullet line each, rather than a refusal.
  const points = list(args.points, "points", POST.points, POST.point)
  const text = cut(args.text?.trim() ?? "", POST.text, "text")
  return { text: text || cut(points.map((point) => `- ${point}`).join("\n"), POST.text, "text"), verdict: args.verdict ?? null, points: text ? points : [],
    evidence: list(args.evidence, "evidence", POST.evidence, POST.proof), ask: args.ask || null,
    request: question ? { scope: typeof raw.scope === "string" ? cut(raw.scope, 500, "request scope") : "", question: cut(question.trim(), 2000, "request question") } : null,
    pass: args.pass === true || args.pass === "true", notes }
}

// The consultation and request a reply answers. Main often names the request (req-1) as the
// consultation, or leaves the request wrong while the consultation has only one open: the open
// requests decide which it meant, and a miss lists them. A request the consultation knows goes to
// the engine as given, which says if it is answered or ended.
async function replyTarget(team, args) {
  const consultations = team ? await listConsultations(team, { damaged: () => {} }).catch(() => []) : []
  const named = consultations.find((item) => item.id === args.id)
  if (named?.requests.some((request) => request.id === args.request)) return { id: args.id, request: args.request }
  const open = consultations.filter((item) => !ENDED_PHASES.includes(item.phase)).flatMap((item) => item.requests.filter((request) => request.status === "open")
    .map((request) => ({ id: item.id, request: request.id, letter: request.letter, question: request.question })))
  const candidates = named ? open.filter((item) => item.id === named.id) : open.filter((item) => [args.id, args.request].includes(item.request))
  if (candidates.length === 1) return candidates[0]
  if (!open.length) throw new Error(`No council request is open${named ? ` in ${named.id}` : ""}, so there is nothing to reply to`)
  throw new Error(`No single open council request matches id ${clip(args.id, 40)} and request ${clip(args.request, 40)}. Open requests: ${open.map((item) => `id ${item.id} request ${item.request} (${item.letter}: ${clip(item.question, 80)})`).join("; ")}`)
}
