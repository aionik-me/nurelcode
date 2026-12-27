import { test } from "node:test"
import assert from "node:assert/strict"
import { projectKey, serviceMarker } from "../src/services.js"
import { leftovers } from "../src/team-services.js"

const ROOT = "/home/me/shop"
const KEY = projectKey(ROOT)
const TASK = "task-0123456789abcdef0123456789abcdef"
const OTHER = "task-fedcba9876543210fedcba9876543210"
const tasks = [
  { id: TASK, agent: "coder-2", sessionID: "ses_done", state: "merged", worktree: `${ROOT}/.nurel/worktrees/${TASK}`, coordinator: { sessionID: "ses_main" } },
  { id: OTHER, agent: "coder-1", sessionID: "ses_live", state: "running", worktree: `${ROOT}/.nurel/worktrees/${OTHER}`, coordinator: { sessionID: "ses_main" } },
]
const context = { key: KEY, workspace: ROOT, tasks, ended: [TASK], retiring: [], sweep: false, self: [900, 800], gone: new Set() }
const agent = (session) => serviceMarker({ project: ROOT, kind: "agent", session, call: "call_1" })
const proc = (fields) => ({ pid: 4000, ancestors: [1], name: "node", command: "node server.js", cwd: ROOT, start: "1", ...fields })
const why = (processes, change = {}) => leftovers(processes, { ...context, ...change }).map((item) => [item.process.pid, item.why, item.task?.id ?? item.directory ?? null])

test("what the coder of an ended task started stops wherever it runs; a running task's coder keeps everything it started", () => {
  assert.deepEqual(why([proc({ marker: agent("ses_done"), cwd: "/tmp/elsewhere" })]), [[4000, "ended", TASK]])
  assert.deepEqual(why([proc({ marker: agent("ses_live"), cwd: tasks[1].worktree })], { retiring: [{ directory: tasks[1].worktree }], sweep: true }), [],
    "even in a checkout that retires, and sweeping")
  assert.deepEqual(why([proc({ marker: agent("ses_done") })], { ended: [] }), [], "an ended task not being stopped now leaves only the folder rules")
})

test("what any agent of this project started in a retiring checkout stops, main's servers too; main's servers elsewhere stay", () => {
  const retiring = [{ directory: tasks[0].worktree, task: tasks[0] }]
  assert.deepEqual(why([proc({ marker: agent("ses_main"), cwd: `${tasks[0].worktree}/web` })], { ended: [], retiring }), [[4000, "retiring", TASK]])
  assert.deepEqual(why([proc({ marker: agent("ses_main") }), proc({ pid: 4001, marker: agent("ses_main"), cwd: tasks[1].worktree })], { ended: [], retiring, sweep: true }), [],
    "the main checkout and a task's worktree that stays")
  assert.deepEqual(why([proc({ marker: agent("ses_main"), cwd: `${tasks[0].worktree}-copy` })], { ended: [], retiring }), [], "a sibling folder whose name begins the same is not inside it")
  assert.deepEqual(why([proc({ marker: agent("ses_main"), cwd: `${tasks[0].worktree} (deleted)` })], { ended: [], retiring }), [[4000, "retiring", TASK]], "Linux's name for a removed folder")
})

test("never a terminal's or a shell's process, another project's, one NurelCode did not mark, nor NurelCode itself or its parents", () => {
  const retiring = [{ directory: tasks[0].worktree, task: tasks[0] }]
  const cwd = tasks[0].worktree
  for (const [label, item] of [
    ["a terminal tab", proc({ cwd, marker: serviceMarker({ project: ROOT, kind: "terminal" }) })],
    ["a shell on the server", proc({ cwd, marker: serviceMarker({ project: ROOT, kind: "shell" }) })],
    ["another project's agent", proc({ cwd, marker: serviceMarker({ project: "/home/me/other", kind: "agent", session: "ses_done", call: "c" }) })],
    ["a damaged marker", proc({ cwd, marker: "v1:zz:agent:ses_done:c" })],
    ["no marker (a gate run, a language server)", proc({ cwd, workspace: ROOT })],
    ["NurelCode itself", proc({ pid: 900, cwd, marker: agent("ses_done") })],
    ["NurelCode's parent", proc({ pid: 800, cwd, marker: agent("ses_done") })],
  ]) assert.deepEqual(why([item], { retiring, sweep: true }), [], label)
})

test("sweeping at a root's start: what an agent left in a parked worktree or in a task or review checkout that is gone stops", () => {
  const parked = `${ROOT}/.nurel/warm/coder-2`
  const removed = `${ROOT}/.nurel/worktrees/task-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`
  const review = `${ROOT}/.nurel/reviews/review-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb`
  const processes = [proc({ pid: 1, marker: agent("ses_main"), cwd: `${parked}/web` }), proc({ pid: 2, marker: agent("ses_x"), cwd: removed }),
    proc({ pid: 3, marker: agent("ses_x"), cwd: review }), proc({ pid: 4, marker: agent("ses_x"), cwd: tasks[1].worktree }), proc({ pid: 5, marker: agent("ses_x"), cwd: `${ROOT}/.nurel/warm` })]
  const gone = new Set([removed, review, tasks[1].worktree.replace(OTHER, "task-cccccccccccccccccccccccccccccccc")])
  assert.deepEqual(why(processes, { ended: [], sweep: true, gone }), [[1, "parked", parked], [2, "gone", removed], [3, "gone", review]])
  assert.deepEqual(why(processes, { ended: [], gone }), [], "only a root's start sweeps")
  assert.deepEqual(why([proc({ marker: agent("ses_x"), cwd: `${ROOT}/src` })], { ended: [], sweep: true, gone: new Set([`${ROOT}/src`]) }), [], "a gone folder outside the checkouts says nothing")
})

// Processes whose environment cannot be read (macOS hides Google Chrome's), told by where they work.
const checkouts = [{ task: tasks[0], directory: tasks[0].worktree, working: false }, { task: tasks[1], directory: tasks[1].worktree, working: true }]
const hidden = (fields) => proc({ marker: undefined, hidden: true, terminal: "", group: 4999, ...fields })

test("a process whose environment cannot be read belongs to the task of the checkout it works in: once that task ended it stops with its tree and the hidden rest of its group; while the task is worked on it stays", () => {
  const chrome = hidden({ pid: 5000, cwd: tasks[0].worktree, ancestors: [] })
  const gpu = hidden({ pid: 5001, cwd: `${tasks[0].worktree}/web`, ancestors: [5000] })
  const crashpad = hidden({ pid: 5002, cwd: "/", ancestors: [] })
  const live = hidden({ pid: 6000, cwd: `${tasks[1].worktree}/web`, ancestors: [], group: 5999 })
  const liveGroup = hidden({ pid: 6001, cwd: "/", ancestors: [], group: 5999 })
  assert.deepEqual(why([chrome, gpu, crashpad, live, liveGroup], { checkouts }), [[5000, "ended", TASK], [5001, "ended", TASK], [5002, "ended", TASK]])
  assert.deepEqual(why([live, liveGroup], { checkouts, sweep: true, exit: true }), [], "a task still worked on keeps what works in its checkout, at exit too")
  assert.deepEqual(why([chrome], { checkouts, ended: [] }), [], "an ended task not being stopped now leaves only the folder rules")
})

test("a hidden process is never stopped in a terminal, under a live parent (a command still running) or another program, with a readable environment, or in a checkout no task claims", () => {
  const cwd = tasks[0].worktree
  for (const [label, processes] of [
    ["in a terminal", [hidden({ cwd, ancestors: [], terminal: "ttys004" })]],
    ["the runtime's command still running, and its child", [hidden({ pid: 4100, cwd, ancestors: [900, 1] }), hidden({ pid: 4101, cwd, ancestors: [4100, 900, 1] })]],
    ["another program's child (an editor opened on the worktree), and its own", [hidden({ pid: 4200, cwd, ancestors: [7000] }), hidden({ pid: 4201, cwd, ancestors: [4200, 7000] })]],
    ["a readable environment without a marker", [proc({ cwd, ancestors: [], hidden: false, terminal: "" })]],
    ["a checkout no task claims", [hidden({ cwd: `${ROOT}/.nurel/worktrees/task-dddddddddddddddddddddddddddddddd`, ancestors: [] })]],
    ["NurelCode itself", [hidden({ pid: 900, cwd, ancestors: [] })]],
  ]) assert.deepEqual(why(processes, { checkouts, sweep: true }), [], label)
  const chrome = hidden({ pid: 5000, cwd, ancestors: [] })
  assert.deepEqual(why([chrome, hidden({ pid: 5003, cwd: "/", ancestors: [], terminal: "ttys004" }), hidden({ pid: 5004, cwd: tasks[1].worktree, ancestors: [] }),
    hidden({ pid: 5005, cwd: "/", ancestors: [7000] })], { checkouts }), [[5000, "ended", TASK]], "of its group, nothing in a terminal, in a checkout worked in, or held by another program")
})

test("sweeping, a hidden process in the checkout of a task no live process works on stops; at exit too", () => {
  const stalled = [{ task: tasks[1], directory: tasks[1].worktree, working: false }]
  const chrome = hidden({ pid: 5000, cwd: tasks[1].worktree, ancestors: [] })
  assert.deepEqual(why([chrome], { checkouts: stalled, ended: [], sweep: true }), [[5000, "earlier", OTHER]])
  assert.deepEqual(why([chrome], { checkouts: stalled, ended: [], sweep: true, exit: true }), [[5000, "exit", OTHER]])
  assert.deepEqual(why([chrome], { checkouts: stalled, ended: [] }), [], "only a sweep or an exit")
})

test("what the agents of the launches in owners started stops anywhere, main's servers too; a task still worked on keeps its coder's", () => {
  const owned = (session, owner) => serviceMarker({ project: ROOT, kind: "agent", session, call: "call_1", owner })
  const processes = [proc({ pid: 1, marker: owned("ses_main", "4100:1") }), proc({ pid: 2, marker: owned("ses_main", "4200:1") }), proc({ pid: 3, marker: owned("ses_live", "4100:1"), cwd: tasks[1].worktree }),
    proc({ pid: 4, marker: agent("ses_main") })]
  assert.deepEqual(why(processes, { ended: [], checkouts, owners: new Set(["4100:1"]) }), [[1, "earlier", null]])
  assert.deepEqual(why(processes, { ended: [], checkouts, owners: new Set(["4100:1"]), sweep: true, exit: true }), [[1, "exit", null]])
  const stalled = [{ task: tasks[1], directory: tasks[1].worktree, working: false }]
  assert.deepEqual(why(processes, { ended: [], checkouts: stalled, owners: new Set(["4100:1"]) }), [[1, "earlier", null], [3, "earlier", null]], "a coder no live process runs")
})

test("a hidden process that started after its checkout's agent stopped working there is someone else's: the user's in a kept worktree", () => {
  const now = 1761300000000
  const ended = [{ task: tasks[0], directory: tasks[0].worktree, working: false, until: now - 600000 }]
  const chrome = hidden({ pid: 5000, cwd: tasks[0].worktree, ancestors: [], uptime: 3600 })
  const later = hidden({ pid: 5100, cwd: tasks[0].worktree, ancestors: [], uptime: 60, group: 5099 })
  const helper = hidden({ pid: 5001, cwd: tasks[0].worktree, ancestors: [5000], uptime: 30 })
  assert.deepEqual(why([chrome, later, helper], { checkouts: ended, now }), [[5000, "ended", TASK], [5001, "ended", TASK]], "a leftover's later helper goes with its group")
  const released = [{ task: tasks[1], directory: tasks[1].worktree, working: false, until: now - 600000 }]
  assert.deepEqual(why([hidden({ cwd: tasks[1].worktree, ancestors: [], uptime: 60 })], { checkouts: released, ended: [], sweep: true, now }), [], "after its runner was let go")
  assert.deepEqual(why([hidden({ cwd: tasks[1].worktree, ancestors: [], uptime: 900 })], { checkouts: released, ended: [], sweep: true, now }), [[4000, "earlier", OTHER]])
})

test("at ps's whole seconds, a hidden process is the agent's only when it surely started by the time its agent stopped: a second before, not in that second or after", () => {
  const now = 1761300000000
  const until = now - 600000
  const ended = [{ task: tasks[0], directory: tasks[0].worktree, working: false, until }]
  // Its uptime as ps counts it: now minus it is when it seems to have started, and it may have started up to a second later.
  const started = (offset) => hidden({ cwd: tasks[0].worktree, ancestors: [], uptime: (now - (until + offset)) / 1000 })
  assert.deepEqual(why([started(-1000)], { checkouts: ended, now }), [[4000, "ended", TASK]], "a second before its task ended")
  assert.deepEqual(why([started(0)], { checkouts: ended, now }), [], "in the second its task ended: it may have started after")
  assert.deepEqual(why([started(1000)], { checkouts: ended, now }), [], "a second after")
  const released = [{ task: tasks[1], directory: tasks[1].worktree, working: false, until }]
  const runnerStarted = (offset) => hidden({ cwd: tasks[1].worktree, ancestors: [], uptime: (now - (until + offset)) / 1000 })
  assert.deepEqual([-1000, 0, 1000].map((offset) => why([runnerStarted(offset)], { checkouts: released, ended: [], sweep: true, now }).length), [1, 0, 0], "the same around its runner's release")
})
