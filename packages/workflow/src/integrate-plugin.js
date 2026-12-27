import { realpath } from "node:fs/promises"
import path from "node:path"
import { teamStore, unusableStore } from "./team-store.js"
import { admitUnclaimed, claimTool, drainingDeadline, integrationBusy, recoverIntegration, releaseTool, unresolved } from "./team-integrate.js"
import { hooks, SHELL_TOOL } from "./engine/index.js"
import { interruptExecution, runningExecution } from "./tool-executions.js"
import { startupTimed } from "./startup.js"

// Tools that neither read nor change the main checkout. A subagent's own tools pass
// through this gate, so delegating (task) is safe.
// workflow_task_integrate only queues a request for the root worker; gating it would make
// an integration wait on the claim of the very call that asked for it, as workflow_team_wait
// (a headless main waiting for its team, merges included) would wait on its own merge.
const UNGATED = new Set(["todowrite", "todoread", "question", "webfetch", "websearch", "task", "skill", "workflow_message", "workflow_inbox", "workflow_task_integrate",
  "workflow_agent_start", "workflow_agent_result", "workflow_agent_cancel", "workflow_goal_plan", "workflow_goal_record", "workflow_goal_status",
  "workflow_plan_set", "workflow_plan_revise", "workflow_plan_status", "workflow_plan_complete", "workflow_objection_resolve", "workflow_lessons", "workflow_team_wait",
  // A production decision releases a waiting coder or merge; it never waits on a merge itself.
  "workflow_production_review"])

// Pauses main-checkout tools while a coder's work is merged in. Every Instance rooted in
// the workspace (the coordinator, legacy reviewers, a second nurelcode) claims each tool
// execution, so an integration first drains running tools and then admits none.
export default startupTimed("integrate-plugin", integratePlugin)

async function integratePlugin(input, options) {
  const store = await teamStore(options.workspace)
  const relative = path.relative(store.workspace, await realpath(input.directory))
  // Coder and review worktrees live under .nurel as their own Instances.
  if (relative.startsWith("..") || path.isAbsolute(relative) || relative.split(path.sep)[0] === ".nurel") return {}
  // Finish a crashed integration now if nobody is running one; the gate below is what
  // guarantees safety, so a busy lock or damaged record is left for the first tool.
  await recoverIntegration(store, { timeoutMs: 0, drainMs: 0 }).catch(() => undefined)
  const waitMs = options.waitMs ?? 30000
  // The runtime hands tool.execute.before and tool.execute.after the same args object for
  // one execution. Part events only name the session, tool and call id, and providers
  // may reuse call ids, so events match on all three.
  const executions = new WeakMap()
  const byCall = new Map()
  // An identity attempted twice in this Instance, claimed or refused, can never be
  // released by an event: a late or refused execution's event would free another's claim.
  const seen = new Set()
  const ambiguous = new Set()
  const identity = (sessionID, tool, callID) => JSON.stringify([sessionID, tool, callID])
  const release = async (key, token) => {
    const tokens = byCall.get(key)
    tokens?.delete(token)
    if (tokens?.size === 0) byCall.delete(key)
    await releaseTool(store, token).catch(() => undefined)
  }
  return hooks({
    beforeTool: async (call, output) => {
      if (UNGATED.has(call.tool)) return
      if (call.tool === SHELL_TOOL && (/\bgit\b|\.nurel[\\/](?:worktrees|reviews)/.test(output?.args?.command)
        || /\.nurel[\\/](?:worktrees|reviews)/.test(output?.args?.workdir))) {
        const { checkTaskImport } = await import("./team-tools.js")
        await checkTaskImport(store.workspace, output.args.command, path.resolve(input.directory, output.args.workdir ?? "."))
      }
      const key = identity(call.sessionID, call.tool, call.callID)
      if (seen.has(key)) ambiguous.add(key)
      seen.add(key)
      const deadline = Date.now() + waitMs
      // The last wait for the merge lock that timed out says who holds it.
      const held = { error: undefined }
      for (;;) {
        // Team records that cannot be used at all advance no merge, so main's tools go on meanwhile;
        // a merge that opens once they can waits for these too. A damaged record still refuses.
        const claim = { sessionID: call.sessionID, callID: call.callID, tool: call.tool, args: output?.args }
        const admitted = await claimTool(store, claim).catch((error) => {
          if (!unusableStore(error, store.workspace)) throw error
          return admitUnclaimed(claim)
        })
        if (admitted.claimed) {
          if (output?.args && typeof output.args === "object") executions.set(output.args, { key, token: admitted.token })
          byCall.set(key, (byCall.get(key) ?? new Set()).add(admitted.token))
          return
        }
        if (admitted.intent.phase === "unknown") throw new Error(`Main-checkout tools are paused. ${unresolved(admitted.intent)}`)
        if (Date.now() >= deadline) throw new Error(integrationBusy(admitted.intent, held.error))
        // Waits for a running integration's lock, or recovers one whose process died. A draining one is
        // waited on only until its deadline, when the next admission closes it if it is still draining.
        const until = admitted.intent.phase === "draining" ? Math.min(deadline, drainingDeadline(admitted.intent)) : deadline
        await recoverIntegration(store, { timeoutMs: Math.max(until - Date.now(), 0) }).catch((error) => {
          if (error.code !== "NUREL_LOCK_TIMEOUT") throw error
          if (path.basename(error.lockFile) === "integration.lock") held.error = error
        })
      }
    },
    afterTool: async (call) => {
      const execution = call.args && typeof call.args === "object" ? executions.get(call.args) : undefined
      if (execution) await release(execution.key, execution.token)
    },
    // A tool that throws never reaches tool.execute.after. Its part still ends, but the
    // event cannot say which execution ended, so only an unambiguous one is released.
    // An interrupted part is marked 250 ms after an abort whether or not the tool has
    // stopped, so the mark never releases: NurelCode's own tools release when their execute
    // settles, any other tool on its after hook or a later terminal event (src/tool-executions.js).
    // The mark is only recorded to say why a merge waits. The runtime marks each part once,
    // before the session's next turn can start, so it belongs to the one live execution of its
    // identity not marked yet.
    onEvent: async ({ event }) => {
      const part = event?.type === "message.part.updated" ? event.properties?.part : undefined
      if (part?.type !== "tool" || !["completed", "error"].includes(part.state?.status)) return
      const key = identity(part.sessionID, part.tool, part.callID)
      const tokens = [...byCall.get(key) ?? []]
      if (part.state.metadata?.interrupted === true) {
        const unmarked = tokens.filter((token) => runningExecution(token) && runningExecution(token).interruptedAt === undefined)
        if (unmarked.length === 1) interruptExecution(unmarked[0])
        return
      }
      if (tokens.length === 1 && !ambiguous.has(key)) await release(key, tokens[0])
    },
  })
}
