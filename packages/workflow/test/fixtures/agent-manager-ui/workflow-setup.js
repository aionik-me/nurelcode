import { appendFile, mkdir, readFile, realpath, writeFile } from "node:fs/promises"
import path from "node:path"
import { teamStore } from "../../../src/team-store.js"
import { sendMail } from "../../../src/team-mail.js"
import { logTeam } from "../../../src/team-log.js"
import { reserveTestGate } from "../../../src/team-test-gates.js"
import { createReviewAdmissions } from "../../../src/team-review-admission.js"
import { createReviewWorktree } from "../../../src/team-review-worktree.js"
import { commitTask, createTaskWorktree, prepareTaskCandidate, runGit } from "../../../src/team-worktree.js"
import { workflowRoster } from "../../../src/status.js"
import { snapshot } from "../team-snapshot.js"
import { teamRegistry } from "../team-registry.js"
import { REPOSITORY_CONFIG } from "../repository-config.js"

// UI-only team state for the Workflow view check: main's seeded chat coordinates tasks in several
// stages (queued, coding, fixing after a reviewer's finding, under review, waiting in the merge gate),
// with team mail both ways, a reply thread, mail between coders, a message longer than the log keeps,
// a root note and a merge lock wait. Real store, git worktrees, review admissions and gate claim; no
// broker, model or endpoint. `live` sends one more message later, while the view is open.
const [root, session, owner, mode] = process.argv.slice(2)
const directory = await realpath(path.join(root, "project"))
const store = await teamStore(directory)
const coordinator = { sessionID: session, directory }
const coderSession = (agent) => `ses_wf_${agent.replaceAll("-", "_")}`
const tasks = JSON.parse(await readFile(path.join(root, "workflow.json"), "utf8").catch(() => "{}"))
const actorOf = async (agent) => agent === "coordinator" ? store.actor(coordinator) : store.actor({ sessionID: coderSession(agent), directory: (await store.task(tasks[agent])).worktree })
const mail = async (from, message) => sendMail(store, await actorOf(from), message)

if (mode === "bind-review") {
  const review = await store.records("reviews").read((await store.task(tasks["api-coder"])).reviewID + ".json")
  await store.registerReviewer({ sessionID: process.argv[6], directory: review.directory, agent: review.reviewer.agent, parentSessionID: session })
  process.exit(0)
}

if (mode === "live") {
  await mail("backend", { to: "coordinator", intent: "update", body: "LIVE-MESSAGE: /users is done and its tests pass." })
  process.exit(0)
}

const git = async (args) => (await runGit(directory, args)).toString().trim()
await git(["init", "-q"])
await appendFile(path.join(directory, ".git", "config"), REPOSITORY_CONFIG)
await mkdir(path.join(directory, "src/api"), { recursive: true })
await writeFile(path.join(directory, "src/api/app.js"), "base\n")
await git(["add", "src/api/app.js"])
await git(["commit", "-qm", "base"])
const [baseCommit, baseTree] = (await git(["rev-parse", "HEAD", "HEAD^{tree}"])).split("\n")
await store.registerCoordinator(coordinator)
const registry = teamRegistry()
const admissions = createReviewAdmissions({ store, readRegistry: async () => registry })
const create = async (agent, title, test) => {
  const frozen = snapshot(agent)
  frozen.team.test = test ?? null
  return store.createTask({ coordinator, snapshot: frozen, title, prompt: "Workflow view fixture", baseCommit, baseTree })
}
const step = async (task, change) => store.transition(task.id, { revision: (await store.task(task.id)).revision, ...change })
const start = async (agent, title, test) => {
  const task = await create(agent, title, test)
  await createTaskWorktree(directory, task)
  await store.bindSession(task.id, { revision: task.revision, sessionID: coderSession(agent) })
  await step(task, { state: "running", phase: "executing" })
  tasks[agent] = task.id
  return task
}
// A coder's candidate, submitted and admitted for review by code-review.
const submit = async (task, file) => {
  // Started tasks carry their deadline, which the worktree checks compare.
  const current = await store.task(task.id)
  await writeFile(path.join(task.worktree, "src/api", file), `export const ${file.replace(/\W/g, "")} = 1\n`)
  await commitTask(directory, current, `feat: ${file}`)
  await step(task, { state: "waiting-review", candidate: await prepareTaskCandidate(directory, current) })
  const review = await admissions.request(coordinator, { taskID: task.id, reviewer: "code-review" })
  await createReviewWorktree(directory, review)
  await step(task, { state: "reviewing" })
  return review
}

const queued = await create("frontend", "WF-QUEUED add the settings page")
tasks.frontend = queued.id
const coding = await start("backend", "WF-CODING build the users API")
const docs = await start("docs-coder", "WF-DOCS document the users API")
const fixing = await start("ui-coder", "WF-FIX logout button")
const reviewing = await start("api-coder", "WF-REVIEW rate limits")
const gated = await start("tests-coder", "WF-GATE logout tests", "npm test")

// Coordinator and coder: a request, the coder's urgent question answering it, and the reply.
const request = await mail("coordinator", { to: "backend", intent: "request", body: "Please add GET /users with paging (WF-THREAD-REQUEST)." })
const question = await mail("backend", { to: "coordinator", intent: "question", urgent: true, re: request.id,
  body: "WF-THREAD-QUESTION: which auth scheme should /users use, session tokens or API keys?" })
await mail("coordinator", { to: "backend", intent: "reply", re: question.id, body: "Use the session tokens from auth.js. WF-THREAD-REPLY-FULL-TEXT" })
// Coder to coder, and a request longer than the log's 2000 characters, read in full from its mailbox.
await mail("backend", { to: "docs-coder", intent: "handoff", body: "WF-HANDOFF: the /users API is ready on my branch; document its paging parameters." })
await mail("coordinator", { to: "docs-coder", intent: "request",
  body: `WF-LONG-REQUEST: document the users API. ${"Each parameter needs an example request and response. ".repeat(60)}END-OF-LONG-MESSAGE` })

// The reviewer's finding on ui-coder's candidate, which sent it back to fixing; the root's note.
const rejected = await submit(fixing, "logout.js")
await logTeam(store.directory, { type: "verdict", task: fixing.id, review: rejected.id, reviewer: "code-review", approved: false,
  findings: "WF-FINDING: the logout button never clears the session cookie; add a test that fails without the fix." })
await step(fixing, { state: "fixing" })
await logTeam(store.directory, { type: "note", task: fixing.id, from: "root", detail: "The root could not resume the interrupted task (attempt 1 of 3): WF-ROOT-NOTE fixture" })
const active = await submit(reviewing, "limits.js")
// tests-coder's approved candidate waits for the merge gate, and a merge lock wait was recorded.
const approved = await submit(gated, "logout-tests.js")
await logTeam(store.directory, { type: "verdict", task: gated.id, review: approved.id, reviewer: "code-review", approved: true, findings: "Logout tests cover the cookie." })
await step(gated, { state: "approved" })
await step(gated, { state: "testing" })
await store.withStoreLock(() => reserveTestGate(store, { id: "4".repeat(32), reviewID: approved.id, taskID: gated.id, identityHash: "3".repeat(64), limit: 1,
  ownerPID: Number(owner), requestedAt: Date.now(), deadlineAt: Date.now() + 3600000 }, { ready: false }))
await logTeam(store.directory, { type: "integration-lock", phase: "queued", task: gated.id, target: "main", waitedMs: 60000, timeoutMs: 60000 })
await writeFile(path.join(root, "workflow.json"), JSON.stringify(tasks))
await writeFile(path.join(root, "workflow-state.json"), JSON.stringify({ directory: store.directory, reviewDirectory: active.directory, tasks: { queued: queued.id, coding: coding.id, docs: docs.id, fixing: fixing.id, reviewing: reviewing.id, gated: gated.id } }))

// The coders are registered, as a launch's roster lists them: the UI shows the registry's agents.
const registryFile = path.join(root, "registry.json")
const saved = JSON.parse(await readFile(registryFile, "utf8"))
Object.assign(saved.specialists["code-review"], { enabled: true, model: saved.main })
for (const id of Object.keys(tasks))
  saved.specialists[id] = { kind: "agent", role: "coder", enabled: true, model: saved.main, description: "Fixture coder", profile: "UI fixture" }
await writeFile(registryFile, JSON.stringify(saved))
const uiFile = path.join(root, "tui.json")
const ui = JSON.parse(await readFile(uiFile, "utf8"))
ui.plugin.find(([url]) => url.endsWith("/tui.jsx"))[1].roster.specialists = workflowRoster(saved).specialists
await writeFile(uiFile, JSON.stringify(ui))
