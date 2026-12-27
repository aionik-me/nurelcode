import { execFile } from "node:child_process"
import { realpath } from "node:fs/promises"
import path from "node:path"
import { CHECKLIST, PRODUCTION_FILE, RULES_VERSION, declaredFile, needsDirtyState, productionFiles, validatorsFor } from "./production-risk.js"
import { actionsForKey, bindingOf, coveringGrant, createAction, decideAction, listGrants, lostAttempt, moveAction, openActions, readPolicy, recoverActions } from "./production-records.js"
import { runProductionReview } from "./production-review.js"
import { CONFIRMATION, commandKey, confirmationOf, finishProductionStep, guardNewCommand, judgeCommand, noticeProduction, replayText } from "./production-guard.js"
import { gitBinary, gitEnvironment } from "./git-binary.js"
import { hooks, EVENTS, event, showToast, transcript } from "./engine/index.js"
import { createProductionWatch, incidentText } from "./production-watch.js"
import { logTeam } from "./team-log.js"
import { startupTimed } from "./startup.js"

// How often the open production steps are looked at for a review someone asked for.
const REQUEST_LOOK_MS = 3000

// Main's own production steps (src/production-guard.js holds a coder's). Main cannot wait on itself
// inside the call it makes, so a shell step the guard judges production is refused once with what to
// weigh, and runs only when main sends it again confirmed: a first comment line naming its impact,
// its rollback (a verified recovery path, or plainly irreversible) and how it will be verified
// (CONFIRMATION). That plan is recorded as main's decision bound to the exact command, folder and
// what it was judged on, before anything runs, and used once. No tool is added to main's prompt for
// it: the refusal says how, only when a production step comes up. Where the project leaves approval to
// the user (production.json approval: user), the confirmed step waits for their decision. A write to a
// file production.json declares live is refused, with how to stage, check and publish it instead; a
// deploy-looking file that is not declared only gets guidance on how to check it. Every root session goes through it: main, chat
// agents, background agents and council members, which have no confirmation and name the step in
// their post instead. Records left by a process that ended are settled at startup. The availability
// watch (src/production-watch.js) runs here too, while main or the team works or a step just landed;
// an incident reaches main (urgent team mail while a task is in flight, else with a lead's next tool
// result), the user (a toast and the team log) and, when it was observed after a step, the project's
// lessons, with undo. A plugin module exports only its plugin.
export default startupTimed("production-plugin", productionPlugin)

async function productionPlugin(input, options) {
  const workspace = await realpath(options.workspace)
  // Coder and reviewer worktrees are guarded by the team's own hooks.
  if (await realpath(input.directory).catch(() => input.directory) !== workspace) return {}
  const ctx = { workspace, client: input.client }
  void recoverActions(workspace).then((changed) => Promise.all(changed.map((record) => noticeProduction(ctx, record, record.state)))).catch(() => undefined)
  // The started steps, by session and call, and the cautions and guidance already given, by session.
  const steps = new Map()
  const cautions = new Map()
  const told = new Set()
  const key = (call) => `${call.sessionID}\0${call.callID}`
  // The lead sessions (main and chat agents) seen here, those working now, and what the watch has to
  // tell them with their next tool result when no team mail can carry it.
  const leads = new Set()
  const busy = new Set()
  const notes = []
  const availability = createProductionWatch({ workspace, teamActive: () => teamActive(workspace),
    onIncident: (incident) => tellIncident(incident, false), onRecovery: (incident) => tellIncident(incident, true),
    // An incident whose check changed or went closes in the team log only: nothing recovered.
    onClosed: (incident) => logTeam(path.join(workspace, ".nurel", "team"), { type: "note", from: "production", detail: incidentText(incident) }).catch(() => undefined) })
  void availability.refresh().catch(() => undefined)
  // A reviewer asked for on a waiting step (the Production view, nurelcode production review, main's
  // tool) starts here. The open steps (one small index) are looked at every few seconds rather than
  // the folder watched: macOS reports no change at all while fseventsd is stalled, and a request
  // must never wait for a restart.
  const reviewing = new Set()
  // A look still reading when the plugin is disposed starts no review once it returns.
  const life = { disposed: false }
  const review = (id) => {
    if (life.disposed || reviewing.has(id)) return
    reviewing.add(id)
    void runProductionReview({ workspace, client: input.client, directory: workspace, registry: options.registry }, id).catch(() => undefined).finally(() => reviewing.delete(id))
  }
  // A requested review, or a running one whose claim may be lost (claimReview decides), is run here.
  const asked = (record) => { if (record?.state === "pending" && ["requested", "running"].includes(record.review?.state)) review(record.id) }
  const look = () => void openActions(workspace).then((records) => records.forEach(asked)).catch(() => undefined)
  const requests = setInterval(look, REQUEST_LOOK_MS)
  requests.unref()
  look()
  return hooks({
    directory: input.directory,
    onDispose: async () => {
      life.disposed = true
      clearInterval(requests)
      await availability.dispose()
    },
    userMessage: async (hook) => {
      if ([options.coordinator ?? "nurel", ...options.chatAgents ?? []].includes(hook.agent)) leads.add(hook.sessionID)
    },
    beforeTool: async (call, output) => {
      const shell = transcript.shellCommand(call.tool, output.args)
      const files = transcript.writtenFiles(call.tool, output.args)
      if (files.length) {
        const live = await liveFiles(files)
        if (live.length) throw new Error(liveRefusal(live))
        return guidance(call, files)
      }
      if (!shell) return
      const confirmed = confirmationOf(shell.command)
      const step = await prepared(call.sessionID, { command: confirmed.command, workdir: shell.workdir })
      if (!step) return caution(call, shell)
      const earlier = await actionsForKey(workspace, step.action.key)
      // The same call again (a replay) never publishes another step: it gets the one it already made.
      const replayed = earlier.find((record) => record.requester?.sessionID === call.sessionID && record.requester.callID === call.callID && ["started", "completed", "unknown"].includes(record.state))
      if (replayed) throw new Error(replayText(replayed))
      const own = earlier.find((record) => record.requester?.role === "main" && record.requester.sessionID === call.sessionID
        && record.binding === step.binding && ["approved", "pending"].includes(record.state))
      if (own?.state === "pending") throw new Error(`Not run: production step ${own.id} waits for the user's decision in /production (${PRODUCTION_FILE} approval: user). Run it again once it is approved.`)
      // An earlier attempt that may have run is reconciled before the step is tried again.
      const lost = own ? undefined : lostAttempt(earlier)
      if (!own && (!confirmed.plan || lost && !confirmed.reconciled)) throw new Error(refusal(step, confirmed.missing, lost))
      // A confirmed step is recorded with its plan, as main's decision bound to it, before it runs.
      const record = own ?? await createAction(workspace, { kind: "command", requester: { role: "main", agent: "main", taskID: null, title: null, sessionID: call.sessionID, callID: call.callID },
        coordinator: call.sessionID, action: step.action, risk: step.risk, binding: step.binding, policy: step.policy.version, inspected: step.risk.inspected ?? [], plan: confirmed.plan,
        prior: lost?.id ?? null, note: `Impact: ${confirmed.plan.impact} · Rollback: ${confirmed.plan.rollback} · Verify: ${confirmed.plan.verification}${lost ? ` · Reconciled ${lost.id}: ${confirmed.reconciled}` : ""}` }, guardNewCommand)
      if (!own) {
        const grant = coveringGrant(await listGrants(workspace), record)
        if (step.policy.approval === "user" && !grant) {
          await noticeProduction(ctx, record, "held")
          throw new Error(`Not run yet: this project leaves production approval to the user (${PRODUCTION_FILE} approval: user). Production step ${record.id} waits for their decision in /production, with your plan; run the same command again once it is approved.`)
        }
        await decideAction(workspace, record.id, grant ? { by: "grant", approve: true, reason: `Auto-approved by the user's grant ${grant.id}`, grant: grant.id }
          : { by: "main", who: call.sessionID, approve: true, reason: `Main confirmed: ${confirmed.plan.impact}${lost ? `; it checked ${lost.id}: ${confirmed.reconciled}` : ""}`.slice(0, 1000) })
      }
      const started = await moveAction(workspace, record.id, ["approved"], "started", { by: "main", patch: { requester: { ...record.requester, callID: call.callID } } })
      if (!started) throw new Error(`Not run: production step ${record.id} is no longer approved; confirm it again`)
      steps.set(key(call), started.id)
      await noticeProduction(ctx, started, "started")
    },
    afterTool: async (call, output) => {
      const id = steps.get(key(call))
      steps.delete(key(call))
      if (id) await finishProductionStep(ctx, id, { failed: transcript.toolFailed(call.tool, output), exit: Number.isInteger(output?.metadata?.exit) ? output.metadata.exit : null }).catch(() => undefined)
      const note = cautions.get(key(call))
      cautions.delete(key(call))
      if (note && typeof output?.output === "string") output.output = `${output.output}\n\n${note}`
      if (notes.length && leads.has(call.sessionID) && typeof output?.output === "string") output.output = `${output.output}\n\n${notes.splice(0).join("\n")}`
    },
    // Called for every event, a reply's every streamed piece too: nothing to do returns at once.
    onEvent: (raw) => {
      const current = event(raw)
      // The watch runs while a lead works (src/production-watch.js).
      if ([EVENTS.status, EVENTS.idle].includes(current?.kind) && leads.has(current.sessionID)) {
        const working = current.kind === EVENTS.status && current.status?.type !== "idle"
        if (working) busy.add(current.sessionID)
        else busy.delete(current.sessionID)
        availability.activity(busy.size > 0)
        return
      }
      if (current?.kind !== EVENTS.partUpdated || current.part?.type !== "tool" || current.part.state?.status !== "error") return
      // A step cut off mid-run may have happened: its record says unknown; one that failed says so.
      const id = steps.get(key(current.part))
      steps.delete(key(current.part))
      if (id) return finishProductionStep(ctx, id, { interrupted: current.part.state.metadata?.interrupted === true, failed: true }).catch(() => undefined)
    },
  })

  function tellIncident(incident, recovered) {
    return tellIncidentIn({ workspace, client: input.client, registry: options.registry, notes }, incident, recovered)
  }

  // A step of main's judged production, with what a decision on it binds to, or undefined.
  async function prepared(sessionID, args) {
    const cwd = path.resolve(workspace, args.workdir ?? ".")
    // git reset --hard discards changes to tracked files (staged or not); untracked ones stay. git
    // diff --quiet answers by its exit code alone (1: changes), so no listing can outgrow a buffer. A
    // check that cannot tell (not a repository, no commit yet, a timeout) counts as uncommitted work.
    const dirty = needsDirtyState(args.command) ? await new Promise((resolve) => execFile(gitBinary(), ["--no-optional-locks", "-c", "core.fsmonitor=false", "diff", "--quiet", "--no-ext-diff", "--no-textconv", "HEAD", "--"],
      { cwd, timeout: 30000, maxBuffer: 1024 * 1024, env: gitEnvironment() }, (error) => resolve(Boolean(error)))) : undefined
    const judged = await judgeCommand({ workspace, registry: options.registry, command: args.command, cwd, dirty })
    if (judged.risk.level !== "production") return
    return { kind: "command", policy: judged.policy, risk: judged.risk, action: { command: args.command, cwd, key: commandKey(args.command, cwd) },
      binding: bindingOf(["main-command", sessionID, args.command, cwd, judged.risk.inspected, judged.policy.version, RULES_VERSION]) }
  }

  // The files of a write that production.json declares live.
  async function liveFiles(files) {
    const policy = await readPolicy(workspace)
    return files.map((file) => path.resolve(workspace, file)).filter((file) => declaredFile(file, { workspace, production: policy.production }))
  }

  // A shell step worth a second look gets one line with its result, once per session and kind.
  async function caution(call, shell) {
    const judged = await judgeCommand({ workspace, registry: options.registry, command: shell.command, cwd: path.resolve(workspace, shell.workdir ?? ".") }).catch(() => undefined)
    if (judged?.risk.level !== "caution" || told.has(`${call.sessionID}:${judged.risk.category}`)) return
    told.add(`${call.sessionID}:${judged.risk.category}`)
    cautions.set(key(call), `[Production guard] ${judged.risk.reason}. Worth a second look before steps like it.`)
  }

  // A write to a deploy or runtime file that is not declared live gets what checks it, once per file kind.
  async function guidance(call, files) {
    const found = productionFiles(files.map((file) => path.relative(workspace, path.resolve(workspace, file))))
    const fresh = found.filter((item) => !told.has(`${call.sessionID}:file:${item.kind}`))
    if (!fresh.length) return
    for (const item of fresh) told.add(`${call.sessionID}:file:${item.kind}`)
    cautions.set(key(call), `[Production guard] ${fresh.map((item) => item.file).join(", ")} can take an instance down if it goes live broken. Before it does, gather evidence that it holds: ${validatorsFor(fresh).join("; ")}.`)
  }
}

// An incident's down or recovery notice: the team log and a toast for the user; main hears it by urgent
// team mail (which wakes an idle main) while a task of its is in flight, else with a lead's next tool
// result. A down observed after a production step becomes a project lesson, with undo.
async function tellIncidentIn(ctx, incident, recovered) {
  const text = incidentText(incident, { recovered })
  await logTeam(path.join(ctx.workspace, ".nurel", "team"), { type: "note", from: "production", detail: text }).catch(() => undefined)
  void showToast(ctx.client, { title: "Production", message: text.slice(0, 400), variant: recovered ? "success" : "error", duration: 15000 })
  const mailed = await mailCoordinators(ctx.workspace, incident, text).catch(() => 0)
  if (!mailed) ctx.notes.push(text)
  if (recovered || !incident.observedAfter?.length || !ctx.registry) return
  const { applyProjectChange } = await import("./goal.js")
  const step = incident.observedAfter[0]
  const lesson = `${incident.check} (${incident.target}) went ${incident.kind === "down" ? "down" : incident.kind} ${Math.round((incident.since - step.at) / 1000)} s after ${step.line}; cause unconfirmed. Before a similar step, gather evidence it holds and know its rollback; after it, confirm ${incident.check} answers.`
  await applyProjectChange(ctx.workspace, { action: "lesson", payload: { text: lesson.length > 400 ? `${lesson.slice(0, 399)}…` : lesson, roles: ["main", "coder"], tags: ["production"] },
    reason: `Production incident ${incident.id}, observed after ${step.id}`, by: "nurelcode", registry: ctx.registry }).catch(() => undefined)
}

// Urgent team mail to each main with a task in flight, once per incident and main. Resolves how many were told.
async function mailCoordinators(workspace, incident, text) {
  const { teamStore } = await import("./team-store.js")
  const store = await teamStore(workspace, { initialize: false })
  const tasks = await store.tasks({ activeOnly: true, readable: true })
  const { createHash } = await import("node:crypto")
  const { sendMail } = await import("./team-mail.js")
  const first = [...new Map(tasks.map((task) => [task.coordinator.sessionID, task])).values()]
  for (const task of first) await sendMail(store, await store.actor(task.coordinator), { to: "coordinator", intent: "update", urgent: true, body: text },
    { noticeTask: task.id, deliveryKey: createHash("sha256").update(`production-incident:${incident.id}:${incident.recoveredAt ?? "down"}:${task.coordinator.sessionID}`).digest("hex") })
  return first.length
}

// Whether the team has work in flight: a team store with an active task.
async function teamActive(workspace) {
  const { teamStore } = await import("./team-store.js")
  const store = await teamStore(workspace, { initialize: false }).catch(() => undefined)
  return store ? (await store.tasks({ activeOnly: true, readable: true }).catch(() => [])).length > 0 : false
}

// What main reads when a production step of its own is refused: how to confirm it, and what to weigh.
function refusal(step, missing, lost) {
  return [`Not run: this is a production step (${step.risk.category}: ${step.risk.reason}).`,
    missing ? `Its confirmation line leaves out ${missing.join(", ")}.` : "",
    lost ? `An earlier attempt (${lost.id}) may have run and its outcome was lost: check its target first, and end the confirmation line with ; reconciled <what you found>.` : "",
    `If it should run, confirm it: run it again with this first line, then the same command:\n${CONFIRMATION}${lost ? "; reconciled <what you found>" : ""}`,
    `Weigh: ${CHECKLIST.join("; ")}. For a deletion or a migration, the rollback names a verified recovery path, or says plainly that it cannot be undone.`,
    "A council member does not run production steps: name it in your post for main."].filter(Boolean).join("\n")
}

// What main reads when it writes a file production.json declares live: stage, check, then publish.
function liveRefusal(files) {
  return `Not written: ${files.join(", ")} ${files.length === 1 ? "is" : "are"} declared live in ${PRODUCTION_FILE}, so a broken write takes effect at once. Write a staged copy outside the live paths (such as staging/${path.basename(files[0])} in the project), check it, then publish it with a shell step (cp over the live file, and any reload), which you confirm as a production step.`
}
