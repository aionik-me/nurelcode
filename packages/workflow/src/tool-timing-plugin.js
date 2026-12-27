import { toolTimingObserver, toolTimingStore } from "./tool-timing.js"
import { appendTiming } from "./timing-log.js"
import { hooks } from "./engine/index.js"
import { startupTimed } from "./startup.js"

export default startupTimed("tool-timing-plugin", toolTimingPlugin)

async function toolTimingPlugin(_input, options) {
  const store = toolTimingStore(options.workspace)
  const observer = toolTimingObserver({ onRecord: (record) => {
    // Each completed call once, for nurelcode timing; the store keeps only the latest window.
    const call = record.calls.at(-1)
    void appendTiming(options.workspace, { kind: "tool", at: call.startedAt + call.elapsedMs, agent: record.agent, session: record.sessionID, tool: call.tool, ms: call.elapsedMs, outcome: call.outcome })
    return store(record)
  } })
  return hooks({
    beforeTool: (call) => observer.before(call),
    afterTool: (call) => observer.after(call),
    onEvent: (input) => observer.event(input),
  })
}
