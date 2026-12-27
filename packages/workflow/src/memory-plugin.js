import { readdir } from "node:fs/promises"
import path from "node:path"
import { EVENTS, event, hooks } from "./engine/index.js"
import { startMemoryRecord } from "./memory-record.js"
import { startupTimed } from "./startup.js"

// A plugin module exports only its plugin: the runtime calls every exported function as one.
// The server side of the memory record (src/memory-record.js): one recorder for the process, started
// by the first Instance, writing to the main project's .nurel/memory.jsonl. Every Instance's copy adds
// what it sees: the Instances alive (and those disposed but not yet collected, held weakly), the
// sessions it heard of and the turns running in them. It adds no hook that touches a request.
export default startupTimed("memory-plugin", memoryPlugin)

const recording = { recorder: undefined, live: new Set(), instances: new Set(), sessions: new Map() }

async function memoryPlugin(input, options) {
  const directory = input.directory
  recording.live.add(directory)
  recording.recorder ??= startMemoryRecord({ workspace: options.workspace, thread: "server", counts: () => counts(options.workspace) })
  const built = hooks({
    directory,
    onDispose: () => { recording.live.delete(directory) },
    onEvent: (raw) => {
      const current = event(raw)
      if (!current?.sessionID) return
      if (current.kind === EVENTS.deleted) {
        recording.sessions.delete(current.sessionID)
        return
      }
      // A session's turn runs from a busy (or retrying) status until it is idle again.
      const running = current.kind === EVENTS.status ? current.status?.type !== "idle"
        : current.kind === EVENTS.idle ? false
        : [EVENTS.created, EVENTS.updated].includes(current.kind) ? recording.sessions.get(current.sessionID) ?? false : undefined
      if (running !== undefined) recording.sessions.set(current.sessionID, running)
    },
  })
  recording.instances.add(new WeakRef(built))
  return built
}

async function counts(workspace) {
  recording.instances.forEach((ref) => { if (!ref.deref()) recording.instances.delete(ref) })
  return {
    instances: recording.live.size,
    // Instances whose plugin hooks the runtime still holds, disposed ones included until collected.
    instancesHeld: recording.instances.size,
    sessions: recording.sessions.size,
    runningTurns: [...recording.sessions.values()].filter(Boolean).length,
    // The terminal UIs that say they show one of this project's sessions (src/team-attach.js).
    attachedUIs: await readdir(path.join(workspace, ".nurel", "team", "attached")).then((names) => names.filter((name) => name.endsWith(".json")).length, () => 0),
  }
}
