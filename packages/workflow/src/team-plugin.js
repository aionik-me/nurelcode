import { createHash, randomUUID } from "node:crypto"
import timers from "node:timers/promises"
import { mkdir, realpath } from "node:fs/promises"
import { unwatchFile, watchFile } from "node:fs"
import path from "node:path"
import { SHELL_FOLDERS } from "./shell-workdir.js"
import generationPlugin from "./generation-plugin.js"
import { pluginTool } from "./plugin-api.js"
import { setAsideCommand, teamStore, unusableStore } from "./team-store.js"
import { createTeamBroker, HISTORY_RECOVERIES } from "./team-broker.js"
import { assignmentSetupNote, createTaskSetup } from "./team-setup.js"
import { WRITER, writerConfig, writerParams, writerStep, writerPermissions, writerScratch, writerTaskPaths } from "./team-writer.js"
import { mainCheckoutCopy } from "./team-tools.js"
import { taskForDirectory, bindTaskInput, configureTaskInstance, nativeRequestEvidence } from "./team-native.js"
import { taskToolHooks } from "./team-tool-hooks.js"
import { decideStep } from "./production-guard.js"
import { assignmentNote, reviewNote } from "./production-notes.js"
import { approvedMerge } from "./production-merge.js"
import { actionLine, annotateAction, readAction } from "./production-records.js"
import { runGit, taskScratch } from "./team-worktree.js"
import { coderRequestEvidence } from "./team-coder-lineage.js"
import { SEVERITIES, configureReviewInstance, frozenReviewerSystem, reviewerConfig, reviewerParams, reviewForDirectory, verdictFindings, verdictIssues } from "./team-review-config.js"
import { createReviewExecution } from "./team-review-execution.js"
import { bindReviewInput, reviewToolEvidence } from "./team-review-input.js"
import { checkReviewLocations, reviewDiffTool } from "./team-review-diff.js"
import { reviewViewTool } from "./team-review-view.js"
import { createReviewRunner, getReviewRunner } from "./team-review-runner.js"
import { gatewayCapacity } from "./connect-capacity.js"
import { gatewayRoot } from "./nurel-connect.js"
import { laneSetAsideCommand, sharedScheduler, teamFetch } from "./team-transport.js"
import { integrationHold, REPAIR_GUIDE } from "./team-integration-hold.js"
import { createIntegrationWorker, enqueueIntegration, priorReviewer } from "./team-integration-queue.js"
import { createTaskRebases } from "./team-rebase.js"
import { openTaskRebase, taskRebaseOperations } from "./team-rebase-record.js"
import { logTeam } from "./team-log.js"
import { startMemoryGuard } from "./memory-guard.js"
import { RECOVERY_ATTEMPTS, recoveryStep, stuckReview, submittedCancelRefusal } from "./team-reminders.js"
import { readyGates, settleGate } from "./team-gate-wait.js"
import { capped, focusLine, followUpContext, goalFocus, goalLink, taskGoalRefusal, withGoalAdmission } from "./goal-focus.js"
import { loadRegistry, projectReader } from "./registry.js"
import { liveEffortProfile } from "./effort-policy.js"
import { installAccess } from "./plugins/catalog.js"
import { modelFetch } from "./model-sync.js"
import { connectFetch, gatewayRefusal, releaseLeases } from "./nurel-leases.js"
import { coderPlacements } from "./coder-routing.js"
import { ASSIGNMENTS, agentRole, angleSettings, frozenInstance, pathOverlaps, requestCapSettings } from "./team-config.js"
import { MISSING_REQUEST_REFUSAL, checkRequestCapacity, explainCapRefusal, hasActiveOwnerGoal, lastOwnerMessage, noteRequestCapExhausted, ownerTurnSettled, readRequestCapStatus, recordCoordinatorMessage, resolveParentRequest, resolveTurnRequest, resolveVerifiedRecovery } from "./team-request-cap.js"
import { equivalentAgents, holdLane, liveLoad, placeInTurn, placements } from "./team-placement.js"
import { teamNote, unreadUrgent } from "./team-mail.js"
import { recheckGoal } from "./goal-recheck.js"
import { drainQueuedWakes, flushFlakyTests, initializeMergeNotices, laneSettled, notifyBlockedIntegration, notifyFailedReview, notifyFlakyTest, notifyRecheck, notifyRefundedReview, notifyReviewStartFailure, notifyReviewResumeFailure, notifyReminderExhausted, notifyTaskFailure, repetitionStopped, taskFailure, remindUnsubmitted, teamCapacity, noteRestartedReview, startFreshReview } from "./team-reminders.js"
import { blockedReviewFailure, readReviewStall, REVIEW_STALL_MINUTES, reviewProgress, reviewRecovery, reviewRequestBudget } from "./team-review-recovery.js"
import { openRequest } from "./reply-lifetime.js"
import { userCancellation, userMessage } from "./user-turn.js"
import { announceTeamRoot, listenForTeamExit, PRESENCE_VARIABLE } from "./team-exit.js"
import { closeObjectReaders } from "./git-objects.js"
import { blockedReviewRefund } from "./team-review-refunds.js"
import { FRESH_MS, attachedCoordinators, attachedSessions, claimTakeovers, finishTakeover, liveAttachments, runningTurn, selectTeamSessions, taskManagers } from "./team-attach.js"
import { taskOutage } from "./team-outage.js"
import { handOver, outageWait, waitForModel } from "./model-outage.js"
import { claimRestarts, finishRestart, restartTurn, stopReviewTurn } from "./team-restart.js"
import { forwardQuestions } from "./team-questions.js"
import { isLocal, otherProcess } from "./lock.js"
import { userWaiting } from "./user-waiting.js"
import { machinePool } from "./machine-pool.js"
import { assetGate, assetTable, createReviewChecks, unreplayableCheck } from "./team-review-checks.js"
import { createGateWatch, formatHealth, gateHealth } from "./team-gate-watch.js"
import { readStartCost, startCostFile } from "./start-cost.js"
import { registerAdmissionHook } from "./team-admission-hooks.js"
import { readStanding, recordStanding, rewardsGuide, standingScores, takeStandingNotice } from "./team-standing.js"
import { TEAM_GUIDE_SECTIONS, teamGuide } from "./team-guide.js"
import { requestTier, setTier, tierNote, tierStatus } from "./team-test-tiers.js"
import { grantSystemCommands, widenTaskPaths } from "./team-paths.js"
import { SETTINGS_FILE, TIERS, resolveTesting, testingTrust, trustTesting } from "./test-tiers.js"
import { event, EVENTS, bashTemporaryFolder, disposeInstance, hookSpec, hooks, mayWriteCheckout, reloadInstance, sendTimeouts, showToast, transcript, watchSessions } from "./engine/index.js"
import { instanceWorking } from "./live-config.js"
import { oneLine } from "./ui/cells.js"
import { readBridge } from "./bridge.js"
import { checkoutChanges, commitMain, notifyBlockedMerge, uncommittedNote } from "./team-checkout.js"
import { noteStoppedCommand, watchLeftovers } from "./team-services.js"
import { startupTimed } from "./startup.js"
import { REVIEW_TOOLS, REVIEW_TOOLS_REFUSED, activeCheckpointStop, budgetChange, budgetChangeNote, effectiveBudget, readBudget, readTeamCeiling, reviewBudgetSpent, salvageNote, taskLimits, unreadCeilingText } from "./team-budget.js"
import { followUpAssignment, itemsNote, openFollowUps, oversizeNudge, reviewScope } from "./team-submission.js"
import { fabricationReview, fabricationStatus } from "./team-fabrication.js"
import { imageCheckTool, imageFindTool, imageViewTool, runImageCheck, runImageFind, runImageView } from "./image-tools.js"
import { assetFindTool, frozenAssetFiles, plannedAssetEntry } from "./asset-tools.js"
import { taskImagesNote } from "./image-context.js"
import { readLibrary } from "./image-library.js"
import { lessonsFindTool, runLessonsFind } from "./lessons.js"
import { parseTeamCommand, unwrapHeadlessCommand } from "./pause.js"
import { createPauseController, pauseLabel, pauseTeam, pauseView, pausedRefusal, readTeamPause, refuseWhilePaused, resumeTeam, waitWhilePaused, wrapUpNotice, WRAP_UP_MINUTES } from "./team-pause.js"
import { reviewerAngles, teamWake, toolAngles, wakeAngles } from "./review-angles.js"
import { assetBrief, assetReview, assetStatus } from "./asset-history.js"
import { assetAttemptsStatus } from "./asset-attempts.js"
import { forgetCoder, milestoneTimeline, noteActivity, noteDamagedRecords, takeWatchNotes, turnActivity, watchNotesQueued } from "./team-watch.js"
import { PROFILES, TASK_KINDS, workNote } from "./task-profiles.js"
import { recordOutcomes } from "./team-outcomes.js"
import { directedQuestion, dispatchSwarm, sameProbe, swarmWork } from "./team-swarm.js"
import { loadGoal } from "./goal.js"
import { createGoalKeeper, plannedWork } from "./goal-keeper.js"
import { planState, readPlan } from "./plan-record.js"
import { ENDED } from "./task-states.js"

const transports = new Map()
// The checkouts whose coder or reviewer Instance this process assembled and has not disposed. The
// runtime keeps an Instance (its services, file watcher and every plugin of it) until the process
// ends, so the root disposes each one when cleanup retires its checkout (retireInstance).
const instances = new Set()
// Retired checkouts whose Instance disposal was not yet answered (retireInstance).
const undisposed = new Set()

// The team runtime for every Instance of a team workspace: the coordinator's root, each
// coder worktree and each review worktree. Every provider request goes through the team
// scheduler, and task and review Instances run only their frozen model, agent and policy.
// The runtime skips a plugin whose initialization throws, so a failed assembly is handled here:
// a coder's or reviewer's Instance refuses its turns (refuse), and anywhere else main goes on
// alone, without team features, until they can run again (alone).
export default startupTimed("team-plugin", teamPlugin)

async function teamPlugin(input, options) {
  return assemble(input, options).catch(async (error) => {
    const frozen = await frozenInstance(options.workspace, input.directory)
      .catch(() => /\/\.nurel\/(?:worktrees\/task|reviews\/review)-[a-f0-9]{32}\/?$/.test(input.directory.split(path.sep).join("/")))
    return frozen ? refuse(error, input, options) : alone(error, input, options)
  })
}

// Disposes the Instance of a checkout cleanup retires, once: its task ended and its agents were
// confirmed stopped. Cleanup awaits it before the checkout is parked or removed, so the Instance's
// file search stops before its checkout changes (disposeInstance), and keeps the checkout when it
// answers false; a later retirement of that checkout waits for the same disposal again, and asks
// anew only for an Instance assembled since. Only an Instance this process runs is disposed, as
// disposing loads the Instance first. Its onDispose ends its requests and gives its leases back.
async function retireInstance(client, directory) {
  const assembled = instances.delete(directory)
  if (!assembled && !undisposed.has(directory)) return true
  const disposed = await disposeInstance(client, directory, { send: assembled })
  void (disposed ? undisposed.delete(directory) : undisposed.add(directory))
  return disposed
}

async function assemble(input, options) {
  const store = await teamStore(options.workspace)
  const directory = await realpath(input.directory)
  const task = await taskForDirectory(store, directory)
  const review = task ? undefined : await reviewForDirectory(store, directory)
  if (!task && !review && directory !== store.workspace) throw new Error(`${directory} is not this team workspace or one of its task or review worktrees`)
  if (!task && !review && !await announceTeamRoot(store.workspace, process.env[PRESENCE_VARIABLE]))
    throw new Error("The NurelCode UI is exiting; the coding team was not started")
  const tool = await pluginTool(input)
  // Coders' heavy commands, worktree setup and review checks share this machine's slots.
  const machine = machinePool({ registry: options.registry })
  // Every Instance supplies the complete initialization contract. The first
  // factory call owns the workspace singleton; a generation hook must not
  // initialize it early with missing permissions or preparation.
  // Coders read the ready plugins' installs without asking, as main does (src/plugins/catalog.js).
  const installs = installAccess(options.plugins ?? [], { workspace: store.workspace })
  const broker = await createTeamBroker({ workspace: store.workspace, registry: options.registry, client: input.client, plugins: options.plugins,
    permissionFor: (task) => writerPermissions(task, installs), prepare: createTaskSetup({ store, machine }),
    deferFailure: (task) => restarting.has(task.id) || pauseControllers.get(store.workspace)?.holds(task.id) || rootRecovers(task) || historyRecovers(task)
      || rootResumes(task) && resumeAttempts(task).count < RESUME_DELAYS.length })
  // One per workspace and configuration in this process, shared by its Instances.
  // A frozen task can outlive its provider. Only query routes still authorized at launch.
  const readBackgroundStarts = (provider, model, signal) => {
    if (provider.apiKeyEnv && options.slotKeys?.[gatewayRoot(provider.baseURL)] === provider.apiKeyEnv)
      return gatewayCapacity(provider, model, signal)
  }
  const scheduler = await sharedScheduler({ capacity: readBackgroundStarts, workspace: store.workspace, configuredLanes: options.lanes,
    reconciliationEvidence: laneSettled(input.client, { keys: options.slotKeys }) })
  const owned = new Set()
  // The connections to a nurel gateway this Instance's frozen providers opened (src/nurel-leases.js).
  const connections = new Set()
  if (!transports.has(store.workspace)) transports.set(store.workspace, { lifetime: new AbortController(), groups: new Set() })
  const transport = transports.get(store.workspace)
  transport.groups.add(owned)
  const disposeTransports = async () => {
    await Promise.all([...owned].map((send) => send.dispose()))
    transport.groups.delete(owned)
    await Promise.all([...connections].map((connection) => connection.release()))
  }
  const evidence = { store, runner: broker.runner, client: input.client }
  const notice = (message) => Promise.resolve().then(() => input.client.tui.showToast({ body: { title: "NurelCode", message, variant: "warning", duration: 15000 } })).catch(() => {})
  // The runtime starts a provider's bounds (the request's, and on some runtimes the wait for
  // headers) before calling this fetch, so waiting in a lane's queue would spend them; they
  // instead start when the request is sent.
  // hold: how a request waits while a team pause holds its sender's work (src/team-pause.js);
  // activity: what a coder's requests show its supervision (src/team-watch.js).
  const route = (config, nativeRequest, agent = {}, scheduling = {}) => {
    for (const [id, provider] of Object.entries(config.provider ?? {})) {
      provider.options ??= {}
      // A task or review Instance's frozen provider replaces the one the model-sync plugin
      // wrapped; a stale upstream id in it follows the registry the same way, and a nurel
      // gateway's requests name the coder or reviewer (agent.label) that sends them.
      const connection = provider.options.fetch ? undefined : connectFetch(fetch, { registry: options.registry, provider: id, notice, ...agent })
      if (connection) connections.add(connection)
      const raw = provider.options.fetch ?? modelFetch(connection, { registry: options.registry, provider: id, models: provider.models })
      const send = sendTimeouts(provider.options)(raw)
      // A nurel gateway says itself whether a refused request reached an engine.
      provider.options.fetch = teamFetch(send, scheduler, { directory, requireNativeIdentity: true, signal: transport.lifetime.signal, ...scheduling,
        nativeRequest: (request) => nativeRequest(evidence, request), isPreGenerationRejection: (result) => gatewayRefusal(result.response) })
      owned.add(provider.options.fetch)
    }
  }
  // After a crash cut its last stream, a session's own lane stays quarantined until its
  // old turn is proven settled. That proof needs the session idle, which is true only
  // here, before the resumed turn starts; without proof the scheduler still refuses.
  const recover = (hook, modelReference) => scheduler.reconcileActor({ actor: { sessionID: hook.sessionID, directory }, modelReference, messageID: hook.messageID ?? undefined })
    .catch(() => undefined)
  const identify = async (hook, output) => {
    output.headers["x-nurel-team-session"] = hook.sessionID
    output.headers["x-nurel-team-model"] = `${hook.model.providerID}/${hook.model.id}`
    output.headers["x-nurel-team-user"] = hook.message.id
  }
  const readModels = (task || review) && options.registry && projectReader(options.registry, options.workspace)
  if (task) {
    // label names the coder in the timing log; its native agent is the shared writer. task names the
    // task a repetition stop is logged under in the team log.
    const adaptive = task.snapshot.work?.adaptive ? {} : undefined
    const generationHooks = await generationPlugin(input, { ...writerConfig(task, store.workspace).generation, adaptive, workspace: store.workspace, registry: options.registry, label: task.agent, task: task.id })
    const generation = hookSpec(generationHooks)
    const { cachedMedia } = await import("./plugins/connect.js")
    const media = await cachedMedia(options.registry, store.workspace, options.plugins ?? [])
    const toolHooks = hookSpec(await taskToolHooks({ input, store, runner: broker.runner, tool, machine, registry: options.registry, plugins: options.plugins ?? [], media }))
    const milestone = options.runWindow?.explicit && !task.snapshot.goal?.swarm?.question
      ? await import("./run-window.js").then((module) => module.handoffReminder(store.workspace, options.runWindow, "coder")) : undefined
    instances.add(directory)
    return hooks({
      directory,
      onDispose: async () => { instances.delete(directory); await generationHooks.dispose?.(); await disposeTransports() },
      ...toolHooks,
      // A coder at work hears of a team pause with its next tool result (src/team-pause.js).
      afterTool: async (call, output) => {
        await toolHooks.afterTool(call, output)
        if (typeof output?.output !== "string") return
        const notice = await wrapUpNotice(store, task.id, call.callID).catch(() => undefined) ?? milestone?.(call.tool)
        if (notice) output.output = `${output.output}\n\n${notice}`
      },
      configure: async (config) => {
        // Configuration replaces providers, so routing follows it, even when it fails.
        // The coder's lease is given back once its task ends (merged, cancelled, failed).
        // The runtime's step limit backs up the task's budget at the user's ceiling (src/team-budget.js);
        // when the team settings cannot be read, at the task's confirmed ceiling, else at its own steps.
        const read = await readTeamCeiling(() => loadRegistry(options.registry, options.workspace))
        const record = read.ceiling ? undefined : await readBudget(store, task).catch(() => undefined)
        const steps = read.ceiling?.steps ?? record?.ceiling?.steps ?? effectiveBudget(task, record).steps
        try { configureTaskInstance(config, task, store.workspace, process.env, { steps, installs, system: await broker.system(task) }) } finally { route(config, coderRequestEvidence, { label: task.agent, role: "coder",
          alive: async () => !ENDED.has((await store.task(task.id)).state) },
          { hold: (request) => waitWhilePaused(store, { role: "coder", taskID: task.id }, request.signal), activity: (kind, id) => noteActivity(task.id, kind, id) }) }
        // The coder's scratch folder is there before its first command (src/team-worktree.js taskScratch).
        await mkdir(taskScratch(task), { recursive: true, mode: 0o700 })
        await generation.configure(config)
      },
      userMessage: async (hook, output) => {
        const bound = await bindTaskInput({ store, runner: broker.runner, directory }, hook, output)
        await recover({ ...hook, messageID: output.message.id }, task.snapshot.model.reference)
        return bound
      },
      headers: async (hook, output) => { await generation.headers(hook, output); await identify(hook, output) },
      // An effort main changed on escalation (workflow_task_budget) applies from the coder's next request.
      sampling: async (hook, output) => {
        const raised = (await readBudget(store, task).catch(() => undefined))?.effort
        const currentRegistry = readModels && await readModels()
        const step = adaptive?.step
        const live = currentRegistry && liveEffortProfile(currentRegistry, task.snapshot.model)
        const applied = writerParams(raised ? { ...task, snapshot: { ...task.snapshot, effort: raised } } : task, output, {
          ...(currentRegistry ? { effortProfile: live } : {}), raised,
          step: hook.agent === WRITER && step?.session === hook.sessionID && step?.user === hook.message?.id ? step : undefined,
        })
        // A changed template can disable sampling after the task was frozen.
        // The same request's recovery must still honor its live prefix cost.
        if (adaptive && hook.agent === WRITER) adaptive.applied = applied ?? (live?.prefixChanges
          ? { session: hook.sessionID, user: hook.message?.id, profile: live } : undefined)
      },
      rewriteHistory: async (hook, output) => {
        await generation.rewriteHistory(hook, output)
        if (adaptive) adaptive.step = writerStep(output.messages)
      },
      // The runtime's Bash description calls its own temporary folder pre-approved; a coder's is its scratch folder.
      describeTool: async (hook, output) => {
        output.description = bashTemporaryFolder(hook.toolID, output.description, `${SCRATCH_SENTENCE} ${SHELL_FOLDERS}`)
      },
    })
  }
  if (review) {
    const generationHooks = await generationPlugin(input, { ...reviewerConfig(review, store.workspace).generation, registry: options.registry, label: review.reviewer.agent, task: review.taskID })
    const generation = hookSpec(generationHooks)
    // A detached review never builds the driver; it binds its frozen input and reports
    // through the shared execution records the root driver owns.
    const execution = createReviewExecution(store)
    // The reviewer's model output, requests waiting for their lane and running tools are its turn's
    // activity, by which the root's watchdog judges it as a coder is judged (src/team-watch.js).
    const milestone = options.runWindow?.explicit
      ? await import("./run-window.js").then((module) => module.handoffReminder(store.workspace, options.runWindow, "reviewer")) : undefined
    const activity = (kind, id) => noteActivity(review.id, kind, id)
    const callKey = (call) => `${call.sessionID}\0${call.callID}`
    instances.add(directory)
    return hooks({
      beforeTool: async (call, output) => {
        // Past its budget a review publishes its verdict and may talk to its team, nothing else (src/team-budget.js).
        if (!REVIEW_TOOLS.includes(call.tool) && await reviewBudgetSpent(store, execution, review)) throw new Error(REVIEW_TOOLS_REFUSED)
        activity("tool-start", callKey(call))
        // The runtime defaults to 2,000 lines. Detached reviews start with a
        // smaller context page; an explicit wider read remains available.
        if (call.tool === "read" && output.args.limit === undefined) output.args.limit = 200
        const copy = mainCheckoutCopy(call.tool, output.args, store.workspace, directory)
        if (copy) output.args[copy.key] = copy.path
      },
      afterTool: async (call, output) => {
        activity("tool-end", callKey(call))
        const notice = typeof output?.output === "string" && milestone?.(call.tool)
        if (notice) output.output = `${output.output}\n\n${notice}`
      },
      // A call that failed or was interrupted never reaches afterTool.
      onEvent: async (raw) => {
        const current = event(raw)
        if (current?.kind === EVENTS.partUpdated && current.part?.type === "tool" && current.part.state?.status === "error") activity("tool-end", callKey(current.part))
      },
      directory,
      onDispose: async () => { instances.delete(directory); await generationHooks.dispose?.(); await disposeTransports() },
      userMessage: async (hook, output) => {
        const bound = await bindReviewInput({ store, reviewRunner: execution, directory }, hook, output)
        await recover({ ...hook, messageID: output.message.id }, review.reviewer.snapshot.model.reference)
        return bound
      },
      tools: {
        workflow_review_diff: reviewDiffTool({ tool, directory, store, reviewRunner: execution, client: input.client }),
        workflow_review_view: reviewViewTool({ tool, directory, store, reviewRunner: execution, client: input.client, machine, registry: options.registry, plugins: options.plugins ?? [], runWindow: options.runWindow }),
        // The project's image library: a reviewer finds and looks at the images agents saw, and has
        // visual work checked by a vision model outside its conversation (the check is kept on the images).
        workflow_image_find: tool({ ...imageFindTool(tool.schema), execute: (args) => runImageFind({ workspace: store.workspace, registry: options.registry, args }) }),
        workflow_image_view: tool({ ...imageViewTool(tool.schema), execute: (args, context) => runImageView({ workspace: store.workspace, registry: options.registry, args, context }) }),
        workflow_image_check: tool({ ...imageCheckTool(tool.schema), execute: (args, context) => runImageCheck({ workspace: store.workspace, registry: options.registry, args, context, candidate: { store, review } }) }),
        // The project's lessons, read-only: a reviewer finds those its review had no room for.
        workflow_lessons: tool({ ...lessonsFindTool(tool.schema), execute: (args) => runLessonsFind(store.workspace, args) }),
        workflow_review_verdict: tool({ description: "End this review. Approve only with no blockers. Cite a repository-relative file and optional 1-based line per issue (side base for deletions). Include trigger, impact and fix. Explain missing files or evidence in findings. Request a higher tier with tier and tier_reason. Main decides.",
          args: { approved: tool.schema.boolean(), findings: tool.schema.string().max(30000).optional(),
            issues: tool.schema.array(tool.schema.object({ severity: tool.schema.enum(SEVERITIES), file: tool.schema.string().max(500), side: tool.schema.enum(["candidate", "base"]).optional(), line: tool.schema.number().int().min(1).optional(),
              problem: tool.schema.string().max(2000), fix: tool.schema.string().max(2000).optional() })).max(50).optional(),
            tier: tool.schema.enum(TIERS).optional(), tier_reason: tool.schema.string().max(2000).optional() },
          async execute(args, context) {
            const actor = await store.actor({ sessionID: context.sessionID, directory })
            const evidence = await reviewToolEvidence({ reviewRunner: execution, client: input.client }, actor, { callID: context.callID, tool: "workflow_review_verdict" })
            const issues = verdictIssues(args)
            const findings = verdictFindings(args, issues)
            await checkReviewLocations(store.workspace, review, issues)
            const verdict = await execution.verdict(actor, evidence, { approved: args.approved, findings, issues })
            await logTeam(store.directory, { type: "verdict", task: review.taskID, review: review.id, reviewer: review.reviewer.agent, approved: args.approved, findings })
            // A tier request never changes the verdict; its failure is reported beside it.
            const tier = args.tier && await requestTier(store, actor, { tier: args.tier, reason: args.tier_reason?.trim() || findings.slice(0, 2000) || "riskier than its tier" })
              .catch((error) => ({ requested: false, note: error.message }))
            return JSON.stringify(tier ? { ...verdict, tierRequest: tier } : verdict)
          } }),
      },
      configure: async (config) => {
        // The reviewer's lease is given back once its verdict moved the task on.
        try { configureReviewInstance(config, review, store.workspace, process.env, await frozenReviewerSystem(execution, review)) } finally { route(config, nativeRequestEvidence, { label: review.reviewer.agent, role: "reviewer",
          alive: async () => {
            const current = await store.task(review.taskID)
            return current.reviewID === review.id && ["waiting-review", "reviewing"].includes(current.state)
          } }, { hold: (request) => waitWhilePaused(store, { role: "reviewer", taskID: review.taskID }, request.signal), activity }) }
        await generation.configure(config)
      },
      headers: async (hook, output) => { await generation.headers(hook, output); await identify(hook, output) },
      sampling: async (_hook, output) => {
        const model = review.reviewer.snapshot.model
        const registry = model.provider.kind === "nurel" && readModels && await readModels()
        reviewerParams(review, output, registry ? { effortProfile: liveEffortProfile(registry, model) } : undefined)
      },
      rewriteHistory: (hook, output) => generation.rewriteHistory(hook, output),
    })
  }
  // Main plans and finds 3D assets while Blender, which builds and imports them, is offered here.
  const assets = (options.plugins ?? []).includes("blender")
  // The root owns the one review driver for this process; a reload reuses it, and task
  // Instances only look it up when a coder requests a review.
  const reviews = getReviewRunner(store.workspace) ?? createReviewRunner({ store, registry: options.registry, client: input.client, machine })
  // The program starts the launch measured are kept beside the registry.
  const startCost = options.registry ? startCostFile(options.registry) : undefined
  const gateWatch = createGateWatch({ store, machine, startCost })
  // One guard per process watches every command it runs (src/memory-guard.js); each stop is logged,
  // naming who ran it (src/team-services.js noteStoppedCommand).
  guards.memory ??= startMemoryGuard({ project: store.workspace, onStop: (group, why) => noteStoppedCommand(store, group, why) })
  // A gate run left by an earlier NurelCode process is looked at once at start too, not only on sweeps.
  void gateWatch.reconcile().catch(() => undefined)
  // What coders left running when their task ended stops (src/team-services.js): what an earlier
  // NurelCode left, at this root's start; what each task that ends later left, on the first pass
  // that sees it ended.
  const leftovers = watchLeftovers(store)
  // Coder assignments and reviews name the task's test tier (src/team-test-tiers.js).
  registerAdmissionHook((actor, admission) => tierNote(store, actor, admission), { workspace: store.workspace, key: "test-tier" })
  // A coder's task paths, frozen with the task, ride on its assignment, fixes and conflict repairs, and so does its scratch folder.
  const coderWork = (actor, admission) => actor.role === "coder" && ["task", "fix", "conflict"].includes(admission?.kind)
  registerAdmissionHook(async (actor, admission) => coderWork(actor, admission) ? writerTaskPaths(await store.task(actor.taskID)) : undefined, { workspace: store.workspace, key: "task-paths" })
  registerAdmissionHook(async (actor, admission) => coderWork(actor, admission) ? writerScratch(await store.task(actor.taskID)) : undefined, { workspace: store.workspace, key: "scratch" })
  // A coder's assignment: the first input of its task, which several notes ride on.
  const assignment = (actor, admission) => actor.role === "coder" && admission?.kind === "task"
  // A checkout setup that was skipped, ran in another form or failed says so on the coder's assignment.
  registerAdmissionHook(async (actor, admission) => assignment(actor, admission) ? assignmentSetupNote(store, actor.taskID) : undefined, { workspace: store.workspace, key: "setup" })
  // A task that continues an ended one says on its assignment what of that work came into its worktree.
  registerAdmissionHook(async (actor, admission) => {
    if (!assignment(actor, admission)) return
    const record = await store.records("salvage").read(`${actor.taskID}.json`)
    return record && record.status !== "pending" ? salvageNote(record, await store.task(record.from)) : undefined
  }, { workspace: store.workspace, key: "salvage" })
  // A follow-up task's assignment carries the gaps the task it follows left (src/team-submission.js).
  // The library images a task names (IMG ids, #tags) ride on its assignment as their reference lines,
  // as a user's message names them to main (src/image-library-plugin.js).
  registerAdmissionHook(async (actor, admission) => assignment(actor, admission) ? taskImagesNote((await store.task(actor.taskID)).prompt, await readLibrary(store.workspace)) : undefined,
    { workspace: store.workspace, key: "images" })
  // A task whose brief lists items names them on its assignment, with their IDs (src/team-submission.js).
  registerAdmissionHook(async (actor, admission) => assignment(actor, admission) ? itemsNote((await store.task(actor.taskID)).snapshot.items) : undefined,
    { workspace: store.workspace, key: "items" })
  registerAdmissionHook((actor, admission) => assignment(actor, admission) ? followUpAssignment(store, actor.taskID) : undefined,
    { workspace: store.workspace, key: "follow-up" })
  // A review names the scope its candidate's submission declared: what shipped, and the gaps it left.
  registerAdmissionHook((actor, admission) => actor.role === "reviewer" && admission?.kind === "review" ? reviewScope(store, actor.reviewID) : undefined,
    { workspace: store.workspace, key: "submission-scope" })
  // A review hears what the fabrication check found in its candidate (src/team-fabrication.js):
  // admissions in the coder's reasoning and filler-looking runs in the data it changed.
  registerAdmissionHook((actor, admission) => actor.role === "reviewer" && admission?.kind === "review"
    ? store.records("reviews").read(`${actor.reviewID}.json`).then((review) => review && fabricationReview(store, review)).catch(() => undefined) : undefined,
    { workspace: store.workspace, key: "fabrication" })
  // A challenged task's coder assignment names its challenge: subjects, groups, anchors verbatim and a
  // manifest example (src/challenge.js); each of its reviews gets the challenge table from the coder's
  // runs (src/challenge-run.js). Neither loads for a task without a challenge. Best effort.
  registerAdmissionHook(async (actor, admission) => {
    if (!assignment(actor, admission)) return
    const policy = (await store.task(actor.taskID)).snapshot.team.challenge
    return policy ? (await import("./challenge.js")).assignmentNote(policy).slice(0, 16000) : undefined
  }, { workspace: store.workspace, key: "challenge" })
  registerAdmissionHook(async (actor, admission) => {
    if (actor.role !== "reviewer" || admission?.kind !== "review") return
    const review = await store.records("reviews").read(`${actor.reviewID}.json`).catch(() => undefined)
    const task = review && await store.task(review.taskID).catch(() => undefined)
    return task?.snapshot.team.challenge ? (await import("./challenge-run.js")).reviewChallenge(store, review).then((table) => table?.slice(0, 16000), () => undefined) : undefined
  }, { workspace: store.workspace, key: "challenge-review" })
  // A coder's assignment names its work profile and effort and why (src/task-profiles.js); a task that
  // builds from a plan task carries that plan.
  registerAdmissionHook(async (actor, admission) => {
    if (!assignment(actor, admission)) return
    const snapshot = (await store.task(actor.taskID)).snapshot
    const work = snapshot.work
    if (snapshot.goal?.swarm) return `Swarm · ${snapshot.goal.swarm.strategy} for ${snapshot.goal.goal}/${snapshot.goal.serves}. Read-only investigation. The implementation belongs to ${snapshot.goal.swarm.owner}. Return your evidence, one distinct recommendation and a check in your final reply. Main will compare reports. Do not edit, submit or generate assets.`
    return workNote(work, work?.plan ? await store.records("plans").read(`${work.plan}.json`).catch(() => undefined) : undefined)
  }, { workspace: store.workspace, key: "work-profile" })
  // The project lessons frozen with the task when it started ride on its coder's assignment and on
  // each of its reviews (src/lessons.js).
  registerAdmissionHook(async (actor, admission) => {
    const taskID = assignment(actor, admission) ? actor.taskID
      : actor.role === "reviewer" && admission?.kind === "review" ? (await store.records("reviews").read(`${actor.reviewID}.json`))?.taskID : undefined
    return taskID ? (await store.task(taskID)).snapshot.lessons?.[actor.role] || undefined : undefined
  }, { workspace: store.workspace, key: "lessons" })
  // A coder's new task names who else works on what, so it messages them directly when the work meets;
  // a review names the coder it reviews. Best effort: a roster never blocks an assignment or a review.
  registerAdmissionHook((actor, admission) => assignment(actor, admission) || actor.role === "reviewer" && admission?.kind === "review"
    ? teamNote(store, actor).catch(() => undefined) : undefined, { workspace: store.workspace, key: "team-now" })
  // A 3D task carries its asset's continuity (src/asset-history.js): its coder's assignment the asset
  // contract, latest renders and earlier milestones; each review how to judge it per criterion from the
  // evidence that can show each, with the coder's milestones. Best effort: neither blocks the work.
  registerAdmissionHook(async (actor, admission) => assignment(actor, admission)
    ? assetBrief(store, await store.task(actor.taskID)).catch(() => undefined) : undefined, { workspace: store.workspace, key: "asset-brief" })
  registerAdmissionHook((actor, admission) => actor.role === "reviewer" && admission?.kind === "review"
    ? store.records("reviews").read(`${actor.reviewID}.json`).then((review) => assetReview(store, review)).catch(() => undefined) : undefined, { workspace: store.workspace, key: "asset-review" })
  // A task given planned assets names each one's frozen targets on its coder's assignment, one sentence each (src/assets.js).
  registerAdmissionHook(async (actor, admission) => {
    if (!assignment(actor, admission)) return
    const task = await store.task(actor.taskID)
    if (!task.snapshot?.assets) return
    const { assetNote } = await import("./assets.js")
    return assetNote(task.snapshot)
  }, { workspace: store.workspace, key: "asset-targets" })
  // A review names the newest Blender renders of its task's models (src/plugins/blender/run.js). Best
  // effort: renders never block a review.
  registerAdmissionHook((actor, admission) => actor.role === "reviewer" && admission?.kind === "review"
    ? Promise.all([import("./plugins/blender/run.js"), store.records("reviews").read(`${actor.reviewID}.json`)])
      .then(([module, review]) => module.reviewRenders(store.workspace, review)).catch(() => undefined) : undefined, { workspace: store.workspace, key: "renders" })
  // And the shots of its task's Godot web builds (src/plugins/godot/run.js), as best effort.
  registerAdmissionHook((actor, admission) => actor.role === "reviewer" && admission?.kind === "review"
    ? Promise.all([import("./plugins/godot/run.js"), store.records("reviews").read(`${actor.reviewID}.json`)])
      .then(([module, review]) => module.reviewGodot(store.workspace, review)).catch(() => undefined) : undefined, { workspace: store.workspace, key: "godot" })
  // And, for a task that froze 3D assets, each asset's model measured on the candidate against its
  // frozen target, as the merge gate measures it (src/team-review-checks.js assetGate), as best effort.
  registerAdmissionHook((actor, admission) => actor.role === "reviewer" && admission?.kind === "review"
    ? store.records("reviews").read(`${actor.reviewID}.json`).then(async (review) => {
      const task = await store.task(review.taskID)
      const assets = task.snapshot.assets
      const policy = task.snapshot.team.assetPolicy === true
      if (!assets && !policy) return undefined
      const measured = await assetGate(review.directory, assets, { workspace: store.workspace, policy, baseCommit: review.base.commit, candidateCommit: review.candidate.commit, brief: [task.title, task.prompt].filter(Boolean).join("\n") })
      return measured.files.length || assets ? assetTable(measured) : undefined
    }).catch(() => undefined) : undefined, { workspace: store.workspace, key: "assets" })
  // And the images and videos its task generated (src/plugins/media.js), as best effort.
  registerAdmissionHook((actor, admission) => actor.role === "reviewer" && admission?.kind === "review"
    ? Promise.all([import("./plugins/media.js"), store.records("reviews").read(`${actor.reviewID}.json`)])
      .then(([module, review]) => module.reviewMedia(store.workspace, review)).catch(() => undefined) : undefined, { workspace: store.workspace, key: "media" })
  // And its motion: the task's motion shots checked on read, and the motion spec's acceptance changes
  // when the candidate changes it (src/motion-review.js), as best effort.
  registerAdmissionHook((actor, admission) => actor.role === "reviewer" && admission?.kind === "review"
    ? Promise.all([import("./motion-review.js"), store.records("reviews").read(`${actor.reviewID}.json`)])
      .then(([module, review]) => module.reviewMotion(store.workspace, review)).catch(() => undefined) : undefined, { workspace: store.workspace, key: "motion" })
  // A review of a task that made 3D assets lists the angles to judge it from, once per task (every
  // review under strict; src/review-angles.js). Best effort: angles never block a review.
  registerAdmissionHook((actor, admission) => actor.role === "reviewer" && admission?.kind === "review"
    ? loadRegistry(options.registry, options.workspace).catch(() => undefined)
      .then((registry) => reviewerAngles(store, { reviewID: actor.reviewID, admissionID: admission.id, settings: angleSettings(registry) })).catch(() => undefined)
    : undefined, { workspace: store.workspace, key: "review-angles" })
  // Work on files that can take an instance down (src/production-notes.js): the coder's assignment
  // names the evidence to gather when its paths name such files, and each review of such a candidate
  // gets the production lens. Best effort: neither blocks the work.
  registerAdmissionHook((actor, admission) => assignment(actor, admission) ? assignmentNote(store, { taskID: actor.taskID, admissionID: admission.id }).catch(() => undefined)
    : actor.role === "reviewer" && admission?.kind === "review" ? reviewNote(store, { reviewID: actor.reviewID, admissionID: admission.id }).catch(() => undefined) : undefined,
  { workspace: store.workspace, key: "production" })
  // A coder's assignment and a reviewer's review input carry its standing, frozen when the work started.
  registerAdmissionHook((actor, admission) => assignment(actor, admission) || actor.role === "reviewer" && admission?.kind === "review"
    ? actor.snapshot?.standing : undefined, { workspace: store.workspace, key: "standing" })
  const identity = (context) => ({ sessionID: context.sessionID, directory })
  // A coordinator asking for status again within seconds, while no task changes state, waits
  // in the tool for a change instead (up to 30 s). Polling in a loop spent its turns and its
  // slot, which may share a card with the coder it waited for, and gave up on running reviews.
  const polls = new Map()
  const statusLifetime = new AbortController()
  const statusWaits = new Set()
  // Settlement, execution errors, and request-cap allowance can change without a task phase transition.
  // Token/tool counters are omitted so ordinary progress does not defeat the wait.
  const capFingerprint = (cap) => cap ? [cap.requestID, cap.batchID, cap.used, cap.limit, cap.remaining, cap.active, cap.exhausted, cap.repairs] : null
  const stateOf = (result) => JSON.stringify((Array.isArray(result) ? result : [result]).map((item) => item.requestCap && !item.id
    ? ["requestCap", ...capFingerprint(item.requestCap)]
    : [item.id, item.state, item.phase, item.candidate?.commit ?? null, item.reviewID ?? null, item.outage?.since ?? null, item.lastError ?? null, item.integration?.status ?? null, item.execution ?? null, capFingerprint(item.requestCap)]))
  const notifyExhausted = async (sessionID, frozenBatch) => {
    const status = await readRequestCapStatus(store, sessionID, { readable: true, ...(frozenBatch ? { batch: frozenBatch } : {}) }).catch(() => null)
    if (!status?.exhausted) return status
    if (!await noteRequestCapExhausted(store, sessionID, status.requestID, { batchID: status.batchID }).catch(() => false)) return
    await logTeam(store.directory, { type: "note", from: "root", detail: status.message }).catch(() => undefined)
    await notice(status.message)
  }
  const changed = async (read, first, state, signal, user) => {
    const started = performance.now()
    const guidance = "Continue independent work or end your turn instead of polling. Manual tasks still need explicit review or integration when ready."
    let result = first
    while (performance.now() - started < 30000) {
      // The user's message reaches main only once this call returns, so it ends the wait.
      await timers.setTimeout(Math.max(1, Math.min(2000, 30000 - (performance.now() - started))), undefined, { signal: AbortSignal.any([signal, user]) })
        .catch((error) => { if (!user.aborted) throw error })
      signal.throwIfAborted()
      if (user.aborted) return { result: await read().catch(() => result), note: `The user sent a message: answer it now. ${guidance}` }
      if (performance.now() - started >= 30000) break
      result = await read()
      if (stateOf(result) !== state) return { result, note: `Waited ${Math.round((performance.now() - started) / 1000)} s for this change. ${guidance}` }
    }
    return { result, note: `No task changed state in ${Math.round((performance.now() - started) / 1000)} s. ${guidance}` }
  }
  const describe = (task) => ({ id: task.id, title: task.title, agent: task.agent, state: task.state, phase: task.phase,
    branch: task.branch, sessionID: task.sessionID, model: task.snapshot.model.reference,
    context: task.snapshot.model.provider.models[task.snapshot.model.alias].context,
    counters: task.counters, bounds: task.snapshot.bounds, deadlineAt: task.deadlineAt,
    candidate: task.candidate, reviewID: task.reviewID, lastError: task.lastError,
    // Its kind and profile and why; the effort it asks for now is its budget's (src/task-profiles.js).
    ...(task.snapshot.work ? { work: { kind: task.snapshot.work.kind, profile: task.snapshot.work.profile, ...(task.snapshot.work.adaptive ? { adaptive: true } : {}), by: task.snapshot.work.by, reason: task.snapshot.work.reason } } : {}),
    ...(task.execution ? { execution: task.execution } : {}) })
  // Work goes where there is free capacity (src/team-placement.js): what runs on every lane is
  // counted before choosing.
  const load = (registry) => liveLoad(store, registry, { fetch })
  // Each agent's standing from main's rewards (src/team-standing.js), which orders free coders; a
  // ledger that cannot be read just then only leaves it out.
  const standing = async (registry) => standingScores(registry, await readStanding(store).catch(() => []))
  const bestReviewer = async (registry, authorTask) => {
    const reviewers = Object.entries(registry.specialists).filter(([, specialist]) => specialist.enabled && agentRole(specialist) === "reviewer").map(([id]) => id)
    const reviews = new Map()
    const occupancy = await liveLoad(store, registry, { fetch, reviews })
    return placements(registry, { agents: reviewers, load: occupancy, reviews, kind: "review", authorTask })[0]?.agent
  }
  // Coders for a start, best first: any free coder for agent "auto"; for a named one, it and the
  // coders equivalent to it, the named one first on tied matches. A named coder an
  // earlier main session left interrupted counts as free and is marked interrupted: its task is
  // released only if it is the one chosen. A name that is not an enabled coder goes to the broker
  // alone, which says why it cannot start.
  const pickCoders = async (registry, named, context, task) => {
    const coders = Object.entries(registry.specialists).filter(([, specialist]) => specialist.enabled && agentRole(specialist) === "coder").map(([id]) => id)
    if (named && !coders.includes(named)) return [{ agent: named }]
    const open = await store.tasks({ activeOnly: true })
    const releasable = named && open.find((task) => task.agent === named && task.coordinator.sessionID !== context.sessionID && task.phase === "interrupted")
    return (await coderPlacements(registry, { agents: named ? equivalentAgents(registry, named) : coders, coders, preferred: named, continuation: Boolean(task.continue_from),
      busy: new Set(open.filter((task) => task !== releasable).map((task) => task.agent)), load: await load(registry), standing: await standing(registry) }, task, store))
      .map((placement) => releasable && placement.agent === named ? { ...placement, interrupted: true } : placement)
  }
  // A coder holds one active task per project, and the main session that started it manages it. A
  // later main session sees the tasks an earlier one still holds (heldBy) and, once nothing shows
  // that session active, here or in another NurelCode process (holderActive), acts on any of them as
  // its own: act gives the holder's identity,
  // so every check further on (the broker, the review runner, the integration queue) sees the
  // task's owner, and the reviews, runner and approval records bound to that owner stay valid. While
  // the holder is active its tasks stay with it, and the refusal says how to go on.
  // The open obligations of a coordinator's merged or stopped tasks, beside its active tasks: gaps a
  // follow-up has not shipped yet (src/team-submission.js).
  const openGaps = async (context) => (await Promise.all((await openFollowUps(store).catch(() => [])).map(async (record) =>
    (await store.task(record.parent).catch(() => undefined))?.coordinator.sessionID === context.sessionID ? record : undefined))).filter(Boolean)
    .map((record) => ({ followUp: record.parent, title: record.title, status: record.status, generation: record.depth,
      gaps: record.gaps.map((gap) => `${gap.id} ${gap.text} (${gap.kind}: ${gap.reason})`), ...record.child ? { child: record.child } : {}, ...record.note ? { note: record.note } : {} }))
  // The active tasks another main session manages (src/team-attach.js taskManagers), by that session.
  const held = async (context) => {
    const managerOf = await taskManagers(store)
    return (await store.tasks({ activeOnly: true })).filter((task) => managerOf(task) !== context.sessionID)
      .map((task) => ({ id: task.id, title: task.title, agent: task.agent, state: task.state, phase: task.phase, branch: task.branch, heldBy: managerOf(task),
      note: task.phase === "interrupted" ? `An earlier main session holds this interrupted task, so ${task.agent} takes no new task. Once no terminal UI shows that session and no other NurelCode process runs its work, workflow_task_resume continues it from here, and workflow_task_cancel or new work for ${task.agent} releases it and saves its uncommitted work on branch ${task.branch}; a new task with continue_from: "${task.id}" carries that work.`
        : `An earlier main session holds this ${task.state} task with ${task.agent}. Once no terminal UI shows that session and no other NurelCode process runs its work, act on it here as your own (${task.state === "ready" ? "workflow_task_integrate merges it; " : ""}workflow_task_status, workflow_task_review, workflow_task_resume, workflow_task_cancel); until then, manage it from that session.` }))
  }
  // A session's parent never changes, so each is asked once. A failed lookup is asked again later;
  // a session the runtime no longer has counts as a main session.
  const parents = new Map()
  const parentOf = async (sessionID) => {
    if (statusLifetime.signal.aborted) return
    if (parents.has(sessionID)) return parents.get(sessionID)
    const controller = new AbortController()
    const signal = AbortSignal.any([statusLifetime.signal, controller.signal])
    // A selector cannot hold a native event or disposal behind an SDK lookup
    // that ignores cancellation. Unknown parents remain retryable.
    const reply = await Promise.race([
      Promise.resolve().then(() => signal.aborted ? undefined : input.client.session.get({ path: { id: sessionID }, query: { directory }, signal })),
      timers.setTimeout(2000, undefined, { signal, ref: false }),
    ]).catch(() => undefined).finally(() => controller.abort())
    if (statusLifetime.signal.aborted) return
    if (reply?.data || reply?.response?.status === 404 || reply?.error?.name === "NotFoundError") parents.set(sessionID, reply.data?.parentID ?? null)
    return parents.get(sessionID)
  }
  const attachedAmong = (sessionIDs, status) => attachedCoordinators(store, sessionIDs, { status, parentOf })
  // Why an earlier main session that holds tasks may still be active, or nothing once nothing shows
  // it is. This process's session status covers only its own sessions: another NurelCode process may
  // run the holder whatever it says (a headless main has no terminal UI), so durable records naming a
  // process count too. The holder is active while a turn of it runs here, a live terminal UI shows it
  // (or a session above it is shown or running), another live process ran the coder of one of its
  // tasks or runs its review, or a model request of it or its tasks is in flight there. A record that
  // cannot be read rules nothing out. Its tasks are those it manages (managerOf, src/team-attach.js taskManagers).
  const holderActive = async (owner, managerOf) => {
    const status = await observeStatus()
    if (!status) return "its session status in this NurelCode process could not be read"
    if (Object.hasOwn(status, owner) && status[owner]?.type !== "idle") return "a turn of it is running"
    const shown = (await liveAttachments(store)).find((record) => record.sessionID === owner)
    if (shown) return `a terminal UI in ${otherProcess(shown) ?? "this NurelCode process"} shows it`
    if ((await attachedAmong([owner], status)).has(owner)) return "a session above it is shown or running"
    const tasks = (await store.tasks({ activeOnly: true })).filter((task) => managerOf(task) === owner)
    const unreadable = (record) => (error) => ({ unreadable: `${record} cannot be read (${String(error?.message ?? error).slice(0, 200)}), so another NurelCode process cannot be ruled out` })
    for (const task of tasks) {
      const coder = await store.records("runners").read(`${task.id}.json`).catch(unreadable(`the runner record of ${task.id}`))
      if (coder?.unreadable) return coder.unreadable
      if (otherProcess(coder)) return `${otherProcess(coder)}, which ran its coder for ${task.id}, is still running`
      const review = task.reviewID ? await store.records("review-runners").read(`${task.reviewID}.json`).catch(unreadable(`the review runner record of ${task.id}`)) : undefined
      if (review?.unreadable) return review.unreadable
      if (review?.status === "active" && otherProcess(review)) return `${otherProcess(review)}, which runs the review of ${task.id}, is still running`
    }
    const lanes = store.records("lanes")
    const names = await lanes.list({ namesOnly: true }).catch(unreadable("the lane records"))
    if (names.unreadable) return names.unreadable
    for (const name of names) {
      const lane = await lanes.read(name).catch(unreadable(`the lane record ${name}`))
      if (lane?.unreadable) return lane.unreadable
      const entry = [...lane?.queue ?? [], ...lane?.leases ?? []].find((item) => (item?.sessionID === owner || tasks.some((task) => task.id === item?.taskID)) && otherProcess(item))
      if (entry) return `${otherProcess(entry)}, which has a model request of ${entry.taskID ?? "it"} in flight, is still running`
    }
  }
  const stillActive = (owner, why) => `Task belongs to a different coordinator: main session ${owner} holds it and is still active (${why}). `
    + "Manage it from that session (the user can switch to it with /earlier); once no terminal UI shows it and no other NurelCode process runs its work, act on it here as your own with the same tool. Do not work around this: never merge its branch by hand."
  // The identity main acts on a task with, the holder's, once the one rule of who manages a task
  // (src/team-attach.js taskManagers) lets it: this session manages it, or the session that does is
  // no longer active. A tool that changes another session's task (tool) is noted in the team's log.
  const act = async (context, taskID, tool) => {
    const task = await store.task(taskID)
    const managerOf = await taskManagers(store)
    const manager = managerOf(task)
    if (manager !== context.sessionID) {
      if ((await store.actor(identity(context))).role !== "coordinator") throw new Error("Only a coordinator may manage coding tasks")
      const active = await holderActive(manager, managerOf)
      if (active) throw new Error(stillActive(manager, active))
    }
    const owner = task.coordinator.sessionID
    if (owner === context.sessionID) return identity(context)
    if (tool) await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail: `Main session ${context.sessionID} acts for main session ${owner}, which holds this ${task.state} task and is no longer active: ${tool}` }).catch(() => undefined)
    return { sessionID: owner, directory }
  }
  // An earlier session's interrupted task is released, cancelling as its owner, so its coder is free
  // for new work: never one with a turn still running, and only while it is still interrupted.
  const release = async (context, task) => {
    const owner = task.coordinator.sessionID
    if (task.phase !== "interrupted")
      throw new Error(`Task belongs to a different coordinator: main session ${owner} holds it and it is ${task.state}, not interrupted, so it is not released`)
    // The holder's evidence first: it names another live process that runs the task.
    const holder = await act(context, task.id)
    if (await runningTurn(store, task))
      throw new Error(`Task belongs to a different coordinator: a turn of this task is still running for main session ${owner}; manage it from that session`)
    // The cancellation saves its uncommitted work on its branch when nothing runs its coder; the note says where the work is.
    const result = await broker.cancel(holder, task.id, { onlyIf: (current) => current.phase === "interrupted", released: true })
    return { ...result, releasedFrom: owner, ...result.cancelled ? { note: releaseNote(task, result.saved) } : {} }
  }
  // Starting work for a coder whose task an earlier session left interrupted releases that task
  // first, so a new main session never finds its coders locked to one nobody runs any more.
  const releaseInterrupted = async (context, agent) => {
    const task = (await store.tasks({ activeOnly: true })).find((item) => item.agent === agent && item.coordinator.sessionID !== context.sessionID && item.phase === "interrupted")
    if (!task) return
    const released = await release(context, task)
    return { id: task.id, title: task.title, branch: task.branch, state: task.state,
      note: `${agent} was held by an interrupted task of an earlier main session; it was released. ${released.note ?? `Its work stays on branch ${task.branch}.`}` }
  }
  // Integration runs at a coordinator-quiet boundary: when it asks, or, for auto-merge
  // tasks, when its session goes idle between turns. Only this worker takes the
  // integration lock; the request tool is ungated so it never waits on itself.
  await initializeMergeNotices(store)
  // A checkout cleanup retires (removed, or parked as its coder's warm worktree) takes its Instance
  // along, disposed before the checkout changes.
  const integrations = createIntegrationWorker(store, { settled: broker.verifySettled, fix: broker.drainFix,
    cleanup: (identity, taskID) => broker.cleanup(identity, taskID, { beforeRemove: (resource) => retireInstance(input.client, resource.directory) }), rebases: createTaskRebases({ store, broker, checks: createReviewChecks({ store, machine, registry: options.registry }) }),
    conflicts: { start: broker.startConflict, settled: broker.verifyConflictSettled }, review: (identity, input) => reviews.request(identity, input),
    direct: async (identity, input) => {
      const registry = await loadRegistry(options.registry, options.workspace)
      if (Object.values(registry.specialists).some((item) => item.enabled && agentRole(item) === "reviewer")) return null
      const started = await reviews.direct(identity, input)
      if (started?.approvalID) void reviews.wait(started.approvalID).then(() => { if (!automatic.disposed) void quiet().catch(() => undefined) })
      return started
    } })
  // Any idle event is a chance: the coordinator going idle, or a coder or reviewer
  // finishing while the coordinator already is. A coder that is still releasing its turn
  // gets a short retry, since no further event follows that release. The root
  // owns one observation and retry at a time, regardless of task/event count.
  // Coordinators waiting for their team in workflow_team_wait (a headless run): they handed their
  // work to the team as an idle one has, so the team routes reviews, merges and resumes for them.
  const waiting = new Map()
  const automatic = { operation: undefined, retry: undefined, sweep: undefined, disposed: false, routed: new Set(), reminded: new Map(), refusals: new Map(), recoveries: new Map(), progress: new Map(),
    signature: undefined, statuses: undefined, due: Infinity, active: true, ended: undefined, outcomes: undefined, recheck: undefined, again: false, stageErrors: new Map() }
  // One stage of a sweep pass (observe), bounded and visible: an await that never settles held every
  // later resume, merge and wake behind it, as one pass runs at a time. The stage is let go after
  // options.sweepStageMs (SWEEP_STAGE_MS), its work left running, and its failure or timeout goes to
  // the team log, once per stage while it says the same, before fallback answers for it.
  const stage = (name, action, fallback) => {
    const bound = { timer: undefined }
    const limit = options.sweepStageMs ?? SWEEP_STAGE_MS
    return Promise.race([Promise.resolve().then(action), new Promise((_, reject) => {
      bound.timer = setTimeout(() => reject(new Error(`it did not finish within ${Math.round(limit / 1000)} s, so the sweep went on without it`)), limit)
      bound.timer.unref?.()
    })]).then((value) => {
      automatic.stageErrors.delete(name)
      return value
    }, async (error) => {
      const detail = `The team sweep's ${name} stage failed: ${String(error?.message ?? error).slice(0, 500)}`
      if (automatic.stageErrors.get(name) !== detail) {
        automatic.stageErrors.set(name, detail)
        await logTeam(store.directory, { type: "note", from: "root", detail }).catch(() => undefined)
      }
      return typeof fallback === "function" ? fallback(error) : fallback
    }).finally(() => clearTimeout(bound.timer))
  }
  // The team pause (src/team-pause.js). On resume the review watchdog starts its counts again, a
  // paused coder's resume attempts start over, and the turn it ended to wait is not reminded of:
  // the resume note asks it to go on.
  const pauses = createPauseController({ store, broker, reviews, client: input.client, directory, onResumed: async (record) => {
    automatic.progress.clear()
    for (const id of Object.keys(record.tasks)) {
      resumes.delete(id)
      const admission = await broker.runner.latestCompletion(id).catch(() => undefined)
      if (admission) automatic.reminded.set(id, new Set([...automatic.reminded.get(id) ?? [], admission.id]))
      // A coder whose budget checkpoint the pause held back is continued now (src/team-budget.js).
      if (admission?.checkpoint) await broker.drainWake(id).catch(() => undefined)
    }
  } })
  pauseControllers.set(store.workspace, pauses)
  const probe = Symbol("automatic investigation")
  const swarm = (focus, sessionID) => dispatchSwarm(focus, sessionID, async (option) => {
    // Skip a full placement and its machine probes when every slot is spoken for.
    const busy = new Set((await store.tasks({ activeOnly: true })).map((task) => task.agent))
    const registry = await loadRegistry(options.registry, options.workspace)
    const spare = Object.entries(registry.specialists).filter(([id, item]) => item.enabled && agentRole(item) === "coder" && !busy.has(id))
    if (spare.length <= option.reserve) throw new Error("Waiting for spare coders after independent implementation work.")
    return plugin.tool.workflow_task_start.execute(option.args, { sessionID, [probe]: option.ticket, abort: statusLifetime.signal,
      ask: async () => { throw new Error("Swarm is waiting for Main to confirm project testing commands.") } })
  })
  // A keeper wake needs an immediately usable slot. Normal task starts can queue.
  const capacity = async (plans, tasks) => {
    const registry = await loadRegistry(options.registry, options.workspace)
    const busy = new Set(tasks.map((task) => task.agent))
    const coders = Object.entries(registry.specialists).filter(([, item]) => item.enabled && agentRole(item) === "coder").map(([id]) => id)
    const free = coders.filter((id) => !busy.has(id))
    if (!free.length) return
    const routing = { busy, coders, freeOnly: true, load: await load(registry), standing: await standing(registry) }
    for (const plan of plans) {
      const agents = plan.agent && plan.agent !== "auto" ? free.filter((id) => id === plan.agent) : free
      if (!agents.length) continue
      const [choice] = await coderPlacements(registry, { ...routing, agents }, plan, store).catch(() => [])
      if (choice) return { ...plan, agent: choice.agent }
    }
  }
  const goalKeeper = createGoalKeeper({ store, swarm, capacity, client: input.client, directory, agent: options.coordinator ?? "nurel",
    reviewer: async () => bestReviewer(await loadRegistry(options.registry, options.workspace)),
    headless: options.headless === true, signal: statusLifetime.signal, workPending: () => Boolean(automatic.recheck) })
  // The user's /team pause and /team resume in main's chat, carried out at once; the note tells main
  // what happened. A step that was already running read the record before the change, so the
  // controller steps twice.
  const teamCommand = async (command, sessionID) => {
    if (command.action === "resume") {
      const resumed = await resumeTeam(store, { by: "user", note: sessionID })
      if (!resumed.resumed) return `[The user asked to resume the team (/team resume), but it was not resumed: ${resumed.reason}.]`
      await pauses.step()
      await pauses.step()
      return `[The user resumed the team (/team resume). ${pauses.summaries().get(sessionID) ?? "None of your tasks was in flight when it paused."} Paused coders continue from their last commit; workflow_task_status shows where each task stands.]`
    }
    const wrapUpMs = await loadRegistry(options.registry, options.workspace).then((registry) => (registry.team?.wrapUpMinutes ?? WRAP_UP_MINUTES) * 60000, () => WRAP_UP_MINUTES * 60000)
    const paused = await pauseTeam(store, { reason: command.reason, by: "user", wrapUpMs })
    if (paused.already) return `[The user asked to pause the team (/team pause); it is already ${paused.record.state === "paused" ? "paused" : "pausing"}${paused.record.reason ? ` (${paused.record.reason})` : ""}. Nothing new starts until /team resume.]`
    await pauses.step()
    const view = pauseView(await pauses.step())
    const winding = [view?.wrapping ? `${view.wrapping} coder${view.wrapping === 1 ? " commits its" : "s commit their"} work and stop${view.wrapping === 1 ? "s" : ""}` : "",
      view?.reviewing ? `${view.reviewing} review${view.reviewing === 1 ? " finishes or is" : "s finish or are"} parked` : ""].filter(Boolean).join("; ")
    return `[The user paused the team (/team pause)${paused.record.reason ? `: ${paused.record.reason}` : ""}. ${winding ? `NurelCode is winding it down: ${winding}; merges and new work wait.` : "Nothing was running: the team is paused."} Until the user resumes it, start no task, review or council consultation; tell the user what is in flight and that /team resume (or nurelcode team resume) continues every paused task from its last commit.]`
  }
  const flushRefusal = async (task) => {
    const failure = automatic.refusals.get(task.id)
    const record = await notifyReviewResumeFailure({ store, execution: reviews.execution }, task, failure)
    if (failure) {
      automatic.refusals.delete(task.id)
      automatic.routed.delete(failure.key)
    }
    return record
  }
  // Urgent team mail to an idle coordinator starts a coordinator turn, since nobody else answers a
  // blocked coder: under either merge mode while it has a task in flight, and for the notices the
  // sweep delivers (a failure, a merge, a held integration, a slow gate, exhausted reminders, a
  // damaged record). Manual merge still starts no review or merge on its own, and a ready task
  // sends no mail, so it wakes nobody. A store record per coordinator keeps the
  // decision across reloads and roots: each urgent message gets at most one delivered
  // wake, a coordinator is woken at most once a minute, a refused wake is tried again
  // (three tries), and a wake whose outcome is unknown (it may have reached the runtime,
  // or this process stopped mid-wake) is never repeated. The turn reads all unread mail.
  // Only an attached coordinator is woken (one a terminal UI or a running turn above it keeps
  // present): an unattached one's mail waits in its inbox until it is opened, and then one wake
  // delivers all of it.
  // What a team wake tells the coordinator of its urgent mail: who sent it, NurelCode's own notices
  // named as such (src/team-mail.js shownFrom), and the team's capacity.
  const urgentWake = async (messages) => {
    const notices = messages.filter((message) => message.from.role === "nurelcode").length
    const agents = [...new Set(messages.filter((message) => message.from.role !== "nurelcode").map((message) => message.from.agent ?? message.from.role))].join(", ")
    const about = agents ? `urgent mail from ${agents}${notices ? " and NurelCode" : ""}` : notices > 1 ? "urgent NurelCode notices" : "an urgent NurelCode notice"
    const it = !agents && notices > 1 ? "them" : "it"
    // Advisory reads must not strand the already reserved urgent wake.
    const capacity = [await loadRegistry(options.registry, options.workspace).then(async (registry) => {
      const open = await store.tasks({ activeOnly: true })
      const withStops = await Promise.all(open.map(async (task) => ({ ...task, checkpointStop: await activeCheckpointStop(store, task).catch(() => null) })))
      return teamCapacity(registry, withStops, await load(registry), await standing(registry))
    }).catch(() => ""),
      await goalFocus(store).then(focusLine, () => "")].filter(Boolean).join(" ")
    return { about, text: `[Team] ${about[0].toUpperCase()}${about.slice(1)}. Read ${it} with workflow_inbox and act on ${it}.${capacity ? ` ${capacity}` : ""}` }
  }
  // Resolves the time a wake it could not deliver is due again, which no record change announces
  // (the sweep passes then: see automatic.due), or undefined when none is.
  const wakeCoordinator = async (sessionID) => {
    // A question its task's earlier manager left open reaches it first (src/team-questions.js forwardQuestions).
    await forwardQuestions(store, sessionID).catch(() => undefined)
    const unread = await unreadUrgent(store, await store.actor({ sessionID, directory }))
    if (!unread.urgent.length && !unread.truncated) return
    // During a run the keeper meters urgent turns alongside regular follow-up.
    const run = (await loadGoal(store.workspace)).goal?.relentless
    if (run?.sessionID === sessionID && !run.passed) return
    const records = store.records("root-wakes")
    const name = `${createHash("sha256").update(sessionID).digest("hex")}.json`
    // The unread urgent messages no wake has answered yet; a refused one has three tries. Unread
    // mail beyond the scan is answered once, keyed by the newest message.
    const unanswered = (record) => {
      const open = (id) => !record.messages[id] || record.messages[id].status === "refused" && record.messages[id].tries < 3
      return [...unread.urgent.filter((message) => open(message.id)), ...unread.truncated && open(unread.through) ? [{ id: unread.through, from: { agent: `a backlog of ${unread.unread} messages` } }] : []]
    }
    // Answered mail stays unread until the coordinator reads it; the passes until then make no
    // status lookup for it. The reservation below decides again under the store lock.
    if (!unanswered(await records.read(name) ?? { messages: {} }).length) return
    // Integration and notice delivery can outlast the initial idle snapshot.
    // Recheck only for actual urgent mail, before spending its wake allowance.
    const current = await observeStatus()
    if (automatic.disposed || !current || Object.hasOwn(current, sessionID) && current[sessionID]?.type !== "idle") return
    if (!(await attachedAmong([sessionID], current)).has(sessionID)) return
    const attempt = randomUUID()
    const reserved = await store.withStoreLock(async () => {
      const record = await records.read(name) ?? { version: 1, coordinator: sessionID, at: 0, messages: {} }
      const messages = unanswered(record)
      if (Date.now() - record.at < 60000) return { messages: [], due: messages.length ? record.at + 60000 : undefined }
      const at = Date.now()
      if (messages.length) await records.write(name, { ...record, at,
        messages: { ...record.messages, ...Object.fromEntries(messages.map((message) => [message.id, { status: "pending", attempt, tries: (record.messages[message.id]?.tries ?? 0) + 1 }])) } })
      // Should this wake be refused, it is tried again a minute later while a message has tries left.
      return { messages, due: messages.some((message) => (record.messages[message.id]?.tries ?? 0) + 1 < 3) ? at + 60000 : undefined }
    })
    if (!reserved.messages.length) return reserved.due
    const wake = await urgentWake(reserved.messages)
    const outcome = await Promise.resolve().then(() => input.client.session.promptAsync({ path: { id: sessionID }, query: { directory },
      // Synthetic: NurelCode wrote it, so it is never the user's reply (a /pause go-ahead) or writing.
      body: { agent: options.coordinator ?? "nurel", parts: [transcript.textPart(wake.text)] } }))
      .then((response) => response?.error ? { status: "refused", detail: JSON.stringify(response.error).slice(0, 300) } : { status: "sent" },
        (error) => ({ status: "uncertain", detail: String(error?.message ?? error).slice(0, 300) }))
    await store.withStoreLock(async () => {
      const record = await records.read(name)
      await records.write(name, { ...record, messages: { ...record.messages, ...Object.fromEntries(reserved.messages.filter((message) => record.messages[message.id]?.attempt === attempt)
        .map((message) => [message.id, { ...record.messages[message.id], status: outcome.status }])) } })
    })
    await logTeam(store.directory, { type: "note", from: "root", detail: {
      sent: `Woke the idle coordinator for ${wake.about}`,
      refused: `The coordinator wake for ${wake.about} was refused (${outcome.detail}); it will be tried again`,
      uncertain: `The coordinator wake for ${wake.about} may not have arrived (${outcome.detail}); it will not be repeated`,
    }[outcome.status] })
    return outcome.status === "refused" ? reserved.due : undefined
  }
  // workflow_task_done leaves routing to the coordinator. Under auto-merge an idle
  // coordinator has handed the work to the team, so the root starts the review, once
  // per candidate: a rebased candidate goes to the reviewer who approved it before,
  // anything else to the reviewer placement finds best. A failure is recorded and sent
  // to the coordinator; only an explicit review request retries that candidate.
  const routeReview = async (task) => {
    if (await blockedReviewFailure(store, task)) return
    if (await blockedReviewRefund(store, task)) return
    if (await notifyReviewStartFailure(store, task)) return
    const key = `${task.id}:${task.candidate.commit}`
    if (automatic.routed.has(key)) return
    // An open private rebase owns the task; the queue requests its fresh review.
    if ((await taskRebaseOperations(store, task.id)).some(openTaskRebase)) return
    automatic.routed.add(key)
    const started = await loadRegistry(options.registry, options.workspace).then(async (registry) => {
      const enabled = Object.entries(registry.specialists).filter(([, specialist]) => specialist.enabled && agentRole(specialist) === "reviewer").map(([id]) => id)
      if (!enabled.length) return reviews.direct({ sessionID: task.coordinator.sessionID, directory }, { taskID: task.id })
        .then((direct) => ({ value: { direct } }), (error) => ({ error }))
      const prior = await priorReviewer(store, task.id)
      const reviewer = prior && enabled.includes(prior) ? prior : await bestReviewer(registry, task)
      if (!reviewer) throw new Error("no reviewer is enabled")
      return reviews.request({ sessionID: task.coordinator.sessionID, directory }, { taskID: task.id, reviewer, place: !prior || !enabled.includes(prior) })
        .then((review) => ({ value: { reviewer, review } }), (error) => ({ error, reviewer }))
    }).catch((error) => ({ error }))
    if (started.value?.direct) {
      if (started.value.direct.approvalID) void reviews.wait(started.value.direct.approvalID).then(() => { if (!automatic.disposed) void quiet().catch(() => undefined) })
      return
    }
    await logTeam(store.directory, { type: "note", task: task.id, from: "root",
      detail: started.error ? `The coder submitted without a review and the root could not start one: ${started.error.message}` : `The coder submitted without a review; the root started review ${started.value.review.reviewID} by ${started.value.reviewer}` })
    if (started.error) await notifyReviewStartFailure(store, task, { reviewer: started.reviewer, cause: started.error.message })
  }
  // One look of the review watchdog at a task's current review (see observe). The stall record is
  // what the Workflow and Mission views show; it goes once the reviewer moves again.
  const watchReview = async (task, stallMs) => {
    const source = await reviews.execution.inspect(task.reviewID)
    const stalls = store.records("review-stalls")
    const prior = await readReviewStall(store, task.reviewID)
    if (source.input?.status === "completed") return prior && stalls.remove(`${task.reviewID}.json`)
    const requests = source.input?.status === "bound" ? await reviewRequestBudget(store, source.review, source.input).then((budget) => budget.counters.modelRequests, () => null) : null
    const record = source.record
    const running = record?.status === "active" && reviews.execution.live(record)
    const local = running && isLocal(record)
    // The watchdog judges only quiet it watched (its thread blocked, or the machine asleep, is time it
    // did not look: reviewProgress's monotonic clock), as a coder's does (src/team-broker.js watchStall).
    // A turn this process runs shows its model output and tool activity (src/team-watch.js), and the
    // reviewer's open model request is progress while its own bounds allow it (src/reply-lifetime.js).
    const seen = reviewProgress(automatic.progress.get(task.reviewID), source, requests, Date.now(), stallMs, openRequest(source.review?.sessionID),
      local && source.input?.status === "bound" ? turnActivity(task.reviewID) : undefined, performance.now())
    automatic.progress.set(task.reviewID, seen)
    if (!seen.stalled) return prior && stalls.remove(`${task.reviewID}.json`)
    const minutes = Math.floor((Date.now() - seen.since) / 60000)
    const stall = { version: 1, reviewID: task.reviewID, taskID: task.id, since: seen.since, at: Date.now(), ...seen.why ? { why: seen.why } : {},
      reason: running && !local ? `it runs in NurelCode on ${record.host}` : local ? "its turn is restarted"
        : task.lastError ? `stopped: ${task.lastError.slice(0, 300)}` : "the team restarts it",
      action: running && !local ? `restart NurelCode on ${record.host}, or cancel the task with workflow_task_cancel`
        : `if it stays stuck, cancel the task with workflow_task_cancel; its work stays on branch ${task.branch}` }
    if (prior?.since !== stall.since || prior.reason !== stall.reason) {
      await stalls.write(`${task.reviewID}.json`, stall)
      await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail: `Review ${task.reviewID} is stuck: ${seen.why ?? `no reviewer progress for ${minutes} min`}; ${stall.reason}` })
    }
    // One stop per stall: a turn that does not stop stays shown as stuck. Nothing starts again here:
    // the passes above take the review on within their bounds (src/team-restart.js stopReviewTurn).
    const key = `stall:${task.reviewID}:${seen.since}`
    if (!local || automatic.routed.has(key)) return
    automatic.routed.add(key)
    restarting.add(task.id)
    const unstopped = await stopReviewTurn({ store, reviews, client: input.client }, task, task.reviewID).finally(() => restarting.delete(task.id))
    if (unstopped) await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail: `NurelCode could not stop the stuck turn of review ${task.reviewID}: ${unstopped}` })
  }
  const observeStatus = async () => {
    const controller = new AbortController()
    let timer
    // Native idle handling must finish even if the SDK ignores cancellation.
    const response = await Promise.race([
      Promise.resolve().then(() => input.client.session.status({ query: { directory }, signal: controller.signal })),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const failure = new Error("Coordinator status observation timed out")
          controller.abort(failure)
          reject(failure)
        }, 2000)
        timer.unref?.()
      }),
    ]).catch(() => undefined).finally(() => clearTimeout(timer))
    if (automatic.disposed) return
    return !response?.error && response?.data !== null && typeof response?.data === "object" && !Array.isArray(response.data)
      && [null, Object.prototype].includes(Object.getPrototypeOf(response.data)) ? response.data : undefined
  }
  // observed: the signature and statuses a sweep tick took just before starting this pass, so the
  // tick costs one status call rather than two.
  const observe = async (observed) => {
    // Taken before anything is read: a change while this pass runs makes the next tick pass again.
    const [signature, status] = observed ?? await Promise.all([store.signature().catch(() => undefined), observeStatus()])
    if (automatic.disposed) return []
    // Before reviews resume below: a gate run whose process ended and whose command provably stopped
    // leaves the gate, so its task's resumed review runs the test again (src/team-gate-watch.js).
    await stage("gate reconcile", () => gateWatch.reconcile())
    if (automatic.disposed) return []
    // A history-blocked task's recovery that a crash cut short after its cancellation gets its
    // successor now, before the tasks are read, so this pass already sees it (src/team-broker.js).
    const completedRecoveries = await stage("history recovery", () => broker.completeRecoveries())
    for (const outcome of completedRecoveries ?? []) {
      if (!outcome?.started || !outcome.taskID) continue
      const child = await store.task(outcome.taskID).catch(() => undefined)
      const ownerSession = child?.snapshot?.request?.openedBy?.sessionID ?? child?.coordinator?.sessionID
      if (ownerSession) await notifyExhausted(ownerSession, child?.snapshot?.request)
    }
    if (automatic.disposed) return []
    // A coordinator is attached while a terminal UI shows it or a session above it, or while a turn
    // runs in it or above it. The root starts no turn for an unattached one's tasks: they stay
    // paused, and its mail waits, until the session is opened. Turns already running finish as usual.
    // Pending failure notices also belong to terminal tasks already archived. A task whose agent
    // the user restarts is that restart's until it answers (src/team-restart.js). A task record that
    // cannot be read stops no pass: the team carries on with the tasks that read, and main hears of it
    // once (below).
    const read = await store.taskRecords()
    const listed = read.tasks
    // Active tasks move with time (resume retries, review stalls, deadlines, merges): while one
    // exists, the sweep keeps passing every ten seconds.
    automatic.active = listed.some((task) => !ENDED.has(task.state))
    // Tasks that ended since the last look add their outcomes to the team's record, which the next
    // launch reads for main's capability card (src/team-outcomes.js): in the background, one pass
    // after another, stopped when the root goes.
    const ended = listed.filter((task) => ENDED.has(task.state)).length
    // An ended task never runs again: what its coder's and reviewers' watch kept in this process goes (src/team-watch.js).
    listed.filter((task) => ENDED.has(task.state)).flatMap((task) => [task.id, task.reviewID, ...task.reviewHistory ?? []]).filter(Boolean).forEach(forgetCoder)
    if (ended !== automatic.ended) {
      automatic.ended = ended
      const pass = (automatic.outcomes ?? Promise.resolve()).then(() => recordOutcomes(store, { signal: statusLifetime.signal })).catch(() => 0)
      automatic.outcomes = pass
      void pass.finally(() => { if (automatic.outcomes === pass) automatic.outcomes = undefined })
    }
    const tasks = listed.filter((task) => !restarting.has(task.id))
    void leftovers()
    // The team drives each task for the main session that manages it (src/team-attach.js taskManagers):
    // its wakes, resumes, reviews and merges wait for that session, and act with the holder's identity.
    const managerOf = await taskManagers(store)
    const present = await attachedAmong(tasks.map(managerOf), status)
    const attached = (sessionID) => present.has(sessionID)
    const overnight = status && tasks.some((task) => !ENDED.has(task.state) && task.snapshot.goal && !attached(managerOf(task)))
      ? await goalKeeper.overnight().catch(() => undefined) : undefined
    const presentForTask = (task) => attached(managerOf(task)) || Boolean(overnight && overnight.goal === task.snapshot.goal?.goal
      && overnight.sessionID === managerOf(task) && task.coordinator.sessionID === overnight.sessionID)
    const driven = (task) => idle(managerOf(task)) && presentForTask(task)
    // Whose task a damaged record held cannot be read: the attached main sessions hear of it, or, with
    // none, the main session of the newest task that reads (src/team-watch.js noteDamagedRecords).
    const damagedNotices = new Set(await noteDamagedRecords(store, read.damaged, present.size ? [...present]
      : listed.toSorted((a, b) => b.createdAt - a.createdAt).slice(0, 1).map((task) => task.coordinator.sessionID)).catch(() => []))
    const idle = (sessionID) => waiting.has(sessionID) || Boolean(status) && (!Object.hasOwn(status, sessionID) || status[sessionID]?.type === "idle")
    const reminderNotices = new Set()
    // An outage pauses the team, and a pause winds it down, is marked paused or carries out its
    // resume (src/team-pause.js). While it pauses or is paused the root starts no turn, retry,
    // review, merge or wake; it keeps its records and notices only.
    await loadRegistry(options.registry, options.workspace).then((registry) => pauses.watchOutage(registry)).catch(() => undefined)
    const winding = Boolean(await pauses.step().catch(() => pauses.current()))
    // A pause moves with time too (its wind-down, an outage's automatic resume, a resume being
    // carried out): while one exists the sweep keeps passing every ten seconds, as for active tasks.
    if (winding) automatic.active = true
    if (automatic.disposed) return []
    // The user's urgent mail from the terminal UI only queues its coder's wake; deliver it.
    if (!winding) await stage("queued wakes", () => drainQueuedWakes({ store, broker }, tasks))
    if (automatic.disposed) return []
    // An interrupted coder (a restart, a dropped connection) of an idle auto-merge coordinator is
    // resumed by the team, retrying at growing intervals (RESUME_DELAYS) so a server restart of
    // up to a minute is ridden out; the broker refuses any resume whose earlier turn is not
    // confirmed stopped. Main hears only of a task the retries could not bring back. The count
    // starts over once the coder made a tool call after a resume, never for a turn that died at once.
    // An unattached coordinator's interrupted coder is paused, not failed: it waits, without a
    // notice, for the session to be opened, and is then retried the same way.
    const eligible = (task) => rootResumes(task) && driven(task)
    const retrying = (task) => eligible(task) && resumeAttempts(task).count < RESUME_DELAYS.length
    const paused = (task) => rootResumes(task) && resumeAttempts(task).count < RESUME_DELAYS.length && !presentForTask(task)
    const resumedCoders = new Set()
    for (const task of tasks.filter((item) => !winding && retrying(item) && Date.now() >= resumeAttempts(item).at)) {
      if (automatic.disposed) break
      const previous = resumeAttempts(task)
      resumes.set(task.id, { count: previous.count + 1, at: Date.now() + (RESUME_DELAYS[previous.count + 1] ?? 0), tools: task.counters.toolCalls })
      const resumed = await stage(`resume of ${task.id}`, () => broker.resume({ sessionID: task.coordinator.sessionID, directory }, task.id), (error) => ({ started: false, reason: error.message }))
      if (resumed?.started) resumedCoders.add(task.id)
      await logTeam(store.directory, { type: "note", task: task.id, from: "root",
        detail: resumed?.started ? `The root resumed the interrupted task (attempt ${previous.count + 1} of ${RESUME_DELAYS.length})` : `The root could not resume the interrupted task (attempt ${previous.count + 1} of ${RESUME_DELAYS.length}): ${resumed?.reason ?? "no reason was recorded"}` })
    }
    // A history-blocked coder (its session refuses every further turn) of an idle auto-merge
    // coordinator is never resumed there: the broker continues its work once in a fresh session, and
    // logs it; a try that did not start tells main why (src/team-broker.js recover).
    for (const task of tasks.filter((item) => !winding && historyRecovers(item) && driven(item))) {
      if (automatic.disposed) break
      const key = `history-recovery:${task.id}:${task.revision}`
      if (automatic.routed.has(key)) continue
      automatic.routed.add(key)
      const recovered = await stage(`history recovery of ${task.id}`, () => broker.resume({ sessionID: task.coordinator.sessionID, directory }, task.id, { automatic: true }))
      if (recovered?.started) await notifyExhausted(task.snapshot?.request?.openedBy?.sessionID ?? task.coordinator.sessionID, task.snapshot?.request)
    }
    // A review that ended without a verdict for a reason that is not its candidate's gets a fresh
    // review of the same candidate (src/team-reminders.js startFreshReview); the notices below then
    // find nothing to tell main.
    for (const task of tasks.filter((item) => !winding && item.state === "waiting-review" && !item.reviewID && item.candidate)) {
      if (automatic.disposed) break
      const key = `fresh-review:${task.id}:${task.counters.reviewRounds}`
      if (automatic.routed.has(key)) continue
      automatic.routed.add(key)
      const fresh = await stage(`fresh review of ${task.id}`, () => startFreshReview({ store, reviews, directory, readRegistry: () => loadRegistry(options.registry, options.workspace), chooseReviewer: registry => bestReviewer(registry, task) }, task))
      if (fresh?.waitingForReviewer) automatic.routed.delete(key)
      if (fresh?.approvalID) void reviews.wait(fresh.approvalID).then(() => { if (!automatic.disposed) void quiet().catch(() => undefined) })
    }
    // A review whose NurelCode process ended (a restart or crash: its claim is still active under
    // that process, or it never got one) or that a stop interrupted is brought back for every task,
    // whatever its merge mode and whether or not its main session is open: left alone it reads
    // reviewing indefinitely and holds its coder. The runner resumes the reviewer where its native
    // session can continue, settles a completed approval, and retires an attempt that can no longer
    // start (its round refunded; the pass above starts a fresh review). Main hears of a restart once,
    // and of a review that cannot be brought back.
    for (const task of winding ? [] : tasks) {
      if (automatic.disposed) break
      if (!task.reviewID || !["waiting-review", "reviewing", "approved", "testing"].includes(task.state)) continue
      const key = `verdict-recovery:${task.reviewID}`
      if (automatic.routed.has(key)) continue
      const current = await reviews.execution.inspect(task.reviewID).catch(() => undefined)
      const recovery = reviewRecovery(current, reviews.execution.live)
      if (!recovery) continue
      // A saved refusal suppresses only this exact source. A changed owner or
      // input can be considered again, while mail recovery never re-runs it.
      if (await notifyReviewResumeFailure({ store, execution: reviews.execution }, task, { source: current })
        .then((record) => record && !record.obsolete, () => true)) continue
      // Each new stop of the run (a new claim on it) earns another attempt, so a review or gate
      // stopped by something passing (a git that refused to run, a full disk) runs again instead of
      // waiting for the next restart; past RECOVERY_ATTEMPTS the coordinator hears why.
      const run = `${current?.record?.token}:${current?.record?.claimedAt}`
      const step = recoveryStep(automatic.recoveries, task.reviewID, run, await unreplayableCheck(store, task.reviewID).catch(() => undefined))
      if (step === "done") continue
      if (step !== "attempt") {
        automatic.refusals.set(task.id, { key, source: current, cause: step === "unreplayable" ? `its last merge gate run cannot be replayed: ${task.lastError}`
          : `it stopped ${RECOVERY_ATTEMPTS} times without finishing; last error: ${task.lastError ?? "none recorded"}` })
        await flushRefusal(task).catch(() => undefined)
        continue
      }
      automatic.routed.add(key)
      const resumed = await stage(`review recovery of ${task.id}`, () => reviews.resume({ sessionID: task.coordinator.sessionID, directory }, task.reviewID), (error) => ({ started: false, reason: error.message }))
      // A reviewer still at work is tried again on a later pass. A review that cannot
      // resume would otherwise read reviewing indefinitely: the coordinator is told once.
      // A started one is watched again: if it stops anew, that is a new run.
      if (resumed?.started) {
        automatic.routed.delete(key)
        if (recovery === "orphaned") await noteRestartedReview(store, task, current).catch(() => undefined)
      } else if (["busy", "Native reviewer is still busy"].includes(resumed?.reason)) {
        automatic.routed.delete(key)
        automatic.recoveries.get(task.reviewID).delete(run)
      } else {
        automatic.refusals.set(task.id, { key, source: current, cause: resumed?.reason ?? "no reason was recorded" })
        await flushRefusal(task).catch(() => undefined)
      }
    }
    // A direct merge gate (no reviewer enabled) whose process ended or was interrupted is resumed
    // here, as a review's merge gate is above; parked unconfigured gates wait for readyGates below.
    for (const task of winding ? [] : tasks) {
      if (automatic.disposed) break
      if (task.reviewID || !task.approvalID || !["approved", "testing"].includes(task.state)) continue
      const record = await store.records("approval-carries").read(`${task.approvalID}.json`).catch(() => undefined)
      if (record?.kind !== "direct") continue
      const parked = await store.records("gate-waits").read(`${task.id}.json`).catch(() => undefined)
      if (parked?.status === "waiting" && parked.reviewID === task.approvalID) continue
      const step = recoveryStep(automatic.recoveries, task.approvalID, `${task.revision}:${task.phase}`, await unreplayableCheck(store, task.approvalID).catch(() => undefined))
      if (step !== "attempt") continue
      const resumed = await stage(`direct gate recovery of ${task.id}`, () => reviews.resumeDirect({ sessionID: task.coordinator.sessionID, directory }, task.approvalID), (error) => ({ started: false, reason: error.message }))
      if (resumed?.started) void reviews.wait(task.approvalID).then(() => { if (!automatic.disposed) void quiet().catch(() => undefined) })
      else if (resumed?.reason === "busy") automatic.recoveries.get(task.approvalID)?.delete(`${task.revision}:${task.phase}`)
    }
    // A merge gate that waited for a test command runs again on its same review once the project's test
    // settings changed (src/team-gate-wait.js). Its gate stays until the review started, so a refusal
    // (the earlier review still cleaning up) is tried again on the next pass; a gate parked by another
    // review, or a task gone on, has nothing to run. A task being restarted is the restart's for now.
    for (const released of winding ? [] : await readyGates(store, tasks).catch(() => [])) {
      if (automatic.disposed) break
      if (restarting.has(released.taskID)) continue
      const task = tasks.find((item) => item.id === released.taskID)
      const resumed = task?.state === "testing" && task.reviewID === released.reviewID
        ? await reviews.resume({ sessionID: task.coordinator.sessionID, directory }, task.reviewID).catch((error) => ({ started: false, reason: error.message }))
        : task?.state === "testing" && task.approvalID === released.reviewID
          ? await reviews.resumeDirect({ sessionID: task.coordinator.sessionID, directory }, task.approvalID).catch((error) => ({ started: false, reason: error.message }))
          : undefined
      if (resumed?.started && task?.approvalID === released.reviewID) void reviews.wait(task.approvalID).then(() => { if (!automatic.disposed) void quiet().catch(() => undefined) })
      if (await settleGate(store, released, resumed).catch(() => false)) await logTeam(store.directory, { type: "note", task: released.taskID, from: "root", detail: resumed.started
        ? "A project test setting changed, so the merge gate runs the waiting candidate again" : `A project test setting changed, but the waiting merge gate could not run again yet (${resumed.reason ?? "no reason was recorded"}); the next pass tries again` })
    }
    // The watchdog, which time alone never replaces (a review has no time limit unless the user set
    // one): a review whose reviewer shows no progress for team.reviewStallMinutes (20 by default), its
    // turn neither model output nor tool activity, is shown stuck in the Workflow and Mission views
    // with its reason and what to do, and recovered: a reviewer this process runs has its turn
    // stopped (the attempt is retired as infrastructure and the fresh-review pass above starts another,
    // at most AUTO_FRESH_REVIEWS times, after which main hears what it can do), one whose process ended
    // is resumed above, and one another machine runs is only shown.
    const stallMinutes = await loadRegistry(options.registry, options.workspace).then((registry) => registry.team?.reviewStallMinutes ?? REVIEW_STALL_MINUTES, () => REVIEW_STALL_MINUTES)
    for (const task of tasks.filter((item) => !winding && ["waiting-review", "reviewing"].includes(item.state) && item.reviewID)) {
      if (automatic.disposed) break
      await stage(`review watch of ${task.id}`, () => watchReview(task, stallMinutes * 60000))
    }
    for (const task of tasks) {
      if (automatic.disposed) break
      // A started retry owns its eventual failure notice. The snapshot above
      // can still say interrupted until that broker job advances its phase.
      // A task the team pause stopped or holds has not failed.
      if (resumedCoders.has(task.id) || retrying(task) || paused(task) || historyRecovers(task) || pauses.holds(task.id) || eligible(task) && (await store.task(task.id)).phase !== "interrupted") continue
      // Recovery owns the stopped-task notice; independent test results must still be reported.
      if (!rootRecovers(task)) await notifyTaskFailure(store, task).catch(() => undefined)
      await notifyReviewStartFailure(store, task).catch(() => undefined)
      await notifyRefundedReview(store, task).catch(() => undefined)
      await notifyFlakyTest(store, task).catch(() => undefined)
      await flushRefusal(task).catch(() => undefined)
      if ((await notifyReminderExhausted(store, task).catch(() => [])).some((notice) => notice.id))
        reminderNotices.add(managerOf(task))
    }
    for (const task of tasks) {
      if (automatic.disposed) break
      if (winding || !["ready", "waiting-review", "reviewing", "approved", "testing", "running", "fixing"].includes(task.state) || task.snapshot.team.merge !== "auto" || !status) continue
      // Verdict recovery, reminders, review routing and integration all act for an idle coordinator
      // that handed its work to the team; an unattached one has handed nothing, so its work waits.
      if (!driven(task)) continue
      // Reviews and their merge gates are recovered for every task above, whatever its main session.
      if (["reviewing", "approved", "testing"].includes(task.state)) continue
      // A coder that ended a turn without submitting is asked once per turn, a few times at most.
      if (["running", "fixing"].includes(task.state)) {
        const reminded = automatic.reminded.get(task.id) ?? new Set()
        automatic.reminded.set(task.id, reminded)
        if (!task.candidate)
          await stage(`submission reminder of ${task.id}`, async () => remindUnsubmitted({ store, broker, directory }, task, await loadRegistry(options.registry, options.workspace).then(registry => bestReviewer(registry, task), () => undefined), reminded))
        continue
      }
      if (task.state === "waiting-review") {
        if (!task.reviewID && task.candidate) await stage(`review routing of ${task.id}`, () => routeReview(task))
        continue
      }
      // A queue entry that cannot be read or written stops only this task's merge request, never the pass.
      await stage(`merge request of ${task.id}`, async () => {
        const request = await store.records("integration-queue").read(`${task.id}.json`)
        const retry = request?.candidate?.commit === task.candidate.commit && request.status !== "queued"
        if (retry && (request.status !== "moved" || request.checkedRefresh)) return
        await enqueueIntegration(store, { sessionID: task.coordinator.sessionID, directory }, task.id, { client: input.client, retry: retry ? request : undefined })
      })
    }
    // Under manual merge with no reviewer enabled, a submitted candidate cannot be sent to a
    // reviewer either: run its exact-candidate test gate straight to ready, where manual merge waits.
    if (!winding && status && tasks.some((item) => item.state === "waiting-review" && !item.reviewID && !item.approvalID && item.candidate && item.snapshot.team.merge === "manual" && driven(item))) {
      const noReviewer = await loadRegistry(options.registry, options.workspace)
        .then((registry) => !Object.values(registry.specialists).some((item) => item.enabled && agentRole(item) === "reviewer"), () => false)
      if (noReviewer) for (const task of tasks.filter((item) => item.state === "waiting-review" && !item.reviewID && !item.approvalID && item.candidate && item.snapshot.team.merge === "manual" && driven(item))) {
        if (automatic.disposed) break
        await stage(`direct gate routing of ${task.id}`, () => routeReview(task))
      }
    }
    // A merge whose production decision the user made (or main made while a merge was asked for)
    // goes on the ordinary path, in either merge mode (src/production-merge.js).
    for (const task of tasks.filter((item) => !winding && item.state === "ready")) {
      if (automatic.disposed) break
      if (await approvedMerge(store, task).catch(() => false)) await enqueueIntegration(store, { sessionID: task.coordinator.sessionID, directory }, task.id, { client: input.client }).catch(() => undefined)
    }
    if (automatic.disposed) return []
    const results = winding ? [] : await stage("merge queue", () => integrations.drain(), [])
    // The goal's checks whose files changed (a merge, the user) run again, by NurelCode itself, in the
    // background and one pass at a time (src/goal-recheck.js): a stale criterion takes no task, so its
    // re-check settles it. Main hears what settled, which the next pass wakes it for; a pass that ended
    // with a re-run still due (the machine's slots stayed full) is followed by another: the next tick
    // passes for it (again), whatever else changed.
    if (!winding && !automatic.recheck) {
      automatic.again = false
      const recheck = recheckGoal(store.workspace, { machine, registry: options.registry, signal: statusLifetime.signal })
        .then(async (pass) => {
          if (pass.results.length) await notifyRecheck(store, pass.results)
          return pass.results.length || pass.waiting
        }).catch(() => false)
        .finally(() => { if (automatic.recheck === recheck) automatic.recheck = undefined })
      automatic.recheck = recheck
      void recheck.then((again) => { automatic.again ||= again })
    }
    // Open follow-ups (src/team-submission.js): a merged parent's pending one starts on a free coder,
    // for an attached coordinator, while no pause holds the team; one whose child ended without
    // merging waits for main, its gaps still open. Never a forced cleanup or a busy coder.
    if (!winding && !automatic.disposed && !await readTeamPause(store).catch(() => true)) {
      const registry = await loadRegistry(options.registry, options.workspace).catch(() => undefined)
      for (const record of registry ? await openFollowUps(store).catch(() => []) : []) {
        if (automatic.disposed) break
        if (record.status === "started") {
          const child = await store.task(record.child).catch(() => undefined)
          if (["cancelled", "timed-out", "rejected", "failed"].includes(child?.state)) await broker.settleFollowUp(record, { status: "held",
            note: `its follow-up task ${child.id} ended ${child.state} without merging; main decides with workflow_task_start continue_from: "${record.parent}"` }).catch(() => undefined)
          continue
        }
        if (record.kind !== "merged" || !(record.status === "pending" || record.status === "held" && record.holdReason === "request-cap")) continue
        const parent = await store.task(record.parent).catch(() => undefined)
        if (!parent || !presentForTask(parent)) continue
        // A follow-up is a new task for its parent's criterion, admitted as main's start is, by that
        // criterion's finish level now (src/goal-focus.js).
        const context = await followUpContext(store).catch(() => undefined)
        if (!context || context.refusal(parent)) continue
        // Outside an active owner-set goal, pre-existing legacy parents without a verified request
        // wait for verified scope. Adaptive batches can regain capacity within the same batch.
        const ownerGoal = context.ownerGoal
        if (!ownerGoal && !parent.snapshot.request) {
          if (record.status === "pending") await broker.settleFollowUp(record, { status: "held", holdReason: "unverified-scope",
            note: `waiting for verified human scope before starting follow-up; send your request or start it with workflow_task_start continue_from: "${record.parent}"` }).catch(() => undefined)
          continue
        }
        const inherited = !ownerGoal && parent.snapshot.request ? await resolveParentRequest(store, parent).catch(() => undefined) : undefined
        if (!ownerGoal && record.status === "held") {
          if (!inherited || inherited.requestID !== record.holdRequestID || !inherited.adaptive && inherited.batchID === record.holdBatchID) continue
        }
        if (inherited) {
          const capped = await checkRequestCapacity(store, inherited).then(() => undefined, (error) => error)
          if (capped?.code === "NUREL_REQUEST_CAP") {
            if (record.status === "pending" || record.holdBatchID !== inherited.batchID || inherited.adaptive && record.note !== capped.message) await broker.settleFollowUp(record, { status: "held", holdReason: "request-cap",
              holdRequestID: inherited.requestID, holdBatchID: inherited.batchID,
              note: inherited.adaptive ? capped.message : `${capped.message} Under a later request, start it with workflow_task_start continue_from: "${record.parent}".` }).catch(() => undefined)
            await notifyExhausted(inherited.openedBy?.sessionID ?? parent.coordinator.sessionID, inherited)
            continue
          }
          if (capped) continue
        }
        const prior = parent.snapshot.routing
        const [placement] = await pickCoders(registry, prior?.pinned ?? record.agent, { sessionID: parent.coordinator.sessionID },
          { title: parent.title, continue_from: record.parent, ...prior, specialties: prior?.specialties?.length ? prior.specialties : undefined })
          .catch(async (error) => {
            if (record.note !== error.message) await broker.settleFollowUp(record, { note: error.message }).catch(() => undefined)
            return []
          })
        if (!placement || placement.interrupted) continue
        const start = () => broker.materialise(record.parent, placement)
        const created = await (capped(context.focus, parent.snapshot.goal?.serves) ? withGoalAdmission(store, start) : start()).catch(() => undefined)
        if (created) await notifyExhausted(created.snapshot?.request?.openedBy?.sessionID ?? parent.coordinator.sessionID, created.snapshot?.request)
      }
    }
    if (automatic.disposed) return results
    // While the team pauses or is paused, main is not asked to start a review: the fresh-review pass
    // above starts one itself once the team resumes.
    for (const task of tasks.filter((item) => !winding && item.state === "waiting-review")) {
      if (automatic.disposed) break
      await notifyFailedReview(store, task).catch(() => undefined)
    }
    const integrationNotices = new Set()
    for (const task of tasks.filter((item) => ["ready", "integrating", "fixing"].includes(item.state))) {
      if (automatic.disposed) break
      const request = await stage(`merge notice of ${task.id}`, () => store.records("integration-queue").read(`${task.id}.json`))
      if (request?.flakyNoticePending === true) await flushFlakyTests(store, task, request).catch(() => undefined)
      // Let an attached, idle root try a legacy refresh first. A notice sent
      // while detached could ask main to fix a merge that just recovered.
      const stopped = !winding && driven(task) && request?.status !== "dirty" && integrationHold(task, request)
      if (["blocked", "unknown"].includes(request?.status) || stopped) {
        const sent = await notifyBlockedIntegration(store, request).catch(() => undefined)
        if (sent?.id) integrationNotices.add(managerOf(task))
      }
      // A task held up by uncommitted work on its paths in the main checkout: main hears it once,
      // urgently, with the files and what to do (src/team-checkout.js).
      if (request?.status === "dirty") {
        const sent = await notifyBlockedMerge(store, request).catch(() => undefined)
        if (sent?.id) integrationNotices.add(managerOf(task))
      }
    }
    // A gate test far over its usual time, or tasks queued for the gate too long, is told to main
    // once (src/team-gate-watch.js); an unattached coordinator is told once it, or the session that
    // manages one of its tasks, is attached.
    const gateNotices = await stage("gate watch", () => gateWatch.check({ attached: (sessionID) => attached(sessionID) || tasks.some((task) => task.coordinator.sessionID === sessionID && attached(managerOf(task))) }),
      new Set())
    if (automatic.disposed) return results
    // When the wakes this pass could not deliver are due again (see automatic.due).
    const dues = []
    if (!automatic.disposed) dues.push(await stage("goal keeper", () => goalKeeper.step().then((pass) => pass.due, async (error) => {
      if (automatic.keeperError !== error.message) {
        automatic.keeperError = error.message
        await logTeam(store.directory, { type: "note", from: "root", detail: `The goal keeper could not reconcile: ${String(error.message).slice(0, 300)}. Open main to inspect its goal and continue.` })
      }
      return Date.now() + 10000
    }), () => Date.now() + 10000))
    if (status && !winding) {
      // Only post-cutover delivered notices make terminal owners eligible. An
      // old merged task must not revive an unopened session for historical mail.
      const current = await store.tasks({ readable: true })
      const completed = await Promise.all(current.filter(task => task.state === "merged").map(async task => {
        const notice = await store.records("merge-notices").read(`${task.id}.json`)
        return notice?.messageID && notice.silent !== true ? managerOf(task) : undefined
      }))
      // A task in flight makes its coordinator eligible under either merge mode: a coder blocked
      // under manual merge has nobody else to answer it.
      const owners = new Set([...completed.filter(Boolean), ...current.filter((task) => taskFailure(task) || !ENDED.has(task.state)).map(managerOf)])
      for (const sessionID of new Set([...owners, ...integrationNotices, ...reminderNotices, ...gateNotices, ...damagedNotices])) {
        if (automatic.disposed) break
        // A wake that failed outright (its records unreadable just then) is looked at again a minute later.
        if (idle(sessionID) && attached(sessionID)) dues.push(await stage(`wake of ${sessionID}`, () => wakeCoordinator(sessionID), () => Date.now() + 60000))
      }
    }
    if (automatic.disposed) return []
    const settling = results.filter((result) => result?.status === "queued" && /settle/.test(result.detail ?? ""))
    const pending = await Promise.all(settling.map((result) => store.task(result.taskID)))
    if (!automatic.disposed && !automatic.retry && pending.some((task) => task.state === "ready" && Date.now() < task.deadlineAt)) {
      automatic.retry = setTimeout(() => {
        automatic.retry = undefined
        void quiet().catch(() => undefined)
      }, 3000)
      automatic.retry.unref?.()
    }
    automatic.signature = signature
    automatic.statuses = statusKey(status)
    automatic.due = Math.min(...dues.filter(Number.isFinite))
    return results
  }
  const quiet = (observed) => {
    if (automatic.disposed) return Promise.resolve([])
    if (automatic.operation) return automatic.operation
    const operation = observe(observed).finally(() => { if (automatic.operation === operation) automatic.operation = undefined })
    automatic.operation = operation
    // A trusted host can join this actual pass without blocking SDK event intake.
    input.onReconcile?.(operation)
    return operation
  }
  // Take them over here: the terminal UI hands an earlier main session's tasks to the main session
  // it shows. An interrupted task goes through release, freeing its coder, as new work for it from
  // that session would; any other task stays as it is, and that session manages it as its own (act)
  // once the earlier one is no longer active. What either refuses (an active holder, a turn still
  // running) stays with its holder.
  const takeOver = async () => {
    for (const request of await claimTakeovers(store)) {
      if (automatic.disposed) return
      const outcome = await (async () => {
        const session = await Promise.resolve().then(() => input.client.session.get({ path: { id: request.to }, query: { directory } })).catch(() => undefined)
        if (!session?.data?.id || session.data.parentID || await store.isCouncil(request.to)) return { error: "The session on screen is not a main session" }
        await broker.registerCoordinator({ sessionID: request.to, directory })
        const results = []
        const managerOf = await taskManagers(store)
        for (const task of (await store.tasks({ activeOnly: true })).filter((item) => managerOf(item) === request.from)) {
          const outcome = task.phase === "interrupted"
            ? release({ sessionID: request.to }, task).then((released) => ({ taken: true, ...released.saved ? { saved: released.saved } : {}, ...released.note ? { note: released.note } : {} }))
            : act({ sessionID: request.to }, task.id).then(() => ({ managed: true }))
          results.push(await outcome.then((result) => ({ id: task.id, title: task.title, agent: task.agent, branch: task.branch, state: task.state, ...result }),
            (error) => ({ id: task.id, title: task.title, agent: task.agent, branch: task.branch, state: task.state, taken: false, reason: String(error?.message ?? error).slice(0, 500) })))
        }
        const taken = results.filter((result) => result.taken)
        const managed = results.filter((result) => result.managed)
        if (taken.length) await logTeam(store.directory, { type: "note", from: "root", detail: `Main session ${request.to} took over ${taken.length} interrupted task${taken.length === 1 ? "" : "s"} of main session ${request.from}. ${taken.map((result) => `${result.id}: ${result.note ?? `its work stays on ${result.branch}.`}`).join(" ")}` })
        if (managed.length) await logTeam(store.directory, { type: "note", from: "root", detail: `Main session ${request.to} manages ${managed.length} task${managed.length === 1 ? "" : "s"} of main session ${request.from}, which is no longer active: ${managed.map((result) => `${result.id} (${result.state})`).join(", ")}` })
        return { results }
      })().catch((error) => ({ error: String(error?.message ?? error).slice(0, 500) }))
      await finishTakeover(store, request, outcome)
    }
  }
  // An agent's restart, from the terminal UI: a coder's or reviewer's turn is stopped and started
  // again on its task (src/team-restart.js), for the main session on screen as any of its tools
  // would act: on its own task, or on one it took over from an earlier session that is no longer active.
  const restartTurns = async () => {
    for (const request of await claimRestarts(store)) {
      if (automatic.disposed) return
      await finishRestart(store, request, await act({ sessionID: request.session }, request.taskID, `restart its ${request.kind === "review" ? "review" : "coder"}`)
        .then((identity) => restartTurn({ store, broker, reviews, client: input.client, restarting }, request, identity))
        .catch((error) => ({ started: false, reason: String(error?.message ?? error).slice(0, 500) })))
    }
  }
  // Opening a session, or asking to take an earlier one's tasks over, is acted on at once rather
  // than at the next sweep. Every UI's heartbeat touches the attached folder; only a newly attached
  // session starts a pass, and a second one when it attached during a pass already running. One
  // attached before this root started is the first pass's. Who is attached also changes with no
  // heartbeat at all: a heartbeat after none for as long as an attachment lives (the only UI of a
  // computer that slept) finds each session it shows attached anew, since each had lapsed meanwhile,
  // and what waited for it (an urgent wake) runs now rather than at the next record change. A gap
  // in either direction counts: attachment freshness (src/team-attach.js liveAttachment) reads a
  // record from far enough ahead of the clock as stale too, so a wall clock set back that far lapses
  // every attachment as well, and only the next heartbeat brings each back. watched.at moves on with
  // every event, so one jump starts one pass.
  const watched = { attached: await attachedSessions(store), at: Date.now() }
  const reconcileChangedRecord = (current, previous) => {
    if (!current.mtimeMs && !previous.mtimeMs) return
    void (async () => {
      const running = Boolean(automatic.operation)
      await quiet()
      if (running) await quiet()
    })().catch(() => undefined)
  }
  const watchers = [["attached", () => void attachedSessions(store).then(async (sessions) => {
    const added = Math.abs(Date.now() - watched.at) >= FRESH_MS || [...sessions].some((id) => !watched.attached.has(id))
    Object.assign(watched, { attached: sessions, at: Date.now() })
    if (!added) return
    const running = Boolean(automatic.operation)
    await quiet()
    if (running) await quiet()
  }).catch(() => undefined)], ["takeovers", () => void takeOver().catch(() => undefined)], ["restarts", () => void restartTurns().catch(() => undefined)],
    // A pause or resume from the command line or another process is acted on at once. Node calls a
    // watcher once as it starts when its folder does not exist, with both stats zeroed: no pause
    // folder means no pause, and that call must not start a pass (and SDK status calls) of its own.
    ["pause", reconcileChangedRecord]]
    .map(([folder, listener]) => [path.join(store.directory, folder), listener])
  // CLI goal edits touch no team record. A goal created while an otherwise idle
  // root has no due pass must still start the keeper's quiet timer.
  watchers.push([path.join(store.workspace, ".nurel", "goal.json"), reconcileChangedRecord])
  for (const [folder, listener] of watchers) watchFile(folder, { persistent: false, interval: 500 }, listener)
  const sessionWatcher = watchSessions(input.client, () => selectTeamSessions(store, watched.attached, parentOf), () => {
    // Reconciliation owns its in-flight operation, and disposal joins it. Keep the
    // stream reading so queued idle/status events coalesce with that operation.
    void quiet().catch(() => undefined)
  }, statusLifetime.signal, { kinds: [EVENTS.idle, EVENTS.status] })
  const unsubscribeFailures = broker.onFailure(() => quiet())
  const unsubscribeAdmissions = broker.onAdmitted((task) => task.snapshot?.request
    && notifyExhausted(task.snapshot.request.openedBy?.sessionID ?? task.coordinator.sessionID, task.snapshot.request))
  let headlessCommandPending = Boolean(options.headless && typeof options.headlessCommandDigest === "string" && options.headlessCommandDigest)
  const dispose = async (exiting = false) => {
    if (!exiting) closeExit()
    automatic.disposed = true
    statusLifetime.abort(new DOMException("Task status wait cancelled because the root was disposed", "AbortError"))
    polls.clear()
    unsubscribeFailures()
    unsubscribeAdmissions()
    for (const [folder, listener] of watchers) unwatchFile(folder, listener)
    clearTimeout(automatic.retry)
    clearInterval(automatic.sweep)
    automatic.retry = undefined
    if (pauseControllers.get(store.workspace) === pauses) pauseControllers.delete(store.workspace)
    pauses.stop()
    await sessionWatcher.dispose()
    await disposeTransports()
    await Promise.allSettled([...statusWaits])
    await automatic.outcomes
    // A re-run in flight was stopped with statusLifetime; it records nothing.
    await automatic.recheck
    // Join already-running work; never abort private/main Git halfway through.
    await automatic.operation?.catch(() => undefined)
  }
  const stop = async () => {
    automatic.disposed = true
    unsubscribeFailures()
    // A native cleanup may initialize an Instance late. It inherits the stopped
    // workspace signal, so it cannot dispatch outside the drain's snapshot.
    transport.lifetime.abort(new DOMException("NurelCode is stopping; generation interrupted", "AbortError"))
    const draining = [...transport.groups].flatMap((group) => [...group].map((send) => send.dispose()))
    const stopped = await Promise.all([broker.interrupt(), reviews.interrupt(), ...draining, dispose(true)])
    // Every agent of this process has stopped: its nurel gateway leases go back at once.
    await releaseLeases()
    // Resident `git cat-file` readers end with the team; a later question starts a fresh one.
    closeObjectReaders()
    const failure = stopped.flat().find((result) => result?.status === "rejected")
    if (failure) throw failure.reason
  }
  const closeExit = listenForTeamExit(store.workspace, stop)
  // A task usually becomes ready after the last idle event (broker checks run once the
  // reviewer is done), so the root also looks for mergeable work every few seconds.
  // Events start most passes; this is the fallback. Every tick it looks at the coordinators' session
  // statuses and the team's records (src/team-store.js signature, which a pause or resume changes);
  // with no active task and no pause it passes only once either changed since the last pass, or once
  // a retry the last pass left is due (automatic.due: time passing changes no record), so an idle
  // team costs one status call and one folder listing every ten seconds instead of re-reading every
  // task and its notices. While a pause holds, the passes it runs start no turn, wake or merge.
  automatic.sweep = setInterval(() => void Promise.all([store.signature(), observeStatus()]).then(([signature, status]) => {
    if (automatic.disposed || !automatic.active && !automatic.again && Date.now() < automatic.due && signature === automatic.signature && statusKey(status) === automatic.statuses) return
    void quiet([signature, status]).catch(() => undefined)
    void takeOver().catch(() => undefined)
    void restartTurns().catch(() => undefined)
  }, () => undefined), 10000)
  automatic.sweep.unref?.()
  // Every limit in plain words, so a stop never needs NurelCode's source to understand
  // (src/team-budget.js); a task the team pause holds says so, with what its coder left (src/team-pause.js).
  const integration = async (task) => {
    const budget = await readBudget(store, task).catch(() => undefined)
    // The ceiling its checkpoints hold it to: the team settings as read now, else its confirmed one.
    const read = await readTeamCeiling(() => loadRegistry(options.registry, options.workspace))
    const paused = (await readTeamPause(store))?.tasks[task.id]
    const request = await store.records("integration-queue").read(`${task.id}.json`)
    const hold = integrationHold(task, request)
    const outage = await taskOutage(store, task).catch(() => null)
    return { ...describe(task), ...(outage ? { outage } : {}), budget: effectiveBudget(task, budget),
      limits: taskLimits(task, budget, read.ceiling ?? budget?.ceiling, read.unread, task.execution?.checkpointStop),
      tier: await tierStatus(store, task), integration: request ?? null,
      ...(hold ? { nextAction: hold } : {}),
      // Its commits, newest last: how main follows a coder's progress (src/team-watch.js).
      milestones: await milestoneTimeline(store, task).catch(() => []),
      // What each frozen asset has left of its bounded finds and imports (src/asset-attempts.js).
      ...await assetAttemptsStatus(store, task).catch(() => ({})),
      // Admissions of values that are not real, and filler-looking runs (src/team-fabrication.js).
      ...await fabricationStatus(store, task),
      ...(paused ? { teamPause: pauseLabel(paused) } : {}) }
  }
  // This coordinator's merge requests that wait on uncommitted work in the main checkout.
  const waitingMerges = async (sessionID) => {
    const queue = store.records("integration-queue")
    return (await Promise.all((await queue.list({ namesOnly: true })).map((name) => queue.read(name))))
      .filter((request) => request?.status === "dirty" && request.coordinator === sessionID)
      .sort((a, b) => Number(b.checkout?.kind === "operation") - Number(a.checkout?.kind === "operation"))
  }
  // The last dirty state of the main checkout each main session was told of in a tool result.
  const noted = new Map()
  const leads = [options.coordinator ?? "nurel", ...(options.chatAgents ?? [])]
  // Where the team records cannot be used at all, no worker is admitted anywhere, so the root's
  // requests go on unscheduled rather than fail: the user hears why at once, main with its next message.
  const unscheduled = (error) => {
    if (!unusableStore(error, store.workspace)) return false
    showOutage(input.client, outageOf(store.workspace, error))
    return true
  }
  // workflow_git_init is offered while the project has no commit for a task to branch from (no
  // repository, or one without a first commit): after that it only says so, and its schema would
  // lengthen every request. Decided once per Instance, so a session keeps the same tools.
  const unborn = await runGit(store.workspace, ["rev-parse", "--verify", "--quiet", "HEAD"]).then(() => false, () => true)
  // workflow_reward only while the user rewards something: with rewards off (nurelcode team set --reward
  // none) it refuses every call, and main's prompt names it only while they are on.
  const rewarding = await loadRegistry(options.registry, options.workspace).then((registry) => rewardsGuide(registry) !== undefined, () => true)
  // workflow_task_start's challenge argument, and the tiers section's word on it, only in a project
  // whose testing settings name derivation challenges; decided once per Instance like unborn.
  const challenges = await resolveTesting(store.workspace).then((testing) => testing.challenges !== null, () => true)
  const plugin = hooks({
    directory,
    // Main may change the main checkout, but a task that changes the same files cannot merge while
    // they differ from their commit: the tool call that left them so says so at once, with how to
    // commit them. Integrating 3D work, or recording a visual goal criterion as passing, is a
    // checkpoint where main may hear the review angles with the tool's result (src/review-angles.js).
    afterTool: async (call, output) => {
      if (typeof output?.output !== "string") return
      // A coder's anomaly reaches main with its next tool result (src/team-watch.js); only a
      // coordinator's session has such notes queued.
      const watch = await takeWatchNotes(store, call.sessionID).catch(() => undefined)
      if (watch) output.output = `${output.output}\n\n${watch}`
      if (!mayWriteCheckout(call.tool) && !ANGLE_CHECKPOINTS.has(call.tool)) return
      if ((await store.actor({ sessionID: call.sessionID, directory }).catch(() => undefined))?.role !== "coordinator") return
      if (ANGLE_CHECKPOINTS.has(call.tool)) {
        const note = await toolAngles({ store, client: input.client, directory, registry: options.registry }, call, output).catch(() => undefined)
        if (note) output.output = `${output.output}\n\n${note}`
        return
      }
      const checkout = await checkoutChanges(store.workspace).catch(() => undefined)
      if (!checkout?.files.length || noted.get(call.sessionID) === checkout.fingerprint) return
      noted.set(call.sessionID, checkout.fingerprint)
      output.output = `${output.output}\n\n${uncommittedNote(checkout)}`
    },
    // The runtime's dispose hook (CAPABILITIES.disposeHook, measured on the pinned runtime) runs it,
    // on a root Instance reload too; TUI exit also uses the awaitable bridge.
    onDispose: dispose,
    // A council member's requests wait while the team is paused; main's own turns, which the user
    // starts, never do (src/team-pause.js). A turn a model outage ended waits here for the model,
    // before its lane and its time bounds (src/model-outage.js): Esc stops the wait as it stops any
    // turn, and a draft the user starts in that chat replaces NurelCode's continue (never the user's
    // own message), so their message goes instead and waits the same way.
    configure: async (config) => route(config, nativeRequestEvidence, {}, { unscheduled, hold: async (request) => {
      const sessionID = request.actor.sessionID
      if (await store.isCouncil(sessionID).catch(() => false)) await waitWhilePaused(store, { role: "council" }, request.signal)
      const ended = await waitForModel(sessionID, { signal: request.signal, model: request.modelReference,
        stop: async () => outageWait(sessionID)?.continued === true && (await liveAttachments(store)).some((record) => record.sessionID === sessionID && record.drafting === true) })
      if (ended !== "stopped") return
      handOver(sessionID)
      throw new DOMException("NurelCode stopped waiting for the model: the user is writing to this chat", "AbortError")
    } }),
    headers: identify,
    userMessage: async (hook, output) => {
      // A chat agent talks in the coordinator's session, so a session started with one is the
      // coordinator's too. A council member runs as main's agent but is never a coordinator.
      if (output.message?.role !== "user") return
      const lead = leads.includes(hook.agent)
      const admitted = await (async () => {
        if (await store.isCouncil(hook.sessionID)) {
          const actor = await store.actor({ sessionID: hook.sessionID, directory })
          await recover({ ...hook, messageID: output.message.id }, actor.snapshot.model.reference)
          return "council"
        }
        if (lead) await broker.registerCoordinator({ sessionID: hook.sessionID, directory })
        return "coordinator"
      })().catch((error) => {
        // Team records that cannot be used refuse no turn: main goes on alone and hears why once.
        if (!unusableStore(error, store.workspace)) throw error
        if (lead) tellOutage(input.client, outageOf(store.workspace, error), hook, output)
        return false
      })
      // The turn runs on a lane that admits it, main's when the one it asks for does not now (a
      // retained task holds it, or a worker uses it): a turn is never refused for its model.
      const asked = output.message.model && `${output.message.model.providerID}/${output.message.model.modelID}`
      const lane = admitted === "coordinator" && lead && asked ? await scheduler.coordinatorModel(asked).catch(() => asked) : asked
      if (lane !== asked) output.message.model = { providerID: lane.slice(0, lane.indexOf("/")), modelID: lane.slice(lane.indexOf("/") + 1) }
      if (admitted && lead) restoreOutage(input.client, store.workspace, hook, output)
      if (admitted === "coordinator" && lead) await goalKeeper.user(hook, output).catch((error) => {
        transcript.addNote(hook, output, `The goal keeper could not record this message (${String(error.message).slice(0, 200)}). Inspect workflow_goal_status before starting more work.`)
      })
      // Literal /team commands (pause, resume, build, more) carry authority only on verified
      // owner-typed text: never synthetic parts, automatic notices, or Bridge peer messages.
      const human = admitted === "coordinator" && lead && userMessage({ info: output.message, parts: output.parts })
      const ownerText = human
        ? output.parts.find((part) => part.type === "text" && !part.synthetic && !part.ignored && !transcript.isPeerPart(part))?.text : undefined
      // One-use provenance check: undo the runtime's headless quoting ONLY when the first genuine
      // owner message matches the launcher's one-way digest of a positional build or `/team` command.
      const commandText = ownerText && headlessCommandPending
        ? (headlessCommandPending = false, unwrapHeadlessCommand(ownerText, options.headlessCommandDigest))
        : ownerText
      const command = commandText ? parseTeamCommand(commandText) : undefined
      const recorded = admitted === "coordinator" && lead ? await (async () => {
        const registry = await loadRegistry(options.registry, options.workspace).catch(() => undefined)
        const settings = requestCapSettings(registry)
        // An unreadable registry cannot establish that the owner left both limits at their defaults.
        if (!registry) delete settings.adaptiveGoal
        const checkedOwnerMessageID = human && !command ? await lastOwnerMessage(store, hook.sessionID) : undefined
        const turnSettled = checkedOwnerMessageID
          ? await ownerTurnSettled({ client: input.client, directory, sessionID: hook.sessionID, messageID: checkedOwnerMessageID })
          : false
        return recordCoordinatorMessage(store, { sessionID: hook.sessionID, message: output.message, parts: output.parts, settings, command, verifiedPrompt: commandText !== ownerText ? commandText : undefined, turnSettled, checkedOwnerMessageID }).catch((error) => {
          transcript.addNote(hook, output, `NurelCode could not record this request (${String(error.message).slice(0, 200)}).`)
        })
      })() : undefined
      // /team pause [reason] and /team resume in main's chat (src/team-pause.js): main hears what
      // happened with the user's message and answers it.
      if (command && ["pause", "resume"].includes(command.action))
        output.parts.push(note(hook, output, await teamCommand(command, hook.sessionID).catch((error) => `[The user's /team ${command.action} could not be carried out: ${error.message}]`)))
      // A team wake (merged work) may carry main's due review angles (src/review-angles.js). Never
      // holds the wake back: a note not ready within a few seconds is left out.
      const angles = admitted && lead ? await Promise.race([wakeAngles({ store, client: input.client, directory, registry: options.registry }, hook, output).catch(() => undefined),
        timers.setTimeout(3000, undefined, { ref: false })]) : undefined
      // A coder's anomaly reaches main with its next team wake too (src/team-watch.js).
      const watch = admitted && lead && teamWake(output) ? await takeWatchNotes(store, hook.sessionID).catch(() => undefined) : undefined
      // A damaged standing ledger set aside since is told once: to main with this message, and to the
      // user by a toast (src/team-standing.js).
      const ledger = admitted && lead ? await takeStandingNotice(store).catch(() => undefined) : undefined
      if (ledger) void toast(input.client, ledger.user, "warning")
      const notes = [recorded?.note && note(hook, output, recorded.note), angles, watch && note(hook, output, watch), ledger && note(hook, output, ledger.main)].filter(Boolean)
      // A headless run cannot show the testing prompt. Warn before Main spends a turn
      // drafting a task, without putting untrusted command text in the conversation.
      if (options.headless && human && !["pause", "resume"].includes(command?.action) && !(await testingTrust(directory)).trusted)
        notes.push(note(hook, output, HEADLESS_TESTING_NOTICE))
      if (notes.length) output.parts.push(...notes)
    },
    onEvent: async (raw) => {
      // Errors are kept on the request and task; an event hook has nobody to report to.
      await sessionWatcher.event(raw)
    },
    tools: refusingOff(store.workspace, {
      workflow_task_start: tool({ description: "Start a coder in its own worktree. Returns immediately without merging. Check workflow_task_status. Use agent \"auto\" for specialty routing or name a preferred coder. Optional tier T0 docs/config, T1 small fix, T2 feature, T3 risky. Prompt headings on separate lines: Goal, Context and files, Constraints, Acceptance, Verify command, Out of scope. Only Acceptance bullets are reviewed, one checkable outcome each. Omit commit instructions.",
        args: { agent: tool.schema.string(), title: tool.schema.string().min(1).max(1000), prompt: tool.schema.string().min(1).max(100000), paths: tool.schema.array(tool.schema.string()).optional(),
          specialties: tool.schema.array(tool.schema.string()).describe("1\u20138 lowercase tags like ui, graphics. Default from title and paths.").optional(),
          assignment: tool.schema.enum(ASSIGNMENTS).describe("Prefer allows fallback. Require enforces all tags and any named coder.").optional(),
          needs_vision: tool.schema.boolean().describe("Require image input for direct visual checks.").optional(),
          minimum_context: tool.schema.number().describe("Required window in tokens.").optional(),
          tier: tool.schema.enum(TIERS).optional(),
          serves: tool.schema.string().describe("Active goal requires an unmet criterion ID or \"side\" with side_reason. Main criteria first. At most one side or secondary task while main criteria remain, none after.").optional(),
          side_reason: tool.schema.string().describe("Why side work is needed now (serves \"side\")").optional(),
          profile: tool.schema.enum(PROFILES).describe("Omit for automatic. Focused reduces effort and budget for small fixes. Deep uses adaptive effort and full output room for design, hard bugs or complex assets.").optional(),
          effort: tool.schema.string().describe("Override profile effort, e.g. low, high, max or default.").optional(),
          kind: tool.schema.enum(TASK_KINDS).describe("implement by default. A read-only plan passes its final reply to tasks using continue_from.").optional(),
          continue_from: tool.schema.string().describe("Your failed, cancelled or timed out task brings its commits in as uncommitted work. For a merged task, continue its declared gaps.").optional(),
          ...assets ? { assets: tool.schema.array(tool.schema.string()).describe("Ids of planned 3D assets whose targets this task freezes").optional() } : {},
          ...challenges ? { challenge: tool.schema.object({
            subjects: tool.schema.array(tool.schema.string()).describe("path#export, e.g. src/count.js#count; [] turns the project default off"),
            require: tool.schema.array(tool.schema.enum(["small", "boundary"])).describe("small: every small input; boundary: thresholds, maxima, requested input"),
            anchors: tool.schema.array(tool.schema.object({ input: tool.schema.string(), output: tool.schema.string(), quote: tool.schema.string() })).describe("Spec examples: input and output as JSON, quote verbatim from the brief"),
            boundaries: tool.schema.array(tool.schema.string()).optional(),
            fixed: tool.schema.boolean().describe("Reference unchanged from the base").optional(),
            reason: tool.schema.string(),
          }).describe("Computed answers (counts, DP, algorithms): NurelCode compares the delivered function with the coder's independent reference").optional() } : {} },
        async execute(args, context) {
          // Placement may release interrupted work: a paused team refuses before it (src/team-pause.js).
          await refuseWhilePaused(store, "no new task starts")
          const ticket = context[probe]
          if (ticket) statusLifetime.signal.throwIfAborted()
          const ownerGoalBefore = await hasActiveOwnerGoal(store.workspace)
          if (ticket && !ownerGoalBefore) throw new Error("Swarm needs a confirmed goal.")
          // Outside an active owner-set goal (whether or not criteria have been added yet), bind
          // starts to a verified human request and check capacity before testing prompts, placement,
          // or releasing an interrupted coder. A harness-verified recovery with unchanged scope
          // reuses its parent's original batch and charge identity without spending a new slot.
          const verifiedRecovery = ownerGoalBefore ? undefined : await resolveVerifiedRecovery(store, args)
          const initialRequest = ownerGoalBefore ? undefined : verifiedRecovery?.request ?? await resolveTurnRequest({ store, client: input.client, directory, context })
          if (!ownerGoalBefore && !initialRequest) throw new Error(MISSING_REQUEST_REFUSAL)
          if (initialRequest && !verifiedRecovery) await checkRequestCapacity(store, initialRequest, args).catch(async (error) => {
            if (error.code === "NUREL_REQUEST_CAP") {
              await notifyExhausted(context.sessionID)
              throw await explainCapRefusal(store, args, error)
            }
            throw error
          })
          // A project's .nurel/testing.json runs its commands in each task checkout; a cloned
          // repository's would run unseen. The user sees them once per content of the file
          // (permission testing_commands, never remembered by the runtime): a refusal starts nothing.
          const trust = await testingTrust(directory)
          // Only skip the permission for a research ticket that cannot run
          // setup or commands. Bind it before placement and check it again.
          const directed = !trust.trusted && !ticket && args.kind === "plan" && ownerGoalBefore
            ? directedQuestion(await goalFocus(store), context.sessionID, args.serves) : undefined
          if (!trust.trusted && !ticket?.question && !directed) {
            if (options.headless) throw new Error(HEADLESS_TESTING_NOTICE)
            await context.ask({ permission: "testing_commands", patterns: trust.commands, always: [], metadata: { file: path.join(directory, SETTINGS_FILE), commands: trust.commands } })
            await trustTesting(directory, trust.hash)
          }
          // Re-check owner-goal authority after any permission prompt: if the owner cleared the
          // goal while the prompt was open, require and check the request cap before placement.
          const ownerGoal = await hasActiveOwnerGoal(store.workspace)
          const recovery = ownerGoal ? undefined : verifiedRecovery ?? await resolveVerifiedRecovery(store, args)
          const request = ownerGoal ? undefined : recovery?.request ?? initialRequest ?? await resolveTurnRequest({ store, client: input.client, directory, context })
          if (!ownerGoal && !request) throw new Error(MISSING_REQUEST_REFUSAL)
          if (!ownerGoal && !initialRequest && !recovery) await checkRequestCapacity(store, request, args).catch(async (error) => {
            if (error.code === "NUREL_REQUEST_CAP") {
              await notifyExhausted(context.sessionID)
              throw await explainCapRefusal(store, args, error)
            }
            throw error
          })
          // Placement may release interrupted work. Reject broken policy before
          // that happens; the broker re-reads it when freezing the new task.
          await readBridge(directory)
          const continued = args.continue_from ? await store.task(args.continue_from).catch(() => undefined) : undefined
          const carriedAssets = args.kind !== "plan" && continued?.snapshot?.assets?.targets ? Object.keys(continued.snapshot.assets.targets) : []
          const effectiveAssets = args.assets !== undefined ? args.assets : recovery?.assets ?? (carriedAssets.length ? carriedAssets : undefined)
          if (assets && args.kind !== "plan" && !effectiveAssets?.length) {
            const { checkTaskStartAssetGate } = await import("./asset-find-gate.js")
            checkTaskStartAssetGate({ title: args.title, prompt: args.prompt, paths: args.paths, assets: args.assets, kind: args.kind, blenderEnabled: assets })
          }
          if (effectiveAssets?.length && args.kind !== "plan") {
            const head = await runGit(directory, ["rev-parse", "HEAD"]).then((bytes) => bytes.toString("utf8").trim(), () => undefined)
            const preview = head ? await import("./asset-admission.js").then(({ taskAssets }) => taskAssets(directory, effectiveAssets, head)).catch(() => undefined) : undefined
            if (preview?.assets) {
              const { checkFrozenAssetScope } = await import("./asset-find-gate.js")
              checkFrozenAssetScope({ paths: args.paths, assets: preview.assets })
            }
          }
          const ahead = await goalFocus(store)
          if (ahead?.swarm?.research && args.kind !== "plan") throw new Error("Research assigns read-only investigations. Use kind plan or finish Research in /relentless before implementation.")
          const offGoal = taskGoalRefusal(ahead, { serves: args.serves, sideReason: args.side_reason })
          if (offGoal) throw new Error(offGoal)
          const limited = Boolean(ticket || directed || ahead?.swarm?.research) || capped(ahead, args.serves)
          return limited ? withGoalAdmission(store, async () => admit(await goalFocus(store))) : admit(ahead)
        async function admit(focus) {
          if (limited) {
            const again = taskGoalRefusal(focus, { serves: args.serves, sideReason: args.side_reason })
            if (again) throw new Error(again)
          }
          const option = ticket && swarmWork(focus, context.sessionID).find((entry) => sameProbe(ticket, entry.ticket))
          if (ticket && !option) throw new Error("Swarm work changed or another coordinator already assigned this approach.")
          const investigation = ticket ?? directedQuestion(focus, context.sessionID, args.serves)
          if (directed && (!investigation || !sameProbe(directed, investigation))) throw new Error("Research changed before the follow-up could start.")
          if (!investigation && focus?.swarm?.research) throw new Error("Research starts investigations automatically. After reports arrive, Main can direct one kind plan follow-up per open main question. Check workflow_goal_status and workflow_inbox.")
          const prior = (recovery?.parent ?? continued)?.snapshot?.routing
          if (prior?.pinned && args.agent !== "auto" && args.agent !== prior.pinned)
            throw new Error(`This continuation requires ${prior.pinned}. Keep that coder or start independent work.`)
          const named = prior?.pinned ?? (recovery ? recovery.parent.agent : args.agent === "auto" ? undefined : args.agent)
          const routing = { ...args, assets: effectiveAssets,
            specialties: prior?.assignment === "require" && prior.specialties.length
              ? [...new Set([...prior.specialties, ...(args.specialties ?? [])])]
              : args.specialties ?? (prior?.specialties?.length ? prior.specialties : undefined),
            assignment: prior?.assignment ?? args.assignment, needs_vision: prior?.needs_vision ?? args.needs_vision,
            minimum_context: prior?.minimum_context ? Math.max(prior.minimum_context, args.minimum_context ?? 0) : args.minimum_context }
          const registry = await loadRegistry(options.registry, options.workspace)
          // One placement at a time in this process, each holding its lane until its start settles
          // (the task is in the records by then), so starts made in one turn see each other.
          const hold = (placement) => placement?.reference ? holdLane(store, registry, placement.reference) : () => {}
          const decided = await placeInTurn(store, async () => {
            const placed = await pickCoders(registry, named, context, routing)
            if (option && new Set(placed.map((item) => item.agent)).size <= option.reserve) throw new Error("Waiting for spare coders after independent implementation work.")
            return { placed, release: hold(placed[0]) }
          })
          // With no free coder a named one is started anyway, so its refusal says what holds it.
          const candidates = decided.placed.length ? decided.placed : named ? [{ agent: named }] : []
          if (!candidates.length) throw new Error("No coder is free: every enabled coder has an active task. Wait for one to finish, or cancel one that should not continue")
          // Starting work for a coder an earlier main session left interrupted releases that task; one
          // it cannot release leaves the next candidate to take the work. Claim a request-cap slot
          // before that side effect so another start cannot take the final slot mid-release.
          const start = async (placement) => {
            const claim = !ownerGoal && request && !recovery && placement.interrupted ? await store.claimRequestSlot(request, args).catch(async (error) => {
              if (error.code === "NUREL_REQUEST_CAP") {
                await notifyExhausted(context.sessionID)
                throw await explainCapRefusal(store, args, error)
              }
              throw error
            }) : undefined
            const releaseClaim = () => claim ? store.releaseRequestSlot(request.batchID, claim).catch(() => undefined) : Promise.resolve()
            const released = placement.interrupted ? await releaseInterrupted(context, placement.agent).catch((error) => ({ error })) : undefined
            if (released?.error) { await releaseClaim(); return { refusal: released.error } }
            // Placement read a free snapshot; a concurrent holder goes through
            // the atomic busy check rather than another session's handover. The goal link is frozen
            // with the task, so nothing can launch its coder without it (src/goal-focus.js).
            const started = await broker.start(identity(context), { ...args, continueFrom: args.continue_from,
              ...(recovery && args.paths === undefined && recovery.paths ? { paths: recovery.paths } : {}),
              agent: placement.agent, routing: placement.routing, model: placement.reference,
              ...(focus ? { goal: { ...goalLink(focus, { serves: args.serves, sideReason: args.side_reason }), ...investigation ? { swarm: investigation } : {} } } : {}),
              ...(ownerGoal ? { request: undefined, requestClaim: undefined } : { request, requestClaim: claim }) }, recovery?.bound).catch(async (error) => {
              await releaseClaim()
              if (error.code === "NUREL_REQUEST_CAP") {
                await notifyExhausted(context.sessionID)
                throw await explainCapRefusal(store, args, error)
              }
              // This refusal is under the admission lock, before any task is
              // created. Never retry an unknown/provider or execution failure.
              if (!decided.placed.length || error.code !== "NUREL_CODER_BUSY" || error.agent !== placement.agent) throw error
            })
            if (!started) await releaseClaim()
            if (started && recovery) await broker.linkRecovery(recovery.parent.id, started.id)
            return { started, released }
          }
          const refusals = []
          for (const [index, placement] of candidates.entries()) {
            const release = index ? hold(placement) : decided.release
            const outcome = await start(placement).finally(release)
            if (outcome.refusal) refusals.push(outcome.refusal)
            const started = outcome.started
            if (!started) continue
            const status = !ownerGoal && request ? await notifyExhausted(context.sessionID) : undefined
            const investigations = !ticket && focus?.swarm && args.kind !== "plan" && !limited && !recovery
              ? await goalFocus(store).then((current) => swarm(current, context.sessionID)).catch((error) => ({ waiting: error.message.slice(0, 240) })) : undefined
            // Tasks that may edit the same files merge with conflicts or force rebases; main hears of it at once.
            const open = await store.tasks({ activeOnly: true })
            const overlap = pathOverlaps(args.paths, open.filter((task) => task.id !== started.id))
            const tier = await tierStatus(store, started)
            const withStops = await Promise.all(open.map(async (item) => ({ ...item, checkpointStop: await activeCheckpointStop(store, item).catch(() => null) })))
            const room = teamCapacity(registry, withStops, await load(registry), await standing(registry))
            const current = await goalFocus(store)
            const goal = focusLine(current)
            const capacity = [room, goal].filter(Boolean).join(" ")
            const waiting = await waitingMerges(context.sessionID).catch(() => [])
            // A free agent alone is never a reason to start work. Reuse the current
            // request's allowance and the same lane snapshot that Main sees.
            const build = status?.mode === "build" && status.batchID === request?.batchID && status.remaining > 0
            const parallel = room && build && !waiting.length && !overlap.length && !ticket && args.kind !== "plan"
            // Goal focus already accounts for stale checks, uncovered criteria and pauses.
            const checks = options.headless && parallel && status.used === 1 && open.length === 1 && open[0].id === started.id
              && current && !limited && !recovery && !current.swarm
              && await testPreparation(store, context.sessionID, current, open).catch(() => undefined)
            const next = checks || (goal ? "Follow goal focus before waiting. " : parallel ? "Start only planned, independent work on separate paths if still needed. " : "")
            const finish = options.headless ? "Call workflow_team_wait." : "End your turn; you will be woken when a task needs you."
            const work = started.snapshot?.work
            // Advisory only: a brief with many items is worth splitting (src/team-submission.js).
            const size = oversizeNudge({ prompt: args.prompt, paths: args.paths, tier: tier?.tier ?? args.tier })
            const frozenAssets = started.snapshot?.assets?.files
              ? (() => {
                const frozen = Object.fromEntries(Object.keys(started.snapshot.assets.files).map((id) => [id, frozenAssetFiles(started.snapshot.assets, id)]))
                const notFrozen = Object.keys(started.snapshot.assets.scene?.others ?? {})
                const carriedFrom = started.snapshot.assets.carriedFrom
                const notes = [
                  carriedFrom ? `Carried from continued task ${carriedFrom} (frozen again from the manifest at this task's base).` : "",
                  notFrozen.length ? `Not frozen for this task: ${notFrozen.join(", ")} (unavailable to this task's catalogue tools and outside its frozen scope). If this task's work needs them, cancel it now and start it again with every id listed.` : "",
                ].filter(Boolean)
                return {
                  frozen,
                  ...(carriedFrom ? { carriedFrom } : {}),
                  ...(notFrozen.length ? { notFrozen } : {}),
                  ...(notes.length ? { note: notes.join(" ") } : {}),
                }
              })()
              : undefined
            // Main holds the title and brief in its own call, and a new task's counters, budgets and
            // candidate say nothing yet (workflow_task_status shows them): only what was decided comes back.
            return JSON.stringify({ id: started.id, agent: started.agent, ...investigations ? { swarm: investigations } : {}, state: started.state, phase: started.phase, branch: started.branch, model: started.snapshot.model.reference,
              ...(placement.note ? { placed: placement.note } : {}), ...(outcome.released ? { released: outcome.released } : {}), ...(tier ? { tier: tier.tier } : {}),
              ...(frozenAssets ? { assets: frozenAssets } : {}),
              ...(work ? { work: { kind: work.kind, profile: work.profile, ...(work.adaptive ? { adaptive: true } : {}), effort: work.effort.level ?? "default", ...(args.effort && work.effort.note ? { effortNote: work.effort.note } : {}),
                ...(work.by === "nurelcode" ? { note: `NurelCode chose ${work.profile} (${work.reason}). If that is wrong, cancel and start it again with profile.` } : {}) } } : {}),
              ...(tier?.by === "suggested" ? { tierNote: `NurelCode suggested ${tier.tier} (${tier.reason}). Change it with workflow_task_tier if that is wrong.` } : {}),
              ...(overlap.length ? { overlap, note: "These active tasks may edit the same files: expect merge conflicts or rebases. Combine the work, let one task own the shared file, or start this after they merge." } : {}),
              ...(capacity ? { capacity } : {}), ...(size ? { size } : {}),
              // Its merge gate needs a test command; set now, the task's gate takes it up (src/team-test-tiers.js effectiveTesting).
              ...(started.snapshot.team.testing && !started.snapshot.team.testing.full ? { testing: "This project has no test command yet (.nurel/testing.json). Set testing.full now, or the merge gate will wait for one." } : {}),
              ...(waiting.length ? { mergesWaiting: `${waiting.length} ready task${waiting.length === 1 ? " waits" : "s wait"} on the main checkout: ${waiting[0].detail}${waiting[0].checkout?.kind === "operation" ? " Leave the operation to the user." : ". Resolve this before starting more work."}` } : {}),
              next: next + finish })
          }
          throw refusals[0] ?? new Error("Every selected coder was taken by another start; check task status and try again")
        }
        } }),
      workflow_task_status: tool({ description: "Your coding tasks: state, exact candidate, budgets used, milestones (each commit and its message) and errors. task_id gives one task; left out, every active task, including any an earlier main session still holds (heldBy). Asked again within seconds while nothing changes, it waits up to 30 s for a change or a user message.",
        args: { task_id: tool.schema.string().optional() },
        async execute(args, context) {
          const signal = AbortSignal.any([statusLifetime.signal, context.abort].filter(Boolean))
          const operation = (async () => {
            // A task an earlier main session holds reads from here once that session is no longer active.
            const acting = args.task_id ? await act(context, args.task_id) : identity(context)
            const read = async () => {
              signal.throwIfAborted()
              const result = await broker.status(acting, args.task_id, { signal })
              signal.throwIfAborted()
              const sessionCap = await readRequestCapStatus(store, context.sessionID, { readable: true }).catch(() => null)
              const turnBatch = sessionCap && context.messageID ? await resolveTurnRequest({ store, client: input.client, directory, context }).catch(() => undefined) : undefined
              const turnCap = turnBatch && turnBatch.batchID !== sessionCap.batchID
                ? await readRequestCapStatus(store, context.sessionID, { readable: true, batch: turnBatch }).catch(() => null) : null
              const requestCap = sessionCap && turnCap
                ? { ...sessionCap, scope: "session-current",
                  turnBatch: { requestID: turnCap.requestID, batchID: turnCap.batchID, used: turnCap.used, limit: turnCap.limit, remaining: turnCap.remaining, exhausted: turnCap.exhausted },
                  note: "A newer owner batch is open for this session; this turn stays bound to its own batch (turnBatch). End your turn to use the new batch." }
                : sessionCap
              // One task also shows its asset's history when it is 3D work (src/asset-history.js).
              return Array.isArray(result) ? [...await Promise.all(result.map(integration)), ...await held(context), ...await openGaps(acting), ...(requestCap ? [{ requestCap }] : [])]
                : { ...await integration(result), ...await assetStatus(store, result).catch(() => ({})), ...(requestCap ? { requestCap } : {}) }
            }
            const key = `${context.sessionID}\u0000${args.task_id ?? ""}`
            const prior = polls.get(key)
            const first = await read()
            signal.throwIfAborted()
            const waited = prior && (!Array.isArray(first) || first.some((item) => item.id)) && stateOf(first) === prior.state && Date.now() - prior.at < 15000
              ? await changed(read, first, prior.state, signal, userWaiting(context.sessionID)) : undefined
            signal.throwIfAborted()
            const result = waited?.result ?? first
            polls.set(key, { state: stateOf(result), at: Date.now() })
            return JSON.stringify(waited ? Array.isArray(result) ? result.map((item) => item.id ? { ...item, note: waited.note } : item) : { ...result, note: waited.note } : result)
          })()
          statusWaits.add(operation)
          return operation.finally(() => statusWaits.delete(operation))
        } }),
      workflow_task_review: tool({ description: "Review a submitted task (reuses a matching one; returns at once). Omit reviewer to auto-pick or use the direct gate. refresh_environment re-runs the gate after setup/artifact fixes.",
        args: { task_id: tool.schema.string(), reviewer: tool.schema.string().optional(), refresh_environment: tool.schema.boolean().optional() },
        async execute(args, context) {
          const acting = await act(context, args.task_id, "workflow_task_review")
          if (args.refresh_environment === true) {
            const refreshed = await reviews.refreshEnvironment(acting, { taskID: args.task_id })
            if (refreshed.subjectID) void reviews.wait(refreshed.subjectID).then(() => { if (!automatic.disposed) void quiet().catch(() => undefined) })
            return JSON.stringify(refreshed)
          }
          const requested = typeof args.reviewer === "string" ? args.reviewer.trim() || undefined : undefined
          if (requested) return JSON.stringify(await reviews.request(acting, { taskID: args.task_id, reviewer: requested, place: true }))
          const task = await store.task(args.task_id)
          if (task.reviewID) return JSON.stringify(await reviews.request(acting, { taskID: args.task_id, place: true, adoptAny: true }))
          const registry = await loadRegistry(options.registry, options.workspace)
          const enabled = Object.entries(registry.specialists ?? {}).filter(([, specialist]) => specialist.enabled && agentRole(specialist) === "reviewer").map(([id]) => id)
          if (!enabled.length) {
            const direct = await reviews.direct(acting, { taskID: args.task_id })
            if (direct.approvalID) void reviews.wait(direct.approvalID).then(() => { if (!automatic.disposed) void quiet().catch(() => undefined) })
            return JSON.stringify(direct)
          }
          const prior = await priorReviewer(store, task.id)
          const reviewer = prior && enabled.includes(prior) ? prior : await bestReviewer(registry, task)
          return JSON.stringify(await reviews.request(acting, { taskID: args.task_id, reviewer, place: true, adoptAny: true }))
        } }),
      workflow_task_preview: tool({ description: "Preview task commits in order. draft plays static journeys before review. Ready only: combine, test, play. Never merges or approves.",
        args: { tasks: tool.schema.array(tool.schema.string()).min(1).max(8), check: tool.schema.enum(["combine", "test", "play", "draft"]) },
        async execute(args, context) {
          await refuseWhilePaused(store, "no integration preview starts")
          const { previewTasks } = await import("./team-preview.js")
          const signal = AbortSignal.any([statusLifetime.signal, context.abort].filter(Boolean))
          const deadline = options.runWindow && await import("./run-window.js").then((module) => module.reportAt(options.runWindow))
          return JSON.stringify(await previewTasks(store, identity(context), args, { machine, signal, deadline }))
        } }),
      workflow_task_integrate: tool({ description: "Merge a ready (reviewed and tested) task into its target branch in the main checkout. Returns at once; the merge runs when the checkout is clean and the branch has not moved, and workflow_task_status shows the outcome.",
        args: { task_id: tool.schema.string() },
        async execute(args, context) {
          const request = await enqueueIntegration(store, await act(context, args.task_id, "workflow_task_integrate"), args.task_id, { client: input.client })
          // A paused team merges nothing; the queued merge runs once it resumes.
          const pause = await readTeamPause(store)
          if (!pause) void integrations.drain().catch(() => undefined)
          // A candidate that changes production files waits for its production decision first (src/production-merge.js).
          return JSON.stringify({ taskID: request.taskID, queued: request.status === "queued", state: request.status, target: request.target,
            ...(request.review ? { review: request.review, note: request.detail } : pause ? { note: pausedRefusal(pause, "the merge waits in the queue") } : {}) })
        } }),
      // A production step a coder or a merge waits on (src/production-guard.js). Independent of the
      // coder it releases: no claim, lock or merge is waited for here.
      workflow_production_review: tool({ description: "Decide a step from [Production review] mail: approve runs that exact step once; deny refuses it for good (the coder reads the reason); ask-reviewer gets an advisory verdict first.",
        args: { id: tool.schema.string(), decision: tool.schema.enum(["approve", "deny", "ask-reviewer"]), reason: tool.schema.string().min(1).max(1000) },
        async execute(args, context) {
          if ((await store.actor(identity(context)).catch(() => undefined))?.role !== "coordinator") throw new Error("Only main decides production steps")
          if (args.decision === "ask-reviewer") {
            const asked = await readAction(store.workspace, args.id)
            if (asked?.state !== "pending") throw new Error(`${args.id} is ${asked?.state ?? "not a production step"}; a reviewer is asked about a step still waiting`)
            await annotateAction(store.workspace, args.id, { review: { state: "requested", by: "main", at: Date.now() }, by: "main", text: args.reason })
            return JSON.stringify({ id: args.id, review: "requested", note: "A reviewer reads it now; its advisory verdict reaches you by team mail. Decide it then." })
          }
          const record = await decideStep({ store, client: input.client }, { id: args.id, by: "main", who: context.sessionID, approve: args.decision === "approve", reason: args.reason })
          // An approved merge goes on the ordinary merge path at once.
          const merge = record.kind === "merge" && record.state === "approved"
            ? await enqueueIntegration(store, identity(context), record.requester.taskID, { client: input.client }).then((request) => request.status, (error) => `not queued: ${error.message}`) : undefined
          if (merge === "queued" && !await readTeamPause(store)) void integrations.drain().catch(() => undefined)
          return JSON.stringify({ id: record.id, state: record.state, step: actionLine(record), ...merge ? { merge } : {} })
        } }),
      workflow_commit_main: tool({ description: "Commit a change you made in the main checkout, so a ready task that changes the same files can merge. Commits only the named tracked files that differ from HEAD, as they are now, on the branch tasks merge into; nothing else is touched. Refuses new files, runtime state, dependency folders, likely credentials, a merge or rebase in progress and another branch. preview: true returns the diff without committing. Never commit a change the user made without asking them.",
        args: { files: tool.schema.array(tool.schema.string()).min(1).max(100), message: tool.schema.string().min(1).max(5000), preview: tool.schema.boolean().optional() },
        async execute(args, context) {
          if ((await store.actor(identity(context))).role !== "coordinator") throw new Error("Only main commits in the main checkout")
          const waiting = await waitingMerges(context.sessionID)
          const target = (await loadRegistry(options.registry, options.workspace)).team?.target ?? waiting[0]?.target
          const result = await commitMain(store.workspace, { files: args.files, message: args.message, target, preview: args.preview === true })
          if (result.preview) return JSON.stringify(result)
          await logTeam(store.directory, { type: "note", from: "coordinator", detail: `Main committed ${result.files.join(", ")} on ${result.branch} (${result.committed.slice(0, 12)}): ${args.message.trim().split("\n")[0].slice(0, 200)}` }).catch(() => undefined)
          // The waiting merges run now rather than at the next sweep, unless the team is paused.
          if (!await readTeamPause(store)) void integrations.drain().catch(() => undefined)
          return JSON.stringify({ ...result, note: result.remaining.length
            ? `Still uncommitted: ${result.remaining.join(", ")}. A task that changes them waits until they are committed or reverted (ask the user about changes they made).${waiting.length ? " Tasks that waited only on what you committed merge by themselves now (rebased onto your commit first)." : ""}`
            : `The main checkout is clean${waiting.length ? `; the ${waiting.length} waiting task${waiting.length === 1 ? "" : "s"} merge by themselves now (rebased onto your commit first)` : ""}.` })
        } }),
      // The asset manifest's one writer (src/assets.js): main plans, NurelCode computes the targets.
      // The asset tools come with Blender, which builds and imports the assets (src/asset-use.js).
      ...assets ? { workflow_asset_plan: tool({ description: (unborn ? "First use workflow_git_init with commit true if the project still lacks its first commit. " : "") +
        "Commit 3D targets before assigning their IDs. Use camera distance_m. Declare each moving node in movers. Example: {assets:[{id:\"plane\",file:\"public/models/plane.glb\",role:\"hero\",size_m:8}]}",
        args: { assets: tool.schema.array(tool.schema.record(tool.schema.string(), tool.schema.unknown())).describe("id, file, role (hero, character, set, prop, pickup, background), size_m; optional distance_m, instances, variants (1-8 distinct), weight, phase (blockout, base, detail), movers [{name, pivot: center|base|[x,y,z] meters, axis: x|y|z}], style, limits {tris, prims, decodedMB, reason}").optional(),
          remove: tool.schema.array(tool.schema.string()).optional(),
          viewport: tool.schema.record(tool.schema.string(), tool.schema.unknown()).describe("{width, height, fov}").optional(),
          scene: tool.schema.record(tool.schema.string(), tool.schema.unknown()).describe("Allowance {tris, decodedMB}").optional(),
          retry: tool.schema.record(tool.schema.string(), tool.schema.string()).describe('Map {"<asset id>": "<why>"}: one more round of 2 finds and 2 imports in its phase').optional() },
        async execute(args, context) {
          if ((await store.actor(identity(context))).role !== "coordinator") throw new Error("Only main plans assets")
          if (unborn) {
            const { gitInitPlan } = await import("./git-init.js")
            if (!(await gitInitPlan(store.workspace, { commit: true })).done)
              throw new Error("Asset planning needs a first commit. Use workflow_git_init with commit true for the permission prompt, then retry the plan. No files changed.")
          }
          const { planAssets } = await import("./assets.js")
          const { planWithRetry } = await import("./asset-attempts.js")
          const target = (await loadRegistry(options.registry, options.workspace)).team?.target ?? (await waitingMerges(context.sessionID).catch(() => []))[0]?.target
          return planWithRetry(store, args, (request) => planAssets(store.workspace, request, { target, readiness: { registry: options.registry } }))
        } }) } : {},
      workflow_task_cancel: tool({ description: "Cancel a coding task of yours that should not continue, or release one an earlier main session still holds (heldBy) so its coder is free. Stops its coder and any reviewer, keeps its branch and worktree, never changes the main checkout. A merging task cannot be cancelled. Submitted work (in review, approved, at the merge gate or ready) needs reason: what is wrong with the work itself.",
        args: { task_id: tool.schema.string(), reason: tool.schema.string().optional() },
        async execute(args, context) {
          const task = await store.task(args.task_id)
          // An earlier session's interrupted task is released, as new work for its coder would.
          if (task.coordinator.sessionID !== context.sessionID && task.phase === "interrupted") return JSON.stringify(await release(context, task))
          const acting = await act(context, task.id, "workflow_task_cancel")
          const refusal = submittedCancelRefusal(task, args.reason)
          if (refusal && !await stuckReview({ store, execution: reviews.execution }, task)) return JSON.stringify({ cancelled: false, reason: refusal })
          if (args.reason?.trim()) await logTeam(store.directory, { type: "note", task: task.id, from: "coordinator", detail: `Cancel reason (${task.state}): ${args.reason.trim().slice(0, 1000)}` })
          return JSON.stringify(await broker.cancel(acting, args.task_id, { reason: args.reason?.trim().slice(0, 1000), asked: await userCancellation(input.client, directory, context, task) }))
        } }),
      workflow_task_resume: tool({ description: "Continue an interrupted coding task in its session; a history-blocked one becomes a new task in a fresh session with its commits. Completed input is never replayed; limits apply.",
        args: { task_id: tool.schema.string() },
        async execute(args, context) {
          const acting = await act(context, args.task_id, "workflow_task_resume")
          const task = await store.task(args.task_id).catch(() => undefined)
          const request = task?.disposition?.kind === "history-blocked" && !task.snapshot?.request && !await hasActiveOwnerGoal(store.workspace)
            ? await resolveTurnRequest({ store, client: input.client, directory, context, humanOnly: true }) : undefined
          const resumed = await broker.resume(acting, args.task_id, { request })
          if (resumed?.started && resumed.freshSession) {
            const child = resumed.taskID ? await store.task(resumed.taskID).catch(() => undefined) : undefined
            await notifyExhausted(child?.snapshot?.request?.openedBy?.sessionID ?? request?.openedBy?.sessionID ?? acting.sessionID, child?.snapshot?.request ?? request)
          }
          return JSON.stringify(resumed)
        } }),
      workflow_task_stop: tool({ description: "Stop one of your coders now without ending its task, such as when a [Team watch] note says it loops, drifts or spends its budget without progress. Its uncommitted work is committed and the task waits until you resume it with workflow_task_resume (send its next step with workflow_message first if it needs one) or cancel it.",
        args: { task_id: tool.schema.string(), reason: tool.schema.string().min(1).max(1000) },
        async execute(args, context) {
          const acting = await act(context, args.task_id, "workflow_task_stop")
          await logTeam(store.directory, { type: "note", task: args.task_id, from: "coordinator", detail: `Stop reason: ${args.reason.trim().slice(0, 1000)}` }).catch(() => undefined)
          return JSON.stringify(await broker.stop(acting, args.task_id, args.reason.trim()))
        } }),
      workflow_task_budget: tool({ description: "Raise or lower a running coding task's budget: steps (model requests per turn), continuations (fresh turns for a coder that reached a limit while making progress), model_requests and tool_calls (whole task), minutes (only for a coder the user gave a time window: the open one ends that many minutes from now, later ones last as long) and effort (a named level of its model, or default; change it on escalation only, as some models reread their cached prompt). Within the user's ceiling (team maxSteps, maxContinuations, maxTaskMinutes when set); above it, ask the user.",
        args: { task_id: tool.schema.string(), steps: tool.schema.number().int().min(1).optional(), continuations: tool.schema.number().int().min(0).optional(),
          model_requests: tool.schema.number().int().min(1).optional(), tool_calls: tool.schema.number().int().min(1).optional(), minutes: tool.schema.number().int().min(1).optional(),
          effort: tool.schema.string().optional() },
        async execute(args, context) {
          const coordinator = await store.actor(await act(context, args.task_id, "workflow_task_budget"))
          if (coordinator.role !== "coordinator") throw new Error("Only main changes a task's budget")
          // A change is checked against the user's ceiling as the team settings read now; while they
          // cannot be read nothing changes, and the task stays held to its confirmed ceiling.
          const read = await readTeamCeiling(() => loadRegistry(options.registry, options.workspace))
          const ceiling = read.ceiling
          const changed = await store.withStoreLock(async () => {
            const task = await store.task(args.task_id)
            if (task.coordinator.sessionID !== coordinator.sessionID) throw new Error("Task belongs to a different coordinator")
            if (ENDED.has(task.state)) throw new Error(`Task ${task.id} has ended (${task.state}); its budget no longer applies`)
            if (read.unread) return { task, refused: `${unreadCeilingText((await readBudget(store, task))?.ceiling, read.unread)}. A budget change cannot be checked against the user's ceiling now, so nothing changed. Ask the user to check the team settings (nurelcode team show); you can still continue the coder with workflow_message.` }
            const change = budgetChange(task, await readBudget(store, task), args, ceiling, Date.now(),
              read.registry ? { effortProfile: liveEffortProfile(read.registry, task.snapshot.model) } : undefined)
            if (change.record) await store.records("budgets").write(`${task.id}.json`, change.record)
            return { task, ...change }
          })
          if (changed.refused) return JSON.stringify({ changed: false, reason: changed.refused, ceiling })
          await logTeam(store.directory, { type: "note", task: changed.task.id, from: "coordinator", detail: `Budget set: ${["steps", "continuations", "model_requests", "tool_calls", "minutes", "effort"].filter((key) => args[key] !== undefined).map((key) => `${key} ${args[key]}`).join(", ")}` }).catch(() => undefined)
          const budget = effectiveBudget(changed.task, changed.record)
          const checkpointStop = await activeCheckpointStop(store, changed.task).catch(() => null)
          return JSON.stringify({ changed: true, taskID: changed.task.id, budget, used: changed.task.counters, ceiling,
            ...(checkpointStop ? { checkpointStop } : {}),
            limits: taskLimits(changed.task, changed.record, ceiling, undefined, checkpointStop),
            note: budgetChangeNote(changed.task, changed.record, ceiling, args, checkpointStop) })
        } }),
      workflow_task_tier: tool({ description: "Set a task's test tier, with your reason (T0 docs or config, T1 small fix, T2 normal feature, T3 cross-cutting or risky), such as to answer a coder's or reviewer's tier request; the coder is told. The gate reads the tier when it starts on a candidate and never runs less than the diff needs: a code diff runs at least T1, and one that looks T3 the full suite unless you set waive: true. challenge_waive: true waives the current candidate's challenge shortfalls, never a disagreement.",
        args: { task_id: tool.schema.string(), tier: tool.schema.enum(TIERS), reason: tool.schema.string().min(1).max(2000), waive: tool.schema.boolean().optional(), challenge_waive: tool.schema.boolean().optional() },
        async execute(args, context) {
          const identity = await act(context, args.task_id, "workflow_task_tier")
          // A challenge waiver with the tier the task already has (or a task without tiers) changes no tier.
          const waived = args.challenge_waive === true ? await (await import("./challenge-run.js")).waiveChallenge(store, identity, args.task_id, args.reason) : undefined
          const current = waived && await tierStatus(store, await store.task(args.task_id))
          if (waived && (!current || current.tier === args.tier)) return JSON.stringify(waived)
          const tier = await setTier(store, identity, args.task_id, { tier: args.tier, reason: args.reason, waive: args.waive === true })
          return JSON.stringify(waived ? { ...tier, ...waived } : tier)
        } }),
      workflow_task_paths: tool({ description: "Add files, folders or globs (test/**) to a task's paths, with your reason, when its coder asks for a file it needs or a review finding is in one. Recorded; the coder is told. Refused for a file another active task builds as a frozen asset; paths another active task may edit need shared: true. system_commands: true lets the task's coder run sudo and system-wide installs, which it is otherwise refused, only when the project truly needs them; it asks the user.",
        args: { task_id: tool.schema.string(), add: tool.schema.array(tool.schema.string()).min(1).max(64).optional(), reason: tool.schema.string().min(1).max(2000), shared: tool.schema.boolean().optional(),
          system_commands: tool.schema.boolean().optional() },
        async execute(args, context) {
          if (!args.add && args.system_commands !== true) throw new Error("Name paths to add, or system_commands: true")
          const identity = await act(context, args.task_id, "workflow_task_paths")
          // A coder's sudo and system-wide installs are the user's to allow, as main's own are: main's rules
          // ask (permission coder_system_commands), unless the user skips prompts here.
          const system = args.system_commands === true ? await context.ask({ permission: "coder_system_commands", patterns: [`task ${args.task_id}: ${args.reason}`], always: [],
            metadata: { task: args.task_id, reason: args.reason } }).then(() => grantSystemCommands(store, identity, args.task_id, { reason: args.reason })) : undefined
          const widened = args.add ? await widenTaskPaths(store, identity, args.task_id, { add: args.add, reason: args.reason, shared: args.shared === true }) : undefined
          return JSON.stringify(system && widened ? { ...widened, system } : system ?? widened)
        } }),
      ...unborn ? { workflow_git_init: tool({ description: "Make this project folder a Git repository, which coders need for their private branches and worktrees: git init here and, with commit: true, a first commit of the current files no .gitignore excludes. Calling it asks the user in a permission prompt, and nothing changes unless they allow it: call it instead of asking for approval in text first. Refused inside another repository or for a home folder.",
        args: { commit: tool.schema.boolean().describe("Also commit the current files as the first commit, which a task branches from") },
        async execute(args, context) {
          const { gitInitPlan, initRepository } = await import("./git-init.js")
          const plan = await gitInitPlan(store.workspace, { commit: args.commit })
          if (plan.done) return plan.text
          // The runtime asks the user (permission git_init, never remembered); a refusal ends the call unchanged.
          await context.ask({ permission: "git_init", patterns: [`${plan.init ? "git init" : "first commit in"} ${store.workspace}${plan.init && plan.commit ? ", then commit its current files" : ""}`],
            always: [], metadata: { directory: store.workspace, init: plan.init, commit: plan.commit } })
          const result = await initRepository(store.workspace, plan)
          await logTeam(store.directory, { type: "note", from: "root", detail: `workflow_git_init with the user's consent: ${result}` }).catch(() => undefined)
          return result
        } }) } : {},
      ...rewarding ? { workflow_reward: tool({ description: "After you spot-checked a task's work (its diff, tests and messages), reward its coder or reviewer for a behaviour the user rewards, or record a concern about poor work. A reward needs approved work (approved, testing, ready or merged) and the behaviour's id. Never reward work you have not checked.",
        args: { agent: tool.schema.string(), task_id: tool.schema.string(), kind: tool.schema.enum(["reward", "concern"]),
          behaviour: tool.schema.string().describe("The rewarded behaviour's id (workflow_team_guide rewards lists them); for a reward").optional(),
          reason: tool.schema.string().min(10).max(500).describe("The evidence: what in the task's diff, tests or messages earned it") },
        async execute(args, context) {
          if ((await store.actor(identity(context))).role !== "coordinator") throw new Error("Only main records rewards and concerns")
          const recorded = await recordStanding(store, await loadRegistry(options.registry, options.workspace), { agent: args.agent, taskID: args.task_id, kind: args.kind,
            behaviour: args.behaviour, reason: args.reason, by: context.sessionID })
          await logTeam(store.directory, { type: "note", task: args.task_id, from: "coordinator", detail: `${args.kind === "reward" ? `Rewarded ${args.agent} for ${recorded.entry.what}` : `Concern about ${args.agent}`}: ${recorded.entry.reason}` }).catch(() => undefined)
          return JSON.stringify({ ...recorded, note: `${args.agent} sees this in its next ${args.kind === "reward" ? "brief" : "brief, as a concern to avoid"}.` })
        } }) } : {},
      workflow_team_stats: tool({ description: "What the coding team spent over the last days (default 7), per day and per task: test and setup runs and their minutes, review rounds, rebases, reused gate runs and time to merge; then its health: program start cost, the usual and the longest current gate run, and the gate queue. Check it when the team feels slow.",
        args: { days: tool.schema.number().int().min(1).max(365).optional() },
        async execute(args) {
          const { formatTeamStats, teamStats } = await import("./team-stats.js")
          // Program starts as the launch measured them: timing them here would start the runtime.
          return `${formatTeamStats(await teamStats(store, { days: args.days ?? 7 }))}\n${formatHealth({ starts: startCost && await readStartCost(startCost), gate: await gateHealth(store) })}`
        } }),
      // The detailed sections of main's team guide (src/team-guide.js), as this launch has them: main's
      // prompt carries the guide's core and an index naming the situation each section serves.
      workflow_team_guide: tool({ description: "Read a section of your team guide, as the index in your prompt names it.",
        args: { section: tool.schema.enum(TEAM_GUIDE_SECTIONS) },
        async execute(args) {
          // The runtime hands arguments over unchecked.
          if (!TEAM_GUIDE_SECTIONS.includes(args.section)) throw new Error(`There is no section ${String(args.section).slice(0, 80)}: choose one of ${TEAM_GUIDE_SECTIONS.join(", ")}`)
          const rewards = args.section === "rewards" ? rewardsGuide(await loadRegistry(options.registry, options.workspace)) : undefined
          return teamGuide({ browser: (options.plugins ?? []).includes("browser"), assets: (options.plugins ?? []).includes("blender"), headless: options.headless === true, rewards, challenges }).sections[args.section]
        } }),
      // The asset catalogue (src/asset-find.js), searched for an asset main planned: its target as the
      // manifest computes it now, before any task freezes it.
      ...assets ? { workflow_asset_find: tool({ ...assetFindTool(tool.schema),
        async execute(args, context) {
          const planned = await plannedAssetEntry(store.workspace, args.asset)
          const { runAssetFind } = await import("./asset-find.js")
          return runAssetFind({ workspace: store.workspace, registry: options.registry, plugins: options.plugins, args, target: planned.target, file: planned.file, requester: "main", context })
        } }) } : {},
      // A headless run (nurelcode run -- run) ends at main's first idle, and its coders with it, and
      // nothing wakes main there: main waits for its team in this call instead, so the run lives while
      // the team works, and it returns what a wake would have brought.
      ...options.headless ? { workflow_team_wait: tool({ description: "Wait for your team instead of ending your turn, which in this headless run ends the run and every coder. Returns when the team would wake you (urgent mail, a [Team watch] note), when a task waits for you to merge it by hand, or when none of your tasks is working; after minutes (default 20) it returns what still works, so you can wait again.",
        args: { minutes: tool.schema.number().int().min(1).max(60).optional() },
        async execute(args, context) {
          const actor = await store.actor({ sessionID: context.sessionID, directory })
          if (actor.role !== "coordinator") throw new Error("Only the coordinator waits for its team")
          const minutes = args.minutes ?? 20
          const start = Date.now()
          const until = start + minutes * 60000
          const clock = options.runWindow && await import("./run-window.js").then((module) => module.verificationWindow(directory, options.runWindow))
          const checkpoint = clock && [clock.verify, clock.finish].find((at) => at > start && at < until)
          // A resumed wait can begin inside the last reporting window. Give
          // the team one normal poll at most, leaving the last few seconds free.
          const report = clock && start >= clock.report ? Math.min(start + TEAM_WAIT_POLL_MS, options.runWindow.until - 3000) : clock?.report
          const wake = Math.min(until, checkpoint ?? Infinity, report ?? Infinity)
          const list = (tasks) => tasks.map((task) => `${task.id} (${task.agent}, ${task.state}${["stopped", "interrupted"].includes(task.phase) ? `, ${task.phase}` : task.checkpointStop ? ", stopped" : ""})`).join(", ")
          waiting.set(context.sessionID, (waiting.get(context.sessionID) ?? 0) + 1)
          try {
            for (;;) {
              const unread = await unreadUrgent(store, actor, { requests: options.runWindow?.explicit })
              if (unread.urgent.length || unread.truncated)
                return (await urgentWake([...unread.urgent, ...unread.truncated ? [{ from: { agent: `a backlog of ${unread.unread} messages` } }] : []])).text
              if (unread.request) return "[Team] A teammate needs your answer. Read workflow_inbox."
              // The note itself follows this result (afterTool), as it follows any of main's tool results.
              if (await watchNotesQueued(store, context.sessionID)) return "[Team] A coder needs your attention."
              const managerOf = await taskManagers(store)
              const rawMine = (await store.tasks({ activeOnly: true })).filter((task) => managerOf(task) === context.sessionID && !ENDED.has(task.state))
              const mine = await Promise.all(rawMine.map(async (task) => ({ ...task, checkpointStop: await activeCheckpointStop(store, task).catch(() => null) })))
              for (const task of mine.filter((item) => item.state === "ready")) {
                const hold = integrationHold(task, await store.records("integration-queue").read(`${task.id}.json`))
                if (hold) return `[Team] ${hold} ${REPAIR_GUIDE}`
              }
              const ready = mine.filter((task) => task.state === "ready" && task.snapshot.team.merge !== "auto")
              if (ready.length) return `[Team] Ready for you to merge: ${list(ready)}. Merge each with workflow_task_integrate.`
              // A stopped, checkpoint-stopped, or interrupted task waits for main to resume or cancel it.
              const working = mine.filter((task) => !["stopped", "interrupted"].includes(task.phase) && !task.checkpointStop)
              if (!working.length) return mine.length ? `[Team] No task of yours is working; these wait for you to resume or cancel them: ${list(mine)}.`
                : "[Team] None of your tasks is active any more. Check workflow_task_status, then report the result."
              const now = Date.now()
              if (report !== undefined && now >= report)
                return `[Team] ${Math.max(0, Math.floor((options.runWindow.until - now) / 1000))} s until the headless deadline. Still working: ${list(working)}. Report verified results and unfinished tasks now. Do not wait again.`
              if (now >= until) return `[Team] Still working after ${minutes} minutes: ${list(working)}. Call workflow_team_wait again to keep waiting.`
              if (checkpoint && now >= checkpoint)
                return `[Team] Headless deadline approaching. Still working: ${list(working)}. Check what is ready or call workflow_team_wait again.`
              await timers.setTimeout(Math.min(TEAM_WAIT_POLL_MS, wake - now), undefined, { signal: context.abort })
            }
          } finally {
            // Parallel tool calls can wait for the same main; ending one must leave the others idle.
            const remaining = waiting.get(context.sessionID) - 1
            if (remaining) waiting.set(context.sessionID, remaining)
            if (!remaining) waiting.delete(context.sessionID)
          }
        } }) } : {},
    }),
  })
  return plugin
}

// A later test milestone can have independent prep even when running the checks
// requires the integrated build. Suggest it on dispatch without waking Main.
async function testPreparation(store, sessionID, focus, open) {
  const plan = (await readPlan(store, { history: 1 }))?.head
  if (plan?.by?.sessionID !== sessionID || plan.signedOff?.goal?.id !== focus.goal || planState(plan, await loadGoal(store.workspace)).status !== "signed") return
  const candidate = plannedWork(plan, focus, open, { includeNext: true }).ready.find((task) =>
    (!task.agent || task.agent === "auto") && task.paths.every((file) => /(?:^|[\\/])(?:tests?|__tests__|e2e|fixtures?)(?:[\\/]|$)|\.(?:spec|test)\./i.test(file))
    && focus.criteria.some((entry) => entry.id === task.criterion && entry.state === "open")
    && !taskGoalRefusal(focus, { serves: task.criterion }))
  if (!candidate) return
  return `Before waiting, prepare independent checks for ${candidate.milestone} on ${JSON.stringify(candidate.paths[0].slice(0, 120))} if the contract is clear. Delegate only work verifiable on its own snapshot. Run integrated checks yourself after merge. Coders cannot pull other branches. `
}

// Task states that have ended, and how often a headless main's workflow_team_wait looks at the team.
const TEAM_WAIT_POLL_MS = 3000
// Main's tools that can change files in the main checkout.
// Main's tools whose results may carry its review angles.
const ANGLE_CHECKPOINTS = new Set(["workflow_task_integrate", "workflow_goal_record"])
// Growing pauses between the root's resume attempts for an interrupted coder: at once, then
// about 10 s, 30 s and 60 s later (checked on the 10 s sweep).
const RESUME_DELAYS = [0, 10000, 30000, 60000]
// How long one stage of a sweep pass may hold the pass before it goes on without it.
const SWEEP_STAGE_MS = 5 * 60000
// The root's resume attempts per task in this process, shared with the broker so neither tells
// the coordinator of a failure while the root still retries it.
const resumes = new Map()
// The tasks whose coder or reviewer the user is restarting in this process (src/team-restart.js).
const restarting = new Set()
// The root's team pause controller per workspace (src/team-pause.js), which the shared broker asks
// whether a stopped task is the pause's rather than a failure.
const pauseControllers = new Map()
// Process-wide watchers shared by every Instance of the plugin in this process.
const guards = { memory: undefined }

// A history-blocked coder is never resumed in its own session (historyRecovers).
const rootResumes = (task) => task.phase === "interrupted" && ["running", "fixing"].includes(task.state) && task.snapshot.team.merge === "auto"
  && task.disposition?.kind !== "history-blocked" && !repetitionStopped(task)
// A history-blocked coder whose work NurelCode continues in a fresh session (src/team-broker.js
// recover); main hears of it only when NurelCode does not.
const historyRecovers = (task) => task.phase === "interrupted" && ["running", "fixing"].includes(task.state) && task.snapshot.team.merge === "auto"
  && task.disposition?.kind === "history-blocked" && task.disposition.recovered < HISTORY_RECOVERIES
// A review or merge gate a restart stopped: the root resumes the review or runs the gate again and
// tells main only what it cannot resume, so main is not asked to cancel and replace the task.
const rootRecovers = (task) => task.phase === "interrupted" && ["reviewing", "approved", "testing"].includes(task.state) && Boolean(task.reviewID) && task.snapshot.team.merge === "auto"

// Broker settlement can see progress before the next root sweep. Both readers
// must agree that progress starts a fresh retry cycle before deciding to notify.
function resumeAttempts(task) {
  const record = resumes.get(task.id)
  return !record || task.counters.toolCalls > record.tools ? { count: 0, at: 0, tools: task.counters.toolCalls } : record
}

// Where the team runtime cannot assemble outside a coder's or reviewer's worktree (the root, or a
// folder that is not the team's), main goes on alone: its requests reach its provider unscheduled,
// the team tools refuse with the reason, and the user and main hear once why and what turns the team
// on again. While nothing runs, assembly is tried again every recheckMs; once it succeeds, the
// Instance reloads with every team plugin, the merge gate and mail included.
async function alone(error, input, options) {
  const workspace = await realpath(options.workspace).catch(() => path.resolve(options.workspace))
  const leads = [options.coordinator ?? "nurel", ...(options.chatAgents ?? [])]
  const outage = outageOf(workspace, error, await damagedRecord(workspace))
  const tool = await pluginTool(input).catch(() => undefined)
  const state = { checking: false, stopped: false, timer: undefined }
  const stop = () => {
    state.stopped = true
    clearInterval(state.timer)
  }
  const retry = async () => {
    // Assembly, and the reload a success leads to, wait while a turn or a merge runs. A wait that a
    // damaged task record makes (instanceWorking's reason) lasts only while that merge runs, and the
    // record keeps the team from assembling anyway: the outage notice names it, with the step that
    // sets it aside (offReason), and the next assembly after the step brings the team back.
    if (await instanceWorking(input, workspace)) return
    const assembled = await assemble(input, options).catch(async (failure) => { outageOf(workspace, failure, await damagedRecord(workspace)) })
    if (!assembled) return
    // That assembly only proved the cause gone: the reload runs the team for real, with its tools.
    await assembled.dispose?.()
    if (state.stopped || await instanceWorking(input, workspace)) return
    stop()
    outage.restored = true
    toast(input.client, "Team features are on again.", "success")
    reloadInstance(input.client, input.directory)
  }
  state.timer = setInterval(() => {
    if (state.checking || state.stopped) return
    state.checking = true
    void retry().catch(() => undefined).finally(() => { state.checking = false })
  }, options.recheckMs ?? 15000)
  state.timer.unref?.()
  return hooks({
    directory: await realpath(input.directory).catch(() => input.directory),
    client: input.client,
    onDispose: async () => stop(),
    userMessage: async (hook, output) => {
      if (output.message?.role === "user" && leads.includes(hook.agent)) tellOutage(input.client, outage, hook, output)
    },
    ...(tool ? { tools: Object.fromEntries([...TEAM_TOOLS.filter((name) => (options.plugins ?? []).includes("blender") || !ASSET_TOOLS.includes(name)), ...options.headless ? ["workflow_team_wait"] : []].map((name) => [name, tool({
      description: "Unavailable now: team features are off (the notice in your context says why), so this does nothing. Do the work yourself.",
      args: {}, execute: async () => { throw new Error(outage.notice) } })])) } : {}),
  })
}

// A coder's or reviewer's Instance that could not assemble reaches no provider and admits no turn:
// outside its frozen model, lane and budget its work would be wrong. A refused turn reloads the
// Instance, so resuming it once the cause is fixed assembles it again without a restart.
async function refuse(error, input, options) {
  const workspace = await realpath(options.workspace).catch(() => path.resolve(options.workspace))
  const reviewer = /[\\/]reviews[\\/]review-[a-f0-9]{32}[\\/]?$/.test(input.directory)
  // A coder's own record is named first where it is the damaged one: once it is set aside there is no
  // task left to resume or cancel, and the coder's work is on its branch.
  const own = reviewer ? undefined : input.directory.match(/(task-[a-f0-9]{32})[\\/]?$/)?.[1]
  const damaged = await damagedRecord(workspace, own)
  const off = offReason(error, workspace, damaged)
  const next = own && damaged?.name === own ? `start a new task for its work, which stays on branch nurel-${own.slice(5)}`
    : `${reviewer ? "start the review again with workflow_task_review" : "resume the task with workflow_task_resume"}, or cancel the task with workflow_task_cancel`
  const message = `This ${reviewer ? "reviewer" : "coder"} could not start its team runtime: ${off.reason.replace(/[.\s]+$/, "")}. It does not run outside its frozen model and lane. After ${off.fix}, ${next}.`
  const state = { reloading: false }
  const refused = async () => { throw new Error(message) }
  return hooks({
    client: input.client,
    configure: async (config) => {
      for (const provider of Object.values(config.provider ?? {})) {
        provider.options ??= {}
        provider.options.fetch = refused
      }
    },
    userMessage: async () => {
      // Once the runtime has answered this refusal: disposal would end its handling of the turn.
      if (!state.reloading) setTimeout(() => reloadInstance(input.client, input.directory), 1000).unref?.()
      state.reloading = true
      return refused()
    },
  })
}

// The root's team tools: while team features are off they refuse with the reason (alone); the asset
// tools are among them only while Blender is offered.
const ASSET_TOOLS = ["workflow_asset_plan", "workflow_asset_find"]
const TEAM_TOOLS = ["workflow_task_start", "workflow_task_status", "workflow_task_review", "workflow_task_integrate", "workflow_task_preview", "workflow_commit_main", "workflow_asset_plan", "workflow_asset_find", "workflow_production_review",
  "workflow_task_cancel", "workflow_task_resume", "workflow_task_stop", "workflow_task_budget", "workflow_task_tier", "workflow_task_paths", "workflow_git_init", "workflow_reward", "workflow_team_stats", "workflow_team_guide"]
const HEADLESS_TESTING_NOTICE = `[NurelCode] Task starts are blocked because ${SETTINGS_FILE} contains commands awaiting user approval. Headless runs cannot ask. Continue independently in Main with safe checks. Do not retry assignments, run those commands, edit the file or grant trust. Report any gaps. The user can review the commands with nurelcode testing trust in the project.`
// What a coder's Bash description says in place of the runtime's temporary folder: the same for every
// task, so its tools keep their cached prefix; the folder itself is named in the assignment.
const SCRATCH_SENTENCE = "For temporary work outside your worktree use your scratch folder, named in your assignment: NurelCode made it for this task and empties it when the task ends. Nothing else outside your worktree may be written."
// Per workspace while its team features are off: the notice, the one the user last saw, the main
// sessions told of it (each hears once that the team is on again) and whether the user heard that.
const outages = new Map()

function outageOf(workspace, error, damaged) {
  const outage = outages.get(workspace) ?? { told: new Map() }
  outages.set(workspace, outage)
  const off = offReason(error, workspace, damaged)
  outage.notice = `Team features are off: ${off.reason.replace(/[.\s]+$/, "")}. Main works alone; ${off.fix} restores them.`
  outage.restored = false
  return outage
}

function showOutage(client, outage) {
  if (outage.shown === outage.notice) return
  outage.shown = outage.notice
  toast(client, outage.notice, "warning")
}

function tellOutage(client, outage, hook, output) {
  showOutage(client, outage)
  if (outage.told.get(hook.sessionID) === outage.notice) return
  outage.told.set(hook.sessionID, outage.notice)
  output.parts.push(note(hook, output, `[${outage.notice} Until then no coder or reviewer starts and nothing merges: do the work yourself.]`))
}

function restoreOutage(client, workspace, hook, output) {
  const outage = outages.get(workspace)
  if (!outage) return
  if (!outage.restored) toast(client, "Team features are on again.", "success")
  Object.assign(outage, { restored: true, shown: undefined })
  if (outage.told.delete(hook.sessionID)) output.parts.push(note(hook, output, "[Team features are on again: coders and reviewers can be started.]"))
  if (!outage.told.size) outages.delete(workspace)
}

function note(hook, output, text) {
  return transcript.notePart({ sessionID: hook.sessionID, messageID: hook.messageID ?? output.message.id }, text)
}

function toast(client, message, variant) {
  return showToast(client, { title: "NurelCode", message, variant, duration: 15000 })
}

// Team tools refuse with the outage notice, rather than a file system error, while the team records
// cannot be used at all.
function refusingOff(workspace, tools) {
  return Object.fromEntries(Object.entries(tools).map(([name, definition]) => [name, { ...definition, execute: (args, context) => definition.execute(args, context)
    .catch((error) => { throw unusableStore(error, workspace) ? new Error(outageOf(workspace, error).notice, { cause: error }) : error }) }]))
}

// Why team features cannot run, and what turns them on again, worded for the user and main. Fixed
// wording and paths only, apart from an unknown error's own message and a damaged task record's
// (damaged, from damagedRecord).
function offReason(error, workspace, damaged) {
  const records = path.join(workspace, ".nurel", "team")
  const message = String(error?.message ?? error)
  const code = typeof error?.syscall === "string" ? error.code : undefined
  const lane = message.match(/^Invalid generation lane record ([^\s;]+)/)
  // The guard stays: NurelCode never writes team records that are not this workspace's own. Records
  // made in another folder that nothing shows moved here say which, and what brings them here
  // (src/team-rehome.js).
  if (error?.code === "NUREL_TEAM_ELSEWHERE") return { reason: error.reason, fix: error.fix }
  if (/^Invalid team manifest/.test(message))
    return { reason: `the team records in ${records} were made for another project folder or another NurelCode version, so NurelCode leaves them alone`, fix: `moving that folder aside (mv ${records} ${records}.old)` }
  if (/^Team state (directory changed|path escapes)/.test(message))
    return { reason: `${records} leads outside this project, so NurelCode writes no team records there`, fix: "replacing it with a real folder inside the project" }
  if (lane) return { reason: `the scheduling record of ${lane[1]} is damaged`, fix: `setting it aside once nothing runs on that server (${laneSetAsideCommand(lane[1])})` }
  if (/is not this team workspace/.test(message)) return { reason: `this folder is not the team's project folder ${workspace}`, fix: `starting NurelCode in ${workspace}` }
  if (["EACCES", "EPERM"].includes(code))
    return { reason: `NurelCode may not read or write its team records in ${records} (${code})`, fix: `giving yourself access again (chmod -R u+rwX ${path.dirname(records)})` }
  if (["ENOSPC", "EDQUOT"].includes(code)) return { reason: `the disk holding ${records} is full`, fix: "freeing disk space" }
  if (code === "EROFS") return { reason: `${records} is on a read-only disk`, fix: "making that disk writable" }
  if (["ENOENT", "ENOTDIR"].includes(code)) return { reason: `the team records folder ${records} is missing (${code})`, fix: "restarting NurelCode (/restart)" }
  if (code) return { reason: `NurelCode cannot use its team records in ${records} (${code})`, fix: `fixing ${records}` }
  if (damaged) return { reason: `the task record ${oneLine(damaged.name)} in ${path.join(records, "tasks")} cannot be read (${oneLine(damaged.reason).slice(0, 200)})`,
    fix: `setting it aside (${setAsideCommand(damaged.name)})` }
  return { reason: message.slice(0, 300), fix: "fixing that and restarting NurelCode (/restart)" }
}

// A task record that cannot be read: the one named `prefer` where that is one, else the first. The
// broker reads every task, active and archived, as it starts (src/team-broker.js), so one such record
// keeps the team from assembling, whatever error that gave, and setting it aside is the way on.
// Undefined where every record reads or none can be listed.
function damagedRecord(workspace, prefer) {
  return teamStore(workspace, { initialize: false }).then((store) => store.taskRecords())
    .then((records) => records.damaged.find((item) => item.name === prefer) ?? records.damaged[0], () => undefined)
}

// Where a released task's work is, as its cancellation saved it (src/team-broker.js cancel), and how
// a new task goes on from it. A coder cannot read another task's worktree, so work that could not be
// saved is named as such: a continue_from start saves it then, if nothing runs the old coder by then.
function releaseNote(task, saved) {
  const next = `start the new task with continue_from: "${task.id}", or tell the coder to build on ${task.branch}`
  const outside = saved?.outside?.length ? ` ${saved.outside.length} changed file${saved.outside.length === 1 ? "" : "s"} outside its paths stayed uncommitted in its worktree: ${saved.outside.slice(0, 5).join(", ")}${saved.outside.length > 5 ? ", …" : ""}.` : ""
  if (saved?.error) return `Its uncommitted work could not be saved (${saved.error.slice(0, 300)}), so for now it is only in its worktree, which no coder can read; its committed work is on branch ${task.branch}. Start the new task with continue_from: "${task.id}": if nothing runs the old coder by then, NurelCode saves that work first and brings it in with the rest.`
  if (saved?.commit) return `Its uncommitted work was saved as commit ${saved.commit.slice(0, 12)} on branch ${task.branch}; ${next}.${outside}`
  return `It left no uncommitted work; its work is on branch ${task.branch}: ${next}.${outside}`
}

// What a pass depends on in the native session statuses: which session is busy, idle or retrying.
function statusKey(status) {
  return status ? Object.entries(status).map(([id, value]) => `${id}:${value?.type}`).sort().join(" ") : "unknown"
}
