import { pathOverlaps } from "./team-config.js"
import { logTeam } from "./team-log.js"
import { sendMail } from "./team-mail.js"
import { matchesTaskPath, taskPaths } from "./team-worktree.js"
import { RUNTIME } from "./engine/index.js"
import { ENDED } from "./task-states.js"

// A running task's paths widen only by main's explicit, recorded grant (workflow_task_paths): its
// coder asks by mail for a file it needs, and its refusal says so (src/team-worktree.js). Each grant
// is kept in path-grants/<task id>.json with main's reason, the tasks it knowingly shares files with,
// and when; the store reads them with the task (pathGrants), so every check of a write, a commit, a
// carry or a rebase sees the same paths (taskPaths). Paths are never taken away.

const RESERVED = new Set([".git", ".nurel", RUNTIME.projectFolder])
const LIMIT = 64

/**
 * Main's grant of more paths to one of its tasks. Refused, with what to do instead, for an ended task,
 * a task without paths of its own, and paths covering a file another active task builds as a frozen
 * asset; paths other active tasks may also edit (their paths, or files their candidate changes) need
 * shared: true. Resolves the tool's answer: { widened, ... }.
 */
export async function widenTaskPaths(store, identity, taskID, { add, reason, shared = false }) {
  const actor = await store.actor(identity)
  requireRequest(add, reason)
  // One decision under the store lock, against the task and the other active tasks as they are then,
  // so grants made at once see each other: each grant is written under the same lock.
  const decided = await store.withStoreLock(async () => {
    const task = await store.task(taskID)
    if (actor.role !== "coordinator" || task.coordinator.sessionID !== actor.sessionID) throw new Error("Task belongs to a different coordinator")
    const refused = ownRefusal(task)
    if (refused) return { widened: false, reason: refused }
    const held = taskPaths(task)
    // A plain path one of its patterns already covers adds nothing.
    const added = [...new Set(add)].filter((pattern) => !held.some((item) => item === pattern || !/[*?]/.test(pattern) && matchesTaskPath(pattern, item)))
    if (!added.length) return { widened: false, reason: `Task ${task.id} may already edit ${add.join(", ")}: its paths are ${held.join(", ")}` }
    if (held.length + added.length > LIMIT) return { widened: false, reason: `Task ${task.id} would hold ${held.length + added.length} paths, over ${LIMIT}: name a folder or a glob that covers several files instead` }
    const others = (await store.tasks({ activeOnly: true })).filter((other) => other.id !== task.id)
    const locks = assetLocks(others, added)
    const one = (items, single, plural) => items.length === 1 ? single : plural
    if (locks.length) return { widened: false, locks, reason: `${one(locks, "Another active task builds a frozen asset", "Other active tasks build frozen assets")} there: ${locks.map((lock) => `task ${lock.task} (${lock.agent}) builds ${lock.asset} in ${lock.file} against its frozen targets, and ${lock.pattern} covers it`).join("; ")}. Name paths that leave ${one(locks, "it", "them")} out, ask ${one(locks, "that task's coder", "those tasks' coders")} to make the change (workflow_message), or add them once ${one(locks, "it ends", "they end")}` }
    const sharing = sharedWork(others, added)
    if (sharing.length && !shared) return { widened: false, sharing, reason: `${one(sharing, "Another active task", `${sharing.length} other active tasks`)} may edit the same files as ${added.join(", ")}: ${sharing.map(shareText).join("; ")}. Whichever merges second rebases onto the other, maybe with conflicts. To add them anyway, call again with shared: true; or ask ${one(sharing, "that task's coder", "those tasks' coders")} to make the change (workflow_message), or add them once ${one(sharing, "it merges", "they merge")}` }
    const grant = { paths: added, reason: reason.trim().slice(0, 2000), at: Date.now(), ...(sharing.length ? { shared: sharing.map((item) => item.task) } : {}) }
    const record = await store.records("path-grants").read(`${task.id}.json`) ?? { version: 1, taskID: task.id, grants: [] }
    await store.records("path-grants").write(`${task.id}.json`, { ...record, grants: [...record.grants, grant] })
    return { task: await store.task(task.id), grant, sharing }
  })
  if (!decided.grant) return decided
  const task = decided.task
  const paths = taskPaths(task)
  await logTeam(store.directory, { type: "note", task: task.id, from: "coordinator", detail: `Paths added: ${decided.grant.paths.join(", ")}${decided.grant.shared ? ` (shared with ${decided.grant.shared.join(", ")})` : ""}: ${decided.grant.reason}` }).catch(() => undefined)
  const told = await sendMail(store, actor, { to: task.id, intent: "update",
    body: `Main added ${decided.grant.paths.join(", ")} to this task's paths (${decided.grant.reason}). This task may now edit files that match ${paths.join(" or ")}.` }).catch((error) => ({ error: error.message }))
  const maximum = task.snapshot.permission.maximumPaths
  return { widened: true, taskID: task.id, added: decided.grant.paths, paths, ...(decided.sharing.length ? { sharing: decided.sharing } : {}),
    note: [told.error ? `The coder was not told: ${told.error}.` : "The coder is told by mail.",
      decided.sharing.length && "Other active tasks may edit the same files: expect merge conflicts or rebases.",
      maximum && `Its coder's own paths (${maximum.join(", ")}) still apply; only the user changes those.`].filter(Boolean).join(" ") }
}

/**
 * Main's grant to one of its running tasks of the system commands a coder is otherwise refused (sudo,
 * system-wide installs, unpacking system packages: src/team-tools.js coderSystemRefusal), kept in
 * system-grants/<task id>.json with main's reason. The tool that calls it has asked the user first
 * (permission coder_system_commands). Resolves the tool's answer: { granted, ... }.
 */
export async function grantSystemCommands(store, identity, taskID, { reason }) {
  const actor = await store.actor(identity)
  if (typeof reason !== "string" || !reason.trim() || reason.length > 2000) throw new Error("Say why in reason (at most 2000 characters)")
  const task = await store.task(taskID)
  if (actor.role !== "coordinator" || task.coordinator.sessionID !== actor.sessionID) throw new Error("Task belongs to a different coordinator")
  if (ENDED.has(task.state)) return { granted: false, reason: `Task ${task.id} is ${task.state}` }
  await store.records("system-grants").write(`${task.id}.json`, { version: 1, taskID: task.id, reason: reason.trim().slice(0, 2000), at: Date.now() })
  await logTeam(store.directory, { type: "note", task: task.id, from: "coordinator", detail: `System commands granted (sudo, system-wide installs): ${reason.trim()}` }).catch(() => undefined)
  const told = await sendMail(store, actor, { to: task.id, intent: "update",
    body: `Main granted this task system commands (${reason.trim()}): sudo and system-wide installs now run when the task needs them. Prefer project-local installs all the same.` }).catch((error) => ({ error: error.message }))
  return { granted: true, taskID: task.id, note: told.error ? `The coder was not told: ${told.error}.` : "The coder is told by mail." }
}

// Worktree-relative paths or globs, as a task starts with (src/team-config.js), outside the state
// no task writes.
function requireRequest(add, reason) {
  const valid = Array.isArray(add) && add.length >= 1 && add.length <= LIMIT && add.every((item) => typeof item === "string" && item && item.trim() === item && item.length <= 200
    && !item.includes("\0") && !item.startsWith("/") && !item.split(/[\\/]/).includes("..") && !RESERVED.has(item.split(/[\\/]/)[0].normalize("NFC").toLowerCase()))
  if (!valid) throw new Error(`Invalid paths to add: use 1 to ${LIMIT} worktree-relative paths or globs (a file, a folder, or such as test/**), without .. segments and outside git's and NurelCode's own state`)
  if (typeof reason !== "string" || !reason.trim() || reason.length > 2000) throw new Error("Say why in reason (at most 2000 characters)")
}

function ownRefusal(task) {
  if (ENDED.has(task.state)) return `Task ${task.id} has ended (${task.state}); its paths no longer change. Start a new task with workflow_task_start continue_from: ${task.id} and the paths the work needs: its committed work comes with it`
  const maximum = task.snapshot.permission.maximumPaths
  if (taskPaths(task) === null) return `Task ${task.id} has no paths of its own: it may already edit any file${maximum ? ` its coder's own paths allow (${maximum.join(", ")}), which only the user changes` : ""}`
}

// The files other active tasks build as frozen 3D assets (snapshot.assets) that an added path covers.
function assetLocks(others, added) {
  return others.flatMap((other) => Object.entries(other.snapshot.assets?.files ?? {}).flatMap(([asset, file]) => {
    const pattern = added.find((item) => matchesTaskPath(file, item))
    return pattern ? [{ task: other.id, agent: other.agent, asset, file, pattern }] : []
  }))
}

// Other active tasks that may edit the same files: by their paths, as workflow_task_start reports an
// overlap, or by the files their candidate already changes, which tasks without paths have too.
function sharedWork(others, added) {
  const declared = pathOverlaps(added, others)
  return others.flatMap((other) => {
    const paths = declared.find((item) => item.task === other.id)?.paths ?? []
    const files = (other.candidate?.files ?? []).filter((file) => added.some((pattern) => matchesTaskPath(file, pattern)))
    return paths.length || files.length ? [{ task: other.id, agent: other.agent, title: other.title.slice(0, 120), ...(paths.length ? { paths } : {}), ...(files.length ? { files: files.slice(0, 10) } : {}) }] : []
  })
}

function shareText(item) {
  return `task ${item.task} (${item.agent}: "${item.title}"${item.paths ? `; its paths ${item.paths.join(", ")}` : ""}${item.files ? `; its candidate changes ${item.files.join(", ")}` : ""})`
}
