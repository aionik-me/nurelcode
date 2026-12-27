import { BroadcastChannel } from "node:worker_threads"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises"
import path from "node:path"

export const PRESENCE_VARIABLE = "NUREL_WORKFLOW_TEAM_PRESENCE"
const PRESENCE_VERSION = "nurel-team-exit-1\n"

// The launcher's private folder is shared by this runtime's workers and removed after it exits.
export async function prepareTeamExit(folder) {
  const directory = path.join(folder, "team-exit")
  await mkdir(directory, { mode: 0o700 })
  await writeFile(path.join(directory, "version"), PRESENCE_VERSION, { mode: 0o600 })
  return { [PRESENCE_VARIABLE]: directory }
}

// Whose runtime a terminal UI this process starts runs against: "owned" (the UI's own runtime runs
// its server and team) or "attached" (another process's server, cli.tuiOwnership); anything else is
// unknown. It is bound to this process as the UI's direct parent, so a nested runtime that inherits
// it never takes it for its own authority (installTeamExit).
export function runtimeOwnershipEnv(ownership) {
  return { NUREL_WORKFLOW_RUNTIME_OWNERSHIP: ["owned", "attached"].includes(ownership) ? ownership : "unknown", NUREL_WORKFLOW_RUNTIME_PARENT: String(process.pid) }
}

// Publish before the root can own work. Exit publishes its closing flag before reading presence;
// whichever side arrives first either gets a drain or prevents a later root from starting.
export async function announceTeamRoot(workspace, presence) {
  if (!presence) return true
  const files = presenceFiles(presence, workspace)
  await requirePresence(files)
  await publishFlag(files.root)
  return stat(files.closing).then(() => false, (error) => {
    if (error.code === "ENOENT") return true
    throw error
  })
}

async function absentTeamRoot(workspace, presence) {
  const files = presenceFiles(presence, workspace)
  await requirePresence(files)
  await publishFlag(files.closing)
  return stat(files.root).then(() => false, (error) => {
    if (error.code === "ENOENT") return true
    throw error
  })
}

function presenceFiles(folder, workspace) {
  const prefix = path.join(folder, channelName(workspace))
  return { version: path.join(folder, "version"), root: `${prefix}.root`, closing: `${prefix}.closing` }
}

async function requirePresence(files) {
  if (await readFile(files.version, "utf8") !== PRESENCE_VERSION) throw new Error("Unknown team exit presence record")
}

function publishFlag(file) {
  return writeFile(file, "", { flag: "wx", mode: 0o600 }).catch((error) => { if (error.code !== "EEXIST") throw error })
}

// The TUI and server run in separate workers of the same process. A remote TUI
// has a different process and cannot stop the server it is attached to.
function channelName(workspace) {
  return `nurel-team-exit-${process.pid}-${createHash("sha256").update(workspace).digest("hex")}`
}

export function listenForTeamExit(workspace, stop) {
  const channel = new BroadcastChannel(channelName(workspace))
  const state = { operation: undefined, closed: false }
  channel.unref()
  channel.onmessage = ({ data }) => {
    if (data?.type !== "stop" || typeof data.requestID !== "string" || !/^[a-f0-9-]{36}$/.test(data.requestID)) return
    // Answered at once, before the drain: the UI then knows a team runs here and waits for it.
    channel.postMessage({ type: "stopping", requestID: data.requestID })
    state.operation ??= Promise.resolve().then(stop)
    void state.operation.then(() => {
      if (!state.closed) channel.postMessage({ type: "stopped", requestID: data.requestID })
    }, () => {
      if (!state.closed) channel.postMessage({ type: "unconfirmed", requestID: data.requestID })
    })
  }
  return () => { state.closed = true; channel.close() }
}

// Once the root answered "stopping", its drain joins work already running and never stops git halfway
// (src/team-plugin.js dispose): a merge, which its own watchdog bounds at 3 min (src/team-integrate.js).
// Exit waits that long for "stopped", not the answer window: exiting sooner could cut the merge.
const STOPPING_MS = 200000

// Resolves true once this process's team root drained, or a trusted launch registration confirms no
// root started and excludes later startup. Otherwise retry to the original bound: a missing answer
// never proves that no root runs. An unreadable registration stays unknown and takes that bound. Once
// the root answers that it is stopping, the wait for its drain is bounded by stoppingMs instead, and
// onStopping is called once.
export async function stopLocalTeam(workspace, { timeoutMs = 4000, stoppingMs = STOPPING_MS, onStopping, presence } = {}) {
  const directory = await realpath(workspace)
  if (presence && await absentTeamRoot(directory, presence).catch(() => false)) return true
  const channel = new BroadcastChannel(channelName(directory))
  const requestID = randomUUID()
  try {
    return await new Promise((resolve) => {
      const finish = (stopped) => {
        clearTimeout(bound.deadline)
        clearInterval(retry)
        resolve(stopped)
      }
      const bound = { deadline: setTimeout(() => finish(false), timeoutMs), stopping: false }
      const retry = setInterval(() => channel.postMessage({ type: "stop", requestID }), 250)
      channel.onmessage = ({ data }) => {
        if (data?.requestID !== requestID) return
        if (data.type === "stopping") {
          clearInterval(retry)
          if (bound.stopping) return
          bound.stopping = true
          clearTimeout(bound.deadline)
          bound.deadline = setTimeout(() => finish(false), stoppingMs)
          return onStopping?.()
        }
        if (["stopped", "unconfirmed"].includes(data.type)) finish(data.type === "stopped")
      }
      channel.postMessage({ type: "stop", requestID })
    })
  } finally { channel.close() }
}

export function installTeamExit(api, workspace, { ownership, parentPID, presence } = {}) {
  // Only this launch's explicit attach has no server worker here. A nested runtime can inherit
  // the environment, so an attached hint from a different parent is unknown, not authority to skip.
  if (ownership === "attached" && parentPID === String(process.ppid)) return
  return api.lifecycle.onDispose(async () => {
    // Pinned 1.4.3 persists this before manual plugin deactivation. Exit uses
    // the same awaitable cleanup without persisting the disabled state.
    if (api.kv.get("plugin_enabled", {})?.["nurel-workflow"] === false) return
    const say = (message, duration) => api.ui?.toast?.({ title: "NurelCode", message, variant: "info", duration })
    const notice = { timer: setTimeout(() => say("Stopping the coding team…", 4000), 150) }
    // A drain still running when that toast ends is waiting for work already under way, a merge say.
    const onStopping = () => { notice.waiting = setTimeout(() => say("Still stopping the coding team: work already under way, such as a merge, finishes first (at most a few minutes)…", STOPPING_MS), 4000) }
    try {
      return await stopLocalTeam(workspace, { onStopping, presence: parentPID === String(process.ppid) ? presence : undefined })
    } finally {
      clearTimeout(notice.timer)
      clearTimeout(notice.waiting)
    }
  })
}
