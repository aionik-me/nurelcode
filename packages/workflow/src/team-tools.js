import { FILE_EDIT_TOOLS, INSPECTION_TOOLS, SHELL_TOOL } from "./engine/index.js"
import { randomUUID } from "node:crypto"
import { realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { pluginHome } from "./plugins/homes.js"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { setTimeout as delay } from "node:timers/promises"
import { checkShellLaunch } from "./shell-workdir.js"
import { alive, processMark, HOST } from "./lock.js"
import { commitTask, matchesTaskPattern, outsideWorktree, prepareTaskCandidate, runGit, taskCandidate, taskPath, taskScratch, verifyPinnedCandidate } from "./team-worktree.js"
import { readTaskBase } from "./team-base-record.js"
import { openTaskRebase, taskRebaseOperations } from "./team-rebase-record.js"
import { activeConflictInput } from "./team-conflict-record.js"
import { commandSegments, plainCommand, simpleCommands } from "./machine-pool.js"
import { MACHINE_COMMANDS, PRIVILEGED } from "./permissions.js"
import { logTeam } from "./team-log.js"
import { checkedBudget, taskLimitText, toolBudget, TOOLS_REFUSED } from "./team-budget.js"
import { spendAssetAttempt } from "./asset-attempts.js"
import { frozenAssetFiles, variantFile } from "./asset-tools.js"
import { escapeRegExp } from "./escape-regexp.js"
import { ENDED } from "./task-states.js"

const WRITABLE = new Set(["running", "fixing"])
// A task that never started or has ended: nothing of it runs.
const NOT_RUNNING = new Set(["queued", ...ENDED])
const RESEARCH = new Set(INSPECTION_TOOLS)
const READ = new Set([...RESEARCH, "workflow_inbox", "workflow_image_view", "workflow_image_find", "workflow_image_check", "workflow_lessons", "workflow_asset_find"])
// The media plugins' tools, and the asset import, write what they make into the worktree.
const MEDIA = ["workflow_image", "workflow_video", "workflow_video_edit", "workflow_video_compose", "workflow_video_check", "workflow_mesh", "workflow_asset_use"]
// apply_patch is the runtime's file tool in place of edit and write for GPT-family models.
// The shell, which a plan task's coder keeps to read and run checks.
const MUTATE = new Set([...FILE_EDIT_TOOLS, SHELL_TOOL, "workflow_conflict_remove", "workflow_task_test", "workflow_blender", "workflow_godot", ...MEDIA])
const SUBMIT = new Set(["workflow_task_done", "workflow_review_request"])
// Committing and submitting finish the work, so they are never refused for budget; workflow_task_test
// shares the exclusive barrier to serialize git write-tree against mutating tools, but stays budgeted.
const FINISH = new Set(["workflow_task_commit", ...SUBMIT])
const EXCLUSIVE = new Set([...FINISH, "workflow_task_test"])
const SUPPORTED = new Set([...READ, ...MUTATE, ...EXCLUSIVE, "workflow_message", "workflow_task_tier_request"])
const ADOPTABLE = new Set(["waiting-review", "reviewing", "approved", "testing", "ready"])
// What a plan task's coder may not do (src/task-profiles.js): it changes nothing and submits nothing;
// Bash stays, to read and run checks, and its effects never leave its worktree.
const PLAN_REFUSED = new Set([...MUTATE, ...EXCLUSIVE].filter((tool) => tool !== SHELL_TOOL))
const PLAN_REFUSAL = "Not run: this is a plan task, which changes no files and submits nothing. Investigate with read, grep, glob and Bash, then end your turn with your plan as your final reply; NurelCode hands it to the tasks that build from it."
const adoptingReview = (task, tool) => tool === "workflow_review_request" && task.candidate
  && (task.state === "waiting-review" || task.reviewID) && ADOPTABLE.has(task.state)
const TOKEN = /^[a-f0-9]{32}$/
const ID = /^[\w-]{1,200}$/
const held = new Map()
const live = (claim) => claim.pid === process.pid ? held.get(claim.token)?.taskID === claim.taskID : alive(claim.pid)

// Short, durable per-execution claims exclude commit/done from already admitted
// writes. These are independent of model permits: no inference slot is held
// while Git commits or a local tool executes. Allowed Bash is not an OS sandbox.
export function createTaskTools({ store, runner, nativeToolEvidence, reviewPreflight, drainMs = 30000 }) {
  if (typeof nativeToolEvidence !== "function") throw new Error("Task tools require native execution evidence")
  if (!Number.isSafeInteger(drainMs) || drainMs < 1) throw new Error("Invalid task tool drain bound")
  const claims = (taskID) => store.records(`tool-claims/${taskID}`)
  const gates = store.records("tool-gates")
  const successfulCommits = new Set()
  // Only the latest locally executed and fully released commit per task. A
  // replacement process has no proof and cannot adopt an interrupted pair.
  const completedCommits = new Map()
  const validClaim = (claim, taskID, token) => {
    if (!claim || claim.version !== 1 || claim.taskID !== taskID || claim.token !== token || !TOKEN.test(token)
      || !Number.isSafeInteger(claim.pid) || claim.pid <= 0 || !Number.isSafeInteger(claim.at)
      || ![claim.sessionID, claim.callID, claim.assistantID, claim.userID].every((id) => ID.test(id ?? ""))
      || claim.writeEpoch !== undefined && (!Number.isSafeInteger(claim.writeEpoch) || claim.writeEpoch < 0)
      || !SUPPORTED.has(claim.tool) || claim.mutating !== MUTATE.has(claim.tool))
      throw new Error("Damaged task tool execution claim")
    return claim
  }
  const gate = async (taskID) => {
    const record = await gates.read(`${taskID}.json`)
    if (!record || record.barrier === null && record.version === 1) return
    if (record.version !== 1) throw new Error("Damaged task tool gate version")
    const barrier = validClaim(record.barrier, taskID, record.barrier?.token)
    if (!EXCLUSIVE.has(barrier.tool)) throw new Error("Damaged task tool barrier")
    if (!live(barrier)) { await gates.write(`${taskID}.json`, { version: 1, barrier: null }); return }
    return barrier
  }
  const active = async (taskID) => {
    const folder = claims(taskID)
    const records = []
    // Validate every claim before pruning any: damage must not look like death.
    for (const name of await folder.list({ namesOnly: true })) {
      const record = await folder.read(name)
      records.push(validClaim(record, taskID, name.slice(0, -5)))
    }
    const result = []
    for (const record of records) {
      if (live(record)) result.push(record)
      else await unlink(taskID, record.token)
    }
    return result
  }
  const unlink = async (taskID, token) => {
    const folder = path.join(store.directory, "tool-claims", taskID)
    if (await realpath(folder).catch((error) => { if (error.code === "ENOENT") return folder; throw error }) !== folder)
      throw new Error("Task tool claim directory escaped its workspace")
    await rm(path.join(folder, `${token}.json`), { force: true })
  }
  const scope = async (task, tool, args) => {
    if (task.snapshot.goal?.swarm?.question && !RESEARCH.has(tool))
      throw new Error("Research is read-only. Inspect sources with read, grep and glob. Give Main the exact check for anything you cannot verify.")
    if (task.snapshot.work?.kind === "plan" && PLAN_REFUSED.has(tool)) throw new Error(PLAN_REFUSAL)
    if (MUTATE.has(tool) || EXCLUSIVE.has(tool)) {
      if (!WRITABLE.has(task.state)) {
        if (SUBMIT.has(tool) && task.state === "waiting-review"
          || adoptingReview(task, tool)) return
        throw new Error("Task editing is frozen; only a coordinator fix assignment can reopen it")
      }
    }
    const refusal = mainCheckoutRefusal(tool, args, store.workspace, task.worktree)
    if (refusal) throw new Error(refusal)
    if (["read", "write", "edit", "workflow_conflict_remove"].includes(tool)) await taskPath(task, args.filePath, { write: tool !== "read" })
    // Every file a patch adds, updates, deletes or moves to is checked as a write.
    if (tool === "apply_patch") for (const file of patchFiles(args.patchText)) {
      const elsewhere = mainCheckoutRefusal(tool, { filePath: file }, store.workspace, task.worktree)
      if (elsewhere) throw new Error(elsewhere)
      await taskPath(task, file, { write: true })
    }
    if (["glob", "grep", "list"].includes(tool)) await taskPath(task, args.path ?? ".")
    if (tool === "bash") {
      if (typeof args.command !== "string" || !args.command || args.command.includes("\0")) throw new Error("Invalid task Bash command")
      // The runtime refused these with its whole rule list; the scratch folder takes such work. A
      // worktree or scratch folder that is itself in a temporary folder stays the coder's.
      const temporary = TEMPORARY.flatMap((root) => commandPaths(args.command, root))
        .find((found) => ![task.worktree, taskScratch(task)].some((folder) => inside(folder, found)))
      if (temporary) throw new Error(outsideWorktree(task, temporary))
      // Recorded in the team log too: a coder that keeps trying shows the user a permission at work.
      const git = await coderGitRefusal(args.command, path.resolve(task.worktree, await taskPath(task, args.workdir ?? ".")))
      if (git) {
        await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail: `Refused a git command from ${task.agent}: ${args.command.slice(0, 300)}` })
        throw new Error(git)
      }
      // Nobody can approve a coder's sudo or system-wide install during its task: refused, unless main
      // granted this task system commands (workflow_task_paths system_commands, which asks the user).
      const system = coderSystemRefusal(args.command) ?? coderInitRefusal(args.command, path.resolve(task.worktree, await taskPath(task, args.workdir ?? ".")), task.worktree)
      if (system && (system.init || !await store.records("system-grants").read(`${task.id}.json`))) {
        await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail: `Refused a system command from ${task.agent}: ${args.command.slice(0, 300)}` })
        throw new Error(system.text)
      }
      const patterns = task.snapshot.permission.bash
      const permitted = patterns === null || patterns.some((pattern) => matchesTaskPattern(args.command, pattern)
        && [...new Set(";&|<>$`()\n\r")].every((character) => args.command.split(character).length <= pattern.split(character).length))
      if (!permitted) throw new Error("Task Bash command is outside its frozen permission scope; shell operators require explicit policy")
      await checkShellLaunch(task.worktree, args)
    }
    // A Blender script runs arbitrary Python, so a coder whose Bash is limited needs a rule for it
    // (such as "blender *"); the script and what it writes stay within the task's paths.
    // An inline script is saved to its path, which the task must be able to write, or runs from a
    // scratch copy outside the worktree; path alone names the file to run (src/plugins/blender/run.js).
    if (tool === "workflow_blender") {
      const script = (await import("./plugins/blender/run.js")).scriptFile(args)
      if (script !== undefined) await taskPath(task, script, { write: true })
      const outputs = []
      for (const file of Array.isArray(args.outputs) ? args.outputs : []) outputs.push({ raw: file, relative: await taskPath(task, file, { write: true }) })
      frozenModelOutputs(task, outputs)
      const patterns = task.snapshot.permission.bash
      if (patterns !== null && !patterns.some((pattern) => matchesTaskPattern(`blender ${script ?? "inline-script.py"}`, pattern)))
        throw new Error(`This task's Bash policy does not allow Blender scripts (it would need a rule such as "blender *"); ask the coordinator with workflow_message`)
    }
    // Godot runs the project's own code (a script, its scenes, its tests), so a coder whose Bash is
    // limited needs a rule for it (such as "godot *"); the project and a script file are read within
    // the task's paths, and an inline script runs from a scratch copy outside the worktree. What Godot
    // writes is held to those paths when the task commits. Reading a scene runs nothing.
    if (tool === "workflow_godot") {
      // A script is read where workflow_godot reads it: res:// in the project folder, else from the worktree.
      const file = typeof args.script === "string" && !args.script.includes("\n") ? args.script : undefined
      const script = file?.startsWith("res://") ? typeof args.path === "string" ? path.join(args.path, file.slice(6)) : undefined : file
      for (const file of [args.path, script].filter((item) => typeof item === "string")) await taskPath(task, file)
      const patterns = task.snapshot.permission.bash
      if (args.action !== "scene" && patterns !== null && !patterns.some((pattern) => matchesTaskPattern(`godot ${args.action ?? "check"}`, pattern)))
        throw new Error(`This task's Bash policy does not allow Godot runs (it would need a rule such as "godot *"); ask the coordinator with workflow_message`)
    }
    // An imported asset (or its sibling variant) lands at its frozen file, with its record beside it, within the task's paths.
    if (tool === "workflow_asset_use") {
      const targets = task.snapshot.assets?.targets
      const frozenIds = Object.keys(targets ?? task.snapshot.assets?.files ?? {})
      const baseFile = task.snapshot.assets?.files?.[args.asset]
      if (typeof baseFile !== "string") {
        if (!frozenIds.length) throw new Error(`This task has no frozen asset ${args.asset}: ask main (workflow_message) to start the 3D work with workflow_task_start assets: [ids], or build without a target`)
        throw new Error(`This task has no frozen asset ${args.asset}; its assets: ${frozenIds.join(", ")}. A running task keeps the assets it froze; ask main with workflow_message to plan it with workflow_asset_plan and start a continuation (continue_from, assets listing every id). Do not copy a model to another name; the gate refuses it.`)
      }
      const targetFile = args.variant !== undefined ? variantFile(baseFile, args.variant) : baseFile
      const allowed = frozenAssetFiles(task.snapshot.assets, args.asset)
      const normalizedTarget = targetFile.replaceAll("\\", "/").replace(/^\.\//, "")
      if (allowed.length && !allowed.includes(normalizedTarget)) {
        if (allowed.length <= 1) throw new Error(`Not run: ${args.asset} is planned as a single model (${baseFile}); ask main to plan variants (workflow_asset_plan with variants: N) to import extra variant files.`)
        throw new Error(`Not run: ${targetFile} is not one of ${args.asset}'s ${allowed.length} frozen variant paths (${allowed.join(", ")}); ask main to update variants in workflow_asset_plan.`)
      }
      for (const written of [targetFile, `${targetFile}.asset.json`]) await taskPath(task, written, { write: true })
    }
    // A generated file lands within the task's paths; the picture a video or model starts from is read there.
    if (MEDIA.includes(tool)) {
      if (tool === "workflow_video_check") await taskPath(task, args.file)
      if (args.output !== undefined) {
        const relative = await taskPath(task, args.output, { write: true })
        if (tool === "workflow_mesh") frozenModelOutputs(task, [{ raw: args.output, relative }])
      }
      for (const file of [args.input_reference, args.image].filter((item) => item !== undefined)) await taskPath(task, file)
    }
  }
  const conflictScope = async (task, admission, tool, args) => {
    if (!MUTATE.has(tool) && !EXCLUSIVE.has(tool)) return
    const open = (await taskRebaseOperations(store, task.id)).filter(openTaskRebase)
    if (!open.length) {
      if (tool === "workflow_conflict_remove") throw new Error("File removal requires a verified private rebase conflict")
      return
    }
    const source = await activeConflictInput(store, task, admission)
    if (open.length !== 1 || open[0].id !== source.operation.id || EXCLUSIVE.has(tool) || ["bash", "workflow_task_test", "workflow_blender", "workflow_godot", ...MEDIA].includes(tool))
      throw new Error("Root broker owns Git, commit and submission until the conflict repair finishes")
    for (const file of tool === "apply_patch" ? patchFiles(args.patchText) : [args.filePath])
      if (!source.intent.payload.paths.includes(await taskPath(task, file, { write: true })))
        throw new Error("Conflict repair may edit only its recorded conflicted paths")
  }
  const admit = async (identity, call) => {
    if (!ID.test(call?.callID ?? "") || !SUPPORTED.has(call?.tool) || !call.args || typeof call.args !== "object" || Array.isArray(call.args))
      throw new Error("Unsupported or invalid coder tool execution")
    const actor = await store.actor(identity)
    if (actor.role !== "coder") throw new Error("Only a coder may execute task tools")
    let evidence = await nativeToolEvidence(actor, call)
    if (!ID.test(evidence?.userID ?? "") || !ID.test(evidence?.assistantID ?? "")) throw new Error("Invalid native task tool evidence")
    if (evidence.predecessor !== undefined) {
      const original = evidence
      const until = Date.now() + drainMs
      // Do not reserve a gate or charge while waiting: the same-message commit
      // may not have started yet and must still be allowed to claim its gate.
      for (;;) {
        if (!SUBMIT.has(call.tool) || !ID.test(evidence.predecessor?.callID ?? "") || evidence.predecessor.callID === call.callID
          || typeof evidence.predecessor.completed !== "boolean" || evidence.userID !== original.userID
          || evidence.assistantID !== original.assistantID || evidence.predecessor.callID !== original.predecessor.callID)
          throw new Error("Paired commit predecessor changed before submission")
        const current = await runner.current(actor, evidence.userID)
        const task = await store.task(actor.taskID)
        if (Date.now() >= task.deadlineAt) throw new Error("Paired commit predecessor exceeded the original task deadline")
        const completed = completedCommits.get(task.id)
        if (evidence.predecessor.completed && completed?.sessionID === actor.sessionID && completed.assistantID === evidence.assistantID
          && completed.callID === evidence.predecessor.callID && completed.userID === evidence.userID
          && completed.writeEpoch === task.writeEpoch && completed.admissionID === current.id && !held.has(completed.token)) break
        if (Date.now() >= until) throw new Error("Paired commit predecessor has not completed and released; candidate was not published. Retry the submission alone in its own step.")
        await delay(25)
        evidence = await nativeToolEvidence(actor, call)
      }
    }
    const admission = await runner.current(actor, evidence.userID)
    const inspected = await runner.inspect(actor.taskID)
    const task = await store.task(actor.taskID)
    if ((MUTATE.has(call.tool) || EXCLUSIVE.has(call.tool)) && (admission.payload.writeEpoch ?? 0) !== task.writeEpoch)
      throw new Error("Task write epoch changed; a new fix admission is required before editing")
    await conflictScope(task, admission, call.tool, call.args)
    await scope(task, call.tool, call.args)
    const token = randomUUID().replaceAll("-", "")
    const claim = { version: 1, token, taskID: task.id, pid: process.pid, host: HOST, ...processMark(), at: Date.now(), sessionID: actor.sessionID,
      callID: call.callID, tool: call.tool, userID: evidence.userID, assistantID: evidence.assistantID, admissionID: admission.id, mutating: MUTATE.has(call.tool), writeEpoch: task.writeEpoch }
    const reserved = SUBMIT.has(call.tool)
    const verify = async (tx, charge, revision) => {
      const current = await tx.task(task.id)
      const owner = await store.records("runners").read(`${task.id}.json`)
      if (owner?.status !== "active" || owner.saveOnly || owner.token !== inspected.record?.token || owner.activeAdmissionID !== admission.id)
        throw new Error("Task tool admission lost its native runner owner")
      const adopting = adoptingReview(current, call.tool)
      const observing = READ.has(call.tool) && !WRITABLE.has(current.state)
      if (NOT_RUNNING.has(current.state) || current.deadlineAt === null || Date.now() >= current.deadlineAt) {
        if (charge && WRITABLE.has(current.state) && !adopting && !observing) await tx.transition(current.id, { revision: current.revision, state: "timed-out", phase: "ended", lastError: taskLimitText(current) })
        throw new Error(NOT_RUNNING.has(current.state) ? `Not run: the task is ${current.state}` : "Not run: the task's time limit passed")
      }
      // A budget is a checkpoint (src/team-budget.js): once this turn wrapped up or the task's tool
      // calls ran out, a call is refused and the turn's next request wraps it up. Committing and
      // submitting finish the work, so they are never refused for budget.
      if (charge && !adopting && !observing && !FINISH.has(call.tool)) {
        const budgets = store.records("budgets")
        const budget = toolBudget(current, checkedBudget(await budgets.read(`${task.id}.json`), current), `${admission.id}:${owner.token}`)
        if (budget.record) await budgets.write(`${task.id}.json`, budget.record)
        if (budget.refused) throw new Error(TOOLS_REFUSED)
      }
      if (revision !== undefined && current.revision !== revision) throw new Error("Task changed after review preflight; editing was not frozen")
      if ((MUTATE.has(call.tool) || EXCLUSIVE.has(call.tool)) && current.state !== task.state) throw new Error("Task edit state changed before tool admission")
      if ((MUTATE.has(call.tool) || EXCLUSIVE.has(call.tool)) && (admission.payload.writeEpoch ?? 0) !== current.writeEpoch)
        throw new Error("Task write epoch changed; a new fix admission is required before editing")
      await conflictScope(current, admission, call.tool, call.args)
      if (MUTATE.has(call.tool) || EXCLUSIVE.has(call.tool)) {
        const barrier = await gate(task.id)
        if (barrier && (!reserved || revision === undefined || barrier.token !== token)) throw new Error(`Task ${barrier.tool === "workflow_task_test" ? "test" : "commit/submission"} is draining earlier writes; retry after it settles`)
        if (reserved && revision !== undefined && barrier?.token !== token) throw new Error("Review preflight lost its exclusive submission gate")
      }
      // An asset find or import spends one of its asset's bounded attempts (src/asset-attempts.js) once
      // every other check passed, so a refused call spends none.
      if (charge) await spendAssetAttempt(tx, current, call.tool, call.args, { workspace: store.workspace, context: { sessionID: actor.sessionID, agent: current.agent } })
      // A crash between charging and publication wastes one budget unit; it
      // cannot execute an uncharged tool. Native work starts only after return.
      if (charge && !adopting && !observing) await tx.transition(current.id, { revision: current.revision, state: SUBMIT.has(call.tool) && WRITABLE.has(current.state) ? "waiting-review" : current.state,
        ...(SUBMIT.has(call.tool) && ["running", "fixing", "waiting-review"].includes(current.state) ? { phase: "waiting-review" } : {}), counters: { toolCalls: current.counters.toolCalls + 1 } })
    }
    await store.withStoreLock(async (tx) => {
      await verify(tx, !reserved)
      held.set(token, structuredClone(claim))
      if (EXCLUSIVE.has(call.tool)) await gates.write(`${task.id}.json`, { version: 1, barrier: claim })
      await claims(task.id).publish(`${token}.json`, claim)
    }, { operation: "tool.admit", taskID: task.id, sessionID: actor.sessionID }).catch(async (error) => {
      if (held.has(token)) await release(claim).catch((cleanup) => { error.message += `; tool admission cleanup failed: ${cleanup.message}` })
      throw error
    })
    if (!reserved) return claim
    try {
      await drain(claim)
      if (call.tool === "workflow_review_request") {
        if (typeof reviewPreflight !== "function") throw new Error("Review submission requires the coordinator's preflight driver")
        await reviewPreflight(actor, call)
      }
      const clean = await store.task(task.id)
      const candidate = await taskCandidate(store.workspace, clean)
      if (!candidate.files.length) throw new Error("Empty task candidate: no changes from the effective task base; implement and commit the task before submitting")
      if (clean.candidate) {
        await verifyPinnedCandidate(store.workspace, clean, clean.candidate)
        if (candidate.commit !== clean.candidate.writerCommit || candidate.tree !== clean.candidate.tree)
          throw new Error("Submitted writer candidate changed; assign an explicit fix and repeat review/tests")
      }
      // The native before hook may finish without execute ever starting. Keep
      // only the exclusive reservation here; done publishes charge+candidate
      // together while that reservation still excludes new writes.
      await store.withStoreLock((tx) => verify(tx, false, clean.revision), { operation: "tool.preflight", taskID: task.id, sessionID: actor.sessionID })
      return claim
    } catch (error) {
      await release(claim).catch((cleanup) => { error.message += `; preflight reservation cleanup failed: ${cleanup.message}` })
      throw error
    }
  }
  const owned = async (claim, { optional = false } = {}) => {
    const current = held.get(claim?.token)
    if (!current || !isDeepStrictEqual(current, claim)) throw new Error("Task tool claim has a different execution owner")
    const saved = await claims(claim.taskID).read(`${claim.token}.json`)
    // A cleanup may have removed the claim before its lock release failed.
    // Only the unchanged, locally retained execution may retry that cleanup.
    if (optional && saved === undefined) return current
    if (!isDeepStrictEqual(validClaim(saved, claim.taskID, claim.token), current)) throw new Error("Task tool claim identity changed")
    return saved
  }
  const release = async (claim) => {
    const saved = await store.withStoreLock(async () => {
      const saved = await owned(claim, { optional: true })
      const barrier = await gate(claim.taskID)
      if (barrier?.token === claim.token) await gates.write(`${claim.taskID}.json`, { version: 1, barrier: null })
      await unlink(claim.taskID, claim.token)
      return saved
    }, { operation: "tool.release", taskID: claim.taskID, sessionID: claim.sessionID })
    // Keep ownership and successful-commit evidence if any durable cleanup or
    // lock release failed. A later completion can retry this exact execution.
    if (successfulCommits.has(saved.token)) completedCommits.set(saved.taskID, saved)
    successfulCommits.delete(claim.token)
    held.delete(claim.token)
  }
  const drain = async (claim, { signal } = {}) => {
    if (!EXCLUSIVE.has(claim?.tool)) throw new Error("Drain requires an exclusive task tool claim")
    const until = Date.now() + drainMs
    for (;;) {
      signal?.throwIfAborted()
      await owned(claim)
      const running = await store.withStoreLock(() => active(claim.taskID), { operation: "tool.drain", taskID: claim.taskID, sessionID: claim.sessionID })
      if (!running.some((entry) => entry.token !== claim.token && entry.mutating)) return
      if (Date.now() >= until) throw new Error(claim.tool === "workflow_task_test"
        ? "Task test is waiting for an earlier write to finish; retry after it settles"
        : "Task submission is waiting for an earlier write to finish; candidate was not published")
      await delay(25, undefined, { signal }).catch((error) => { signal?.throwIfAborted(); throw error })
    }
  }
  const commit = async (claim, message) => {
    if (claim.tool !== "workflow_task_commit") throw new Error("Commit needs its exclusive task tool claim")
    await drain(claim)
    const task = await store.task(claim.taskID)
    if (!WRITABLE.has(task.state) || Date.now() >= task.deadlineAt || (claim.writeEpoch ?? 0) !== task.writeEpoch) throw new Error("Task is no longer writable in this write epoch")
    const result = await commitTask(store.workspace, task, message)
    successfulCommits.add(claim.token)
    return result
  }
  // scope: the submission's manifest (src/team-submission.js declaredScope), or undefined for a whole one.
  const done = async (claim, scope, checkVideo) => {
    if (!SUBMIT.has(claim.tool)) throw new Error("Submission needs its exclusive task tool claim")
    await drain(claim)
    const task = await store.task(claim.taskID)
    const adopting = adoptingReview(task, claim.tool)
    const publishing = SUBMIT.has(claim.tool) && WRITABLE.has(task.state)
    if (task.state !== "waiting-review" && !adopting && !publishing || Date.now() >= task.deadlineAt || (claim.writeEpoch ?? 0) !== task.writeEpoch) throw new Error("Task is no longer waiting for candidate submission in this write epoch")
    // Writer primitives validate this base with Git outside the metadata lock.
    // Capture its identity here for the final publication/adoption recheck,
    // without repeating the same full Git-chain validation in this wrapper.
    const base = await readTaskBase(store, task)
    if (task.candidate) {
      // A submitted candidate's manifest is frozen with it: another scope is another review claim.
      if (scope !== undefined && !isDeepStrictEqual(scope, task.candidate.scope)) throw new Error("This candidate was submitted with another declared scope, which is frozen with it; resubmit unchanged, or ask main for a fix round to change what it ships")
      await verifyPinnedCandidate(store.workspace, task, task.candidate)
      if ((await runGit(store.workspace, ["rev-list", "--parents", "-n", "1", task.candidate.commit])).toString().trim() !== `${task.candidate.commit} ${base.commit}`)
        throw new Error("Submitted candidate parent differs from the effective task base")
      const current = await taskCandidate(store.workspace, task)
      if (current.commit !== task.candidate.writerCommit || current.tree !== task.candidate.tree) throw new Error("Submitted writer candidate changed; assign an explicit fix and repeat review/tests")
      return store.withStoreLock(async (tx) => {
        const current = await tx.task(task.id)
        if (current.state !== "waiting-review" && !adoptingReview(current, claim.tool) || current.deadlineAt <= Date.now()
          || (claim.writeEpoch ?? 0) !== current.writeEpoch || !isDeepStrictEqual(current.candidate, task.candidate))
          throw new Error("Task candidate changed during submission adoption")
        if (!isDeepStrictEqual(await readTaskBase(store, current), base)) throw new Error("Task effective base changed during submission adoption")
        return current.candidate
      })
    }
    const candidate = await prepareTaskCandidate(store.workspace, task, { scope, checkVideo })
    await verifyPinnedCandidate(store.workspace, task, candidate)
    return store.withStoreLock(async (tx) => {
      const current = await tx.task(task.id)
      if (current.revision !== task.revision || current.state !== task.state || !["waiting-review", ...(publishing ? ["running", "fixing"] : [])].includes(current.state)
        || current.candidate || current.deadlineAt <= Date.now() || (claim.writeEpoch ?? 0) !== current.writeEpoch) throw new Error("Task changed while preparing its candidate")
      if (!isDeepStrictEqual(await readTaskBase(store, current), base)) throw new Error("Task effective base changed before candidate publication")
      // A submission is charged even past the tool budget: it finishes the work (src/team-budget.js).
      if (SUBMIT.has(claim.tool) && (await gate(task.id))?.token !== claim.token) throw new Error("Review publication lost its exclusive submission gate")
      // A new candidate supersedes what went wrong before it: findings it fixed, an interruption it resumed from.
      await tx.transition(current.id, { revision: current.revision, state: "waiting-review", phase: "waiting-review", candidate, reviewID: null, lastError: null,
        counters: { toolCalls: current.counters.toolCalls + 1 } })
      return candidate
    })
  }
  const remove = async (claim, filePath) => {
    const saved = await owned(claim)
    if (saved.tool !== "workflow_conflict_remove") throw new Error("Conflict removal lacks its exact native tool claim")
    const task = await store.task(saved.taskID)
    const admission = await store.records(`admissions/${task.id}`).read(`${(await runner.inspect(task.id)).record.activeAdmissionID}.json`)
    if (task.state !== "fixing" || task.writeEpoch !== saved.writeEpoch || Date.now() >= task.deadlineAt) throw new Error("Conflict removal epoch ended")
    await conflictScope(task, admission, saved.tool, { filePath })
    await rm(path.join(task.worktree, await taskPath(task, filePath, { write: true })), { force: true })
    return { removed: filePath }
  }
  // check: the task's own refusals of a call (its scope, frozen permissions and git rules), without
  // admitting it, for a decision that must come before admission (src/production-guard.js).
  return { admit, release, drain, commit, done, remove, check: scope }
}

// The runtime denies a main-checkout path with a generic external_directory message that
// never names the coder's own copy. Refuse first with the same path in the task worktree,
// so the coder reruns it knowingly. Other paths keep the runtime's and taskPath's policy;
// the team's .nurel state (worktrees included) and .git have no copy in a worktree.
export function mainCheckoutRefusal(tool, args, workspace, worktree) {
  const named = tool === "bash" ? [args?.workdir, ...commandPaths(args?.command, workspace)] : FILE_TOOLS.has(tool) ? [args?.filePath ?? args?.path] : []
  const found = named.filter((value) => typeof value === "string").map((value) => path.resolve(worktree, value))
    .find((resolved) => inside(workspace, resolved) && !inside(worktree, resolved) && ![".git", ".nurel"].includes(path.relative(workspace, resolved).split(path.sep)[0]))
  if (!found) return
  const copy = path.join(worktree, path.relative(workspace, found))
  return `\`${found}\` is in the main checkout, which coders never touch. Your copy is \`${copy}\`: ${tool === "bash"
    ? "run the same command there (bash `workdir` or `cd` into your worktree)." : "use that path instead."}`
}

// A reviewer only reads, and its folder is an exact checkout of the candidate: a main-checkout path
// in a read, glob, grep or list becomes the same path in that copy instead of the runtime's generic
// denial, which a background reviewer cannot answer and kept retrying. The argument to replace, or undefined.
export function mainCheckoutCopy(tool, args, workspace, copy) {
  const key = ["read"].includes(tool) ? "filePath" : ["glob", "grep", "list"].includes(tool) ? "path" : undefined
  const value = key && args?.[key]
  if (typeof value !== "string" || !path.isAbsolute(value)) return
  const resolved = path.resolve(value)
  if (!inside(workspace, resolved) || inside(copy, resolved) || [".git", ".nurel"].includes(path.relative(workspace, resolved).split(path.sep)[0])) return
  return { key, path: path.join(copy, path.relative(workspace, resolved)) }
}

const FILE_TOOLS = new Set(["read", "write", "edit", "apply_patch", "workflow_conflict_remove", "glob", "grep", "list"])

// The files an apply_patch call touches, as the runtime's patch parser reads its file headers (a
// header starts its line; a body line starts with +, - or a space, so it is never read as one).
// A patch that names no file is refused rather than passed on unchecked.
export function patchFiles(text) {
  if (typeof text !== "string" || !text.trim()) throw new Error("apply_patch needs patchText: *** Begin Patch, file sections, *** End Patch")
  const files = text.split(/\r\n|\r|\n/).flatMap((line) => [["*** Add File:", 13], ["*** Delete File:", 16], ["*** Update File:", 16], ["*** Move to:", 12]]
    .filter(([header]) => line.startsWith(header)).map(([, length]) => line.slice(length).trim()))
  if (!files.length || files.some((file) => !file)) throw new Error("apply_patch names no file to add, update, delete or move; use *** Add File: PATH, *** Update File: PATH or *** Delete File: PATH")
  return [...new Set(files)]
}
const inside = (parent, child) => child === parent || child.startsWith(`${parent}${path.sep}`)

// Declared worktree model outputs of workflow_blender and workflow_mesh must stay within the
// task's frozen asset file list (scratch outputs and non-model renders stay allowed).
function frozenModelOutputs(task, outputs) {
  const assets = task.snapshot.assets
  if (!assets?.files || !Object.keys(assets.files).length) return
  const allowed = new Set(Object.keys(assets.files).flatMap((id) => frozenAssetFiles(assets, id).map((item) => item.replaceAll("\\", "/").replace(/^\.\//, ""))))
  const scratch = taskScratch(task)
  for (const entry of outputs) {
    if (inside(scratch, path.resolve(task.worktree, entry.raw))) continue
    const normalized = entry.relative.replaceAll("\\", "/").replace(/^\.\//, "")
    if (!/\.(?:glb|gltf)$/i.test(normalized) || allowed.has(normalized)) continue
    throw new Error(`Not run: ${normalized} is outside this task's frozen asset path${allowed.size === 1 ? "" : "s"} (${[...allowed].join(", ")}). Ask main to plan variants (workflow_asset_plan with variants: N) or add the asset to workflow_asset_plan and start a fresh task.`)
  }
}

// The operating system's temporary folders: a coder's temporary work goes to its scratch folder instead.
const TEMPORARY = [...new Set(["/tmp", "/private/tmp", "/var/folders", "/private/var/folders", tmpdir()])]

// Absolute paths in Bash text that start at the workspace root, as in `cd /root/pkg && npm test`.
// A path must begin and end at a shell word boundary, so a sibling such as /root-other is not one.
function commandPaths(command, workspace) {
  if (typeof command !== "string") return []
  return [...command.matchAll(new RegExp(`(?<![^\\s'"\`=:;&|<>()])${escapeRegExp(workspace)}(?![^/\\s'"\`:;&|<>()])[^\\s'"\`:;&|<>()]*`, "g"))].map((match) => match[0])
}

// Git a coder never runs in its task worktree. The task branch is how NurelCode tracks the task (a
// coder that renamed its branch froze its task), and branches, tags and the stash are shared with the
// main checkout and every other worktree, so these are permissions the harness enforces, not rules
// asked of the model. Reading git stays free. The refusal says what to do instead, or undefined. It
// screens the Bash line as written: a git alias or a script that runs git is not seen. A program a
// variable or a command substitution names ($g push, $(command -v git) push) is screened as git.
export async function coderGitRefusal(command, directory) {
  // The ordinary file forms of checkout/reset need Git's answer: a branch may be called a.js,
  // and an extensionless tracked file is still a file. Only those ambiguous calls start Git.
  // The line is also read with each command substitution as one word, so one that names the program is seen there.
  for (const call of [...gitCalls(command, directory), ...gitCalls(command.replace(/\$\([^()]*\)|`[^`]*`/g, "$_"), directory)]) {
    if (call.options.some((arg) => ["--help", "--version"].includes(arg))) continue
    const refused = Object.hasOwn(GIT_RULES, call.args[0] ?? "") ? await GIT_RULES[call.args[0]](call.args.slice(1), call) : undefined
    if (refused) return `Not run: \`${call.text.slice(0, 160)}\` ${refused[0]}. Coders never create, rename, delete or switch branches, move HEAD or rewrite the task branch: the task branch is how NurelCode tracks this task, and changing it freezes the task; branches, tags and the stash are shared with the main checkout. Reading git stays free (status, diff, log, show). ${refused[1] ?? "Commit your work with workflow_task_commit; if the work needs another branch or a separate change, ask main with workflow_message."}`
  }
}

/**
 * A Bash line's command that runs as another user or changes the machine rather than the project (main's
 * asks, src/permissions.js MACHINE_COMMANDS), seen through the wrappers that run it (assignments, env,
 * command, exec, nohup, time, nice, timeout, xargs, an absolute path, sh -c, eval, find -exec) and the
 * nice prefix: { text } with what the coder does instead, or undefined. A program a variable names, an
 * alias or a script file is not seen.
 */
export function coderSystemRefusal(command) {
  const found = machineCalls(plainCommand(command)).find((line) => systemRule(line))
  if (!found) return
  const rule = systemRule(found)
  return { text: `Not run: \`${found.join(" ").slice(0, 160)}\` ${PRIVILEGED.includes(rule) ? "runs with another user's privileges" : "changes the machine rather than the project"} (${rule}), which a coder never does: nobody can approve it during a task. Install what the task needs project-locally instead (npm install without -g, a .venv, the project's own tools), or tell main with workflow_message that the task needs it; main can grant it for this task.` }
}

// Redirect whole-machine lookups of managed tools. Leave project searches and other finds alone.
export function managedToolSearch(command, plugins) {
  if (typeof command !== "string" || !plugins.length) return
  if (!/\b(?:ls|which|command|find)\b/.test(command)) return
  const line = plainCommand(command).trim()
  const lookup = /^(?:which|command\s+-v)\s+(godot4?|blender)(?:\s+2>\/dev\/null)?$/.exec(line)
  if (lookup) {
    const id = lookup[1] === "godot4" ? "godot" : lookup[1]
    if (plugins.includes(id)) return id
  }
  if (/^ls\s/.test(line)) {
    const managed = managedInventory(line, plugins)
    if (managed) return managed
  }
  if (!command.includes("find")) return
  for (const [program, root, ...args] of machineCalls(command)) {
    if (program !== "find" || !["/", "~", "~/", "$HOME", "$HOME/", "${HOME}", "${HOME}/"].includes(root)) continue
    const names = args.filter((word, index) => ["-name", "-iname"].includes(args[index - 1])).map((word) => word.toLowerCase().replaceAll("*", ""))
    if (plugins.includes("blender") && names.some((name) => ["nurel_bpy", "nurel_bpy.py", "blender", "blender.app"].includes(name))) return "blender"
    if (plugins.includes("godot") && names.some((name) => ["godot", "godot4", "godot.app", "export_templates", "web_nothreads", "web_nothreads_debug.zip", "web_nothreads_release.zip"].includes(name))) return "godot"
  }
}

// Recognize only complete inventory commands. Mixed commands retain all
// normal permission checks. No user shell input is rewritten or executed here.
function managedInventory(line, plugins) {
  const roots = new Set([pluginHome(""), "~/.local/share/nurelcode", "$HOME/.local/share/nurelcode", "${HOME}/.local/share/nurelcode"])
  let found
  for (const segment of line.split(/;|&&|\n/)) {
    const match = /^ls(?:[ \t]+-[alhdA]+)*[ \t]+(.+?)(?:[ \t]+2>\/dev\/null)?(?:[ \t]*\|[ \t]*head(?:[ \t]+-(?:n[ \t]*)?\d+)?)?$/.exec(segment.trim())
    if (!match) return
    const folder = match[1].replace(/^"([^"]+)"$|^'([^']+)'$/, "$1$2").replace(/\/$/, "")
    if (roots.has(folder)) continue
    if (!roots.has(path.dirname(folder))) return
    const name = path.basename(folder)
    const id = name === "browsers" ? "browser" : name
    if (!["godot", "blender", "browser", "ffmpeg"].includes(id) || !plugins.includes(id)) return
    found ??= id
  }
  return found
}

// The words of each command a Bash line runs, its wrappers peeled off, as gitCalls reads lines.
function machineCalls(command) {
  return commandSegments(command).flatMap((segment) => peeled(shellWords(segment)))
}

// The commands a command's words run: its own, past the wrappers before it, and those a shell, eval,
// xargs or find runs from its arguments. A privileged program stops the peeling: it is what is refused.
function peeled(line) {
  if (!line.length) return []
  if (/^[A-Za-z_]\w*=/.test(line[0])) return peeled(line.slice(1))
  const name = path.basename(line[0])
  if (PRIVILEGED.some((rule) => rule.split(" ")[0] === name)) return [[name, ...line.slice(1)]]
  const options = (rest, valued = []) => rest.findIndex((word, index) => !word.startsWith("-") && !valued.includes(rest[index - 1]))
  const after = (valued) => { const start = options(line.slice(1), valued); return start < 0 ? [] : peeled(line.slice(1 + start)) }
  if (["env", "command", "exec", "nohup", "time", "builtin", "stdbuf"].includes(name)) return after(["-u", "-C", "-S", "-i", "-o", "-e"])
  if (name === "nice") return after(["-n"])
  if (name === "timeout") {
    const start = options(line.slice(1), ["-s", "-k", "--signal", "--kill-after"])
    return start < 0 ? [] : peeled(line.slice(start + 2))
  }
  if (name === "xargs") return after(["-n", "-I", "-P", "-L", "-d", "-s", "-E", "-a"])
  if (["sh", "bash", "zsh", "dash", "ksh"].includes(name)) {
    const inline = line.findIndex((word) => /^-[a-z]*c[a-z]*$/.test(word))
    return inline > 0 && line[inline + 1] ? machineCalls(line[inline + 1]) : [[name, ...line.slice(1)]]
  }
  if (name === "eval") return machineCalls(line.slice(1).join(" "))
  const executed = name === "find" ? line.findIndex((word, index) => ["-exec", "-execdir", "-ok", "-okdir"].includes(line[index - 1])) : -1
  if (executed > 0) return peeled(line.slice(executed, line.indexOf(";", executed) < 0 ? undefined : line.indexOf(";", executed)))
  return [[name, ...line.slice(1)]]
}

// The machine command rule words match: its words in order, ignoring options, and its options anywhere
// (a short one inside a cluster, -Syu for -S). An install into a folder named on the line is the project's.
function systemRule(line) {
  const LOCAL = { gem: ["-i", "--install-dir"], cargo: ["--root"], npm: ["--prefix"] }
  if ((LOCAL[line[0]] ?? []).some((flag) => line.some((word) => word === flag || word.startsWith(`${flag}=`)))) return
  const plain = line.filter((word) => !word.startsWith("-"))
  return MACHINE_COMMANDS.find((rule) => {
    const tokens = rule.split(" ").filter((token) => token !== "*")
    const flags = tokens.filter((token) => token.startsWith("-"))
    return tokens.filter((token) => !token.startsWith("-")).every((token, index) => plain[index] === token)
      && flags.every((flag) => line.some((word) => word === flag || word.startsWith(`${flag}=`) || /^-[a-z]$/i.test(flag) && /^-[a-z]+$/i.test(word) && word.includes(flag[1])))
  })
}

// git init outside the task's worktree, which a coder never makes: { text, init: true }, or undefined.
function coderInitRefusal(command, directory, worktree) {
  // Where git runs: the line's folder, then each -C in turn.
  const base = (call) => call.options.reduce((folder, option, index) => folder && call.options[index - 1] === "-C" ? path.resolve(folder, option) : folder, call.directory)
  const init = gitCalls(plainCommand(command), directory).find((call) => call.args[0] === "init"
    && !(base(call) && inside(worktree, path.resolve(base(call), words(call.args.slice(1), ["--template", "--separate-git-dir", "-b", "--initial-branch", "--object-format", "--shared"])[0] ?? "."))))
  if (init) return { init: true, text: `Not run: \`${init.text.slice(0, 160)}\` makes a Git repository outside your worktree, which a coder never does. Work in your worktree; if the task needs a repository elsewhere, tell main with workflow_message.` }
}

const MERGED = "NurelCode merges the task into main and brings main's changes into the task when needed; if you need another branch's work, ask main with workflow_message."
const RESTORE = "To restore files, use `git checkout -- <path>` or `git restore <path>`; commit your work with workflow_task_commit."
// Each subcommand a coder may not run as given: [what it does, what to do instead], or undefined.
const GIT_RULES = {
  switch: () => ["switches the worktree to another branch", RESTORE],
  "update-ref": () => ["moves a ref"],
  rebase: () => ["rewrites the task branch", MERGED],
  push: () => ["pushes to a remote", "NurelCode merges the task into main once it is reviewed and tested; finish with workflow_task_commit and workflow_review_request."],
  pull: () => ["merges a remote branch into the task branch", MERGED],
  merge: () => ["merges another branch into the task branch", MERGED],
  "cherry-pick": () => ["copies commits from another branch into the task branch", MERGED],
  worktree: () => ["changes the repository's worktrees"],
  bisect: () => ["moves HEAD from commit to commit"],
  "filter-branch": () => ["rewrites history"],
  replace: () => ["replaces objects in the shared repository"],
  reflog: (args) => ["expire", "delete"].includes(args[0]) ? ["deletes reflog entries"] : undefined,
  commit: (args) => args.includes("--amend") ? ["rewrites the last commit", "Commit the change as a new commit with workflow_task_commit."] : undefined,
  stash: (args) => ["list", "show"].includes(args[0]) ? undefined
    : ["changes the stash, which the main checkout and every task share", "Keep the change in your worktree, or commit it with workflow_task_commit."],
  "symbolic-ref": (args) => args.some((arg) => ["-d", "--delete"].includes(arg)) || words(args, ["-m"]).length > 1 ? ["moves HEAD to another ref"] : undefined,
  branch: (args) => {
    const flags = args.filter((arg) => arg.startsWith("-"))
    const has = (short, long) => flags.some((flag) => /^-[a-zA-Z]+$/.test(flag) ? [...short].some((letter) => flag.includes(letter)) : long.some((name) => flag === name || flag.startsWith(`${name}=`)))
    if (has("mM", ["--move"])) return ["renames a branch"]
    if (has("cC", ["--copy"])) return ["copies a branch"]
    if (has("dD", ["--delete"])) return ["deletes a branch"]
    if (has("fut", ["--force", "--set-upstream-to", "--set-upstream", "--unset-upstream", "--edit-description", "--track", "--no-track", "--create-reflog"])) return ["changes a branch"]
    // A name is a new branch, unless the command lists branches matching it.
    if (!has("l", ["--list"]) && words(args, ["--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--sort", "--format"]).length) return ["creates a branch"]
  },
  tag: (args) => {
    if (args.some((arg) => ["-l", "--list", "-v", "--verify"].includes(arg))) return
    if (args.some((arg) => /^-[a-zA-Z]*[dasfmFu]/.test(arg) || ["--delete", "--annotate", "--sign", "--force", "--message", "--file"].includes(arg.split("=")[0])) || words(args, ["--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--sort", "--format", "-n"]).length)
      return ["creates or deletes a tag in the shared repository"]
  },
  checkout: async (args, call) => {
    const end = args.indexOf("--")
    const before = end >= 0 ? args.slice(0, end) : args
    if (before.some((arg) => /^-[a-zA-Z]*[bBtd]/.test(arg) || ["--orphan", "--detach", "--track"].includes(arg.split("=")[0]))) return ["creates or switches a branch", RESTORE]
    // Explicit paths, patch mode and pathspec files never switch HEAD. A later --no-patch
    // or --no-pathspec-from-file must not turn a preceding file form into a branch escape.
    if (end >= 0 && args.length > end + 1 || pathOnlyGit(before)) return
    const targets = words(before, ["--conflict", "-U", "--unified", "--inter-hunk-context"])
    if (!targets.length || targets.length > 1) return
    const guess = before.findLast((arg) => ["--guess", "--no-guess"].includes(arg))
    if (await gitFileTarget(call, targets[0], guess === "--no-guess" ? false : guess === "--guess" ? true : "configured")) return
    return ["switches HEAD to another branch or commit", RESTORE]
  },
  reset: async (args, call) => {
    const end = args.indexOf("--")
    const before = end >= 0 ? args.slice(0, end) : args
    if (end >= 0 && args.length > end + 1 || pathOnlyGit(before)) return
    const targets = words(before, ["-U", "--unified", "--inter-hunk-context"])
    if (!targets.length || targets.length > 1 || ["HEAD", "@"].includes(targets[0])) return
    if (await gitFileTarget(call, targets[0], false)) return
    return ["moves the task branch to another commit", "To unstage, use `git restore --staged <path>`; to drop uncommitted changes, `git checkout -- <path>`; commit your work with workflow_task_commit."]
  },
}

function pathOnlyGit(args) {
  return ["-p", "--patch"].includes(args.findLast((arg) => ["-p", "--patch", "--no-patch"].includes(arg)))
    || Boolean(args.findLast((arg) => arg === "--no-pathspec-from-file" || arg.startsWith("--pathspec-from-file"))?.startsWith("--pathspec-from-file"))
}

// A single unadorned target is a file form only when it matches tracked paths and cannot name a
// commit or a branch Git would guess from a configured remote. Fetch refspecs may use custom
// destinations (and remote names containing slashes), so their mappings are used, not a guessed
// refs/remotes/origin prefix. These are read-only argv calls: no checkout/reset is executed here.
async function gitFileTarget(call, target, guess) {
  if (!call.directory || /[$`]/.test(target) || call.options.some((arg) => arg.startsWith("--config-env"))) return false
  // These overrides come last: a command's -c core.fsmonitor must not run a helper during a
  // permission check, before that command has been admitted.
  const options = [...call.options, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"]
  const revision = (name) => runGit(call.directory, [...options, "rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`]).then(() => true, () => false)
  if (await revision(target)) return false
  const guessing = guess === "configured" ? await runGit(call.directory, [...options, "config", "--type=bool", "--get", "checkout.guess"]).then((value) => value.toString().trim() !== "false", () => true) : guess
  if (guessing) {
    const branch = `refs/heads/${target}`
    const specs = await runGit(call.directory, [...options, "config", "--null", "--get-regexp", "^remote\\..*\\.fetch$"]).then((value) => value.toString().split("\0").filter(Boolean).map((entry) => entry.slice(entry.indexOf("\n") + 1)), () => [])
    const tracked = new Set(specs.filter((spec) => !spec.startsWith("^")).flatMap((spec) => {
      const [source, destination] = spec.replace(/^\+/, "").split(":")
      if (!destination) return []
      if (!source.includes("*")) return source === branch ? [destination] : []
      const [prefix, suffix] = source.split("*")
      return branch.startsWith(prefix) && branch.endsWith(suffix) ? [destination.replace("*", branch.slice(prefix.length, suffix.length ? -suffix.length : undefined))] : []
    }))
    // One metadata read for all candidates, even in a repository with many remotes. A failed
    // lookup leaves the target ambiguous: only an explicit file form can then be admitted.
    if (tracked.size && await runGit(call.directory, [...options, "for-each-ref", "--format=%(refname)", "--", ...tracked])
      .then((value) => value.toString().split("\n").some((ref) => tracked.has(ref)), () => true)) return false
  }
  return runGit(call.directory, [...options, "ls-files", "--error-unmatch", "--", target]).then((value) => value.length > 0, () => false)
}

// The review snapshot may have a different commit ID than the task branch.
export async function checkTaskImport(workspace, command, directory = workspace) {
  // A live writer can have no pinned candidate yet. File copies from its
  // private checkout would otherwise evade the same rule as a Git import.
  if (/\.nurel[\\/](?:worktrees|reviews)/.test(command) || /\.nurel[\\/](?:worktrees|reviews)/.test(directory)) {
    const { inlineShellCommands } = await import("./production-risk.js")
    const commands = inlineShellCommands(command, directory, { paths: true })
    for (const [index, item] of commands.entries()) {
      const managed = (file) => /^(?:\.nurel\/worktrees\/task-|\.nurel\/reviews\/review-)[a-f0-9]{32}(?:\/|$)/.test(
        path.relative(workspace, path.resolve(item.cwd, file)).split(path.sep).join("/"))
      const files = item.words.slice(1).filter((arg) => !arg.startsWith("-"))
      const copy = ["cp", "mv", "ln", "install", "rsync"].includes(item.program)
      const at = item.words.findIndex((arg) => ["-t", "--target-directory"].includes(arg))
      const destination = at >= 0 ? item.words[at + 1] : item.words.find((arg) => arg.startsWith("--target-directory="))?.split("=")[1]
      const sources = copy && !destination ? files.slice(0, -1) : files
      if (!sources.some(managed) && !item.redirects.some((entry) => entry.op === "<" && managed(entry.target))) continue
      if (copy && checkoutOutput(workspace, item.cwd, destination ?? files.at(-1)) || exportsToCheckout(commands, index, workspace))
        throw new Error("A private task checkout is for inspection only. Do not copy its files to Main. Use workflow_task_integrate after review and testing. Report a pending handoff if time runs out.")
    }
  }
  // Do not enumerate refs on ordinary status, log or inspection commands.
  if (!/\b(?:cherry-pick|merge|restore|checkout|reset|read-tree|switch|show|cat-file|archive|diff|format-patch)\b/.test(command)) return
  const refs = gitCalls(command, directory).flatMap(({ args }) => {
    if (!["merge", "cherry-pick", "restore", "checkout", "reset", "read-tree", "switch"].includes(args[0])) return []
    return importRefs(args)
  })
  if (/[>|]|--output|\s-o\b/.test(command) && /\b(?:show|cat-file|archive|diff|format-patch)\b/.test(command)) {
    const { inlineShellCommands } = await import("./production-risk.js")
    const commands = inlineShellCommands(command, directory)
    for (const [index, item] of commands.entries()) {
      if (item.program !== "git") continue
      const { args } = gitArgs(item.words, 1)
      if (!["show", "cat-file", "archive", "diff", "format-patch"].includes(args[0])) continue
      if (exportsToCheckout(commands, index, workspace)) refs.push(...importRefs(args))
    }
  }
  if (!refs.length) return
  const branches = await runGit(workspace, ["for-each-ref", "--no-merged=HEAD", "--format=%(objectname) %(refname)", "refs/heads/nurel-*", "refs/nurel/candidates"], { timeoutMs: 5000 })
    .catch((error) => {
      if (/not a git repository|malformed object name HEAD/.test(error.message)) return ""
      throw error
    })
  for (const line of branches.toString().split("\n")) {
    const [commit, branch] = line.split(" ")
    const task = /^(?:refs\/heads\/nurel-|refs\/nurel\/candidates\/task-)([0-9a-f]{32})(?:$|\/)/.exec(branch)
    if (!task) continue
    if (refs.some((ref) => commit.startsWith(ref.toLowerCase()) || ref === branch || `refs/heads/${ref}` === branch))
      throw new Error(`Use workflow_task_status for task-${task[1]}. Resolve review findings and use workflow_task_integrate when ready. Keep the candidate in its task until then. Copying files skips review and testing. If time is short, report the pending review.`)
  }
}

function importRefs(args) {
  const end = args.indexOf("--")
  return args.slice(1, end < 0 ? undefined : end)
    .flatMap((arg) => arg.replace(/^(?:--source=|-s)/, "").split(":")[0].split(/\.{2,3}/))
    .filter((arg) => /^(?:[0-9a-f]{4,64}|(?:refs\/heads\/)?nurel-[0-9a-f]{32}|refs\/nurel\/candidates\/\S+)$/i.test(arg))
}

function checkoutOutput(workspace, directory, name) {
  if (!name || name === "-" || name === "/dev/null") return false
  const relative = path.relative(workspace, path.resolve(directory, name))
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)
}

// Inspect only this pipeline. Comparing a candidate in the terminal or
// saving evidence outside the checkout must remain possible.
function exportsToCheckout(commands, index, workspace) {
  for (let i = index; i < commands.length; i++) {
    const item = commands[i]
    if (i > index && item.piped === undefined) break
    const inside = (name) => checkoutOutput(workspace, item.cwd, name)
    if (item.redirects.some((entry) => entry.op.includes(">") && inside(entry.target))) return true
    if (item.program === "tee" && item.words.slice(1).some((name) => !name.startsWith("-") && inside(name))) return true
    if (i > index && (item.program === "patch" || item.program === "git" && item.words.includes("apply")
      || item.program === "tar" && item.words.some((word) => /^-?[a-z]*x[a-z]*$|^--extract$/.test(word)))) return true
    // grep and ripgrep use -o to print just the match. Still check their
    // redirections above and every later pipeline destination.
    if (/^(?:[ef]?grep|rg)$/.test(item.program)) continue
    if (item.words.some((word, at) => word.startsWith("--output=") ? inside(word.slice(9)) : ["--output", "-o"].includes(word) && inside(item.words[at + 1]))) return true
  }
  return false
}

// Every git call in a Bash line, as its text and its words after git's own options: `cd x && git -C . branch -m y`
// keeps its global options and workdir too. sh -c, eval and xargs lines are read too.
function gitCalls(command, directory) {
  const context = { directory: /\bGIT_(?:DIR|WORK_TREE|COMMON_DIR|NAMESPACE|CONFIG\w*)\s*=/.test(command) ? undefined : directory }
  return simpleCommands(command).flatMap((text) => {
    const line = shellWords(text)
    if (line[0] === "cd") {
      const target = words(line.slice(1), [])[0]
      context.directory = context.directory && target && target !== "-" && !/[$`~]/.test(target) && !/[|()]/.test(command) ? path.resolve(context.directory, target) : undefined
      return []
    }
    const inline = ["sh", "bash", "zsh", "dash"].includes(line[0]) ? line.findIndex((word) => /^-[a-z]*c[a-z]*$/.test(word)) : -1
    if (inline > 0 && line[inline + 1]) return gitCalls(line[inline + 1], context.directory)
    if (line[0] === "eval") return gitCalls(line.slice(1).join(" "), context.directory)
    if (line[0] === "xargs" && line.includes("git")) return [{ text, directory: context.directory, ...gitArgs(line, line.indexOf("git") + 1) }]
    const executed = line[0] === "find" ? line.findIndex((word, index) => ["-exec", "-execdir", "-ok", "-okdir"].includes(line[index - 1]) && path.basename(word) === "git") : -1
    if (executed > 0) return [{ text, directory: context.directory, ...gitArgs(line, executed + 1) }]
    return line[0] === "git" || /^\$/.test(line[0] ?? "") ? [{ text, directory: context.directory, ...gitArgs(line, 1) }] : []
  })
}

function gitArgs(line, index, first = index) {
  if (line[index] === undefined || !line[index].startsWith("-")) return { args: line.slice(index), options: line.slice(first, index) }
  return gitArgs(line, index + (["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix"].includes(line[index]) ? 2 : 1), first)
}

// The words that are not options, without the values the named options take as their next word.
function words(args, valued) {
  return args.filter((arg, index) => !arg.startsWith("-") && !valued.includes(args[index - 1]))
}

// A simple command's words with quotes and escapes removed and redirections dropped.
function shellWords(text) {
  const found = (text.match(/(?:[^\s'"\\]+|'[^']*'|"(?:[^"\\]|\\.)*"|\\.)+/g) ?? [])
    .map((word) => word.replace(/'([^']*)'|"((?:[^"\\]|\\.)*)"|\\(.)/g, (_, single, double, escaped) => single ?? double?.replace(/\\(.)/g, "$1") ?? escaped))
  const redirect = /^(?:\d+|&)?(?:>>?|<<?|>&|<&|>\|)/
  return found.filter((word, index) => !redirect.test(word) && !(redirect.test(found[index - 1] ?? "") && found[index - 1].replace(redirect, "") === ""))
}
