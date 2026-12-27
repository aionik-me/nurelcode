import { createHash } from "node:crypto"
import { readFileSync, realpathSync, statSync } from "node:fs"
import path from "node:path"
import timers from "node:timers/promises"
import { CHECKLIST, PRODUCTION_FILE, RULES_VERSION, classifyCommand } from "./production-risk.js"
import { MAIN_UNAVAILABLE_MS, actionLine, actionsForKey, annotateAction, bindingOf, coveringGrant, createAction, decideAction, listGrants, lostAttempt, moveAction, readAction, readPolicy } from "./production-records.js"
import { logTeam } from "./team-log.js"
import { loadRegistry } from "./registry.js"
import { outageWait } from "./model-outage.js"
import { showToast, transcript, writePart } from "./engine/index.js"
import { productionLanded } from "./production-watch.js"

// The production guard at work (src/production-risk.js judges, src/production-records.js
// remembers). A coder's shell call that is a production step waits for a decision before it is
// admitted: before the task's tool claim, machine slot or any lock is taken, so nothing it holds can
// keep main from deciding. Main decides with workflow_production_review (src/team-plugin.js), the
// user in /production or with nurelcode production; a grant the user made decides at once. One keyed
// urgent message wakes an idle main once; a busy or down main leaves the step pending and visible, and
// past MAIN_UNAVAILABLE_MS (or at once while main's model is down) the user is told they can decide
// it. Nothing is approved by waiting. A denial is final for that exact step; a cancelled task, a call
// that ends or a step that changed after its approval is never run. Once a step starts, its record
// says so, so a crash leaves it unknown, never replayed. The wait is work, not a stall: the coder's
// supervision sees a running tool. A library, not a plugin.

const POLL_MS = 500
const REGISTRY_TTL_MS = 30000
// How long an earlier production judgement of the same command holds: a settings change cannot
// downgrade a step that was reviewed, or is still waiting, as production.
const STICKY_MS = 24 * 3600000
export const HOLD_TITLE = "waiting for main's production review"
const servers = new Map()

/**
 * A command judged against the workspace's production settings, its scripts read within the budget
 * (never run), symlinks resolved, and the team's model servers named. The policy comes along, for the
 * version a decision binds to.
 */
export async function judgeCommand({ workspace, registry, command, cwd, worktree, dirty }) {
  const policy = await readPolicy(workspace)
  const risk = classifyCommand(command, { cwd, worktree, workspace, production: policy.production, inference: await inferenceHosts(registry),
    readFile: boundedRead, realpath: resolvedPath, dirty })
  return { risk, policy }
}

/** The model servers the registry names, as host:port, cached briefly: a shell call should not reread the registry. */
export async function inferenceHosts(registry) {
  if (!registry) return []
  const cached = servers.get(registry)
  if (cached && Date.now() - cached.at < REGISTRY_TTL_MS) return cached.hosts
  const hosts = await loadRegistry(registry).then((loaded) => [...new Set(Object.values(loaded.providers ?? {}).flatMap((provider) => {
    try {
      const url = new URL(provider.baseURL)
      return [url.port ? `${url.hostname}:${url.port}` : `${url.hostname}:${url.protocol === "https:" ? 443 : 80}`]
    } catch { return [] }
  }))], () => [])
  servers.set(registry, { at: Date.now(), hosts })
  return hosts
}

/**
 * Holds a coder's shell call that is a production step until it is decided, and resolves what the
 * call carries on with: { actionID } once approved (its record started), { caution } for a step worth
 * a second look, or {} for no recognised impact. Throws, with the reason the coder reads, when it is
 * denied, cancelled or changed. ctx: { store, client, directory (the coder's Instance), registry };
 * stopped() says why the task no longer accepts work, or undefined; signal ends the wait with the call;
 * permitted() says whether the task's own checks admit the call: one they refuse is left to them.
 */
export async function holdCoderShell(ctx, { task, call, command, workdir, signal, stopped, permitted = async () => true }) {
  const workspace = ctx.store.workspace
  const cwd = path.resolve(task.worktree, workdir ?? ".")
  const judged = await judgeCommand({ workspace, registry: ctx.registry, command, cwd, worktree: task.worktree })
  if (judged.risk.portStop) throw new Error("Refused to stop processes selected by port. Use a free port for the preview and stop only the process you started.")
  const key = commandKey(command, cwd)
  const earlier = (await actionsForKey(workspace, key)).filter((record) => record.requester?.taskID === task.id)
  // The same call again (a replay) never publishes another step: it gets the one it already made.
  const replayed = earlier.find((record) => record.requester?.sessionID === call.sessionID && record.requester.callID === call.callID && ["pending", "approved", "started", "completed", "unknown"].includes(record.state))
  if (replayed) throw new Error(replayText(replayed))
  // A step reviewed as production stays production for a day, whatever the settings say since.
  const sticky = judged.risk.level !== "production" ? earlier.find((record) => record.risk?.level === "production" && Date.now() - record.at < STICKY_MS)?.risk : undefined
  const risk = sticky ? { ...sticky, inspected: judged.risk.inspected } : judged.risk
  if (risk.level === "caution") return { caution: risk }
  if (risk.level !== "production" || !await permitted()) return {}
  const binding = bindingOf(["command", task.id, task.coordinator.sessionID, call.callID, command, cwd, risk.inspected, judged.policy.version, RULES_VERSION])
  // An attempt that may have run is never retried on a grant: main or the user decides after checking it.
  const unknown = lostAttempt(earlier)
  const record = await createAction(workspace, { kind: "command", requester: { role: "coder", agent: task.agent, taskID: task.id, title: task.title, sessionID: call.sessionID, callID: call.callID },
    coordinator: task.coordinator.sessionID, action: { command, cwd, tool: call.tool, key }, risk, binding, policy: judged.policy.version, approval: judged.policy.approval, inspected: risk.inspected, prior: unknown?.id ?? null }, guardNewCommand)
  const grant = coveringGrant(await listGrants(workspace), record)
  if (grant) {
    await decideAction(workspace, record.id, { by: "grant", approve: true, reason: `Auto-approved by the user's grant ${grant.id}${grant.note ? ` (${grant.note})` : ""}`, grant: grant.id })
  }
  if (!grant) {
    await noticeProduction(ctx, record, "held")
    await mailMain(ctx, task, record, judged.policy)
  }
  const note = { title: undefined, writing: Promise.resolve() }
  const amend = (title) => {
    if (note.title === title) return
    note.title = title
    note.writing = note.writing.then(() => amendPart(ctx, call, (state) => state.title !== title && { ...state, title, metadata: { ...state.metadata, output: title, description: state.input?.description } })).catch(() => undefined)
  }
  if (!grant) amend(record.approval === "user" ? "waiting for your decision in /production" : HOLD_TITLE)
  try {
    for (;;) {
      const decided = await waitForDecision(ctx, record, { task, signal, stopped })
      await note.writing
      // What it was judged on is judged again: a script or the folder that changed since the decision
      // makes it stale; a change of the production settings alone (who decides included) asks for the
      // decision again while the call still waits.
      const again = await judgeCommand({ workspace, registry: ctx.registry, command, cwd, worktree: task.worktree })
      const inspected = again.risk.inspected
      const fresh = bindingOf(["command", task.id, task.coordinator.sessionID, call.callID, command, cwd, inspected, again.policy.version, RULES_VERSION])
      if (fresh === decided.binding) return start(ctx, record, { task, command, cwd, call, binding: () => fresh })
      if (!sameInspected(inspected, decided.inspected)) {
        await moveAction(workspace, record.id, ["approved"], "cancelled", { note: "What it was judged on changed after the decision; it goes to review again" })
        throw new Error("Not run: this production step changed after it was approved (a script it runs or its folder). Run it again to send it for a fresh review.")
      }
      const why = again.policy.approval !== decided.approval ? "who decides changed" : "the production settings changed"
      const reopened = await moveAction(workspace, record.id, ["approved"], "pending", { note: `Approval needed again: ${why}`,
        patch: { binding: fresh, policy: again.policy.version, approval: again.policy.approval, decision: null, mainUnavailable: null, reauthorize: { why, at: Date.now(), was: decided.decision } } })
      if (!reopened) throw new Error(`Not run: production step ${record.id} is no longer approved`)
      amend(reopened.approval === "user" ? "waiting for your decision in /production" : HOLD_TITLE)
      await noticeProduction(ctx, reopened, "held")
      await mailMain(ctx, task, reopened, again.policy)
    }
  } catch (error) {
    if (signal?.aborted && note.title) await note.writing.then(() => amendPart(ctx, call, (state) => state.title === note.title
      && { status: "error", input: state.input, error: "Tool execution aborted", metadata: { ...state.metadata, interrupted: true }, time: { start: state.time.start, end: Date.now() } })).catch(() => undefined)
    throw error
  }
}

/**
 * A decision on a pending production step, by main (workflow_production_review), the user (/production,
 * nurelcode production) or a grant: the first one counts, bound to the exact step (decideAction), and
 * it is noticed. ctx: { workspace, client }. Resolves the decided record.
 */
export async function decideStep(ctx, { id, by, who, approve, reason }) {
  const record = await decideAction(ctx.store?.workspace ?? ctx.workspace, id, { by, who, approve, reason })
  await noticeProduction(ctx, record, approve ? "approved" : "denied")
  return record
}

/** Records how a started production step ended: completed with its exit, or unknown when its call was cut off mid-run. */
export async function finishProductionStep(ctx, actionID, { failed = false, exit = null, interrupted = false, note = null } = {}) {
  const record = interrupted
    ? await moveAction(ctx.store?.workspace ?? ctx.workspace, actionID, ["started"], "unknown", { note: "Its call was interrupted while it ran; it may have happened. Check its target before trying it again." })
    : await moveAction(ctx.store?.workspace ?? ctx.workspace, actionID, ["started"], "completed", { patch: { outcome: { exit, failed, at: Date.now(), note } }, note: failed ? `failed${exit !== null ? ` (exit ${exit})` : ""}` : "done" })
  if (record) await noticeProduction(ctx, record, record.state === "unknown" ? "unknown" : failed ? "failed" : "completed")
  return record
}

/** A started step that was refused afterwards by the task's own checks (its scope): it never ran. */
export async function refusedProductionStep(ctx, actionID, reason) {
  return moveAction(ctx.store?.workspace ?? ctx.workspace, actionID, ["started"], "cancelled", { note: `Refused by the task's own checks: ${String(reason).slice(0, 300)}` })
}

/**
 * The user-visible trace of a production action: a team log line (the CLI's nurelcode team log and
 * Mission control read it) for every change, and a toast, never modal, only when it starts to wait,
 * when main runs its own step, and for an outcome that matters (denied, failed, unknown, or the
 * outcome of a step a grant approved).
 */
export async function noticeProduction(ctx, record, event) {
  const workspace = ctx.store?.workspace ?? ctx.workspace
  const line = actionLine(record)
  const reason = record.decision?.reason ? `: ${record.decision.reason}` : ""
  const words = {
    held: `${record.reauthorize ? `Approval needed again (${record.reauthorize.why}) for production step` : record.approval === "user" ? "Waiting for your decision in /production" : "Held for main's production review"} (${record.id}): ${line}. ${record.risk.reason}`,
    undelivered: `Could not confirm delivery of production review ${record.id} to Main. The step is still held. Check /production.`,
    unavailable: `Main has not decided production step ${record.id} (${record.mainUnavailable?.why ?? "it is unavailable"}): you can decide it in /production or with nurelcode production approve|deny ${record.id}`,
    approved: `Production step ${record.id} approved by ${record.decision?.by ?? "main"}${reason}`,
    denied: `Production step ${record.id} denied by ${record.decision?.by ?? "main"}${reason}`,
    started: `${record.requester?.role === "main" ? "Main runs" : "Running"} a production step (${record.id}): ${line}`,
    completed: `Production step ${record.id} done: ${line}`,
    failed: `Production step ${record.id} failed${record.outcome?.exit !== null && record.outcome?.exit !== undefined ? ` (exit ${record.outcome.exit})` : ""}: ${line}`,
    unknown: `Production step ${record.id} may have run, but its outcome was lost: ${line}. Check its target before it is tried again.`,
    cancelled: `Production step ${record.id} was not run: ${record.history.at(-1)?.note ?? "cancelled"}`,
    reviewed: `The reviewer ${record.review?.reviewer} advises ${record.review?.verdict?.approve ? "approving" : "denying"} ${record.id} (advisory): ${String(record.review?.verdict?.findings ?? "").slice(0, 300)}`,
    "review-failed": `The review of production step ${record.id} could not finish: ${record.review?.error ?? "unknown error"}`,
  }[event] ?? `${event}: ${line}`
  // A step that landed puts the availability watch on a closer look for five minutes.
  if (["completed", "failed", "unknown"].includes(event)) productionLanded(workspace)
  await logTeam(path.join(workspace, ".nurel", "team"), { type: "note", ...record.requester?.taskID ? { task: record.requester.taskID } : {}, from: "production", detail: words }).catch(() => undefined)
  const granted = record.decision?.by === "grant"
  const toast = ["held", "undelivered", "unavailable", "denied", "failed", "unknown", "reviewed", "review-failed"].includes(event) || event === "started" && record.requester?.role === "main" || granted && ["completed", "failed"].includes(event)
  if (toast && ctx.client) void showToast(ctx.client, { title: "Production", message: words.slice(0, 400), variant: ["failed", "unknown", "denied"].includes(event) ? "error" : "warning", duration: 10000 })
}

// How main confirms a production step of its own (src/production-plugin.js): a first comment line,
// before the command itself, naming its impact, rollback and verification. The comment runs nothing.
export const CONFIRMATION = "# production: impact <what can break, for whom>; rollback <a verified recovery path, or irreversible>; verify <how you will confirm it worked>"

/**
 * A command's confirmation: { command (without the confirmation line), plan ({ impact, rollback,
 * verification }) when its first line confirms it in full, missing (the parts such a line left out),
 * reconciled (what main found when it checked an earlier attempt whose outcome was lost) }.
 */
export function confirmationOf(text) {
  const [first, ...rest] = String(text).split("\n")
  const line = /^\s*#\s*production:\s*(.*)$/i.exec(first)
  if (!line) return { command: text }
  const parts = Object.fromEntries(line[1].split(/;\s*(?=(?:impact|rollback|verify|verification|reconciled)\b)/i).map((part) => /^(impact|rollback|verify|verification|reconciled)\b[:\s]*(.*)$/is.exec(part.trim()))
    .filter(Boolean).map(([, name, value]) => [name.toLowerCase() === "verify" ? "verification" : name.toLowerCase(), value.trim().replace(/;\s*$/, "")]))
  const missing = ["impact", "rollback", "verification"].filter((name) => !parts[name] || parts[name].length < 3)
  return { command: rest.join("\n"), ...parts.reconciled?.length >= 3 ? { reconciled: parts.reconciled.slice(0, 1000) } : {},
    ...missing.length ? { missing } : { plan: { impact: parts.impact.slice(0, 1000), rollback: parts.rollback.slice(0, 1000), verification: parts.verification.slice(0, 1000) } } }
}

// A different host may have published or decided this step during inspection.
// Recheck under the production lock before publishing or using a grant.
export function guardNewCommand(records, record) {
  const call = record.requester
  const earlier = call.role === "main" ? records : records.filter((item) => item.requester?.taskID === call.taskID)
  const replayed = earlier.find((item) => item.requester?.sessionID === call.sessionID
    && (item.requester.callID === call.callID && ["pending", "approved", "started", "completed", "unknown"].includes(item.state)
      || call.role === "main" && item.binding === record.binding && ["pending", "approved"].includes(item.state)))
  if (replayed) throw new Error(replayText(replayed))
  if ((lostAttempt(earlier)?.id ?? null) !== record.prior) throw new Error("Not run: the previous attempt changed during approval. Check its outcome and retry with a fresh decision.")
  if (call.role !== "coder") return
  const denied = earlier.find((item) => item.state === "denied" && item.policy === record.policy && sameInspected(item.inspected, record.inspected))
  if (denied) throw new Error(`Not run: ${denied.decision.by === "user" ? "the user" : "main"} denied this exact production step (${denied.id}): ${denied.decision.reason}. It stays denied; change the approach, or ask main with workflow_message why it was refused.`)
}

/**
 * What a replay of a call that already made its production step reads: that step's recorded state,
 * never a second run. A lost outcome is checked first; trying it again is a new, deliberate call.
 */
export function replayText(record) {
  if (record.state === "unknown") return `Not run again: this call already made production step ${record.id}, and its outcome was lost: it may have happened. Check its target first; trying it again is a new call, which needs a fresh decision that records what you found.`
  if (["pending", "approved"].includes(record.state)) return `Not run again: this call already has production step ${record.id} (${record.state}). Follow that step in /production.`
  if (record.state === "started") return `Not run again: this call's production step ${record.id} is already running.`
  return `Not run again: this call already made production step ${record.id}, which ${record.outcome?.failed ? `failed${record.outcome.exit !== null && record.outcome.exit !== undefined ? ` (exit ${record.outcome.exit})` : ""}` : "completed"}.`
}

/** The key of a command in a folder: how earlier records of the same step are found. */
export function commandKey(command, cwd) {
  return createHash("sha256").update(JSON.stringify([command, cwd])).digest("hex").slice(0, 24)
}

/** What main is asked about a production step, in a line per part: the step, why, what to weigh, and how to decide it. */
export function reviewRequest(record, task, policy) {
  return [`[Production review ${record.id}] ${record.requester.agent} task ${task.id} (${task.title.slice(0, 200)}) holds a production step until it is decided:`,
    `Command: ${record.action.command}`, `Folder: ${record.action.cwd}`, `Why: ${record.risk.category}: ${record.risk.reason}`,
    ...record.inspected?.length ? [`Read for this (never run): ${record.inspected.map((item) => item.file).join(", ")}`] : [],
    ...record.reauthorize ? [`Approval needed again: ${record.reauthorize.why} after it was approved; the earlier approval no longer counts.`] : [],
    ...record.prior ? [`An earlier attempt (${record.prior}) may have run and its outcome was lost: check its target before approving; your approval records that check as its reconciliation. No grant approves it.`] : [],
    `Weigh: ${CHECKLIST.join("; ")}. For a deletion or a migration, the rollback names a verified recovery path, or says plainly that it cannot be undone.`,
    policy.approval === "user"
      ? `This project leaves production approval to the user (${PRODUCTION_FILE} approval: user): workflow_production_review records your recommendation, and the user decides in /production.`
      : `Decide with workflow_production_review (id ${record.id}, decision approve or deny, and your reason, which the coder reads). The user may decide it in /production too; the first decision counts.`].join("\n")
}

// Waits for the decision on a held step. Resolves the approved record; throws for a denial, a
// cancellation, the task stopping or the call ending, recording why.
async function waitForDecision(ctx, record, { task, signal, stopped }) {
  const workspace = ctx.store.workspace
  const waitID = `production:${record.id}`
  try {
    // The wait counts as the coder's work from its first moment, not from the end of its first look.
    ctx.onWait?.(waitID, true)
    for (;;) {
      const current = await readAction(workspace, record.id)
      if (current?.state === "approved") return current
      if (current?.state === "denied") throw new Error(`Not run: ${current.decision.by === "user" ? "the user" : "main"} denied this production step (${record.id}): ${current.decision.reason}. It stays denied; change the approach, or ask main with workflow_message.`)
      if (current?.state !== "pending") throw new Error(`Not run: production step ${record.id} is ${current?.state ?? "gone"}${current?.history?.at(-1)?.note ? ` (${current.history.at(-1).note})` : ""}.`)
      const why = await stopped?.()
      if (why) {
        const cancelled = await moveAction(workspace, record.id, ["pending"], "cancelled", { note: `The task stopped while it waited: ${why}` })
        if (cancelled) await noticeProduction(ctx, cancelled, "cancelled")
        throw new Error(`Not run: the task stopped accepting work while this production step waited for its review (${why})`)
      }
      // Main's model is down, or main has not decided for a while: the user may decide it.
      if (current.approval !== "user" && !current.mainUnavailable) {
        const outage = outageWait(task.coordinator.sessionID)
        const since = current.reauthorize?.at ?? current.at
        if (outage || Date.now() - since >= MAIN_UNAVAILABLE_MS) {
          const marked = await annotateAction(workspace, record.id, { mainUnavailable: {
            since: Date.now(), kind: outage ? "outage" : "timeout",
            why: outage ? "main's model is down" : `no decision after ${Math.round(MAIN_UNAVAILABLE_MS / 1000)} s`,
          } })
          if (marked?.state === "pending") await noticeProduction(ctx, marked, "unavailable")
        }
      }
      ctx.onWait?.(waitID, true)
      await timers.setTimeout(POLL_MS, undefined, { signal })
    }
  } catch (error) {
    if (signal?.aborted) {
      const cancelled = await moveAction(workspace, record.id, ["pending", "approved"], "cancelled", { note: "The call ended while it waited for its review" })
      if (cancelled) await noticeProduction(ctx, cancelled, "cancelled")
      throw new Error(`Not run: the call ended while production step ${record.id} waited for its review`)
    }
    throw error
  } finally {
    ctx.onWait?.(waitID, false)
  }
}

// Uses an approval once: an approved record becomes started, so no other call can run it.
async function start(ctx, record, { binding }) {
  const started = await moveAction(ctx.store.workspace, record.id, ["approved"], "started", { by: record.requester.role,
    guard: (current) => { if (current.binding !== binding()) throw new Error(`Not run: production step ${record.id} was approved for another call`) } })
  if (!started) throw new Error(`Not run: production step ${record.id} is no longer approved`)
  await noticeProduction(ctx, started, record.decision?.by === "grant" || started.decision?.by === "grant" ? "approved" : "started")
  return { actionID: record.id }
}

async function mailMain(ctx, task, record, policy) {
  const store = ctx.store
  // Mail receipts bind the exact body. A new decision needs its own receipt, while
  // a retry of the same delivery must reuse the key even if publication was interrupted.
  const deliveryKey = createHash("sha256").update(`production-review:${record.id}:${record.reauthorize?.at ?? record.at}`).digest("hex")
  const send = async () => {
    const { sendMail } = await import("./team-mail.js")
    return sendMail(store, await store.actor(task.coordinator), { to: "coordinator", intent: "update", urgent: true, body: reviewRequest(record, task, policy) },
      { noticeTask: task.id, deliveryKey })
  }
  await send().catch(async () => {
    await timers.setTimeout(200)
    const current = await readAction(store.workspace, record.id)
    if (current?.state !== "pending" || current.binding !== record.binding) return
    await send().catch(() => noticeProduction(ctx, current, "undelivered"))
  })
}

// Changes the held call's stored running state (its title: what the user sees it waiting for),
// unless it has settled meanwhile. Best effort: it never holds the step.
async function amendPart(ctx, call, change) {
  const page = await transcript.messagePage(ctx.client, { sessionID: call.sessionID, directory: ctx.directory, limit: 1 })
  const part = page?.messages?.[0]?.parts?.find((item) => item.type === "tool" && item.callID === call.callID)
  const state = part?.state?.status === "running" && change(part.state)
  if (state) await writePart(ctx.client, { ...part, state }, ctx.directory)
}

function sameInspected(a = [], b = []) {
  return JSON.stringify(a) === JSON.stringify(b)
}

// A script or package.json as the classifier reads it: a regular file up to max bytes, else undefined.
function boundedRead(file, max) {
  try {
    const info = statSync(file)
    return info.isFile() && info.size <= max ? readFileSync(file, "utf8") : undefined
  } catch { return undefined }
}

// A path with its symlinks resolved; for one that does not exist yet, its nearest existing folder's.
function resolvedPath(file) {
  try { return realpathSync(file) } catch {
    const parent = path.dirname(file)
    return parent === file ? file : path.join(resolvedPath(parent), path.basename(file))
  }
}
