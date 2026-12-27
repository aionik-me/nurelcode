import { createHash, randomUUID } from "node:crypto"
import { createTaskRunner } from "./team-runner.js"
import { verifyTaskWorktree } from "./team-worktree.js"
import { plannedSetup, runBoundedCommand, runSetup, validCommandResult } from "./team-command.js"
import { cachedSetup, noteSetupOutputs } from "./team-warm.js"
import { spokenSeconds } from "./gateway-outage.js"
import { logTeam } from "./team-log.js"
import { processMark, HOST } from "./lock.js"

// Setup is journalled before its process starts. An unknown outcome is never
// silently replayed: the command may have installed dependencies or written files
// even if its caller died. Definite completed failures can be retried. With a machine
// pool, setup runs at its lower priority and a heavy one first takes a machine slot,
// before the journal, so a restart during that wait leaves nothing unconfirmed; it waits
// for one however long the slots stay full. The command's own run is bounded, by team
// setupTimeoutMs from its start, and nothing else of the setup is: no wall clock ends a task
// before its coder runs. A setup that ran to completion and failed, or ran past its bound and was
// stopped, does not stop the task: its coder starts with the output on its assignment (setupNote),
// to fix as part of the task or to tell main. A scaffold task is often the one that writes what
// the setup needs. Only a stop that cut the setup off ends it here.
export function createTaskSetup({ store, machine, run = machine?.run ?? runBoundedCommand, env = process.env, allowEnv = [] }) {
  const runner = createTaskRunner(store)
  const records = store.records("setup")
  return async (input, { signal } = {}) => {
    const task = await store.task(input.id)
    if (task.snapshotDigest !== input.snapshotDigest) throw new Error("Setup task snapshot identity changed")
    const checked = await runner.inspect(task.id)
    const ticket = { taskID: task.id, token: checked.record?.token }
    await runner.check(ticket)
    if (task.state !== "queued" || task.sessionID) throw new Error("Setup runs only before its task's coder session is bound")
    const command = task.snapshot.team.setup
    if (command === null) return { skipped: true }
    signal?.throwIfAborted()
    await verifyTaskWorktree(store.workspace, task)
    const commandHash = createHash("sha256").update(command).digest("hex")
    const recorded = await records.read(`${task.id}.json`)
    // A warm or seeded checkout whose cache holds this same setup's output needs no run (src/team-warm.js).
    const cached = !recorded && await cachedSetup(store, task)
    if (cached) return cached
    // A setup that already passed returns its recorded result without waiting for a slot, and one
    // whose target this checkout lacks is skipped without one (src/team-command.js).
    const passed = recorded?.status === "passed"
    const planned = await plannedSetup(task.worktree, command)
    const bound = task.snapshot.bounds.setupTimeoutMs
    const slot = (!passed && !planned.skip && await machine?.slot({ command: planned.command, project: store.workspace, runMs: bound, signal })) || { release: async () => {} }
    const attempt = { version: 1, taskID: task.id, snapshotDigest: task.snapshotDigest, directory: task.worktree, commandHash,
      id: randomUUID().replaceAll("-", ""), status: "running", startedAt: Date.now(), ownerPID: process.pid, host: HOST, ...processMark() }
    const admitted = await store.withStoreLock(async () => {
      const owner = await store.records("runners").read(`${task.id}.json`)
      const current = await store.task(task.id)
      if (owner?.status !== "active" || owner.token !== ticket.token || owner.pid !== process.pid || current.state !== "queued" || current.sessionID)
        throw new Error("Setup lost its preparation owner before command admission")
      const prior = await records.read(`${task.id}.json`)
      if (prior && (prior.version !== 1 || prior.taskID !== task.id || prior.snapshotDigest !== task.snapshotDigest
        || prior.directory !== task.worktree || prior.commandHash !== commandHash || !/^[a-f0-9]{32}$/.test(prior.id ?? "")
        || !["running", "passed", "failed", "unknown"].includes(prior.status)
        || prior.status === "passed" && (!validCommandResult(prior.result) || !prior.result.passed)
        || prior.status === "failed" && !(validCommandResult(prior.result) && !prior.result.passed
          || prior.failureKind === "not-started" && prior.code === "NUREL_COMMAND_NOT_STARTED" && typeof prior.detail === "string" && prior.result === undefined))) throw new Error("Damaged frozen setup execution record")
      if (prior?.status === "passed") return prior
      if (prior && ["running", "unknown"].includes(prior.status)) throw new Error("Setup outcome is unconfirmed; inspect its command record and reconcile before retrying")
      await records.write(`${task.id}.json`, attempt)
      return attempt
    }).catch(async (error) => { await slot.release().catch(() => undefined); throw error })
    if (admitted.status === "passed") {
      await slot.release().catch(() => undefined)
      return admitted.result
    }
    const finish = (status, data) => store.withStoreLock(async () => {
      if ((await records.read(`${task.id}.json`))?.id !== attempt.id) throw new Error("Setup attempt changed before outcome publication")
      await records.write(`${task.id}.json`, { ...attempt, status, ...data, finishedAt: Date.now() })
    })
    let result
    try { result = await runSetup(run, { directory: task.worktree, command, deadline: Date.now() + bound, signal, env, allowEnv }, planned) } catch (error) {
      await finish(error.code === "NUREL_COMMAND_NOT_STARTED" ? "failed" : "unknown", {
        ...(error.code === "NUREL_COMMAND_NOT_STARTED" ? { failureKind: "not-started", code: error.code } : {}),
        detail: error.message.slice(0, 2000), processGroupPID: error.processGroupPID ?? null })
      throw error
    } finally { await slot.release().catch(() => undefined) }
    if (!validCommandResult(result)) {
      await finish("unknown", { detail: "Command runner returned no trustworthy completion evidence" })
      throw new Error("Setup completion is unconfirmed")
    }
    await finish(result.passed ? "passed" : "failed", { result })
    if (result.aborted) {
      const reason = setupFailureText(result)
      throw new Error(`Task setup command failed (aborted)${reason ? `: ${reason}` : ""}; inspect its recorded output at .nurel/team/setup/${task.id}.json`)
    }
    await verifyTaskWorktree(store.workspace, task)
    if (!result.passed) {
      const reason = setupFailureText(result)
      const how = result.timedOut ? `ran past its ${spokenSeconds(bound / 1000)} bound` : result.background ? "background process remained" : `exit ${result.code}`
      await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail: `The checkout setup failed (${how})${reason ? `: ${reason}` : ""}; ${task.agent} starts with its output to fix it or tell main` }).catch(() => undefined)
      return result
    }
    await noteSetupOutputs(store, task).catch(() => undefined)
    return result
  }
}

/**
 * What the coder's assignment says about its task's checkout setup when it did not simply run and
 * pass (setupNote, from the task's setup record); undefined when there is nothing to say.
 */
export async function assignmentSetupNote(store, taskID) {
  return setupNote(await store.task(taskID), await store.records("setup").read(`${taskID}.json`))
}

/**
 * What a coder's assignment says about its checkout's setup (record, the task's setup record) when
 * it did not simply run and pass: skipped or run in another form, or failed, with the end of its
 * output. Undefined when there is nothing to say.
 */
export function setupNote(task, record) {
  if (record?.taskID !== task.id || record.snapshotDigest !== task.snapshotDigest || record.directory !== task.worktree || !validCommandResult(record.result)) return
  const result = record.result
  if (record.status === "passed") return result.note ? `Checkout setup: ${result.note}` : undefined
  if (record.status !== "failed") return
  const lines = (result.stderr.trim() ? result.stderr : result.stdout).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").trimEnd().split(/\r?\n/).slice(-30).join("\n")
  const how = result.timedOut ? `ran past its ${spokenSeconds(task.snapshot.bounds.setupTimeoutMs / 1000)} bound (team setupTimeoutMs) and was stopped`
    : result.background ? "left processes running, which were stopped" : `exited ${result.code}`
  return [`Checkout setup failed before you started: \`${task.snapshot.team.setup}\` ${how}.${result.note ? ` ${result.note}` : ""} The end of its output:`,
    "```", (lines.length > 2000 ? `…${lines.slice(-1999)}` : lines) || "(no output)", "```",
    "Fix what it needs as part of this task when that is in its scope (a task that writes the project's manifest, say); workflow_task_test runs the setup again. Otherwise tell main with workflow_message what the setup needs, and do what you can without it."].join("\n")
}

export function setupFailureText(result) {
  if (typeof result?.stderr !== "string") return
  return result.stderr.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").split(/\r?\n/).map((line) => line.trim())
    .find((line) => line && !/^npm (?:error|ERR!)\s*(?:code\b|$)/i.test(line))
    ?.replace(/^npm (?:error|ERR!)\s*/i, "").replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 500)
}
