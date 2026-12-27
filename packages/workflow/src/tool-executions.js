// Main-tree tool executions this process admitted and has not released, by claim token. The merge
// gate admits them (src/team-integrate.js) and records what the runtime shows of each
// (src/integrate-plugin.js). An execution here may change files until it is released on verified
// completion: its after hook, a terminal part event other than the interrupt mark, or, for
// NurelCode's own tools, its execute settling. Elapsed time is never evidence that a tool stopped,
// so an interrupted runtime, MCP or plugin tool keeps its claim until one of those, or until this
// process exits. Kept free of other imports: every plugin defining tools loads it (src/plugin-api.js).
const running = new Map()
// The same executions by the args object the runtime hands unchanged to tool.execute.before, the
// tool's own execute and tool.execute.after.
const byArgs = new WeakMap()

// claimed: a claim record was published for it; otherwise the team records could not be used at all.
export function admitExecution(token, call, { claimed, release }) {
  const execution = { token, tool: call.tool, sessionID: call.sessionID, callID: call.callID, at: Date.now(), claimed, release, interruptedAt: undefined }
  running.set(token, execution)
  if (call.args && typeof call.args === "object") byArgs.set(call.args, execution)
  return execution
}

export function runningExecution(token) {
  return running.get(token)
}

export function runningExecutions() {
  return [...running.values()]
}

export function dropExecution(token) {
  running.delete(token)
}

// The runtime marked the execution's part interrupted. It only tells the user why a merge waits:
// the mark comes 250 ms after the abort whether or not the tool has stopped.
export function interruptExecution(token) {
  const execution = running.get(token)
  if (execution && execution.interruptedAt === undefined) execution.interruptedAt = Date.now()
}

// Runs one of NurelCode's own tools and releases its claim once its execute settles, however the turn
// ended: an interrupted tool that throws never reaches tool.execute.after, and its part is marked
// interrupted before it stops, so only the execution itself knows when its work has stopped.
export async function ownExecution(args, run) {
  const execution = byArgs.get(args)
  try { return await run() }
  finally { await execution?.release().catch(() => undefined) }
}
