import { lstat, realpath } from "node:fs/promises"
import path from "node:path"
import { alive, provenHere } from "./lock.js"
import { ranBy } from "./memory-guard.js"
import { listServices, markedProcesses, projectKey, readMarker, stopServices } from "./services.js"
import { workingIn } from "./processes.js"
import { launcherEnded } from "./signals.js"
import { logTeam } from "./team-log.js"
import { ENDED } from "./task-states.js"

// What agents leave running after their work ends. A coder's Bash call may send a dev server to the
// background (setsid nohup npm run dev &), and nothing ends it with the call: it kept serving the
// task's old code, holding its port and CPU, from a checkout NurelCode had since parked, reused for
// another task or removed. Only what an agent's Bash call started for this project stops here, each
// process checked again before every signal (src/services.js stopServices); a terminal's or a shell's
// processes, anything NurelCode did not start, NurelCode itself and its parents, and what the agent
// of a task still being worked on started, never do.
// Who started a process is told by the marker src/services-plugin.js gives every command the runtime
// runs or, where its environment cannot be read, by where it works. macOS hides a signed app's
// environment: a headless Google Chrome a coder started in its worktree kept rendering on 7 cores
// for hours after its task timed out, unseen by a watch that read markers only. Such a process
// belongs to the agent of the task or review checkout it works in, with whatever else of its Bash
// call's process group stays, only when it started before that agent stopped working there, and
// only while nothing but init (launchd) and other such processes are its parents: under a live
// parent it is a command still running (the runtime's child), or another program's. Linux hands
// orphans to a subreaper (systemd --user) as often as to init, so there such a process is kept.

const END = { merged: "merged", cancelled: "was cancelled", "timed-out": "timed out", rejected: "was rejected", failed: "failed" }
// Linux names the working folder of a process whose folder was removed "PATH (deleted)".
const DELETED = / \(deleted\)$/
// Programs run by the script they are given: the exit line names that script (vite, not node).
const INTERPRETERS = /^(?:node|bun|deno|python3?|ruby|perl|sh|bash|zsh)$/
// A process two callers stop at once (a merged task's cleanup and the root's pass) is signalled
// once and noted once.
const stopping = new Map()

/**
 * How hard what the agent of a task still being worked on left running in the background may work:
 * one keeping more than `share` of a core busy for `minutes` on end is named to main once. Sampled
 * at most every `sampleMs`.
 */
export const RUNAWAY = { share: 1, minutes: 10, sampleMs: 60000 }

/**
 * The root's watch over what agents leave running (src/team-plugin.js): at its start, whatever the
 * agents of ended tasks and of launches that have ended left, and anything left in a parked
 * worktree or in a task or review checkout that is gone; at each call afterwards, what the agents
 * of the tasks that ended since left, and, at most every `runaway.sampleMs`, how hard what agents of
 * tasks still being worked on left running in the background works (RUNAWAY): one that keeps the
 * processor busy is named to main once, as a [Team watch] note (src/team-watch.js). One look runs
 * at a time; a call while one runs queues the next.
 */
export function watchLeftovers(store, { runaway = RUNAWAY } = {}) {
  const state = { seen: undefined, turn: Promise.resolve(), sampled: 0, busy: new Map() }
  const check = () => {
    state.turn = state.turn.then(async () => {
      const ended = (await store.tasks({ readable: true })).filter((task) => ENDED.has(task.state) && !state.seen?.has(task.id))
      const sweep = !state.seen
      state.seen = new Set([...state.seen ?? [], ...ended.map((task) => task.id)])
      if (sweep || ended.length) await stopLeftovers(store, { ended, sweep })
      if (Date.now() - state.sampled < runaway.sampleMs) return
      state.sampled = Date.now()
      await watchRunaways(store, state.busy, runaway)
    }).catch(() => undefined)
    return state.turn
  }
  void check()
  return check
}

/**
 * Stops what agents left running that nothing needs any more (the rules are leftovers' below):
 * whatever the agents of the `ended` tasks started, anything an agent started in a `retiring`
 * checkout ({ directory, task, park }: one being parked or removed now) and, sweeping at a root's
 * start, what the agents of a launch that has ended left anywhere, and anything left in a parked
 * worktree or a task or review checkout that is gone. Each stop is a team note. Answers the retiring
 * checkouts this project's marked processes still run in afterwards (directory -> what runs there):
 * those are removed, never parked.
 */
export async function stopLeftovers(store, { ended = [], retiring = [], sweep = false } = {}) {
  const key = projectKey(store.workspace)
  const within = checkoutFolders(store.workspace)
  const listed = await markedProcesses(key, { within }).catch((error) => error)
  if (listed instanceof Error) return unknown(store, retiring, listed)
  // A task whose record cannot be read is left out: its coder's processes run in its own checkout,
  // which is never one retiring, parked or gone, so none of them is stopped for it.
  const tasks = [...(await store.tasks({ readable: true })).filter((task) => !ended.some((item) => item.id === task.id)), ...ended]
  const context = { key, workspace: store.workspace, tasks, ended: ended.map((task) => task.id), retiring, sweep, self: selfOf(listed),
    gone: sweep ? await goneFolders(store.workspace, listed) : new Set(), checkouts: await checkouts(store, tasks), owners: sweep ? await endedOwners(listed) : new Set() }
  const chosen = leftovers(listed, context)
  if (chosen.length) await stopChosen(store, store.workspace, chosen, tasks)
  if (!retiring.length) return new Map()
  const after = chosen.length ? await markedProcesses(key, { within }).catch((error) => error) : listed
  if (after instanceof Error) return unknown(store, retiring, after)
  // A marked process still in the checkout also keeps it busy when the runtime is its ancestor:
  // terminals and an agent's surviving servers can both still be its children.
  const busy = new Map(retiring.flatMap((checkout) => {
    const running = after.filter((item) => readMarker(item.marker)?.project === key && !context.self.includes(item.pid) && inside(folderOf(item), checkout.directory))
    return running.length ? [[checkout.directory, running.map((item) => `${item.name} (pid ${item.pid})`).join(", ")]] : []
  }))
  await Promise.all(retiring.filter((checkout) => checkout.park && busy.has(checkout.directory)).map((checkout) => logTeam(store.directory, { type: "note", task: checkout.task.id, from: "root",
    detail: `${checkout.task.agent}'s worktree is removed rather than parked: ${busy.get(checkout.directory)} of this project still runs in it` })))
  return busy
}

/**
 * When a task goes into integration (src/team-integration-queue.js), what its coder left running in
 * its worktree stops: its candidate is settled and no turn of its coder runs until a fix or a conflict
 * repair, while a dev server or a headless browser it started there keeps writing into the checkout
 * its merge and private rebase read (a sample project: a browser's profile held an integration). Only processes
 * its coder started (its marker, or hidden and working there since before it stopped) that a look at
 * what works where (workingIn) proves work in that worktree; main's, a reviewer's and anything in a
 * review checkout keep running. Each stop is a team note, as is one that could not be made.
 */
export async function stopIntegrationLeftovers(store, task) {
  return Promise.resolve().then(async () => {
    const key = projectKey(store.workspace)
    const listed = await markedProcesses(key, { within: checkoutFolders(store.workspace) })
    if (!listed.length) return []
    const runner = await store.records("runners").read(`${task.id}.json`).catch(() => undefined)
    const linked = [
      ...listed.filter((item) => {
        const cwd = folderOf(item)
        if (cwd) return inside(cwd, task.worktree)
        return readMarker(item.marker)?.session === task.sessionID
      }).flatMap((item) => /^\d+$/.test(String(item.start ?? "")) ? [{ pid: item.pid, ticks: Number(item.start) }] : []),
      ...runner && provenHere(runner) && alive(runner.pid, runner.host, runner) && Number.isSafeInteger(runner.start) ? [{ pid: runner.pid, ticks: runner.start }] : [],
    ]
    const proven = new Set(((await workingIn([task.worktree], { linked })).get(task.worktree) ?? []).map((item) => item.pid))
    const tasks = await store.tasks({ readable: true })
    const chosen = leftovers(listed, { key, workspace: store.workspace, tasks, ended: [], retiring: [], sweep: false, self: selfOf(listed), gone: new Set(),
      checkouts: await checkouts(store, [task]), integrating: [{ task, proven }] })
    return chosen.length ? stopChosen(store, store.workspace, chosen, tasks) : []
  }).catch(async (error) => {
    await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail: `Could not stop what ${task.agent} left running in its worktree as its task went into integration: ${error.message}` }).catch(() => undefined)
    return []
  })
}

/**
 * The team note for a command the memory guard stopped (src/memory-guard.js startMemoryGuard's onStop,
 * with its reason): what it ran, why, and who ran it (ranBy). A task's coder, by its session or its
 * worktree, hears of it with its next tool result (src/team-tool-hooks.js); a command in a task's
 * review checkout is its merge gate's or review's, whose own result shows it killed.
 */
export async function noteStoppedCommand(store, stop, why) {
  const tasks = await store.tasks({ readable: true }).catch(() => [])
  const coder = tasks.find((task) => ranBy(stop, { session: task.sessionID, folder: task.worktree }))
  const checkout = coder ? undefined : tasks.find((task) => [task.reviewID, task.approvalID].filter(Boolean).some((id) => ranBy(stop, { folder: path.join(store.workspace, ".nurel", "reviews", id) })))
  const task = coder ?? checkout
  const command = stop.command.slice(0, 300)
  const who = coder ? `${coder.agent}'s command in task ${coder.id} (${clip(coder.title)})` : checkout ? `a command in the review checkout of ${checkout.agent}'s task ${checkout.id} (${clip(checkout.title)})` : "a command"
  await logTeam(store.directory, { type: "note", from: "root", ...task ? { task: task.id } : {},
    detail: `Stopped ${who} that ${why}${command ? `: ${command}` : ""}. It is ended with its whole process group; ${coder ? `${coder.agent} is told why with its next tool result` : "whoever ran it sees it killed"}.` })
}

/**
 * At NurelCode's exit, once its runtime has ended (src/cli.js): stops what the agents of this
 * session left running anywhere, its launches being `launchers` ("pid:start" each, those /restart
 * started it from first), with what the agents of any launch that has ended left and what a sweep at
 * a root's start stops. Each stop is a team note where the project has a team. Answers the line
 * that says what stopped, or undefined when nothing was left running.
 */
export async function stopSessionLeftovers(workspace, launchers) {
  const { teamStore } = await import("./team-store.js")
  const root = await realpath(workspace)
  const key = projectKey(root)
  const listed = await markedProcesses(key, { within: checkoutFolders(root) })
  if (!listed.length) return undefined
  // A project without a team still has main's leftovers.
  const store = await teamStore(root, { initialize: false }).catch(() => undefined)
  const tasks = store ? await store.tasks({ readable: true }).catch(() => []) : []
  const context = { key, workspace: root, tasks, ended: tasks.filter((task) => ENDED.has(task.state)).map((task) => task.id), retiring: [], sweep: true, exit: true,
    self: selfOf(listed), gone: await goneFolders(root, listed), checkouts: store ? await checkouts(store, tasks) : [],
    owners: new Set([...launchers.split(" ").filter(Boolean), ...await endedOwners(listed)]) }
  const chosen = leftovers(listed, context)
  if (!chosen.length) return undefined
  // Each process at the top of what stopped, with how its own part went: one note may hold several
  // (a Bash call's two servers), and a leader that had exited before its stop was not stopped here.
  const tops = (await stopChosen(store, root, chosen, tasks)).flatMap((tree) => tree.tops)
  const stopped = tops.filter((top) => !top.failed).map((top) => `${label(top.process)} (pid ${top.process.pid})`)
  const failed = tops.filter((top) => top.failed).map((top) => `${label(top.process)} (pid ${top.process.pid})`)
  if (!stopped.length && !failed.length) return undefined
  return [...stopped.length ? [`Stopped ${stopped.length} process${stopped.length === 1 ? "" : "es"} your agents left running: ${stopped.join(", ")}.`] : [],
    ...failed.length ? [`Could not stop ${failed.join(", ")}, which your agents left running: stop ${failed.length === 1 ? "it" : "them"} by pid.`] : []].join(" ")
}

/**
 * Which of this project's processes (src/services.js markedProcesses) to stop, each with why and
 * the task or checkout it stops for. Only what an agent's Bash call started: a process whose marker
 * says so or, its environment unreadable (hidden) and outside any terminal, one working in a task
 * or review checkout (surely started, at ps's whole seconds, by when its agent stopped working
 * there: `until`, as of `now`), a
 * parked worktree or a checkout that is gone, while no parent but init and other leftovers holds
 * it; then whatever else hidden stays of a leftover's process group. Never NurelCode's own process
 * or its parents (`self`), nor what the agent of a task still being worked on started
 * (`checkouts`: { directory, task, working, until }). Of the rest: what the agent of an `ended`
 * task started; what the coder of a task in `integrating` ({ task, proven }) started that works in its
 * worktree, of the pids `proven` to work there, the rest of its group included only when proven too;
 * what works in a `retiring` checkout, main's servers too; what the agents of the
 * launches in `owners` started, anywhere; sweeping, what works in a checkout of a task no live
 * process works on, in a parked worktree (.nurel/warm) or in a task or review checkout that is
 * `gone`. Main's servers anywhere else, in the main checkout or in a task's worktree that stays,
 * keep running while their launch runs. `exit`: NurelCode is exiting.
 */
export function leftovers(processes, context) {
  const coders = new Map(context.tasks.filter((task) => task.sessionID).map((task) => [task.sessionID, task]))
  const checkouts = context.checkouts ?? []
  const nurel = path.join(context.workspace, ".nurel")
  const later = context.exit ? "exit" : "earlier"
  const found = processes.flatMap((item) => {
    const marker = readMarker(item.marker)
    const cwd = folderOf(item)
    const hidden = !marker && item.hidden && !item.terminal
    if (context.self.includes(item.pid) || !hidden && (marker?.project !== context.key || marker.kind !== "agent")) return []
    const coder = coders.get(marker?.session)
    const checkout = hidden ? checkouts.find((entry) => inside(cwd, entry.directory)) : undefined
    if (coder && working(coder, checkouts) || checkout?.working) return []
    // One that may have started after its checkout's agent stopped working there (its task ended,
    // its runner was let go) is someone else's, the user's in a kept worktree. Its uptime is whole
    // seconds as ps counts them (macOS: the seconds between the clock's and its start's), so it
    // may have started up to a second later than now minus its uptime: only one that started no
    // later than that, even so, is the agent's. One ps says started in the second the agent
    // stopped is left alone; what its leftover group holds still goes with it (below).
    if (checkout?.until !== undefined && !((context.now ?? Date.now()) - item.uptime * 1000 + 1000 <= checkout.until)) return []
    // Whatever it is chosen for, a coder's process keeps its coder: before each signal its task's
    // runner is read again, and one a live process took up meanwhile (a resume) keeps it.
    const choose = (choice) => [{ process: item, ...coder ? { coder } : {}, ...choice }]
    const task = coder ?? checkout?.task
    if (task && context.ended.includes(task.id)) return choose({ why: "ended", task, ...checkout ? { directory: checkout.directory } : {} })
    const integrating = task && context.integrating?.find((entry) => entry.task.id === task.id)
    if (integrating) return integrating.proven.has(item.pid) ? choose({ why: "integrating", task, directory: task.worktree }) : []
    const retiring = context.retiring.find((entry) => inside(cwd, entry.directory))
    if (retiring) return choose({ why: "retiring", directory: retiring.directory, task: retiring.task })
    if (marker && context.owners?.has(marker.owner)) return choose({ why: later })
    if (!context.sweep) return []
    if (checkout && !ENDED.has(checkout.task.state)) return choose({ why: later, task: checkout.task, directory: checkout.directory })
    const parked = checkoutIn(cwd, path.join(nurel, "warm"))
    if (parked) return choose({ why: "parked", directory: parked })
    const gone = context.gone.has(cwd) && ["worktrees", "reviews"].map((folder) => checkoutIn(cwd, path.join(nurel, folder))).find(Boolean)
    return gone ? choose({ why: "gone", directory: gone }) : []
  })
  const chosen = parentless(found, (item) => item.process.hidden)
  // The rest of a leftover's process group goes with it for the same reason: markedProcesses lists
  // only the hidden members of a group whose leader has gone or is listed (an ended Bash call's).
  const groups = new Map(chosen.filter((item) => item.process.group > 1).map((item) => [item.process.group, item]))
  const members = processes.filter((item) => groups.has(item.group) && !chosen.some((entry) => entry.process.pid === item.pid) && item.hidden && !item.terminal && !readMarker(item.marker)
    && !context.self.includes(item.pid) && !checkouts.some((entry) => entry.working && inside(folderOf(item), entry.directory))
    && (groups.get(item.group).why !== "integrating" || context.integrating.some((entry) => entry.proven.has(item.pid))))
  return members.length ? parentless([...chosen, ...members.map((item) => ({ ...groups.get(item.group), process: item, anchor: groups.get(item.group).process }))], (item) => item.process.hidden) : chosen
}

// Whether the agent of a task works on it now (checkouts' working for its worktree), else whether it has not ended.
const working = (task, checkouts) => checkouts.find((entry) => entry.task.id === task.id && entry.directory === task.worktree)?.working ?? !ENDED.has(task.state)

// Those of `found` that no parent but launchd and others of `found` holds, of those `test` picks;
// one left out takes its children with it.
function parentless(found, test) {
  const pids = new Set(found.map((item) => item.process.pid))
  const kept = found.filter((item) => !test(item) || (item.process.ancestors ?? []).every((pid) => pids.has(pid)))
  return kept.length === found.length ? kept : parentless(kept, test)
}

// The folders whose processes are told by where they work: task and review checkouts, parked worktrees.
const checkoutFolders = (workspace) => ["worktrees", "reviews", "warm"].map((folder) => path.join(workspace, ".nurel", folder))

// NurelCode itself may run under an agent's Bash call (nurelcode team prune): never it or its parents.
const selfOf = (listed) => [process.pid, ...listed.find((item) => item.pid === process.pid)?.ancestors ?? [process.ppid]]

/**
 * The task and review checkouts of `tasks`, each with whether an agent works in it now (its task
 * has not ended and its coder's, in a review checkout its reviewer's, runner is a live process or
 * has not started; a runner record that cannot be read counts as live; a task in integration's coder
 * works in its worktree no more) and, when it can be told,
 * until when an agent worked there (until): when an ended task's record was archived, at its end
 * (now, for one that has just ended), or when its runner was let go after a turn. A runner left
 * mid-turn (active) by a process that has gone says nothing of when that process ended.
 */
async function checkouts(store, tasks) {
  const reviews = path.join(store.workspace, ".nurel", "reviews")
  return (await Promise.all(tasks.map(async (task) => {
    const ended = ENDED.has(task.state) ? await lstat(path.join(store.directory, "archive", `${task.id}.json`)).then((info) => info.mtimeMs, () => Date.now()) : undefined
    const entries = [...task.worktree ? [{ directory: task.worktree, records: "runners", id: task.id }] : [],
      ...[...new Set([task.reviewID, ...task.reviewHistory ?? []])].filter((id) => /^review-[a-f0-9]{32}$/.test(id ?? ""))
        .map((id) => ({ directory: path.join(reviews, id), records: "review-runners", id }))]
    return Promise.all(entries.map(async (entry) => {
      if (ended !== undefined) return { task, directory: entry.directory, working: false, until: ended }
      const runner = await store.records(entry.records).read(`${entry.id}.json`).catch(() => undefined)
      // A task in integration: its coder's turn is settled, and none runs until a fix or a conflict repair.
      const integrating = task.state === "integrating" && entry.records === "runners"
      return { task, directory: entry.directory, working: !integrating && (!runner || alive(runner.pid, runner.host)), until: runner?.status === "active" ? undefined : runner?.releasedAt }
    }))
  }))).flat()
}

// The launches these processes' markers name (their owners) whose launcher has ended.
async function endedOwners(listed) {
  const owners = [...new Set(listed.map((item) => readMarker(item.marker)?.owner).filter(Boolean))]
  const ended = await Promise.all(owners.map((owner) => launcherEnded(owner)))
  return new Set(owners.filter((_, index) => ended[index]))
}

/**
 * What the agents of tasks still being worked on left running in the background, sampled: a
 * process that keeps more than runaway.share of a core busy for runaway.minutes on end is named to
 * main once, as a [Team watch] note about its task (src/team-watch.js escalate). `busy` keeps each
 * process's stretch between samples.
 */
async function watchRunaways(store, busy, runaway) {
  const tasks = await store.tasks({ readable: true })
  if (tasks.every((task) => ENDED.has(task.state))) return busy.clear()
  const key = projectKey(store.workspace)
  const listed = await markedProcesses(key, { within: checkoutFolders(store.workspace) })
  const context = { key, tasks, self: selfOf(listed), checkouts: await checkouts(store, tasks) }
  const now = Date.now()
  const current = new Map(backgrounded(listed, context).map((item) => [`${item.process.pid}:${item.process.start}`, item]))
  ;[...busy.keys()].filter((id) => !current.has(id)).forEach((id) => busy.delete(id))
  const due = [...current].flatMap(([id, item]) => {
    const last = busy.get(id)
    // Busier than the share since the last sample keeps its stretch going; anything less starts it again.
    const since = last && (item.process.cpu - last.cpu) / ((now - last.at) / 1000) >= runaway.share ? last.since : { at: now, cpu: item.process.cpu }
    const told = since === last?.since && last.told
    busy.set(id, { at: now, cpu: item.process.cpu, since, told: told || now - since.at >= runaway.minutes * 60000 })
    return !told && now - since.at >= runaway.minutes * 60000 ? [{ id, item, since }] : []
  })
  if (!due.length) return
  const { escalate } = await import("./team-watch.js")
  await Promise.all(due.map((entry) => escalate(store, entry.item.task, { kind: "runaway", key: entry.id,
    evidence: `${label(entry.item.process)} (pid ${entry.item.process.pid}: ${clip(entry.item.process.command)}), which it left running in the background, has kept ${((entry.item.process.cpu - entry.since.cpu) / ((now - entry.since.at) / 1000)).toFixed(1)} cores busy for ${minutes(now - entry.since.at)}` })))
}

// What the agents of tasks still being worked on left running in the background: marked by its
// task's coder or, its environment unreadable, working in a checkout an agent works in; held by no
// parent but launchd and each other (a command still running is the runtime's child).
function backgrounded(processes, context) {
  const coders = new Map(context.tasks.filter((task) => task.sessionID).map((task) => [task.sessionID, task]))
  return parentless(processes.flatMap((item) => {
    const marker = readMarker(item.marker)
    if (context.self.includes(item.pid) || item.terminal) return []
    const coder = marker?.project === context.key && marker.kind === "agent" ? coders.get(marker.session) : undefined
    const task = coder && working(coder, context.checkouts) ? coder
      : !marker && item.hidden ? context.checkouts.find((entry) => entry.working && inside(folderOf(item), entry.directory))?.task : undefined
    return task ? [{ process: item, task }] : []
  }), () => true)
}

// Without a process list nothing proves a checkout free, so none is parked.
async function unknown(store, retiring, error) {
  await logTeam(store.directory, { type: "note", from: "root", detail: `Could not look for processes agents left running${retiring.some((checkout) => checkout.park) ? ", so no worktree is parked" : ""}: ${error.message}` })
  return new Map(retiring.map((checkout) => [checkout.directory, "a process NurelCode could not look for"]))
}

// The folders under .nurel/worktrees and .nurel/reviews that listed processes work in and that no
// longer exist: Linux marks a removed one, macOS still names its old path.
async function goneFolders(workspace, listed) {
  const checkouts = ["worktrees", "reviews"].map((folder) => path.join(workspace, ".nurel", folder))
  const folders = [...new Set(listed.map((item) => item.cwd ?? "").filter((cwd) => checkouts.some((folder) => checkoutIn(cwd.replace(DELETED, ""), folder))))]
  const missing = await Promise.all(folders.map((cwd) => DELETED.test(cwd) || lstat(cwd).then(() => false, (error) => error.code === "ENOENT")))
  return new Set(folders.filter((_, index) => missing[index]).map((cwd) => cwd.replace(DELETED, "")))
}

// Stops the chosen processes and notes each stopped tree (noteStops); answers the trees.
async function stopChosen(store, workspace, chosen, tasks) {
  // Read before the stops: a stopped server no longer says which ports it held. Only the ports are
  // attributed from it; each tree is told by the listing its processes were chosen from.
  const services = await listServices({ described: false }).catch(() => [])
  const results = await stopOnce(chosen, store)
  return noteStops(store, workspace, chosen.map((item, index) => ({ ...item, result: results[index] })), services, tasks)
}

// What a leftover was chosen for is asked again of the process as it is, before TERM and again
// before KILL (src/services.js stopServices, which reads all of them at once each time and looks at
// each pid's identity again right before its signal): it must still work in the same folder with
// the same marker, process group and terminal, its environment as readable as it was, and the agent
// of the task it stops for must not be working there again (its task resumed meanwhile). One that
// changed before TERM is left alone, unnoted; one that changed after TERM is not killed. One that
// another caller is stopping already is joined, not signalled again.
function stopOnce(chosen, store) {
  const id = (item) => `${item.process.pid}:${item.process.start}`
  const fresh = chosen.filter((item) => !stopping.has(id(item)))
  const refused = new Set()
  const stops = stopServices(fresh.map((item) => ({ pid: item.process.pid, process: item.process, chosen: item })), { allowed: async (current, service) => {
    const item = service.chosen
    const changed = folderOf(current) !== folderOf(item.process) || ["marker", "group", "terminal", "hidden"].some((field) => current[field] !== item.process[field]) || await resumed(store, item)
    if (changed) refused.add(item)
    return !changed
  } }).catch((error) => fresh.map(() => ({ error })))
  fresh.forEach((item, index) => {
    const stop = stops.then((results) => results[index].error ? (refused.has(item) ? { stopped: false, changed: true } : { stopped: false, error: results[index].error }) : results[index])
    stopping.set(id(item), stop)
    void stop.then(() => stopping.delete(id(item)))
  })
  return Promise.all(chosen.map((item) => fresh.includes(item) ? stopping.get(id(item)) : stopping.get(id(item)).then((result) => ({ ...result, joined: true }))))
}

// Whether an agent a leftover belongs to works again, read anew from the team's records: the coder
// whose marker it carries, in its worktree, or the agent of the task it stops for, in that task's
// checkout (its task resumed, or a live process took up its runner). An ended task never runs again
// (its states are final), and a project without a team (store) has no task to resume.
async function resumed(store, chosen) {
  const checks = [chosen.coder && { task: chosen.coder, directory: chosen.coder.worktree }, chosen.task && { task: chosen.task, directory: chosen.directory ?? chosen.task.worktree }]
    .filter((check) => check?.directory && !ENDED.has(check.task.state))
  if (!store || !checks.length) return false
  const tasks = await Promise.all(checks.map((check) => store.task(check.task.id).catch(() => check.task)))
  return (await checkouts(store, tasks)).some((entry) => entry.working && checks.some((check) => check.task.id === entry.task.id && check.directory === entry.directory))
}

// One note per stopped process tree (a dev server's npm and the node under it are one): who started
// it, the ports it listened on, its command and why it stopped; none without a team (store). Answers
// the trees: { head (the process it is named by), tops (each process it stopped that none it stopped
// is above, { process, failed } by what of it and under it stopped), failed }.
async function noteStops(store, workspace, stops, services, tasks) {
  const noted = stops.filter((item) => !item.result.joined && !item.result.gone && !item.result.changed)
  // A tree is headed by its farthest ancestor among those chosen, as they were listed, even one that
  // had exited before its stop. Trees whose leader had exited before they were listed (its children
  // went to launchd) still share its process group: with that group's leader gone (the agent's Bash
  // call that started them, which has ended), they are one too, not one note each.
  const leaders = stops.filter((item) => !item.result.joined && !item.result.changed)
  const pids = new Set(leaders.map((item) => item.process.pid))
  const headOf = (item) => {
    const leader = (item.process.ancestors ?? []).findLast((pid) => pids.has(pid))
    return leaders.find((entry) => entry.process.pid === leader) ?? item
  }
  const ended = new Set([...new Set(noted.map((item) => headOf(item).process.group))].filter((group) => group > 1 && !pids.has(group) && !alive(group)))
  const notedPids = new Set(noted.map((item) => item.process.pid))
  const topOf = (item) => (item.process.ancestors ?? []).findLast((pid) => notedPids.has(pid)) ?? item.process.pid
  const groups = Map.groupBy(noted, (item) => {
    const head = headOf(item)
    if (!ended.has(head.process.group)) return head.process.pid
    // Independent shells can inherit the same orphaned process group. Keep the
    // ports and the stop reason with the call and checkout they belong to.
    return JSON.stringify([head.process.group, head.process.marker ?? head.anchor?.marker, head.why, head.task?.id, head.directory])
  })
  return Promise.all([...groups.values()].map(async (group) => {
    const heads = [...new Set(group.map(headOf))].sort((a, b) => a.process.pid - b.process.pid)
    const head = heads[0]
    // A group's hidden member was started by whoever started the leftover it goes with.
    const session = readMarker(head.process.marker ?? head.anchor?.marker)?.session
    const who = session ? tasks.find((task) => task.sessionID === session)?.agent ?? (tasks.some((task) => task.coordinator?.sessionID === session) ? "main" : "an agent")
      : head.task && head.directory === head.task.worktree ? head.task.agent : head.task ? "a reviewer" : "an agent"
    const ports = [...new Set(services.filter((service) => [...heads, ...group].some((item) => item.process.pid === service.pid)).map((service) => service.port))].sort((a, b) => a - b)
    const what = `${who}'s ${ports.length ? `server on ${ports.map((port) => `:${port}`).join(" ")}` : `process ${head.process.pid}`} (${clip(head.process.command)}${group.length > 1 ? `, ${group.length} processes` : ""}) ${reason(workspace, head)}`
    const failed = group.find((item) => !item.result.stopped)
    if (store) await logTeam(store.directory, { type: "note", ...head.task ? { task: head.task.id } : {}, from: "root", detail: failed
      ? `Could not stop ${what}: ${failed.result.error?.message ?? (failed.result.refused ? "it outlived TERM and was then no longer what it was stopped for, so it was not killed" : "it still runs after TERM and KILL")}`
      : `Stopped ${what}${group.some((item) => item.result.forced) ? " (it ignored TERM, so it was killed)" : ""}` })
    const tops = [...Map.groupBy(group, topOf)].map(([pid, members]) => ({ process: members.find((item) => item.process.pid === pid).process, failed: members.some((item) => !item.result.stopped) }))
    return { head: head.process, tops, failed: Boolean(failed) }
  }))
}

// Why a process stopped, as the end of its note: "when its task merged".
function reason(workspace, item) {
  if (item.why === "ended") return `when its task ${END[item.task.state]}`
  if (item.why === "integrating") return "in its worktree when its task went into integration"
  if (item.why === "exit") return "when NurelCode exited"
  if (item.why === "earlier") return "left running by a NurelCode session that has ended"
  const where = path.relative(workspace, item.directory)
  if (item.why === "retiring" && item.task)
    return `in ${item.directory === item.task.worktree ? `${item.task.agent}'s worktree` : `review checkout ${path.basename(item.directory)}`} when that task ${END[item.task.state]}`
  if (item.why === "retiring") return `in ${where} before it was removed`
  if (item.why === "parked") return `left running in the parked worktree ${where}`
  return `left running in ${where}, a checkout that is gone`
}

// What the exit line and a watch note call a process: its program, or for an interpreter the script
// it was started with (node /app/node_modules/.bin/vite: vite).
function label(item) {
  const script = INTERPRETERS.test(item.name) ? item.command.split(" ")[1] : undefined
  return script && !script.startsWith("-") ? path.basename(script) : item.name
}

function minutes(ms) {
  const count = Math.round(ms / 60000)
  return count <= 1 ? "a minute" : `${count} minutes`
}

const clip = (text) => text.length > 80 ? `${text.slice(0, 79)}…` : text

const folderOf = (item) => (item.cwd ?? "").replace(DELETED, "")

// The checkout under `folder` that `cwd` is in: the folder's entry it is under.
function checkoutIn(cwd, folder) {
  if (!inside(cwd, folder) || cwd === folder) return undefined
  return path.join(folder, path.relative(folder, cwd).split(path.sep)[0])
}

function inside(file, folder) {
  if (!file || !folder) return false
  const relative = path.relative(folder, file)
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}
