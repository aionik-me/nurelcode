import { randomUUID } from "node:crypto"
import { access, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { councilMembers } from "./council-config.js"
import { instanceIdle } from "./engine/index.js"
import { oneLine } from "./ui/cells.js"

// How a running NurelCode takes up agent changes without starting again (src/live-config-plugin.js
// does it in the runtime), and how its terminal UI follows. A library, not a plugin.
//
// The launcher makes a private folder for one launch and names it in LIVE_VARIABLE. In it the
// runtime's root Instance writes running.json each time it starts, its first start and every
// reload: { pid, at, roster } with roster the team that Instance runs (src/status.js
// workflowRoster), or { problem } beside the previous roster when the saved agents cannot run. The
// terminal UI writes reload.json once nothing runs, and the root Instance then reloads.
export const LIVE_VARIABLE = "NUREL_WORKFLOW_LIVE"

export const liveFiles = (folder) => ({ running: path.join(folder, "running.json"), reload: path.join(folder, "reload.json") })

// What running.json says now, or undefined while it cannot be read.
export async function readRunning(folder) {
  return readFile(liveFiles(folder).running, "utf8").then(JSON.parse).catch(() => undefined)
}

export async function writeRunning(folder, record) {
  const target = liveFiles(folder).running
  const temporary = `${target}.${randomUUID()}.tmp`
  await writeFile(temporary, JSON.stringify({ pid: process.pid, at: Date.now(), ...record }), { mode: 0o600 })
  await rename(temporary, target).catch(async (error) => { await rm(temporary, { force: true }); throw error })
}

/**
 * The model a turn of main (agent nurel) or of a chat agent runs on, "provider/alias": the agent's
 * model as saved now (main's as this launch runs it: a launch fallback's while main's saved model is
 * the one it stands in for) while this configuration has it (switchable), else the model this
 * configuration runs the agent on (defaults). Pure.
 * @param {object | undefined} registry
 * @param {string} agent
 * @param {{ defaults: Record<string, string>, switchable?: string[], launch?: { fallback?: { saved: string, used: string } } }} options
 */
export function chatModel(registry, agent, options) {
  const fallback = options.launch?.fallback
  const saved = agent === "nurel" ? (fallback && registry?.main === fallback.saved ? fallback.used : registry?.main)
    : registry?.specialists?.[agent]?.enabled && registry.specialists[agent].role === "primary" ? registry.specialists[agent].model : undefined
  return saved && options.switchable?.includes(saved) ? saved : options.defaults[agent]
}

/**
 * Whether a turn of main or of a chat agent may run on `reference`, a model other than its own,
 * for that turn: this configuration has it for them (switchable: in a coding team, a coordinator
 * lane) and the registry as saved now names it: main's model, a model offered for switching, or the
 * model of an enabled agent or council member. A model main left that nothing else names is not.
 * Pure.
 * @param {object | undefined} registry
 * @param {string} reference
 * @param {{ switchable?: string[] }} options
 */
export function mayRunOn(registry, reference, options) {
  if (!registry || !options.switchable?.includes(reference)) return false
  const split = reference.indexOf("/")
  return registry.main === reference || registry.providers?.[reference.slice(0, split)]?.models?.[reference.slice(split + 1)]?.offered === true
    || Object.values(registry.specialists ?? {}).some((agent) => agent.enabled && agent.model === reference)
    || councilMembers(registry).some((member) => member.enabled && member.model === reference)
}

export async function requestReload(folder) {
  await writeFile(liveFiles(folder).reload, JSON.stringify({ at: Date.now() }), { mode: 0o600 })
}

// A turn of an Instance (main, a chat agent, a helper or council member it started), or a merge or
// its gate, which the workspace's root Instance runs: a reload of the Instance would end it. Coding
// tasks and reviews run in Instances of their own: a coder's or reviewer's turn in flight across a
// reload finishes as it would have, measured on 1.4.3 and 1.19.3 (the team's records and lanes are on
// disk, and the root's teardown stops no turn). Team records that cannot be read run neither a merge
// nor a council, so only the Instance's turns count then.
// Resolves false when nothing a reload would end runs and true while something does. While a damaged
// task record leaves that unknown it resolves why instead, worded to follow "Agent changes wait: " with
// the step that ends the wait (src/live-config-plugin.js shows it); a caller that only asks whether to
// wait gets a truthy answer.
export async function instanceWorking(input, workspace) {
  if (!await instanceIdle(input.client, { directory: input.directory }).catch(() => false)) return true
  const store = await existingStore(workspace).catch(() => null)
  if (!store) return false
  const records = await store.taskRecords({ activeOnly: true }).catch((error) => ({ tasks: [], damaged: [{ reason: error.message }] }))
  // A damaged record whose state reads (only its snapshot or review evidence does not) counts by it.
  if ([...records.tasks, ...records.damaged].some((task) => ["testing", "integrating"].includes(task.state))) return true
  const hidden = records.damaged.filter((item) => item.state === undefined)
  const held = hidden.length ? await mergeHeld(store).catch((error) => ({ unknown: error.message })) : undefined
  if (held) return damagedWait(hidden, held, path.join(store.directory, "tasks"))
  const { listConsultations } = await import("./council-store.js")
  const { isLocal } = await import("./lock.js")
  // Native sessions can be idle between council posts. The owning Instance must also survive
  // the driver's report, wake and cleanup, which finish before finishedAt is recorded. A consultation
  // whose record cannot be read has no driver to keep: each driver step reads and rewrites that record.
  return (await listConsultations(store, { damaged: () => {} })).some((item) => isLocal(item.driver) && !item.finishedAt)
}

// A damaged task record hides its state: it may be a task in testing or integrating, whose merge gate
// or merge the root runs. Each of those leaves evidence outside the task record while it runs, and the
// reload is judged by that instead: a merge into the main checkout holds the integration lock, a
// private rebase or a carried approval's tests hold the task's rebase lock, and a merge gate test holds
// a claim in test-gates/active.json from its request until its result is recorded. Only a living
// process holds them: a lock or claim of one that ended runs nothing. With none held, nothing a reload
// would end runs for that record, so the reload goes ahead; with one held, or evidence that cannot be
// read (which proves nothing either way), it waits. A task enters testing or integrating a moment
// before it takes its lock or claim; a record damaged in just that moment is not caught, which is
// accepted: a reload's teardown joins the root's running work and never stops Git halfway
// (src/team-plugin.js). Resolves what holds it, or undefined.
async function mergeHeld(store) {
  const { alive, lockState } = await import("./lock.js")
  const folder = path.join(store.directory, "locks")
  const locks = [...new Set((await readdir(folder)).flatMap((name) => name.match(/^((?:integration|rebase-task-[a-f0-9]{32})\.lock)\.\d+$/)?.[1] ?? []))]
  if ((await Promise.all(locks.map((name) => lockState(path.join(folder, name))))).some((state) => !state.free)) return "a merge or its gate"
  const { validateTestGateRecord } = await import("./team-test-gates.js")
  const gates = await store.records("test-gates").read("active.json")
  if (gates && validateTestGateRecord(gates).claims.some((claim) => alive(claim.ownerPID, claim.host))) return "a merge gate test"
}

// Names the first damaged record, what keeps the reload waiting (held: what runs, or { unknown } with
// why that cannot be read) and how the wait ends: once that work ends, or once the record is set aside
// (src/team-store.js setAsideTask), which says why the record could not be read. Task records that
// cannot even be listed (folder) name no record, so their reason is said instead. Names and reasons
// come from files, so they are made one plain line.
async function damagedWait(damaged, held, folder) {
  const { setAsideCommand } = await import("./team-store.js")
  const running = typeof held === "string" ? ` and ${held} is running that may be ${damaged[0].name ? "that task's" : "one of theirs"}`
    : `, and neither can what would show whether a merge runs (${oneLine(held.unknown).slice(0, 200)})`
  if (!damaged[0].name) return `the task records in ${folder} cannot be listed (${oneLine(damaged[0].reason).slice(0, 200)})${running}. `
    + `They apply ${typeof held === "string" ? "once it ends" : `once NurelCode can read ${path.dirname(folder)} again (check its permissions and disk)`}.`
  const more = damaged.length > 1 ? ` (and ${damaged.length - 1} more)` : ""
  return `the task record ${oneLine(damaged[0].name)}${more} cannot be read${running}. They apply ${typeof held === "string" ? "once it ends, or " : ""}once you set the record aside: ${setAsideCommand(damaged[0].name)}`
}

// The workspace's team store, or null where it never had one; it is never created here.
export async function existingStore(workspace) {
  const missing = await access(path.join(workspace, ".nurel", "team", "manifest.json")).then(() => false, (error) => { if (error.code === "ENOENT") return true; throw error })
  if (missing) return null
  const { teamStore } = await import("./team-store.js")
  return teamStore(workspace, { initialize: false })
}
