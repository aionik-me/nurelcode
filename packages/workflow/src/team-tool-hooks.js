import { assetEnv } from "./asset-tools.js"
import { createTaskTools, managedToolSearch } from "./team-tools.js"
import { imageCheckTool, imageFindTool, imageViewTool, runImageCheck, runImageFind, runImageView } from "./image-tools.js"
import { assetFindTool, assetUseTool, frozenAsset, frozenAssetFiles } from "./asset-tools.js"
import { assetAttemptsLeft } from "./asset-attempts.js"
import { lessonsFindTool, runLessonsFind } from "./lessons.js"
import { coderToolEvidence } from "./team-coder-lineage.js"
import { getReviewRunner } from "./team-review-runner.js"
import { heavyBash, NICE_RULES, plainCommand } from "./machine-pool.js"
import { event, EVENTS, hooks, SHELL_TOOL, transcript } from "./engine/index.js"
import { createTaskTests } from "./team-task-tests.js"
import { fullSuiteRefusal, noteSubmission, requestTier } from "./team-test-tiers.js"
import { TIERS } from "./test-tiers.js"
import { loadRegistry } from "./registry.js"
import { coderAngles } from "./review-angles.js"
import { agentRole, angleSettings } from "./team-config.js"
import { priorReviewer } from "./team-integration-queue.js"
import { readFileSync } from "node:fs"
import { internalProblem } from "./plugin-api.js"
import { callLabel, noteActivity, noteCall, noteRefusal, noteResult, recordMilestone, watchCoder } from "./team-watch.js"
import { COMMIT_MESSAGE_LIMIT } from "./team-worktree.js"
import { finishProductionStep, holdCoderShell, refusedProductionStep } from "./production-guard.js"
import { commitNote } from "./production-notes.js"
import { declaredScope, GAP_KINDS } from "./team-submission.js"
import { checkSubmission, recordSubmission } from "./team-fabrication.js"
import { takeStops } from "./memory-guard.js"

// The NurelCode plugins whose tools coders get, by the module that defines and runs each.
const PLUGIN_TOOLS = { blender: "./plugins/blender/run.js", godot: "./plugins/godot/run.js", image: "./plugins/image/run.js", video: "./plugins/video/run.js",
  "video-edit": "./plugins/video-edit/run.js", ffmpeg: "./plugins/ffmpeg/compose.js", mesh: "./plugins/mesh/run.js" }

// Native 1.4.3 shares one args object across before, execute, and after. A call
// ID can be reused, so it is never sufficient to release another execution.
// With a machine pool, Bash runs at lower priority and a heavy command first waits for a slot.
// registry is the shared registry, whose vision model describes Blender renders and generated media;
// plugins are the NurelCode plugins ready for this configuration (src/plugins/catalog.js), whose tools
// coders get.
// Main supervises a coder by what its calls show (src/team-watch.js): each call, its result, its
// path refusals and its commits, which are its milestones.
// A plugin's tool module (Godot's and Blender's run to over a thousand lines each) is loaded only
// while that plugin is ready: every coder's Instance starts here.
export async function taskToolHooks({ input, store, runner, tool, drainMs, machine, registry, plugins = [], media = {} }) {
  const modules = Object.fromEntries(await Promise.all(Object.entries(PLUGIN_TOOLS).filter(([id]) => plugins.includes(id))
    .map(async ([id, file]) => [id, await import(file)])))
  const templateNotices = new Set()
  const reviewPlans = new WeakMap()
  const tools = createTaskTools({ store, runner, drainMs,
    reviewPreflight: async (actor, call) => {
      const driver = getReviewRunner(store.workspace)
      if (!driver) throw new Error("The coordinator's review driver is unavailable; review was not queued")
      // Left out, the reviewer is the one NurelCode starts for a submission without a review: this
      // task's earlier reviewer, else the enabled reviewer with the most room. With no reviewer
      // enabled, the submission goes straight to the exact-candidate merge test gate.
      if (!call.args.reviewer) {
        const chosen = await defaultReviewer(actor.taskID)
        if (!chosen) {
          await driver.preflightDirect({ sessionID: actor.sessionID, directory: input.directory }, { taskID: actor.taskID })
          reviewPlans.set(call.args, { driver, direct: true })
          return
        }
        call.args.reviewer = chosen
      }
      const prepared = await driver.preflight({ sessionID: actor.sessionID, directory: input.directory }, { taskID: actor.taskID, reviewer: call.args.reviewer })
      reviewPlans.set(call.args, { driver, prepared })
    },
    nativeToolEvidence: (actor, call) => coderToolEvidence({ store, runner, client: input.client }, actor, call) })
  // A named reviewer is a preference the review's placement moves to an equivalent one with room.
  // Returns undefined when no reviewer is enabled so the caller routes straight to the test gate.
  const defaultReviewer = async (taskID) => {
    const enabled = enabledReviewers(await loadRegistry(registry))
    if (!enabled.length) return undefined
    const prior = await priorReviewer(store, taskID)
    return prior && enabled.includes(prior) ? prior : enabled[0]
  }
  // Named in workflow_review_request's description, read once for this Instance so its tools stay the same.
  const reviewers = (() => {
    try { return enabledReviewers(JSON.parse(readFileSync(registry, "utf8"))) } catch { return [] }
  })()
  const argsClaims = new WeakMap()
  const pending = new Map()
  const settling = new Map()
  const attempts = new Set()
  const ambiguous = new Set()
  const attemptKey = (call) => JSON.stringify([call.sessionID, call.callID])
  const key = (claim) => `${claim.sessionID}\0${claim.assistantID}\0${claim.tool}\0${claim.callID}`
  const finish = async (claim) => {
    if (settling.has(claim.token)) return settling.get(claim.token)
    const group = pending.get(key(claim))
    if (!group?.has(claim.token)) return
    const promise = tools.release(claim).then(() => {
      group.delete(claim.token)
      if (!group.size) pending.delete(key(claim))
    }).finally(() => { settling.delete(claim.token) })
    settling.set(claim.token, promise)
    return promise
  }
  const heavy = machine && heavyBash({ pool: machine, client: input.client, directory: input.directory })
  const taskTest = createTaskTests({ store, machine, registry, drain: tools.drain, check: tools.check })
  const view = plugins.includes("browser") && (await import("./app-shot.js")).viewArgs(tool.schema)
  const preview = view && tool.schema.object({ path: tool.schema.string().max(2000).optional(), width: view.width, height: view.height, actions: view.actions, frames: view.frames,
    interval_ms: view.interval_ms, wait_ms: view.wait_ms, question: view.question })
  const sessionRules = new Map()
  // The runtime denies the priority prefix under a restricted Bash policy unless the coder's
  // session allows it; a session created before that rule existed runs its commands as written.
  const niceAllowed = async (task, sessionID) => {
    if (task.snapshot.permission.bash === null) return true
    if (!sessionRules.has(sessionID)) sessionRules.set(sessionID, input.client.session.get({ path: { id: sessionID }, query: { directory: input.directory } })
      .then((response) => response.data?.permission ?? [], () => []))
    return (await sessionRules.get(sessionID)).some((rule) => rule.permission === SHELL_TOOL && rule.action === "allow" && NICE_RULES.includes(rule.pattern))
  }
  // A long wait can outlast the task's writable epoch, so the task is checked again after it.
  const paced = async (claim, args) => {
    const task = await store.task(claim.taskID)
    await heavy.before(args, { sessionID: claim.sessionID, messageID: claim.assistantID, callID: claim.callID,
      until: task.deadlineAt, project: store.workspace, nice: await niceAllowed(task, claim.sessionID) })
    const current = await store.task(claim.taskID)
    if (["running", "fixing"].includes(current.state) && current.writeEpoch === claim.writeEpoch && Date.now() < current.deadlineAt) return
    await heavy.after(args)
    throw new Error("Not run: the task stopped accepting edits while this command waited for a machine slot")
  }
  // Why the claim's task no longer accepts edits, or undefined while it does: running or fixing, in the
  // claim's write epoch, before its deadline. A long wait (a machine slot, a model's job) can outlast it.
  const stopped = async (claim) => {
    const current = await store.task(claim.taskID)
    if (!["running", "fixing"].includes(current.state)) return `it is ${current.state}`
    if (current.writeEpoch !== claim.writeEpoch) return "a later input took over its edits"
    if (Date.now() >= current.deadlineAt) return "its time is up"
  }
  // Each admitted call, by session and call id until it ends: its task and what it is.
  const watched = new Map()
  const watchKey = (call) => `${call.sessionID}\0${call.callID}`
  const watch = (taskID) => watchCoder(store, taskID, { registry }).catch(() => undefined)
  // Production steps (src/production-guard.js): the held calls' ends, by call, the started steps'
  // records, by call, the caution a call carried (by its args) and the tasks reminded of each caution.
  const holds = new Map()
  const steps = new Map()
  const cautions = new WeakMap()
  const reminded = new Set()
  const production = { store, client: input.client, directory: input.directory, registry }
  // A coder's shell call that is a production step waits here for its decision, before admission
  // takes the task's claim or a machine slot. A call the task's own checks refuse is left to admission.
  const guardShell = async (call, shell, args) => {
    const actor = await store.actor({ sessionID: call.sessionID, directory: input.directory }).catch(() => undefined)
    if (actor?.role !== "coder") return
    const task = await store.task(actor.taskID)
    const ending = new AbortController()
    if (holds.has(watchKey(call))) throw new Error("Not run again: this shell call is already being checked. Follow any pending production step in /production.")
    holds.set(watchKey(call), ending)
    try {
      return await holdCoderShell({ ...production, onWait: (id, waiting) => noteActivity(task.id, waiting ? "waiting" : "sent", id) }, { task, call, command: shell.command, workdir: shell.workdir,
        // Asked only of a production step: what the task's own checks refuse never reaches main.
        permitted: () => tools.check(task, call.tool, args).then(() => true, () => false),
        signal: ending.signal, stopped: async () => {
          const current = await store.task(task.id)
          if (!["running", "fixing"].includes(current.state)) return `it is ${current.state}`
          if (Date.now() >= current.deadlineAt) return "its time is up"
        } })
    } finally { holds.delete(watchKey(call)) }
  }
  // The manifest a submission carries (src/team-submission.js): the one it declares against the
  // task's frozen items, refused with why before anything is submitted; with none declared after a
  // fix round, the one the task's last reviewed candidate carried, so resubmitting keeps its scope.
  const submittedScope = async (taskID, args) => {
    const task = await store.task(taskID)
    const declared = declaredScope(args, task.snapshot.items)
    if (declared || !task.reviewHistory?.length) return declared
    return (await store.records("reviews").read(`${task.reviewHistory.at(-1)}.json`).catch(() => undefined))?.candidate?.scope
  }
  // A new candidate is published only past the fabrication check (src/team-fabrication.js): reasoning
  // that admits values are not real refuses it until they are computed or declared. The check is best
  // effort: only its refusal stops a submission, and what it found is kept once the candidate is out.
  const submit = async (claim, scope, gaps, context) => {
    const checked = await checkSubmission({ store, client: input.client, directory: input.directory }, { taskID: claim.taskID, sessionID: claim.sessionID, scope, gaps }).catch(() => undefined)
    if (checked?.refusal) throw new Error(checked.refusal)
    const checkVideo = plugins.includes("ffmpeg") ? async (args) => {
      const task = await store.task(claim.taskID)
      return modules.ffmpeg.runVideoCheck({ workspace: store.workspace, directory: task.worktree, registry, context, args, machine, agent: task.agent, deadline: task.deadlineAt ?? Infinity })
    } : undefined
    const candidate = await tools.done(claim, scope, checkVideo)
    await store.task(claim.taskID).then((task) => recordSubmission(store, task, checked)).catch(() => undefined)
    return candidate
  }
  const claimFor = (args, context) => {
    const claim = argsClaims.get(args)
    if (!claim || claim.sessionID !== context.sessionID || claim.assistantID !== context.messageID)
      throw new Error("Task tool execution lacks its exact admitted native claim")
    context.abort?.throwIfAborted()
    return claim
  }
  return hooks({
    tools: {
      workflow_conflict_remove: tool({ description: "Delete a recorded conflicted file when resolving the current verified private rebase requires deletion. The root broker stages and continues after your final response.",
        args: { filePath: tool.schema.string() }, async execute(args, context) { return JSON.stringify(await tools.remove(claimFor(args, context), args.filePath)) } }),
      workflow_task_commit: tool({ description: `Commit the current task's permitted changes in its private worktree after edits finish. Call alone or first in an exact commit-then-submission pair. Refuses nothing-to-commit; never changes the coordinator's tree. Each commit is a milestone main follows: write its message as what is done, what comes next, and the acceptance criteria it covers. A message of up to ${COMMIT_MESSAGE_LIMIT} characters is kept whole, body and trailers included.`,
        args: { message: tool.schema.string().min(1).max(COMMIT_MESSAGE_LIMIT).describe(`Subject line, then any body, footers and trailers: at most ${COMMIT_MESSAGE_LIMIT} characters`) }, async execute(args, context) {
          const claim = claimFor(args, context)
          const result = await tools.commit(claim, args.message)
          await store.task(claim.taskID).then((task) => recordMilestone(store, task, { commit: result.commit, message: args.message, files: result.files })).catch(() => undefined)
          // A 3D task's coder hears the review angles once, with the commit before it submits
          // (src/review-angles.js). Best effort: it never fails the commit.
          const angles = await loadRegistry(registry).catch(() => undefined)
            .then((loaded) => coderAngles(store, { taskID: claim.taskID, files: result.files, key: context.callID, settings: angleSettings(loaded) })).catch(() => undefined)
          // Files that can take an instance down get the evidence to gather, once per task (src/production-notes.js).
          const production = await commitNote(store, { taskID: claim.taskID, files: result.files ?? [], key: context.callID }).catch(() => undefined)
          return [JSON.stringify(result), angles, production].filter(Boolean).join("\n\n")
        } }),
      workflow_task_test: tool({ description: "Run the team test command on your committed worktree exactly as the merge gate does (team setup, then tests). Call it alone in its step once your work is committed and you believe it is done: a pass on this exact commit is reused by the gate instead of running again. Refuses uncommitted changes. Returns pass/fail, failing tests, the last output lines and durations." + (preview ? " With preview instead, look at a local page on your commit. NurelCode serves it, captures images and errors, then stops its own server. This skips tests." : ""),
        args: preview ? { preview: preview.optional() } : {}, async execute(args, context) {
          const claim = claimFor(args, context)
          if (args.preview === undefined) return JSON.stringify(await taskTest(claim, { signal: context.abort }))
          if (!preview) throw new Error("Task previews need the browser plugin.")
          return JSON.stringify(await taskTest(claim, { signal: context.abort, preview: preview.parse(args.preview), context }))
        } }),
      // The Blender plugin's tool, while it is ready. The run is bounded by the task's deadline too, and
      // its renders are recorded for this task. As for Bash, a long wait for a machine slot can outlast
      // the task's writable epoch. Its frozen asset targets ride in the run's environment (NURELCODE_ASSET).
      ...plugins.includes("blender") ? { workflow_blender: tool({ ...modules.blender.blenderTool(tool.schema), async execute(args, context) {
        const claim = claimFor(args, context)
        const task = await store.task(claim.taskID)
        const ready = async () => {
          if (await stopped(claim)) throw new Error("Not run: the task stopped accepting edits while Blender waited for a machine slot")
        }
        return modules.blender.blenderResponse(await modules.blender.runBlender({ workspace: store.workspace, directory: task.worktree, args, context, registry, machine,
          requester: "coder", agent: task.agent, brief: `${task.title}\n${task.prompt}`, deadline: task.deadlineAt ?? Infinity, ready, env: { ...process.env, ...assetEnv(task.snapshot) } }))
      } }) } : {},
      // The Godot plugin's tool, while it is ready: Godot runs on the task's worktree within its deadline,
      // check takes the task's changes first, and an export's shots are recorded for this task.
      ...plugins.includes("godot") ? { workflow_godot: tool({ ...modules.godot.godotTool(tool.schema), async execute(args, context) {
        const claim = claimFor(args, context)
        const task = await store.task(claim.taskID)
        const ready = async () => {
          if (await stopped(claim)) throw new Error("Not run: the task stopped accepting edits while Godot waited")
        }
        const result = await modules.godot.runGodot({ workspace: store.workspace, directory: task.worktree, args, context, registry, machine,
          requester: "coder", agent: task.agent, base: task.baseCommit, deadline: task.deadlineAt ?? Infinity, ready })
        if (templateNotices.has(context.sessionID)) return JSON.stringify(result)
        templateNotices.add(context.sessionID)
        return JSON.stringify({ ...result, templates: await modules.godot.templateHint() })
      } }) } : {},
      // The media plugins' tools, while each is ready: what they make goes into the task's worktree and is
      // recorded for this task, and a job waits no longer than the task's deadline. A model's job takes
      // minutes, so the task is checked again right before the result is written: one that stopped
      // accepting edits meanwhile gets nothing, and the tool says why.
      ...Object.fromEntries([["image", "workflow_image", "imageTool", "runImage"], ["video", "workflow_video", "videoTool", "runVideo"], ["video-edit", "workflow_video_edit", "videoEditTool", "runVideoEdit"], ["ffmpeg", "workflow_video_check", "videoCheckTool", "runVideoCheck"], ["ffmpeg", "workflow_video_compose", "composeTool", "runCompose"], ["mesh", "workflow_mesh", "meshTool", "runMesh"]]
        .filter(([id]) => plugins.includes(id)).map(([id, name, definition, run]) => [name, tool({ ...modules[id][definition](tool.schema, { capabilities: media[id], canDraw: plugins.includes("image") }), async execute(args, context) {
          const claim = claimFor(args, context)
          const task = await store.task(claim.taskID)
          const ready = async () => {
            const why = await stopped(claim)
            if (why) throw new Error(`Not written: the task stopped accepting edits while this ran (${why})`)
          }
          return JSON.stringify(await modules[id][run]({ workspace: store.workspace, directory: task.worktree, args, context, registry, machine, agent: task.agent, deadline: task.deadlineAt ?? Infinity, ready,
            ...id === "mesh" ? { canDraw: plugins.includes("image"), env: { ...process.env, ...assetEnv(task.snapshot) }, requester: "coder", findGate: plugins.includes("blender"), brief: `${task.title}\n${task.prompt}` } : {} }))
        } })])),
      // The project's image library: a coder finds and looks at the images agents saw, and has its
      // visual work checked by a vision model outside its conversation (the check is kept on the images).
      workflow_image_find: tool({ ...imageFindTool(tool.schema), async execute(args, context) {
        claimFor(args, context)
        return runImageFind({ workspace: store.workspace, registry, args })
      } }),
      workflow_image_view: tool({ ...imageViewTool(tool.schema), async execute(args, context) {
        claimFor(args, context)
        return runImageView({ workspace: store.workspace, registry, args, context })
      } }),
      workflow_image_check: tool({ ...imageCheckTool(tool.schema), async execute(args, context) {
        claimFor(args, context)
        return runImageCheck({ workspace: store.workspace, registry, args, context })
      } }),
      // The asset catalogue (src/asset-find.js, src/asset-use.js), registered at launch for byte-stable
      // schemas while Blender, which adapts the imports, is offered: a coder searches it for an asset its
      // task froze, and imports a candidate into the asset's frozen file within the task's deadline. An
      // import fetches and adapts for minutes, so the task is checked again before anything is written.
      // Admission spent one of the asset's bounded attempts (src/asset-attempts.js); the result says what is left.
      ...plugins.includes("blender") ? { workflow_asset_find: tool({ ...assetFindTool(tool.schema), async execute(args, context) {
        const claim = claimFor(args, context)
        const task = await store.task(claim.taskID)
        const frozen = frozenAsset(task.snapshot, args.asset)
        const { runAssetFind } = await import("./asset-find.js")
        return runAssetFind({ workspace: store.workspace, registry, plugins, args, target: frozen.target, file: frozen.file, attempts: await assetAttemptsLeft(store, task.snapshot, args.asset),
          context: { ...context, agent: task.agent } })
      } }),
      workflow_asset_use: tool({ ...assetUseTool(tool.schema), async execute(args, context) {
        const claim = claimFor(args, context)
        const task = await store.task(claim.taskID)
        const frozen = frozenAsset(task.snapshot, args.asset)
        const ready = async () => {
          const why = await stopped(claim)
          if (why) throw new Error(`Not written: the task stopped accepting edits while this ran (${why})`)
        }
        const { runAssetUse } = await import("./asset-use.js")
        return JSON.stringify(await runAssetUse({ workspace: store.workspace, directory: task.worktree, args, target: frozen.target, file: frozen.file, allowedFiles: frozenAssetFiles(task.snapshot.assets, args.asset),
          attempts: await assetAttemptsLeft(store, task.snapshot, args.asset), context, registry, machine,
          agent: task.agent, deadline: task.deadlineAt ?? Infinity, env: { ...process.env, ...assetEnv(task.snapshot) }, ready }))
      } }) } : {},
      // The project's lessons, read-only: a coder finds those its assignment had no room for.
      workflow_lessons: tool({ ...lessonsFindTool(tool.schema), async execute(args, context) {
        claimFor(args, context)
        return runLessonsFind(store.workspace, args)
      } }),
      workflow_task_tier_request: tool({ description: "Ask main to raise or lower this task's test tier (T0 docs or config, T1 small, T2 normal, T3 large or risky), with your reason. Main decides; keep working at the current tier meanwhile.",
        args: { tier: tool.schema.enum(TIERS), reason: tool.schema.string().min(1).max(2000) }, async execute(args, context) {
          claimFor(args, context)
          return JSON.stringify(await requestTier(store, await store.actor({ sessionID: context.sessionID, directory: input.directory }), args))
        } }),
      workflow_task_done: tool({ description: "Validate and submit the clean nonempty private task candidate for the coordinator to review. Call after a successful commit, alone or second in an exact commit-then-submission pair. Failed validation leaves editing available. The coordinator owns fixes and integration.",
        args: {}, async execute(args, context) {
          const claim = claimFor(args, context)
          const candidate = await submit(claim, await submittedScope(claim.taskID, args), false, context)
          // The submitted diff's tier, checked against the task's; never refuses the submission.
          await noteSubmission(store, claim.taskID, candidate).catch(() => undefined)
          const declined = await import("./asset-find-gate.js").then(async ({ declinedAssetsLines }) => declinedAssetsLines(store.workspace, (await store.task(claim.taskID)).snapshot)).catch(() => [])
          return JSON.stringify(declined.length ? { ...candidate, declinedAssets: declined } : candidate)
        } }),
      workflow_review_request: tool({ description: `Submit this task's clean committed nonempty candidate and queue an enabled read-only reviewer. Call after a successful commit, alone or second in an exact commit-then-submission pair. Validates before freezing editing. Returns immediately with the review id; finish this turn while the review runs. Repeating it adopts the same active candidate/reviewer without another round or edit grant; a missing execution can start the existing review. Leave reviewer out and NurelCode picks one (this task's earlier reviewer, else one with room)${reviewers.length ? `; enabled reviewers: ${reviewers.join(", ")}` : ""}.`,
        args: { reviewer: tool.schema.string().min(1).max(48).optional(), ...scopeArgs(tool.schema) }, async execute(args, context) {
          const claim = claimFor(args, context)
          const plan = reviewPlans.get(args)
          if (!plan) throw new Error("Review request lacks its exact admitted preflight")
          const candidate = await submit(claim, await submittedScope(claim.taskID, args), true, context)
          if (plan.direct) {
            const started = await plan.driver.direct({ sessionID: context.sessionID, directory: input.directory },
              { taskID: claim.taskID, candidate, writeEpoch: claim.writeEpoch ?? 0 })
            await noteSubmission(store, claim.taskID, candidate).catch(() => undefined)
            return JSON.stringify({ ...started, note: "No reviewer is enabled; submitted straight to the exact-candidate test gate." })
          }
          const requested = await plan.driver.request({ sessionID: context.sessionID, directory: input.directory },
            { taskID: claim.taskID, reviewer: args.reviewer, candidate, writeEpoch: claim.writeEpoch ?? 0, prepared: plan.prepared })
          await noteSubmission(store, claim.taskID, candidate).catch(() => undefined)
          const declined = await import("./asset-find-gate.js").then(async ({ declinedAssetsLines }) => declinedAssetsLines(store.workspace, (await store.task(claim.taskID)).snapshot)).catch(() => [])
          return JSON.stringify(declined.length ? { ...requested, declinedAssets: declined } : requested)
        } }),
    },
    beforeTool: async (call, output) => {
      // Count attempts BEFORE any possible refusal. Its error event must not
      // release an earlier successful execution with a reusable identity.
      if (attempts.has(attemptKey(call))) ambiguous.add(attemptKey(call))
      attempts.add(attemptKey(call))
      // The runtime drops arguments a tool does not take before it runs; these are refused by name instead.
      const refusal = call.tool === "workflow_blender" && plugins.includes("blender") ? modules.blender.blenderArgsRefusal(output.args)
        : call.tool === "workflow_godot" && plugins.includes("godot") ? modules.godot.godotArgsRefusal(output.args) : undefined
      if (refusal) throw new Error(refusal)
      if (argsClaims.has(output.args)) throw new Error("Task tool args already belong to an admitted execution")
      // A command sent again with the priority prefix it ran with is checked as written.
      if (heavy && call.tool === SHELL_TOOL) output.args.command = plainCommand(output.args.command)
      if (call.tool === SHELL_TOOL) {
        const managed = managedToolSearch(output.args.command, plugins)
        if (managed === "browser") throw new Error("Skipped browser installation search. Use the task preview or request a browser check at review.")
        if (managed === "ffmpeg") throw new Error("Skipped FFmpeg installation search. Use workflow_video_compose or workflow_video_check.")
        if (managed === "blender") throw new Error(`Skipped broad filesystem search. ${modules.blender.BLENDER_LOOKUP} Run other commands separately.\n${await modules.blender.helperSignatures()}`)
        if (managed === "godot") throw new Error(`Skipped broad filesystem search. ${await modules.godot.templateHint()} Run other commands separately.`)
      }
      const shell = transcript.shellCommand(call.tool, output.args)
      const guarded = shell ? await guardShell(call, shell, output.args) : undefined
      if (guarded?.caution) cautions.set(output.args, guarded.caution)
      const claim = await tools.admit({ sessionID: call.sessionID, directory: input.directory }, { ...call, args: output.args }).catch(async (error) => {
        if (guarded?.actionID) await refusedProductionStep(production, guarded.actionID, error.message).catch(() => undefined)
        // A write refused outside the task's paths is evidence of scope drift.
        if (SCOPE_REFUSAL.test(error.message ?? "")) await store.actor({ sessionID: call.sessionID, directory: input.directory })
          .then((actor) => actor.role === "coder" && (noteRefusal(actor.taskID, error.message), watch(actor.taskID))).catch(() => undefined)
        // An admission refusal reaches the coder as a tool error, like its tools' own (src/plugin-api.js).
        throw internalProblem(error)
      })
      // Refusals and pacing run after admission. Their exact execution must be
      // registered before either can fail, including when cleanup needs a retry.
      argsClaims.set(output.args, claim)
      const group = pending.get(key(claim)) ?? new Map()
      group.set(claim.token, claim)
      pending.set(key(claim), group)
      try {
        if (call.tool === SHELL_TOOL) {
          const refusal = await fullSuiteRefusal(store, await store.task(claim.taskID), output.args.command)
          if (refusal) throw new Error(refusal)
          if (heavy) await paced(claim, output.args)
        }
      } catch (error) {
        if (guarded?.actionID) await refusedProductionStep(production, guarded.actionID, error.message).catch(() => undefined)
        await heavy?.after(output.args).catch((cleanup) => { error.message += `; machine cleanup failed: ${cleanup.message}` })
        await finish(claim).then(() => argsClaims.delete(output.args), (cleanup) => { error.message += `; task claim cleanup failed: ${cleanup.message}` })
        throw error
      }
      const signature = JSON.stringify([call.tool, output.args])
      watched.set(watchKey(call), { taskID: claim.taskID, tool: call.tool, signature, label: callLabel(call.tool, output.args) })
      if (guarded?.actionID) steps.set(watchKey(call), guarded.actionID)
      noteActivity(claim.taskID, "tool-start", watchKey(call))
      await store.task(claim.taskID).then((task) => noteCall(claim.taskID, { signature, label: callLabel(call.tool, output.args) }, task.counters.modelRequests)).catch(() => undefined)
    },
    afterTool: async (call, output) => {
      const claim = argsClaims.get(call.args)
      if (!claim || claim.sessionID !== call.sessionID || claim.callID !== call.callID) throw new Error("Task tool completion differs from its admitted execution")
      try { await heavy?.after(call.args) } finally {
        await finish(claim)
        argsClaims.delete(call.args)
        await ended(call, output)
      }
      if (call.tool === SHELL_TOOL && output?.metadata?.exit === 0 && typeof output.output === "string"
        && call.args.command.includes("|") && /\b(?:test|pytest|vitest|jest|tsc|build|lint|typecheck|check)\b/.test(call.args.command)) {
        const { hasPipeline, hasPipefailEnabled } = await import("./goal-recheck.js")
        if (hasPipeline(call.args.command) && !hasPipefailEnabled(call.args.command))
          output.output += "\n\n[Verification] Exit 0 is for the last pipeline stage. Check the original result before claiming success. Save the full log once and inspect it without rerunning the suite."
      }
      // A step worth a second look is said once per task and kind, with the result of the first.
      const caution = cautions.get(call.args)
      if (caution && typeof output?.output === "string" && !reminded.has(`${claim.taskID}:${caution.category}`)) {
        reminded.add(`${claim.taskID}:${caution.category}`)
        output.output = `${output.output}\n\n[Production guard] ${caution.reason}. Worth a second look before steps like it.`
      }
      // A command of this coder's that the memory guard stopped (src/memory-guard.js) is said once, with
      // its next result, the stopped call's own. Told only that it was killed, coders on one project ran
      // a python3.13 of 50-60 GB nineteen times in ninety minutes.
      if (typeof output?.output === "string") for (const stop of takeStops({ session: call.sessionID, folder: input.directory }))
        output.output = `${output.output}\n\n[Memory guard] NurelCode stopped your command${stop.command ? ` \`${stop.command.slice(0, 300)}\`` : ""} with its whole process group: it ${stop.why}. It stops again the same way, so do not run it again as it is. Do the work in smaller parts instead: fewer files, frames or rows per run, each part's results written out as it finishes rather than kept in memory, and one small part first to see how much memory it takes.`
    },
    onEvent: async (raw) => {
      const current = event(raw)
      if (current?.kind !== EVENTS.partUpdated) return
      const part = current.part
      await heavy?.settled(part)
      if (part?.type !== "tool" || !["completed", "error"].includes(part.state?.status)) return
      // A held call that ended (the user stopped the turn, the runtime cut it off) waits no longer.
      holds.get(watchKey(part))?.abort(new Error("The call ended while it waited for its production review"))
      // A call that failed or was interrupted never reaches afterTool.
      if (part.state.status === "error") await ended(part, part.state.metadata?.interrupted === true ? { interrupted: true } : { error: true })
      // Cleanup marks still-running tools interrupted after waiting only 250ms.
      // That event does not prove their writes stopped; keep those claims held.
      if (part.state.metadata?.interrupted === true) return
      const execution = `${part.sessionID}\0${part.messageID}\0${part.tool}\0${part.callID}`
      const group = pending.get(execution)
      if (ambiguous.has(attemptKey(part)) || group?.size !== 1) return
      await finish(group.values().next().value)
    },
  })

  // A call ended: its result for main's supervision, which then looks at the coder.
  async function ended(call, output) {
    const seen = watched.get(watchKey(call))
    if (!seen) return
    watched.delete(watchKey(call))
    // A production step's record says how it ended; one cut off mid-run may have happened (unknown).
    const step = steps.get(watchKey(call))
    steps.delete(watchKey(call))
    if (step) await finishProductionStep(production, step, { interrupted: output?.interrupted === true, failed: output?.error === true || transcript.toolFailed(seen.tool, output),
      exit: Number.isInteger(output?.metadata?.exit) ? output.metadata.exit : null }).catch(() => undefined)
    noteActivity(seen.taskID, "tool-end", watchKey(call))
    if (output?.interrupted) return
    const tests = seen.tool === "workflow_task_test" ? parsed(output?.output) : undefined
    const failed = output?.error === true || transcript.toolFailed(seen.tool, output) || tests?.passed === false
    const key = tests?.failing?.length ? `tests:${tests.failing.slice().sort().join(",")}` : seen.signature
    const requests = await store.task(seen.taskID).then((task) => task.counters.modelRequests, () => undefined)
    if (requests === undefined) return
    noteResult(seen.taskID, { key, label: tests?.failing?.length ? `workflow_task_test (failing: ${tests.failing.slice(0, 3).join(", ")})` : seen.label, failed,
      wrote: !failed && (transcript.writesFiles(seen.tool) || MAKES.includes(seen.tool)) }, requests)
    await watch(seen.taskID)
  }
}

// What a submission may declare (src/team-submission.js): what it ships, and the gaps it leaves.
// Only on workflow_review_request, the tool coders submit with: the schema stays short, and
// declaredScope says every rule when it refuses.
// The registry's enabled reviewers, in its order.
function enabledReviewers(registry) {
  return Object.entries(registry.specialists ?? {}).filter(([, specialist]) => specialist.enabled && agentRole(specialist) === "reviewer").map(([id]) => id)
}

function scopeArgs(schema) {
  return {
    shipped: schema.array(schema.string()).optional(),
    gaps: schema.array(schema.object({ id: schema.string(), reason: schema.string(), kind: schema.enum(GAP_KINDS) })).describe("Item IDs not shipped, with why").optional(),
  }
}

const SCOPE_REFUSAL = /outside its permission scope: |reserved git\/runtime state|in the main checkout|escapes its worktree/
// NurelCode's tools that write what they make into the worktree.
const MAKES = ["workflow_blender", "workflow_godot", "workflow_image", "workflow_video", "workflow_video_edit", "workflow_video_compose", "workflow_mesh", "workflow_asset_use"]

function parsed(text) {
  if (typeof text !== "string") return
  try { return JSON.parse(text.split("\n\n")[0]) } catch { return undefined }
}
