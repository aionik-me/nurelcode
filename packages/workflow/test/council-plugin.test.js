import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { promisify } from "node:util"
import councilPlugin from "../src/council-plugin.js"
import { teamStore } from "../src/team-store.js"
import { decideProposal, loadGoal, proposeGoalChange, recordEvidence, setUserGoal } from "../src/goal.js"
import { completePlan, readPlan, setPlan } from "../src/plan-record.js"
import { listObjections } from "../src/objections.js"
import { claimCompletion, claimTurn, listConsultations, listPosts, listTurns, openConsultation, publishPost, readConsultation, settleTurn, updateConsultation } from "../src/council-store.js"
import { readTeamLog } from "../src/team-log.js"
import { sourceIdentity } from "../src/council-sandbox.js"
import { CONTINUE_TEXT } from "../src/team-lineage.js"
import { laneFile } from "../src/team-transport.js"
import { niceStatement } from "../src/machine-pool.js"

const run = promisify(execFile)
const MAIN = "http://192.168.231.21:8080"
const QUESTION = "Is the snake game done?"
const skeptic = { enabled: true, description: "Skeptical verifier: assume it is broken until shown otherwise", model: "lan/glm", forkContext: true }
const glimmer = { enabled: true, description: "Independent reviewer on a different model", model: "local/second" }

// Main is lan/glm on an unpinned server that takes two requests at once; a coder on its own
// server makes this a coding-team workspace. skeptic forks main, glimmer starts cold.
function registry({ members = { skeptic, glimmer }, settings = {} } = {}) {
  return { version: 1, main: "lan/glm",
    providers: {
      lan: { kind: "openai-compatible", contextSource: "llama.cpp", parallelSlots: 4, baseURL: `${MAIN}/v1`, models: { glm: { id: "glm", tools: true, context: 32768 } } },
      local: { kind: "openai-compatible", baseURL: "http://127.0.0.1:9101/v1", models: { second: { id: "second", tools: true, context: 32768, effort: { levels: ["low", "high"] } } } },
      work: { kind: "openai-compatible", baseURL: "http://127.0.0.1:9102/v1", models: { coder: { id: "coder", tools: true, context: 32768 } } },
    },
    specialists: { coder: { kind: "agent", role: "coder", enabled: true, model: "work/coder", description: "Coder", profile: "General implementation" } },
    team: { concurrency: { [MAIN]: 2 } },
    council: { members, settings } }
}

// A real workspace (a Git checkout with one commit unless git is false) and its registry file
// beside it. load() starts one plugin Instance; a second call is a second Instance or a restart.
async function setup(t, { git = true, members, settings, options = {} } = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-council-plugin-")))
  const directory = path.join(root, "work")
  const owned = { plugins: [], engines: new Map(), sweeps: new Set(), cleanup: [], client: undefined }
  t.after(async () => {
    const timer = new AbortController()
    await Promise.race([(async () => {
      // Start all disposals before releasing scripted calls they may be waiting on.
      await Promise.all([...owned.plugins.map((plugin) => plugin.dispose()), ...owned.cleanup.map((close) => close())])
      // A persisted finishedAt can precede the driver's final log write. These
      // actual engines belong only to this fixture, shared by its own Instances.
      while (owned.sweeps.size || owned.engines.get(directory)?.running.size)
        await Promise.all([...owned.sweeps, ...(owned.engines.get(directory)?.running.values() ?? [])])
    })(), setTimeout(15000, undefined, { signal: timer.signal }).then(() => assert.fail("fixture-owned council work did not settle before workspace removal"))])
      .finally(() => timer.abort())
    owned.engines.clear()
    await rm(root, { recursive: true, force: true })
    if (owned.client) assert.deepEqual(owned.client.failures.map((error) => error.message), [], "every scripted member turn ran without an unexpected refusal")
  })
  await mkdir(directory)
  if (git) {
    await writeFile(path.join(directory, "README.md"), "snake\n")
    for (const args of [["init", "-q"], ["add", "README.md"], ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "init"]])
      await run("git", args, { cwd: directory })
  }
  const file = path.join(root, "registry.json")
  await writeFile(file, JSON.stringify(registry({ members, settings })))
  const client = runtime(directory)
  owned.client = client
  const sandboxes = fakeSandboxes()
  const load = async () => {
    const plugin = await councilPlugin({ directory, client }, { workspace: directory, registry: file, coordinator: "nurel", chatAgents: ["thinker"], sandboxes, engines: owned.engines, sweeps: owned.sweeps, ...options })
    owned.plugins.push(plugin)
    client.plugin = plugin
    return plugin
  }
  return { directory, file, client, sandboxes, load, cleanup: owned.cleanup }
}

// The runtime behind input.client, in memory. A prompt runs chat.message first (a refusal fails
// the prompt before anything is stored), then the member's scripted turn, which calls the
// plugin's tools from one assistant message whose parent is the turn's user message.
function runtime(directory) {
  const sessions = new Map()
  const calls = { fork: [], create: [], update: [], remove: [], prompt: [], promptAsync: [], permissions: [], toasts: [] }
  const counter = { value: 0 }
  const next = (prefix) => `${prefix}_${String(++counter.value).padStart(4, "0")}`
  const ok = (data) => ({ data, response: { status: 200 } })
  const missing = (what) => ({ error: { name: "NotFoundError", data: { message: `${what} not found` } }, response: { status: 404 } })
  const open = (id, messages = []) => sessions.set(id, { id, messages, busy: false, agent: "nurel" }).get(id)
  open("ses_main", [{ info: { id: "msg_main_user", sessionID: "ses_main", role: "user" }, parts: [] },
    { info: { id: "msg_main_reply", sessionID: "ses_main", role: "assistant", parentID: "msg_main_user", providerID: "lan", modelID: "glm",
      tokens: { input: 1000, output: 100, cache: { read: 0, write: 0 } }, time: { created: 1, completed: 2 } }, parts: [] }])
  const client = {
    calls, sessions, open, behaviors: {}, failures: [], plugin: null, beforeAdmission: async () => {},
    promptAsyncResponse: () => ({ data: undefined, response: { status: 204 } }),
    updateResponse: () => ok({}),
    // A tool context for one of a session's assistant messages, its latest by default.
    contextOf(sessionID, index = -1) {
      const session = sessions.get(sessionID)
      const assistant = session.messages.filter((message) => message.info.role === "assistant").at(index)
      return { sessionID, messageID: assistant.info.id, agent: session.agent, callID: next("call"), abort: new AbortController().signal, metadata() {} }
    },
    session: {
      async fork(request) {
        calls.fork.push(request)
        const id = next("ses")
        open(id, structuredClone(sessions.get(request.path.id).messages))
        return ok({ id })
      },
      async create(request) {
        calls.create.push(request)
        const id = next("ses")
        open(id)
        return ok({ id })
      },
      async update(request) {
        calls.update.push({ ...request, prompted: calls.prompt.some((call) => call.id === request.path.id) })
        return client.updateResponse(request)
      },
      async delete(request) {
        calls.remove.push(request.path.id)
        sessions.delete(request.path.id)
        return ok(true)
      },
      async get(request) { return sessions.has(request.path.id) ? ok({ id: request.path.id }) : missing("Session") },
      async abort() { return ok(true) },
      async status() { return ok(Object.fromEntries([...sessions.values()].filter((session) => session.busy).map((session) => [session.id, { type: "busy" }]))) },
      async messages(request) { return ok(sessions.get(request.path.id)?.messages.slice(-(request.query?.limit ?? 100)) ?? []) },
      async message(request) {
        const found = sessions.get(request.path.id)?.messages.find((message) => message.info.id === request.path.messageID)
        return found ? ok(found) : missing("Message")
      },
      async promptAsync(request) {
        calls.promptAsync.push({ id: request.path.id, agent: request.body.agent, text: request.body.parts[0].text })
        return client.promptAsyncResponse(request)
      },
      prompt: (request) => prompt(request),
    },
    // The request client the plugin's answers to permission asks go through (replyPermission).
    _client: { async post(request) {
      calls.permissions.push(request)
      return ok(true)
    } },
    tui: { async showToast(request) {
      calls.toasts.push(request.body)
      return ok(true)
    } },
  }
  async function prompt(request) {
    const id = request.path.id
    const session = sessions.get(id)
    const body = request.body
    calls.prompt.push({ id, messageID: body.messageID, agent: body.agent, variant: body.variant, parts: body.parts })
    const team = await teamStore(directory)
    const actor = await team.actor({ sessionID: id, directory })
    const turn = (await listTurns(team, actor.consultation)).find((item) => item.messageID === body.messageID)
    await client.beforeAdmission(team, actor.consultation, turn)
    const user = { info: { id: body.messageID, sessionID: id, role: "user", agent: body.agent }, parts: body.parts }
    const refused = await client.plugin["chat.message"]({ sessionID: id, agent: body.agent, model: body.model, messageID: body.messageID }, { message: user.info, parts: user.parts })
      .then(() => null, (error) => error)
    if (refused) return { error: { name: "Error", data: { message: refused.message } }, response: { status: 400 } }
    Object.assign(session, { agent: body.agent, busy: true })
    session.messages.push(user)
    const assistant = { info: { id: next("msg_reply"), sessionID: id, role: "assistant", parentID: body.messageID, time: { created: Date.now() } }, parts: [] }
    session.messages.push(assistant)
    const context = client.contextOf(id)
    const call = (tool, args, as = context) => client.plugin.tool[tool].execute(args, as)
    const ctx = { team, member: actor.member, consultation: actor.consultation, kind: turn.kind, turn, context, call,
      attempt: (tool, args, as) => call(tool, args, as).then((value) => value, (error) => `refused: ${error.message}`),
      post: (args) => call("workflow_council_post", args), report: (args) => call("workflow_council_report", args) }
    await (client.behaviors[actor.member] ?? standard)(ctx).catch((error) => { client.failures.push(error) })
    Object.assign(assistant.info, { finish: "stop", time: { ...assistant.info.time, completed: Date.now() } })
    assistant.parts.push({ type: "text", text: "done" })
    session.busy = false
    return ok({ info: assistant.info, parts: assistant.parts })
  }
  return client
}

async function standard(ctx) {
  if (ctx.kind === "opening") return ctx.post({ text: `${ctx.member} opens`, verdict: "support" })
  if (ctx.kind === "discussion") return ctx.post({ pass: true })
  return ctx.report({ text: `${ctx.member} reports`, verdict: "support" })
}

// Sandboxes made and removed in memory; main's source is read from the real checkout.
function fakeSandboxes() {
  const log = { created: [], settled: [], removed: [] }
  return {
    log,
    source: sourceIdentity,
    create: async (directory, options) => {
      log.created.push(options)
      const at = path.join(directory, ".nurel", "council", options.consultation, options.member)
      return { path: at, gitAdmin: path.join(directory, ".git", "worktrees", options.member), temporary: `${at}.tmp`, ready: true }
    },
    wrapAvailable: async () => true,
    settle: async (sandbox) => {
      log.settled.push(path.basename(sandbox.path))
      return { settled: true, survivors: [] }
    },
    remove: async (directory, sandbox) => { log.removed.push(path.basename(sandbox.path)) },
  }
}

const main = (agent = "nurel", sessionID = "ses_main") => ({ sessionID, agent, messageID: "msg_main_live", callID: "call_main", abort: new AbortController().signal, metadata() {} })
const idle = (plugin, sessionID = "ses_main") => plugin.event({ event: { type: "session.idle", properties: { sessionID } } })
const sessionOf = (consultation, name) => consultation.members.find((member) => member.name === name).sessionID
const wakesTo = (client, owner) => client.calls.promptAsync.filter((call) => call.id === owner)

async function ask(plugin, input = {}, context = main()) {
  return JSON.parse(await plugin.tool.workflow_council_ask.execute({ question: QUESTION, ...input }, context))
}

async function until(check, ms = 15000) {
  const deadline = Date.now() + ms
  while (!await check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting")
    await setTimeout(10)
  }
}

// A consultation once its owner has been told and its members cleaned up.
async function finished(directory, id) {
  const team = await teamStore(directory)
  await until(async () => (await readConsultation(team, id)).finishedAt)
  return readConsultation(team, id)
}

// The owner's last wake is a minute old: the per-owner record says when it was woken.
async function elapse(directory, owner) {
  const team = await teamStore(directory)
  await team.withStoreLock((transaction) => transaction.writeRecord(`council-wakes/${createHash("sha256").update(owner).digest("hex")}.json`, { owner, at: 0 }))
}

async function acceptGoal(directory, criteria) {
  const proposal = await proposeGoalChange(directory, { action: "goal", payload: { statement: "Ship the snake game", criteria }, reason: "The user asked for it", by: "nurel" })
  await decideProposal(directory, proposal.id, { accept: true, by: "user" })
  return loadGoal(directory)
}

async function completedPlan(directory) {
  const team = await teamStore(directory)
  const ledger = await loadGoal(directory)
  const by = { sessionID: "ses_main", agent: "nurel" }
  const criteria = ledger.criteria.filter((item) => !item.dropped).map((item) => item.id)
  const plan = await setPlan(team, { by, ledger, signOff: true, milestones: [{ title: "Playable", criteria, status: "done" }] })
  for (const criterion of criteria) {
    await recordEvidence(directory, { criterion, kind: "test", outcome: "pass", summary: "Playable in the browser", source: "attested", by: by.agent, files: [] })
  }
  return completePlan(team, { by, expected: plan.number, summary: "Playable and tested", ledger: await loadGoal(directory) })
}

// A request from the Council screen or the /btw panel, written as the TUI writes it.
async function screenRequest(directory, input = {}) {
  const team = await teamStore(directory)
  const id = `creq-${randomBytes(4).toString("hex")}`
  await team.withStoreLock((transaction) => transaction.writeRecord(`council-requests/${id}.json`,
    { version: 1, id, kind: "council", question: QUESTION, urgency: "normal", owner: "ses_main", createdAt: Date.now(), status: "pending", ...input }))
  return id
}
const requestOf = async (directory, id) => (await teamStore(directory)).records("council-requests").read(`${id}.json`)
async function changeRequest(directory, id, change) {
  const team = await teamStore(directory)
  await team.withStoreLock(async (transaction) => transaction.writeRecord(`council-requests/${id}.json`, { ...await transaction.readRecord(`council-requests/${id}.json`), ...change }))
}

const completions = async (directory) => (await listConsultations(await teamStore(directory))).filter((item) => item.origin === "completion")

test("a task or review Instance gets no council plugin", async (t) => {
  const s = await setup(t, { git: false })
  const task = path.join(s.directory, ".nurel", "worktrees", `task-${"a".repeat(32)}`)
  await mkdir(task, { recursive: true })
  assert.deepEqual(await councilPlugin({ directory: task, client: s.client }, { workspace: s.directory, registry: s.file }), {})
})

test("main and chat agents ask and read; members and other agents cannot ask; nothing is created until a consultation opens", async (t) => {
  const s = await setup(t)
  const plugin = await s.load()
  await idle(plugin)
  await plugin["chat.message"]({ sessionID: "ses_main", agent: "nurel" }, { message: { id: "msg_u1", role: "user" }, parts: [] })
  await plugin["tool.execute.before"]({ tool: "edit", sessionID: "ses_main", callID: "call_1" }, { args: { filePath: "README.md" } })
  await assert.rejects(stat(path.join(s.directory, ".nurel", "team")), { code: "ENOENT" }, "sweeps and hooks read only")
  const refusals = []
  s.client.behaviors.skeptic = async (ctx) => {
    if (ctx.kind === "opening") refusals.push(await ctx.attempt("workflow_council_ask", { question: "Ask the council again" }))
    return standard(ctx)
  }
  const asked = await ask(plugin)
  assert.deepEqual(asked.members.map((member) => [member.name, member.letter, member.start, member.note]), [["skeptic", "A", "fork", null], ["glimmer", "B", "cold", null]])
  assert.deepEqual(asked.skipped, [])
  const done = await finished(s.directory, asked.id)
  assert.equal(done.phase, "reported")
  assert.deepEqual(refusals, ["refused: Only the nurel coordinator or a chat agent can use the council"], "a fork runs as main's agent and is still refused")
  await assert.rejects(plugin.tool.workflow_council_ask.execute({ question: QUESTION }, main("code-review")), /Only the nurel coordinator or a chat agent can use the council/)
  await assert.rejects(plugin.tool.workflow_council_result.execute({ id: asked.id }, s.client.contextOf(sessionOf(done, "glimmer"))), /Only the nurel coordinator/)
  const digest = JSON.parse(await plugin.tool.workflow_council_result.execute({ id: asked.id }, main("thinker")))
  assert.deepEqual([digest.phase, digest.agreement, digest.objections, digest.members], ["reported", { support: 2 }, { open: 0, total: 0 }, "A skeptic (ready, support) · B glimmer (ready, support)"])
  assert.deepEqual(digest.decide, ["Nothing: no objection of this consultation is open."])
  const read = JSON.parse(await plugin.tool.workflow_council_result.execute({ id: asked.id, detail: true }, main("thinker")))
  assert.deepEqual([read.phase, read.result.agreement, read.objections], ["reported", { support: 2 }, []])
  assert.deepEqual(read.board.filter((post) => post.kind === "opening").map((post) => [post.letter, post.member, post.verdict]).sort(), [["A", "skeptic", "support"], ["B", "glimmer", "support"]])
  assert.equal((await readConsultation(await teamStore(s.directory), asked.id)).read, true, "reading it marks it read for main's digest")
})

test("a council asked before the project has a commit still runs, and its ask result tells main members cannot run commands until workflow_git_init", async (t) => {
  const s = await setup(t, { git: false })
  const plugin = await s.load()
  const asked = await ask(plugin)
  assert.equal(asked.commands, "Members cannot run commands until the project has a Git commit (not a Git repository with a commit): they read files and mark command-dependent points unverified. When checks matter, run workflow_git_init first (the user allows it) and ask again.")
  assert.equal((await finished(s.directory, asked.id)).phase, "reported")
  const committed = await setup(t)
  assert.equal((await ask(await committed.load())).commands, undefined, "with a commit, members run commands in their sandboxes")
})

test("a consultation's result is a short digest of what main must decide, however long its board; one post or the whole record on request", async (t) => {
  const s = await setup(t, { git: false })
  const plugin = await s.load()
  const team = await teamStore(s.directory)
  const long = (label) => `${label} ${"npm run build passed in 41 s and hangar.glb loads at 2.1 MB; ".repeat(260)}`
  const opened = await openConsultation(team, { kind: "council", owner: "ses_main", question: long("Question"), origin: "main", settings: { postsPerMember: 4, stepsPerTurn: 40 },
    members: [{ name: "skeptic" }, { name: "glimmer" }, { name: "third" }] })
  for (const [index, member] of ["skeptic", "glimmer", "third", "skeptic", "glimmer", "third", "skeptic", "glimmer"].entries())
    await publishPost(team, opened.id, { member, kind: index < 3 ? "opening" : "discussion", content: { text: long(`post-${index + 1}`), verdict: "concerns", points: [long("point")], evidence: [long("evidence")] } })
  await updateConsultation(team, opened.id, (record) => ({ ...record, phase: "waiting", requests: [
    { id: "req-1", member: "glimmer", letter: "B", scope: "assets/", question: long("Does the bake finish within five minutes?"), status: "answered", seq: 5 },
    { id: "req-2", member: "third", letter: "C", scope: "src/", question: long("Do the camera tests pass?"), status: "open", seq: 6 }] }))
  const objection = (await import("../src/objections.js")).fileObjection
  await objection(team, { consultation: opened.id, member: "skeptic", text: long("The follow camera clips into the hangar walls").slice(0, 2000), severity: "high" })
  const raw = await plugin.tool.workflow_council_result.execute({ id: opened.id }, main())
  const digest = JSON.parse(raw)
  assert.ok(raw.length < 4000, `the digest is ${raw.length} characters`)
  assert.equal(digest.phase, "waiting")
  assert.deepEqual(digest.requests.map((item) => [item.id, item.member, item.status]), [["req-1", "B", "answered"], ["req-2", "C", "open"]])
  assert.ok(digest.requests.every((item) => item.question.length <= 200))
  assert.equal(digest.objections.open, 1)
  assert.match(digest.objections.list[0], /^obj-[a-f0-9]+ high from skeptic: The follow camera clips/)
  assert.deepEqual(digest.posts.latest.map((post) => [post.seq, post.by, post.kind, post.verdict]), [[4, "A", "discussion", "concerns"], [5, "B", "discussion", "concerns"], [6, "C", "discussion", "concerns"],
    [7, "A", "discussion", "concerns"], [8, "B", "discussion", "concerns"]])
  assert.match(digest.decide[0], /^Answer req-2 \(member C\) with workflow_council_reply/)
  assert.match(digest.decide[1], /^Fix or overrule each open objection with workflow_objection_resolve \(obj-/)
  const one = JSON.parse(await plugin.tool.workflow_council_result.execute({ id: opened.id, post: "7" }, main()))
  assert.equal(one.post.text, long("post-7"), "a post in full, by its seq")
  await assert.rejects(plugin.tool.workflow_council_result.execute({ id: opened.id, post: 99 }, main()), /has no post 99; its posts are 1-8/)
  // The whole record still fits the runtime's whole-output limit: its long texts are cut to their start
  // and every post kept, shortened; post: N shows any of them in full.
  const record = await plugin.tool.workflow_council_result.execute({ id: opened.id, detail: true }, main())
  assert.ok(Buffer.byteLength(record) <= 51200 - 4096, `the whole record is ${Buffer.byteLength(record)} bytes`)
  const whole = JSON.parse(record)
  assert.deepEqual(whole.board.map((post) => [post.seq, post.shortened]), [1, 2, 3, 4, 5, 6, 7, 8].map((seq) => [seq, true]))
  assert.deepEqual([whole.requests[1].question.length, whole.requests[1].question.startsWith("Do the camera tests pass?"), whole.question.length], [300, true, 1000])
  assert.match(whole.note, /^Long texts are cut and older posts shortened \(shortened: true\) to fit the output; the newest posts are whole\. post: N shows a post in full\.$/)
  // Many long objections fit too: the posts go first, then the objections past the limit, counted.
  for (const index of Array.from({ length: 60 }, (_, n) => n))
    await objection(team, { consultation: opened.id, member: "glimmer", text: long(`Objection ${index}`).slice(0, 2000), severity: "medium", evidence: Array(10).fill(long("evidence").slice(0, 2000)) })
  const crowded = await plugin.tool.workflow_council_result.execute({ id: opened.id, detail: true }, main())
  assert.ok(Buffer.byteLength(crowded) <= 51200 - 4096, `the crowded record is ${Buffer.byteLength(crowded)} bytes`)
  const listed = JSON.parse(crowded)
  assert.ok(listed.objectionsOmitted > 0 && listed.objections.length + listed.objectionsOmitted === 61 && listed.omitted === 8, JSON.stringify([listed.objections.length, listed.objectionsOmitted, listed.omitted]))
  assert.match(listed.note, /every post and the last \d+ objections left out to fit the output; workflow_plan_status lists the objections and post: N shows a post\.$/)
})

test("under allow-all a member forked from main keeps main's asks as its session's rules before its first prompt; a fork that cannot keep them is deleted and the member starts cold", async (t) => {
  const forkAsks = [{ permission: "bash", pattern: "*", action: "allow" }, { permission: "bash", pattern: "sudo *", action: "ask" }]
  const s = await setup(t, { options: { forkAsks } })
  const done = await finished(s.directory, (await ask(await s.load())).id)
  const limited = s.client.calls.update.filter((request) => request.body.permission)
  assert.deepEqual(limited.map((request) => [request.path.id, request.body.permission, request.prompted]), [[sessionOf(done, "skeptic"), forkAsks, false]],
    "the fork, before anything is prompted there; never the cold member")
  const failing = await setup(t, { options: { forkAsks } })
  failing.client.updateResponse = (request) => request.body.permission ? { error: { name: "BadRequest", data: { message: "permission refused" } }, response: { status: 400 } } : { data: {}, response: { status: 200 } }
  const cold = await finished(failing.directory, (await ask(await failing.load())).id)
  const skeptic = cold.members.find((member) => member.name === "skeptic")
  assert.deepEqual([skeptic.start, skeptic.note], ["cold", "cold start: fork refused (its limits could not be set: permission refused)"])
  const unlimited = failing.client.calls.update.find((request) => request.body.permission).path.id
  assert.equal(failing.client.calls.remove[0], unlimited, "the fork without limits is deleted at once")
  assert.equal(failing.client.calls.prompt.some((call) => call.id === unlimited), false, "and never prompted")
})

test("a member posts once and only in its own current turn: another member's turn, a stale assistant, an undispatched turn, a second post and main are refused", async (t) => {
  const s = await setup(t)
  const plugin = await s.load()
  const seen = {}
  const once = new Set()
  const first = (key) => !once.has(key) && once.add(key)
  s.client.behaviors.glimmer = async (ctx) => {
    if (ctx.kind === "opening") {
      seen.noVerdict = await ctx.attempt("workflow_council_post", { text: "Looks fine" })
      seen.reportInOpening = await ctx.attempt("workflow_council_report", { text: "Done", verdict: "support" })
      return ctx.post({ text: "Looks fine, but the walls are untested", verdict: "concerns" })
    }
    if (ctx.kind === "discussion" && first("glimmer")) seen.stale = await ctx.attempt("workflow_council_post", { pass: true }, s.client.contextOf(ctx.context.sessionID, 0))
    return standard(ctx)
  }
  s.client.behaviors.skeptic = async (ctx) => {
    if (ctx.kind !== "discussion" || !first("skeptic")) return standard(ctx)
    const consultation = await readConsultation(ctx.team, ctx.consultation)
    const other = s.client.contextOf(sessionOf(consultation, "glimmer"))
    seen.outside = await ctx.attempt("workflow_council_post", { pass: true }, other)
    // A turn claimed for glimmer and not yet sent: its newest assistant answered an older turn.
    await claimTurn(ctx.team, ctx.consultation, { member: "glimmer", kind: "discussion", text: "Your turn", driver: consultation.driver.token })
    seen.claimed = await ctx.attempt("workflow_council_post", { pass: true }, other)
    seen.posted = await ctx.attempt("workflow_council_post", { text: "Check the walls", ask: "glimmer" })
    seen.again = await ctx.attempt("workflow_council_post", { pass: true })
  }
  const done = await finished(s.directory, (await ask(plugin)).id)
  assert.equal(done.phase, "reported")
  assert.deepEqual(seen, {
    noVerdict: "refused: Your opening answer needs a verdict: support, concerns or object",
    reportInOpening: "refused: Your report belongs to your closing turn, which is not open; stop now",
    outside: "refused: It is not your turn on the board; stop now",
    claimed: "refused: This post does not belong to your current turn; stop now",
    posted: "Posted as A. Your turn ends here: stop now.",
    again: "refused: It is not your turn on the board; stop now",
    stale: "refused: This post does not belong to your current turn; stop now",
  })
  const posts = await listPosts(await teamStore(s.directory), done.id)
  assert.deepEqual(posts.filter((post) => post.member === "skeptic" && post.kind === "discussion" && !post.pass).map((post) => [post.text, post.askLetter]), [["Check the walls", "B"]])
  await assert.rejects(plugin.tool.workflow_council_post.execute({ pass: true }, main()), /Only a council member can post to the board/)
  await assert.rejects(plugin.tool.workflow_council_report.execute({ text: "x", verdict: "support" }, main()), /Only a council member/)
  const args = plugin.tool.workflow_council_post.args
  assert.deepEqual([args.text.safeParse("x".repeat(16001)).success, args.points.safeParse(Array(41).fill("p")).success, args.points.safeParse(["x".repeat(1501)]).success,
    args.evidence.safeParse(Array(31).fill("e")).success, args.evidence.safeParse(["x".repeat(4001)]).success, args.verdict.safeParse("maybe").success], [false, false, false, false, false, false])
  assert.equal(plugin.tool.workflow_council_report.args.objections.safeParse(Array(21).fill({ text: "x" })).success, false, "at most twenty objections")
})

test("a report files its objections once, even when the tool runs again after a restart with the same post", async (t) => {
  const s = await setup(t)
  const plugin = await s.load()
  const seen = {}
  s.client.behaviors.glimmer = async (ctx) => ctx.kind !== "closing" ? standard(ctx) : (seen.glimmer = await ctx.report({ text: "Two gaps", verdict: "object",
    objections: [{ text: "No test covers the walls", severity: "high", evidence: ["grep -r wall test/: nothing"] }, { text: "The score never resets" }] }))
  s.client.behaviors.skeptic = async (ctx) => {
    if (ctx.kind !== "closing") return standard(ctx)
    // The report tool was cut off after its post: the post holds the objection, none is filed.
    await publishPost(ctx.team, ctx.consultation, { member: "skeptic", kind: "closing", turn: ctx.turn.n,
      content: { text: "One gap", verdict: "concerns", points: [], evidence: [], objections: [{ text: "The game never loads in a browser", severity: "high", evidence: [] }] } })
    seen.skeptic = await ctx.attempt("workflow_council_report", { text: "One gap", verdict: "concerns", objections: [{ text: "The game never loads in a browser", severity: "high" }] })
  }
  const done = await finished(s.directory, (await ask(plugin)).id)
  assert.deepEqual(seen, { glimmer: "Reported as B with 2 objections. Stop now.", skeptic: "refused: Your report belongs to your closing turn, which is not open; stop now" })
  const objections = await listObjections(await teamStore(s.directory))
  assert.deepEqual(objections.map((item) => [item.member, item.text, item.severity]).sort(), [["glimmer", "No test covers the walls", "high"], ["glimmer", "The score never resets", "medium"], ["skeptic", "The game never loads in a browser", "high"]])
  assert.deepEqual(done.result.objections.toSorted(), objections.map((item) => item.id).sort())
  await assert.rejects(plugin.tool.workflow_council_report.execute({ text: "Again", verdict: "object", objections: [{ text: "Another" }] }, s.client.contextOf(sessionOf(done, "glimmer"))), /has ended; stop now/)
  assert.equal((await listObjections(await teamStore(s.directory))).length, 3)
  assert.match(wakesTo(s.client, "ses_main")[0].text, new RegExp(`^\\[Council\\] Consultation ${done.id} reported: 0 support, 1 concerns, 1 object; 3 new objections\\. Read it with workflow_council_result\\.`))
})

test("a model that sends list arguments as JSON text is understood; arguments that are not lists are refused before anything is recorded", async (t) => {
  const s = await setup(t)
  const plugin = await s.load()
  const seen = {}
  s.client.behaviors.glimmer = async (ctx) => {
    if (ctx.kind === "opening") return (seen.post = await ctx.attempt("workflow_council_post", { text: "Checked", verdict: "concerns", points: '["empty names fall back", "Symbol throws"]', evidence: "[]" }))
    if (ctx.kind !== "closing") return standard(ctx)
    seen.refused = await ctx.attempt("workflow_council_report", { text: "Gaps", verdict: "object", objections: 42 })
    seen.report = await ctx.attempt("workflow_council_report", { text: "Gaps", verdict: "object",
      objections: JSON.stringify([{ text: "Object.create(null) throws a TypeError", severity: "high", evidence: ["node -e …: TypeError"] }, "A throwing toString escapes"]) })
  }
  const done = await finished(s.directory, (await ask(plugin)).id)
  assert.equal(seen.post, "Posted as B. Your turn ends here: stop now.")
  assert.match(seen.refused, /^refused: objections must be a list of at most 20 entries/)
  assert.equal(seen.report, "Reported as B with 2 objections. Stop now.")
  const posts = await listPosts(await teamStore(s.directory), done.id)
  assert.deepEqual(posts.find((post) => post.member === "glimmer" && post.kind === "opening").points, ["empty names fall back", "Symbol throws"])
  assert.equal(posts.filter((post) => post.member === "glimmer" && post.kind === "closing").length, 1, "the refused report recorded nothing")
  const objections = (await listObjections(await teamStore(s.directory))).filter((item) => item.member === "glimmer")
  assert.deepEqual(objections.map((item) => [item.text, item.severity]).sort(), [["A throwing toString escapes", "medium"], ["Object.create(null) throws a TypeError", "high"]])
  assert.equal(done.phase, "reported")
})

test("a report recorded with its objections as JSON text still files them and the consultation reports", async (t) => {
  const s = await setup(t)
  const plugin = await s.load()
  s.client.behaviors.glimmer = async (ctx) => {
    if (ctx.kind !== "closing") return standard(ctx)
    // As an earlier build recorded it: the objections kept as the model's JSON text.
    await publishPost(ctx.team, ctx.consultation, { member: "glimmer", kind: "closing", turn: ctx.turn.n,
      content: { text: "Gaps", verdict: "object", points: [], evidence: [], objections: '[{"text": "Object.create(null) throws", "severity": "high"}]' } })
  }
  const done = await finished(s.directory, (await ask(plugin)).id)
  assert.equal(done.phase, "reported")
  assert.deepEqual((await listObjections(await teamStore(s.directory))).map((item) => [item.member, item.text, item.severity]), [["glimmer", "Object.create(null) throws", "high"]])
})

test("chat.message admits each turn's own message as one job and refuses a stray message in a council session", async (t) => {
  const s = await setup(t)
  const plugin = await s.load()
  const done = await finished(s.directory, (await ask(plugin)).id)
  const team = await teamStore(s.directory)
  const turns = await listTurns(team, done.id)
  for (const member of done.members) {
    const admitted = await team.councilJobs(member.sessionID)
    assert.deepEqual([...admitted].sort(), turns.filter((turn) => turn.member === member.name).map((turn) => turn.messageID).sort())
    const digest = (value) => createHash("sha256").update(value).digest("hex")
    const job = await team.records(`council-jobs/${digest(member.sessionID)}`).read(`${digest(turns.find((turn) => turn.member === member.name).messageID)}.json`)
    assert.ok(job.deadlineAt - job.admittedAt <= 20 * 60000 - 1000 && job.deadlineAt - job.admittedAt > 20 * 60000 - 5000, "the deadline is the member's turn time, less a second")
  }
  await assert.rejects(plugin["chat.message"]({ sessionID: done.members[0].sessionID, agent: "nurel" }, { message: { id: "msg_stray", role: "user" }, parts: [] }),
    /This council session only takes turns from its consultation/)
  await plugin["chat.message"]({ sessionID: "ses_main", agent: "nurel" }, { message: { id: "msg_main_next", role: "user" }, parts: [] })
  assert.equal((await team.councilJobs(done.members[0].sessionID)).has("msg_stray"), false)
})

test("a turn's job deadline is its dispatch plus the member's turn time however late chat.message runs, and a turn past that time is refused", async (t) => {
  const s = await setup(t)
  const plugin = await s.load()
  // chat.message runs as if the runtime had held each opening this long after its dispatch.
  const late = { glimmer: 10 * 60000, skeptic: 21 * 60000 }
  s.client.beforeAdmission = async (team, id, turn) => {
    if (turn.kind !== "opening") return
    await settleTurn(team, id, turn.n, (await readConsultation(team, id)).driver.token, { dispatchedAt: Date.now() - late[turn.member] })
  }
  const done = await finished(s.directory, (await ask(plugin)).id)
  const team = await teamStore(s.directory)
  const turns = await listTurns(team, done.id)
  const opening = (name) => turns.find((turn) => turn.member === name && turn.kind === "opening")
  const digest = (value) => createHash("sha256").update(value).digest("hex")
  const job = await team.records(`council-jobs/${digest(sessionOf(done, "glimmer"))}`).read(`${digest(opening("glimmer").messageID)}.json`)
  assert.equal(job.deadlineAt, opening("glimmer").dispatchedAt + 20 * 60000 - 1000, "the deadline never extends past the engine's bound for the turn")
  assert.equal((await team.councilJobs(sessionOf(done, "skeptic"))).has(opening("skeptic").messageID), false)
  assert.deepEqual([opening("skeptic").status, done.phase], ["failed", "reported"])
  assert.match(opening("skeptic").error, /ran past its time before it was admitted/)
})

test("the member policy refuses team and edit tools, keeps reads in the project and wraps bash in the member's sandbox; main's calls are untouched", async (t) => {
  const s = await setup(t)
  const plugin = await s.load()
  const done = await finished(s.directory, (await ask(plugin)).id)
  const before = (sessionID, tool, args) => plugin["tool.execute.before"]({ tool, sessionID, callID: "call_x" }, { args })
  for (const member of done.members) {
    await assert.rejects(before(member.sessionID, "workflow_task_start", { agent: "coder", title: "x", prompt: "y" }), /Council members cannot use workflow_task_start/)
    await assert.rejects(before(member.sessionID, "edit", { filePath: path.join(s.directory, "README.md"), oldString: "snake", newString: "worm" }), /Council members cannot use edit/)
    await assert.rejects(before(member.sessionID, "read", { filePath: "/etc/hosts" }), /read inside the project/)
    await before(member.sessionID, "read", { filePath: "README.md" })
    if (process.platform !== "darwin") continue
    const args = { command: `cat ${s.directory}/README.md` }
    await before(member.sessionID, "bash", args)
    assert.equal(args.workdir, member.sandbox.path)
    assert.match(args.command, /sandbox-exec -p/)
    assert.ok(args.command.includes(`${member.sandbox.path}/README.md`), "main's paths point into the sandbox copy")
    assert.ok(args.command.startsWith(`${niceStatement(10)}; nurel_pgid=`), "the whole sandboxed command runs at lower priority")
    const wrapped = args.command
    await plugin["tool.execute.after"]({ tool: "bash", sessionID: member.sessionID, callID: "call_x", args })
    assert.equal(`${niceStatement(10)}; ${args.command}`, wrapped, "the finished call records the sandboxed command without the prefix")
  }
  const edit = { filePath: "README.md", oldString: "snake", newString: "worm" }
  await before("ses_main", "edit", edit)
  await before("ses_main", "workflow_task_start", { agent: "coder", title: "x", prompt: "y" })
  const bash = { command: `cat ${s.directory}/README.md` }
  await before("ses_main", "bash", bash)
  assert.deepEqual([edit, bash], [{ filePath: "README.md", oldString: "snake", newString: "worm" }, { command: `cat ${s.directory}/README.md` }])
})

test("a permission prompt in a council session is rejected at once, telling the member why; main's is left to the user", async (t) => {
  const s = await setup(t)
  const plugin = await s.load()
  const done = await finished(s.directory, (await ask(plugin)).id)
  await plugin.event({ event: { type: "permission.asked", properties: { id: "per_1", sessionID: sessionOf(done, "skeptic"), permission: "edit", patterns: ["README.md"] } } })
  await plugin.event({ event: { type: "permission.updated", properties: { id: "per_2", sessionID: sessionOf(done, "glimmer"), type: "bash", title: "rm -rf" } } })
  await plugin.event({ event: { type: "permission.asked", properties: { id: "per_3", sessionID: "ses_main", permission: "edit", patterns: ["README.md"] } } })
  assert.deepEqual(s.client.calls.permissions.map((call) => [call.path.requestID, call.query.directory, call.body.reply]), [["per_1", s.directory, "reject"], ["per_2", s.directory, "reject"]])
  for (const call of s.client.calls.permissions) assert.match(call.body.message, /A council member cannot ask the user for permission: nobody watches this session\. Do without this call/)
})

test("a member's effort applies to its own requests only", async (t) => {
  const s = await setup(t, { members: { skeptic, glimmer: { ...glimmer, effort: "high" } } })
  const plugin = await s.load()
  const done = await finished(s.directory, (await ask(plugin)).id)
  const params = async (sessionID) => {
    const output = { options: { temperature: 0.2 } }
    await plugin["chat.params"]({ sessionID, agent: "council", model: { providerID: "local", id: "second" }, provider: {}, message: {} }, output)
    return output.options
  }
  assert.deepEqual(await params(sessionOf(done, "glimmer")), { temperature: 0.2, reasoning_effort: "high", reasoningEffort: "high" })
  assert.deepEqual(await params(sessionOf(done, "skeptic")), { temperature: 0.2 }, "a member on default effort")
  assert.deepEqual(await params("ses_main"), { temperature: 0.2 })
})

test("a reported consultation wakes an idle owner once and never again; a busy owner is woken when it goes idle", async (t) => {
  const s = await setup(t)
  const plugin = await s.load()
  const done = await finished(s.directory, (await ask(plugin)).id)
  assert.deepEqual(wakesTo(s.client, "ses_main"), [{ id: "ses_main", agent: "nurel",
    text: `[Council] Consultation ${done.id} reported: 2 support, 0 concerns, 0 object; 0 new objections. Read it with workflow_council_result.` }])
  await idle(plugin)
  await elapse(s.directory, "ses_main")
  await idle(plugin)
  assert.equal(wakesTo(s.client, "ses_main").length, 1)
  assert.equal((await readConsultation(await teamStore(s.directory), done.id)).wakes.reported.status, "sent")
  s.client.open("ses_lead", structuredClone(s.client.sessions.get("ses_main").messages)).busy = true
  const busy = await finished(s.directory, (await ask(plugin, {}, main("nurel", "ses_lead"))).id)
  await idle(plugin)
  assert.deepEqual([wakesTo(s.client, "ses_lead"), busy.wakes.reported.status], [[], "pending"])
  s.client.sessions.get("ses_lead").busy = false
  await idle(plugin, "ses_lead")
  assert.equal(wakesTo(s.client, "ses_lead").length, 1)
  await idle(plugin, "ses_lead")
  assert.equal(wakesTo(s.client, "ses_lead").length, 1)
})

test("one unreadable consultation or objection record stops nothing else: it is left out and the user is told once", async (t) => {
  const s = await setup(t)
  const plugin = await s.load()
  const first = await finished(s.directory, (await ask(plugin)).id)
  const team = await teamStore(s.directory)
  await mkdir(path.join(team.directory, "council", "council-0badc0de"), { recursive: true })
  await writeFile(path.join(team.directory, "council", "council-0badc0de", "consultation.json"), "{ cut off")
  await mkdir(path.join(team.directory, "objections"), { recursive: true })
  await writeFile(path.join(team.directory, "objections", "obj-0badc0de.json"), JSON.stringify({ version: 1, id: "obj-0badc0de", status: "pending" }))
  s.client.sessions.get("ses_main").busy = true
  const second = await finished(s.directory, (await ask(plugin)).id)
  assert.equal(second.wakes.reported.status, "pending")
  s.client.sessions.get("ses_main").busy = false
  await elapse(s.directory, "ses_main")
  await idle(plugin)
  await idle(plugin)
  assert.deepEqual(wakesTo(s.client, "ses_main").map((call) => call.text.match(/council-[a-f0-9]{8}/)[0]), [first.id, second.id], "the next report still wakes main")
  const told = s.client.calls.toasts.filter((toast) => /council-0badc0de/.test(toast.message))
  assert.equal(told.length, 1)
  assert.match(told[0].message, /cannot be read, so the council leaves it out/)
  const digest = JSON.parse(await plugin.tool.workflow_council_result.execute({ id: second.id }, main()))
  assert.deepEqual([digest.phase, digest.unreadable], ["reported", "Objection obj-0badc0de cannot be read and is left out; restore it in .nurel/team/objections"])
  const whole = JSON.parse(await plugin.tool.workflow_council_result.execute({ id: second.id, detail: true }, main()))
  assert.equal(whole.unreadable, digest.unreadable)
})

test("the sweep prunes, once a day, what ended long ago: finished consultations, objections dealt with and old completion claims", async (t) => {
  const s = await setup(t)
  const plugin = await s.load()
  const done = await finished(s.directory, (await ask(plugin)).id)
  const team = await teamStore(s.directory)
  const ago = Date.now() - 61 * 24 * 60 * 60 * 1000
  const old = await openConsultation(team, { kind: "council", owner: "ses_main", question: QUESTION, origin: "main", members: [{ name: "skeptic" }], settings: {} })
  await team.withStoreLock(async (transaction) => transaction.writeRecord(`council/${old.id}/consultation.json`, { ...old, phase: "reported", finishedAt: ago, updatedAt: ago }))
  await claimCompletion(team, "a".repeat(64))
  await utimes(path.join(team.directory, "council-completions", `${"a".repeat(64)}.json`), ago / 1000, ago / 1000)
  // A new Instance's first sweep prunes; later ones that day do not look again.
  const second = await s.load()
  await idle(second)
  assert.deepEqual((await listConsultations(team)).map((item) => item.id), [done.id])
  assert.deepEqual(await team.records("council-completions").list({ namesOnly: true }), [])
})

test("a refused wake is tried three times; a server error or a crash mid-send is never repeated", async (t) => {
  const s = await setup(t)
  const plugin = await s.load()
  s.client.promptAsyncResponse = () => ({ error: { name: "Error", data: { message: "Internal" } }, response: { status: 500 } })
  const failed = await finished(s.directory, (await ask(plugin)).id)
  const team = await teamStore(s.directory)
  for (const _ of [1, 2]) {
    await elapse(s.directory, "ses_main")
    await idle(plugin)
  }
  assert.deepEqual([wakesTo(s.client, "ses_main").length, (await readConsultation(team, failed.id)).wakes.reported.status], [1, "uncertain"], "accepted, then a 5xx: never sent again")
  s.client.promptAsyncResponse = () => ({ error: { name: "BadRequestError", data: { message: "busy" } }, response: { status: 400 } })
  s.client.open("ses_lead", structuredClone(s.client.sessions.get("ses_main").messages))
  const refused = await finished(s.directory, (await ask(plugin, {}, main("nurel", "ses_lead"))).id)
  for (const _ of [1, 2, 3, 4]) {
    await elapse(s.directory, "ses_lead")
    await idle(plugin)
  }
  const record = (await readConsultation(team, refused.id)).wakes.reported
  assert.deepEqual([wakesTo(s.client, "ses_lead").length, record.status, record.tries], [3, "refused", 3])
  s.client.promptAsyncResponse = () => ({ data: undefined, response: { status: 204 } })
  s.client.open("ses_third", structuredClone(s.client.sessions.get("ses_main").messages)).busy = true
  const crashed = await finished(s.directory, (await ask(plugin, {}, main("nurel", "ses_third"))).id)
  await updateConsultation(team, crashed.id, (current) => ({ ...current, wakes: { ...current.wakes, reported: { ...current.wakes.reported, status: "sending", tries: 1 } } }))
  s.client.sessions.get("ses_third").busy = false
  await elapse(s.directory, "ses_third")
  await idle(plugin, "ses_third")
  assert.deepEqual(wakesTo(s.client, "ses_third"), [], "a wake a crash left sending may have arrived: it is never sent again")
})

test("two Instances share the once-a-minute wake rule per owner", async (t) => {
  const s = await setup(t)
  const first = await s.load()
  s.client.sessions.get("ses_main").busy = true
  const one = await finished(s.directory, (await ask(first)).id)
  const two = await finished(s.directory, (await ask(first)).id)
  const second = await s.load()
  s.client.sessions.get("ses_main").busy = false
  await idle(first)
  await idle(second)
  assert.equal(wakesTo(s.client, "ses_main").length, 1, "the second Instance sees the first one's wake")
  await elapse(s.directory, "ses_main")
  await idle(second)
  const team = await teamStore(s.directory)
  assert.deepEqual([wakesTo(s.client, "ses_main").length, (await readConsultation(team, one.id)).wakes.reported.status, (await readConsultation(team, two.id)).wakes.reported.status], [2, "sent", "sent"])
})

test("a post of points alone is posted with its points as its text; an empty post is refused with the accepted shape", async (t) => {
  const s = await setup(t)
  const plugin = await s.load()
  const seen = {}
  s.client.behaviors.glimmer = async (ctx) => {
    if (ctx.kind !== "opening") return standard(ctx)
    seen.empty = await ctx.attempt("workflow_council_post", { verdict: "concerns" })
    seen.post = await ctx.attempt("workflow_council_post", { verdict: "concerns", points: ["the walls do not collide", "no export preset"] })
  }
  const done = await finished(s.directory, (await ask(plugin)).id)
  assert.equal(seen.empty, 'refused: A post needs text (points alone are fine), or pass: true. Example: { "text": "The walls collide", "verdict": "concerns", "points": ["…"] }')
  assert.equal(seen.post, "Posted as B. Your turn ends here: stop now.")
  const opening = (await listPosts(await teamStore(s.directory), done.id)).find((post) => post.member === "glimmer" && post.kind === "opening")
  assert.deepEqual([opening.text, opening.points], ["- the walls do not collide\n- no export preset", []])
})

test("council tools keep what they can instead of costing a retry: extra points and evidence are cut, ask takes a name, a request's question may sit in another field, and a reply finds its request", async (t) => {
  const s = await setup(t)
  const plugin = await s.load()
  const seen = {}
  s.client.behaviors.glimmer = async (ctx) => {
    if (ctx.kind === "opening") return (seen.opening = await ctx.attempt("workflow_council_post", { text: "Checked", verdict: "concerns",
      points: Array.from({ length: 45 }, (_, index) => `point ${index + 1}`), evidence: Array.from({ length: 35 }, (_, index) => `proof ${index + 1}`), ask: "B" }))
    if (ctx.kind === "discussion" && !(await listPosts(ctx.team, ctx.consultation)).some((post) => post.request))
      return (seen.request = await ctx.attempt("workflow_council_post", { text: "I cannot run them", request: { scope: "test/collision.test.js", investigation: "Do the collision tests pass?" } }))
    return standard(ctx)
  }
  const asked = await ask(plugin)
  await until(async () => wakesTo(s.client, "ses_main").some((call) => call.text.includes("asks for an investigation")))
  assert.equal(seen.opening, "Posted as B (kept the first 40 of 45 points; kept the first 30 of 35 evidence; ask \"B\" names no other member, so no one was asked; the members you can ask are A (skeptic)). Your turn ends here: stop now.")
  assert.equal(seen.request, "Posted as B. Your turn ends here: stop now.")
  const team = await teamStore(s.directory)
  const opening = (await listPosts(team, asked.id)).find((post) => post.member === "glimmer" && post.kind === "opening")
  assert.deepEqual([opening.points.length, opening.points.at(-1), opening.evidence.length, opening.askLetter], [40, "point 40", 30, null])
  // Main named the request as the consultation: the one open request with that id is the one meant.
  await assert.rejects(plugin.tool.workflow_council_reply.execute({ id: "council-00000000", request: "req-9", text: "x" }, main()),
    new RegExp(`No single open council request matches id council-00000000 and request req-9\\. Open requests: id ${asked.id} request req-1 \\(B: Do the collision tests pass\\?\\)`))
  const replied = JSON.parse(await plugin.tool.workflow_council_reply.execute({ id: "req-1", request: "req-1", text: "12 passed, 0 failed" }, main()))
  assert.deepEqual([replied.id, replied.request, replied.open], [asked.id, { id: "req-1", status: "answered" }, undefined])
  const request = (await readConsultation(team, asked.id)).requests[0]
  assert.deepEqual([request.question, request.scope], ["Do the collision tests pass?", "test/collision.test.js"], "the question was read from the request's other field")
  assert.equal((await finished(s.directory, asked.id)).phase, "reported")
})

test("a consultation's whole record fits the runtime's whole-output limit: the newest posts stay whole, older ones are shortened, every verdict is kept", async (t) => {
  const s = await setup(t)
  const plugin = await s.load()
  // About 15 KB a post, four of them: one JSON line like this the runtime cut to an empty head and
  // saved to a file, which main's grep then refused for the line's size.
  const big = (who) => ({ text: `${who} found this. `.repeat(300).slice(0, 4000), points: Array.from({ length: 10 }, (_, index) => `${who} point ${index}: `.repeat(60).slice(0, 1000)),
    evidence: [`${who} proof `.repeat(80).slice(0, 1000)] })
  for (const name of ["glimmer", "skeptic"]) s.client.behaviors[name] = async (ctx) => ctx.kind === "opening" ? ctx.post({ ...big(name), verdict: "concerns" })
    : ctx.kind === "closing" ? ctx.report({ ...big(name), verdict: "object" }) : standard(ctx)
  const done = await finished(s.directory, (await ask(plugin)).id)
  const output = await plugin.tool.workflow_council_result.execute({ id: done.id, detail: true }, main())
  assert.ok(Buffer.byteLength(output) <= 51200 - 4096, `${Buffer.byteLength(output)} bytes`)
  const shown = JSON.parse(output)
  const closings = shown.board.filter((post) => post.kind === "closing")
  assert.deepEqual(closings.map((post) => [post.verdict, post.points?.length, post.shortened]), [["object", 10, undefined], ["object", 10, undefined]], "the final positions stay whole")
  const opening = shown.board.find((post) => post.kind === "opening")
  assert.deepEqual([opening.shortened, opening.points, opening.text.length], [true, undefined, 300])
  assert.match(shown.note, /^Long texts are cut and older posts shortened/)
  assert.deepEqual(shown.result.members.map((member) => member.verdict), ["object", "object"])
})

test("main answers an investigation with findings and no coding task: the board resumes and reports", async (t) => {
  const s = await setup(t)
  const plugin = await s.load()
  s.client.behaviors.glimmer = async (ctx) => ctx.kind === "discussion" && !(await listPosts(ctx.team, ctx.consultation)).some((post) => post.request)
    ? ctx.post({ text: "I cannot run the collision tests myself", request: { scope: "test/collision.test.js", question: "Do the collision tests pass?" } }) : standard(ctx)
  const asked = await ask(plugin)
  await until(async () => wakesTo(s.client, "ses_main").some((call) => call.text.includes("asks for an investigation")))
  assert.equal(wakesTo(s.client, "ses_main")[0].text, `[Council] Member B asks for an investigation in ${asked.id}: Do the collision tests pass?. Answer with workflow_council_reply (findings, or decline with a reason).`)
  // The findings come from a background agent main started with workflow_agent_start.
  const findings = JSON.stringify({ agent: "explorer", status: "done", result: "npm test test/collision.test.js: 12 passed, 0 failed" })
  const replied = JSON.parse(await plugin.tool.workflow_council_reply.execute({ id: asked.id, request: "req-1", text: findings }, main()))
  assert.deepEqual(replied, { id: asked.id, phase: replied.phase, request: { id: "req-1", status: "answered" } }, "neither main's answer nor the requests come back")
  const done = await finished(s.directory, asked.id)
  const team = await teamStore(s.directory)
  assert.deepEqual([done.phase, await team.tasks()], ["reported", []])
  assert.equal((await listPosts(team, done.id)).find((post) => post.kind === "investigation").text, `Answer to req-1: ${findings}`)
  await assert.rejects(plugin.tool.workflow_council_reply.execute({ id: asked.id, request: "req-1", text: "again" }, main()), /has ended/)
})

test("unreadable team state is never 'not a member': a session this process created is refused, others are allowed with a note, and nothing is cached", async (t) => {
  const s = await setup(t)
  const first = await s.load()
  const done = await finished(s.directory, (await ask(first)).id)
  const team = await teamStore(s.directory)
  const member = done.members.find((item) => item.name === "glimmer")
  // A member session an earlier process created.
  await team.registerCouncil({ sessionID: "ses_foreign", directory: s.directory, snapshot: { ...member.snapshot, consultation: done.id, owner: done.owner, start: "cold", agent: "council" } })
  const manifest = path.join(team.directory, "manifest.json")
  const original = await readFile(manifest, "utf8")
  const second = await s.load()
  await writeFile(manifest, JSON.stringify({ version: 2 }))
  const edit = (sessionID) => second["tool.execute.before"]({ tool: "edit", sessionID, callID: "call_x" }, { args: { filePath: "README.md" } })
  await assert.rejects(edit(member.sessionID), /council policy could not be checked/i)
  await edit("ses_main")
  await edit("ses_foreign")
  await assert.rejects(second["chat.message"]({ sessionID: member.sessionID, agent: "council" }, { message: { id: "msg_x", role: "user" }, parts: [] }), /could not be read/)
  await second["chat.message"]({ sessionID: "ses_main", agent: "nurel" }, { message: { id: "msg_y", role: "user" }, parts: [] })
  await second.event({ event: { type: "permission.asked", properties: { id: "per_1", sessionID: member.sessionID, permission: "edit", patterns: [] } } })
  await second.event({ event: { type: "permission.asked", properties: { id: "per_2", sessionID: "ses_main", permission: "edit", patterns: [] } } })
  assert.deepEqual(s.client.calls.permissions.map((call) => call.path.requestID), ["per_1"])
  await edit("ses_main")
  const notes = (await readTeamLog(team.directory)).filter((entry) => entry.from === "council" && /council policy could not be checked/i.test(entry.detail))
  assert.deepEqual(notes.map((entry) => entry.detail.match(/ses_\w+/)[0]), ["ses_main", "ses_foreign"], "one note per session")
  await writeFile(manifest, original)
  await assert.rejects(edit("ses_foreign"), /Council members cannot use edit/, "the unreadable answer was not cached as 'not a member'")
  await edit("ses_main")
})

test("an unreadable newest coordinator never gives its completion check to an older session, and a healthy retry keeps the owner", async (t) => {
  for (const kind of ["unavailable", "denied", "empty", "foreign", "malformed", "rejected"]) await t.test(kind, async (t) => {
    const s = await setup(t)
    const team = await teamStore(s.directory)
    s.client.open("ses_older")
    await team.registerCoordinator({ sessionID: "ses_older", directory: s.directory })
    await setTimeout(2)
    await team.registerCoordinator({ sessionID: "ses_main", directory: s.directory })
    await acceptGoal(s.directory, ["The game loads in a browser"])
    await completedPlan(s.directory)
    const get = s.client.session.get
    const reads = []
    const state = { failed: true }
    s.client.session.get = async (request) => {
      reads.push(request)
      if (request.path.id !== "ses_main" || !state.failed) return get(request)
      if (kind === "rejected") throw new Error("fixture control read failed")
      if (kind === "unavailable") return { error: { name: "Unavailable" }, response: { status: 503 } }
      if (kind === "denied") return { error: { name: "Forbidden" }, response: { status: 403 } }
      if (kind === "foreign") return { data: { id: "ses_foreign" }, response: { status: 200 } }
      if (kind === "malformed") return { data: { id: "ses_main", title: 42 }, response: { status: 200 } }
      return { response: { status: 200 } }
    }
    const plugin = await s.load()
    await idle(plugin)
    await idle(plugin)
    assert.deepEqual(await completions(s.directory), [], "an unknown owner read creates no consultation")
    assert.deepEqual(await team.records("council-completions").list(), [], "no completion key is consumed before ownership is known")
    assert.deepEqual(reads.map((request) => request.path.id), ["ses_main", "ses_main"], "older owners are not candidates while the newest is unreadable")
    assert.ok(reads.every((request) => request.query.directory === s.directory))
    state.failed = false
    reads.length = 0
    await idle(plugin)
    const [check] = await completions(s.directory)
    assert.equal(check.owner, "ses_main")
    assert.deepEqual(reads.map((request) => request.path.id), ["ses_main"], "a healthy newest owner needs no older session reads")
    await finished(s.directory, check.id)
  })
})

test("completion ownership skips only a missing session and stops after the newest healthy coordinator", async (t) => {
  const s = await setup(t)
  const team = await teamStore(s.directory)
  await team.registerCoordinator({ sessionID: "ses_older", directory: s.directory })
  await setTimeout(2)
  await team.registerCoordinator({ sessionID: "ses_main", directory: s.directory })
  await setTimeout(2)
  await team.registerCoordinator({ sessionID: "ses_gone", directory: s.directory })
  await acceptGoal(s.directory, ["The game loads in a browser"])
  await completedPlan(s.directory)
  const get = s.client.session.get
  const reads = []
  s.client.session.get = async (request) => {
    reads.push(request.path.id)
    if (request.path.id === "ses_older") throw new Error("an older control route is unavailable")
    return get(request)
  }
  const plugin = await s.load()
  await idle(plugin)
  const [check] = await completions(s.directory)
  assert.equal(check.owner, "ses_main")
  assert.deepEqual(reads, ["ses_gone", "ses_main"])
  await finished(s.directory, check.id)
})

test("the completion check opens once for repeated plan-complete sweeps and restarts, for the newest coordinator whose session exists; zero criteria never trigger it", async (t) => {
  const s = await setup(t)
  const plugin = await s.load()
  const team = await teamStore(s.directory)
  await team.registerCoordinator({ sessionID: "ses_main", directory: s.directory })
  await setUserGoal(s.directory, "Ship the snake game")
  await assert.rejects(completedPlan(s.directory), /Add a main criterion/)
  await idle(plugin)
  await idle(plugin)
  assert.deepEqual(await completions(s.directory), [], "a goal without criteria cannot close or trigger review")
  await acceptGoal(s.directory, ["The game loads in a browser", "Arrow keys move the snake"])
  await idle(plugin)
  assert.deepEqual(await completions(s.directory), [], "the signed plan belongs to the replaced goal")
  await completedPlan(s.directory)
  // A newer coordinator whose session is gone is no owner.
  await setTimeout(2)
  await team.registerCoordinator({ sessionID: "ses_gone", directory: s.directory })
  await Promise.all([idle(plugin), idle(plugin)])
  await idle(plugin)
  const [check] = await completions(s.directory)
  assert.deepEqual([check.owner, check.kind, check.urgency, check.plan, check.goal.id, check.source.commit.length], ["ses_main", "council", "normal", (await readPlan(team)).head.number, "G2", 40])
  assert.match(check.question, /^Completion check: main reports the work complete\. Verify every acceptance criterion/)
  const done = await finished(s.directory, check.id)
  assert.equal(done.result.key, check.key)
  await idle(plugin)
  await s.load()
  await idle(s.client.plugin)
  assert.equal((await completions(s.directory)).length, 1, "the same key never runs twice, across sweeps and restarts")
  const report = `[Council] Completion check ${check.id} reported: 2 support, 0 concerns, 0 object; 0 new objections. Read it with workflow_council_result.`
  assert.deepEqual(s.client.calls.toasts.filter((toast) => toast.title === "Completion check").map((toast) => toast.message), [report])
  assert.deepEqual(wakesTo(s.client, "ses_main").map((call) => call.text), [report])
})

test("the completion check skips a completed plan whose sign-off no longer matches the goal, and runs when every active criterion is met, also once an open check has ended", async (t) => {
  const s = await setup(t)
  const plugin = await s.load()
  const team = await teamStore(s.directory)
  await team.registerCoordinator({ sessionID: "ses_main", directory: s.directory })
  await acceptGoal(s.directory, ["The game loads in a browser"])
  await completedPlan(s.directory)
  const revise = await proposeGoalChange(s.directory, { action: "revise", payload: { criterion: "C1", text: "The game loads in a browser and on a phone" }, reason: "The user asked for phones", by: "nurel" })
  await decideProposal(s.directory, revise.id, { accept: true, by: "user" })
  await idle(plugin)
  assert.deepEqual(await completions(s.directory), [])
  const gate = {}
  const held = new Promise((resolve) => { gate.open = resolve })
  s.cleanup.push(gate.open)
  s.client.behaviors.glimmer = async (ctx) => {
    if (ctx.kind === "opening") await held
    return standard(ctx)
  }
  await recordEvidence(s.directory, { criterion: "C1", kind: "test", outcome: "pass", summary: "loads on desktop and phone viewports", source: "attested", by: "nurel", files: [] })
  await idle(plugin)
  await idle(plugin)
  const [first] = await completions(s.directory)
  assert.deepEqual(first.goal.criteria, { C1: 2 })
  // A new source while that check is open: the goal ledger does not change again.
  await writeFile(path.join(s.directory, "game.js"), "export const speed = 2\n")
  await idle(plugin)
  gate.open()
  await finished(s.directory, first.id)
  await idle(plugin)
  const checks = await completions(s.directory)
  assert.deepEqual(checks.map((item) => item.source.dirty), [["game.js"], []], "the met criteria still count once the open check has ended")
  await finished(s.directory, checks[0].id)
})

test("criteria met on files that changed since are not met: no completion check follows a source that made them stale", async (t) => {
  const s = await setup(t)
  const plugin = await s.load()
  const team = await teamStore(s.directory)
  await team.registerCoordinator({ sessionID: "ses_main", directory: s.directory })
  await acceptGoal(s.directory, ["The game loads in a browser"])
  await writeFile(path.join(s.directory, "game.js"), "export const speed = 1\n")
  await recordEvidence(s.directory, { criterion: "C1", kind: "review", outcome: "pass", summary: "read game.js", files: ["game.js"], source: "attested", by: "nurel" })
  await idle(plugin)
  const [first] = await completions(s.directory)
  await finished(s.directory, first.id)
  // The ledger is as it was; the file its evidence read is not.
  await writeFile(path.join(s.directory, "game.js"), "export const speed = 2\n")
  await idle(plugin)
  await idle(plugin)
  assert.deepEqual((await completions(s.directory)).map((item) => item.id), [first.id], "the stale criterion is not met, so nothing is checked")
})

test("one goal revision gets at most three completion checks however often its source changes, and then its source is no longer read", async (t) => {
  const s = await setup(t)
  const reads = { count: 0 }
  s.sandboxes.source = async (directory) => { reads.count++; return sourceIdentity(directory) }
  const plugin = await s.load()
  const team = await teamStore(s.directory)
  await team.registerCoordinator({ sessionID: "ses_main", directory: s.directory })
  await acceptGoal(s.directory, ["The game loads in a browser"])
  await recordEvidence(s.directory, { criterion: "C1", kind: "test", outcome: "pass", summary: "loads", source: "attested", by: "nurel", files: [] })
  for (const speed of [1, 2, 3, 4, 5]) {
    await writeFile(path.join(s.directory, "game.js"), `export const speed = ${speed}\n`)
    await idle(plugin)
    await Promise.all((await completions(s.directory)).map((item) => finished(s.directory, item.id)))
  }
  assert.equal((await completions(s.directory)).length, 3)
  const read = reads.count
  await idle(plugin)
  await idle(plugin)
  assert.equal(reads.count, read, "a goal revision past its checks reads no source")
  // A new result is a new revision, which gets its own check.
  await recordEvidence(s.directory, { criterion: "C1", kind: "test", outcome: "pass", summary: "loads again", source: "attested", by: "nurel", files: [] })
  await idle(plugin)
  await until(async () => (await completions(s.directory)).length === 4)
  await Promise.all((await completions(s.directory)).map((item) => finished(s.directory, item.id)))
})

test("two completion keys in quick succession give one check, then the second once the first has ended", async (t) => {
  const s = await setup(t)
  const plugin = await s.load()
  const team = await teamStore(s.directory)
  await team.registerCoordinator({ sessionID: "ses_main", directory: s.directory })
  await acceptGoal(s.directory, ["The game loads in a browser"])
  await completedPlan(s.directory)
  const gate = {}
  const held = new Promise((resolve) => { gate.open = resolve })
  s.cleanup.push(gate.open)
  s.client.behaviors.glimmer = async (ctx) => {
    if (ctx.kind === "opening") await held
    return standard(ctx)
  }
  await idle(plugin)
  const [first] = await completions(s.directory)
  await writeFile(path.join(s.directory, "game.js"), "export const speed = 2\n")
  await idle(plugin)
  assert.deepEqual((await completions(s.directory)).map((item) => item.id), [first.id], "one open check per owner")
  gate.open()
  await finished(s.directory, first.id)
  await idle(plugin)
  const checks = await completions(s.directory)
  assert.equal(checks.length, 2)
  assert.notEqual(checks[0].key, first.key)
  assert.deepEqual(checks[0].source.dirty, ["game.js"])
  await finished(s.directory, checks[0].id)
  await idle(plugin)
  assert.equal((await completions(s.directory)).length, 2)
})

test("without a Git commit, or with too many changed files, no completion check runs and one toast says why", async (t) => {
  for (const kind of ["no Git commit", "too many changed files"]) {
    const s = await setup(t, { git: kind !== "no Git commit" })
    if (kind === "too many changed files") await Promise.all(Array.from({ length: 501 }, (_, index) => writeFile(path.join(s.directory, `note-${index}.txt`), `${index}\n`)))
    const plugin = await s.load()
    const team = await teamStore(s.directory)
    await team.registerCoordinator({ sessionID: "ses_main", directory: s.directory })
    await acceptGoal(s.directory, ["The game loads in a browser"])
    await completedPlan(s.directory)
    await idle(plugin)
    await idle(plugin)
    assert.deepEqual(await completions(s.directory), [], kind)
    const toasts = s.client.calls.toasts.filter((toast) => toast.title === "Completion check cannot run")
    assert.equal(toasts.length, 1, kind)
    assert.match(toasts[0].message, new RegExp(kind))
    const claims = await team.records("council-completions").list()
    const claim = await team.records("council-completions").read(claims[0])
    assert.deepEqual([claims.length, claim.status, claim.consultation], [1, "not-started", null])
    assert.match(claim.reason, new RegExp(kind))
  }
})

test("a completion check that cannot start is reported once and never retried, also after a crash between its claim and its consultation", async (t) => {
  const s = await setup(t, { members: { skeptic: { ...skeptic, enabled: false }, glimmer: { ...glimmer, enabled: false } } })
  const plugin = await s.load()
  const team = await teamStore(s.directory)
  await team.registerCoordinator({ sessionID: "ses_main", directory: s.directory })
  await acceptGoal(s.directory, ["The game loads in a browser"])
  await completedPlan(s.directory)
  await idle(plugin)
  await idle(plugin)
  const started = () => s.client.calls.toasts.filter((toast) => toast.title === "Completion check could not start")
  assert.deepEqual(started().map((toast) => toast.message), ["No council member is enabled; add members in /council"])
  const [name] = await team.records("council-completions").list()
  assert.deepEqual([(await team.records("council-completions").read(name)).status, await completions(s.directory)], ["not-started", []])
  // The claim of a process that died before its consultation opened.
  await writeFile(path.join(s.directory, "game.js"), "export const speed = 2\n")
  await writeFile(s.file, JSON.stringify(registry()))
  const stalled = Promise.withResolvers()
  s.client.session.messages = () => stalled.promise
  const stuck = await s.load()
  const scanning = idle(stuck)
  s.cleanup.push(async () => { stalled.resolve({ data: [] }); await scanning })
  await until(async () => (await team.records("council-completions").list()).length === 2)
  const stale = (await team.records("council-completions").list()).find((item) => item !== name)
  await team.withStoreLock(async (transaction) => transaction.writeRecord(`council-completions/${stale}`, { ...await transaction.readRecord(`council-completions/${stale}`), at: Date.now() - 600000 }))
  const restarted = await s.load()
  await idle(restarted)
  await idle(restarted)
  assert.equal(started().length, 2)
  assert.match(started()[1].message, /completion check could not start/i)
  const record = await team.records("council-completions").read(stale)
  assert.deepEqual([record.status, record.consultation, await completions(s.directory)], ["not-started", null, []])
})

test("a post after an automatic compaction inside the member's turn counts; a compaction chain from another turn does not", async (t) => {
  const s = await setup(t)
  const plugin = await s.load()
  const seen = {}
  const counter = { value: 0 }
  s.client.behaviors.glimmer = async (ctx) => {
    if (ctx.kind === "closing") seen.otherTurn = await ctx.attempt("workflow_council_report", { text: "Done", verdict: "support" }, { ...ctx.context, messageID: seen.after })
    if (ctx.kind !== "opening") return standard(ctx)
    // The runtime compacted mid-turn: its compaction user, the summary, its continuation, and a new assistant answering that.
    const sessionID = ctx.context.sessionID
    const id = (name) => `msg_${name}_${++counter.value}`
    const compaction = { info: { id: id("compaction"), sessionID, role: "user" }, parts: [{ type: "compaction", auto: true }] }
    const summary = { info: { id: id("summary"), sessionID, role: "assistant", parentID: compaction.info.id, agent: "compaction", mode: "compaction", summary: true, finish: "stop", time: { created: 1, completed: 2 } },
      parts: [{ type: "text", text: "The member read README.md." }] }
    const continued = { info: { id: id("continue"), sessionID, role: "user" }, parts: [{ type: "text", text: CONTINUE_TEXT, synthetic: true }] }
    const after = { info: { id: id("after"), sessionID, role: "assistant", parentID: continued.info.id, time: { created: 3 } }, parts: [] }
    s.client.sessions.get(sessionID).messages.push(compaction, summary, continued, after)
    seen.after = after.info.id
    seen.compacted = await ctx.attempt("workflow_council_post", { text: "Looks fine after compaction", verdict: "support" }, { ...ctx.context, messageID: after.info.id })
  }
  const done = await finished(s.directory, (await ask(plugin)).id)
  assert.deepEqual(seen, { after: seen.after, compacted: "Posted as B. Your turn ends here: stop now.",
    otherTurn: "refused: This post does not belong to your current turn; stop now" })
  assert.deepEqual(done.result.members.map((member) => [member.name, member.verdict]), [["skeptic", "support"], ["glimmer", "support"]])
})

test("the Council screen's and the /btw panel's requests open once each: a council request runs as the user's and toasts its report; a side question never wakes main", async (t) => {
  const s = await setup(t)
  const plugin = await s.load()
  const council = await screenRequest(s.directory, { question: "Q".repeat(4000) })
  const btw = await screenRequest(s.directory, { kind: "btw", question: "What does the score function return?", urgency: "background" })
  await idle(plugin)
  await idle(plugin)
  const opened = { council: await requestOf(s.directory, council), btw: await requestOf(s.directory, btw) }
  assert.deepEqual([opened.council.status, opened.btw.status], ["opened", "opened"])
  const consultation = await finished(s.directory, opened.council.consultation)
  const side = await finished(s.directory, opened.btw.consultation)
  assert.deepEqual([consultation.kind, consultation.origin, consultation.owner, consultation.urgency, consultation.members.length], ["council", "user", "ses_main", "normal", 2])
  assert.deepEqual([side.kind, side.origin, side.urgency, side.members.map((member) => member.name), side.result.answer], ["btw", "btw", "background", ["btw"], "done"])
  await idle(plugin)
  await elapse(s.directory, "ses_main")
  await idle(plugin)
  assert.equal((await listConsultations(await teamStore(s.directory))).length, 2, "each request opens once")
  const report = `[Council] Consultation ${consultation.id} reported: 2 support, 0 concerns, 0 object; 0 new objections. Read it with workflow_council_result.`
  assert.deepEqual(s.client.calls.toasts.map((toast) => [toast.title, toast.message]), [["Council", report], ["Side question", `${side.id} answered: done`]].sort((a, b) =>
    s.client.calls.toasts.findIndex((toast) => toast.title === a[0]) - s.client.calls.toasts.findIndex((toast) => toast.title === b[0])))
  assert.deepEqual(wakesTo(s.client, "ses_main").map((call) => call.text), [report], "main is woken for the council's report, never for a side question")
  assert.equal(side.wakes.reported.status, "skipped")
})

test("a request that cannot open is refused with its reason; a malformed one is refused; a claim a stopped process left opening is refused after five minutes and never opened", async (t) => {
  const s = await setup(t, { members: { skeptic: { ...skeptic, enabled: false }, glimmer: { ...glimmer, enabled: false } } })
  const plugin = await s.load()
  const team = await teamStore(s.directory)
  const none = await screenRequest(s.directory)
  const malformed = await screenRequest(s.directory, { question: "" })
  const council = await team.registerCouncil({ sessionID: "ses_member", directory: s.directory, snapshot: { version: 1, role: "council", member: "skeptic", consultation: "council-0000beef",
    start: "cold", agent: "council", owner: "ses_main", rank: 1, model: { lane: "lan", reference: "lan/glm" }, bounds: { modelRequests: 4, timeoutMs: 60000 } } })
  const foreign = await screenRequest(s.directory, { owner: council.sessionID })
  const stuck = await screenRequest(s.directory, { status: "opening", token: "dead", openingAt: Date.now() - 6 * 60000 })
  const recent = await screenRequest(s.directory, { status: "opening", token: "busy", openingAt: Date.now() - 60000 })
  const adopted = await screenRequest(s.directory, { status: "opening", token: "dead", openingAt: Date.now() - 6 * 60000 })
  const made = await openConsultation(team, { kind: "council", owner: "ses_main", question: QUESTION, origin: "user", key: adopted, members: [{ name: "skeptic" }], settings: {} })
  await updateConsultation(team, made.id, (record) => ({ ...record, phase: "cancelled" }))
  await idle(plugin)
  await idle(plugin)
  const outcome = async (id) => {
    const record = await requestOf(s.directory, id)
    return [record.status, record.reason ?? record.consultation ?? null]
  }
  assert.deepEqual(await outcome(none), ["refused", "No council member is enabled; add members in /council"])
  assert.deepEqual(await outcome(malformed), ["refused", "the request is malformed"])
  assert.deepEqual(await outcome(foreign), ["refused", "only main's session can own a request"])
  assert.deepEqual(await outcome(stuck), ["refused", "could not start"])
  assert.deepEqual(await outcome(recent), ["opening", null])
  assert.deepEqual(await outcome(adopted), ["opened", made.id], "a claim a crash cut off after its consultation opened keeps that consultation")
  assert.deepEqual((await listConsultations(team)).map((item) => item.id), [made.id], "nothing else opened")
})

test("closing a side question cancels it if it still runs and deletes its fork unless pinned, once", async (t) => {
  const s = await setup(t)
  const plugin = await s.load()
  const gate = {}
  const held = new Promise((resolve) => { gate.open = resolve })
  s.cleanup.push(gate.open)
  const abort = s.client.session.abort
  s.client.session.abort = async (request) => {
    gate.open()
    return abort(request)
  }
  // The held side question answers only once its consultation is aborted, and then too late.
  // If the test fails before closing it, the hold ends after two minutes, so the engine's
  // 20-minute turn wait cannot stall the whole run (seen once in a full parallel run).
  s.client.behaviors.btw = async (ctx) => {
    if ((await readConsultation(ctx.team, ctx.consultation)).question === "Hold this one") await Promise.race([held, setTimeout(120000, undefined, { ref: false })])
    return ctx.attempt("workflow_council_post", { text: "answer", verdict: "support" })
  }
  const running = await screenRequest(s.directory, { kind: "btw", urgency: "background", question: "Hold this one" })
  const pinned = await screenRequest(s.directory, { kind: "btw", urgency: "background" })
  const plain = await screenRequest(s.directory, { kind: "btw", urgency: "background" })
  const unopened = await screenRequest(s.directory, { kind: "btw", urgency: "background", closeRequested: true, pinned: false })
  await idle(plugin)
  const first = await requestOf(s.directory, running)
  const ids = { pinned: (await requestOf(s.directory, pinned)).consultation, plain: (await requestOf(s.directory, plain)).consultation }
  const sessions = { running: null, pinned: sessionOf(await finished(s.directory, ids.pinned), "btw"), plain: sessionOf(await finished(s.directory, ids.plain), "btw") }
  await until(async () => sessionOf(await readConsultation(await teamStore(s.directory), first.consultation), "btw"))
  sessions.running = sessionOf(await readConsultation(await teamStore(s.directory), first.consultation), "btw")
  await changeRequest(s.directory, running, { closeRequested: true, pinned: false })
  await changeRequest(s.directory, pinned, { closeRequested: true, pinned: true })
  await changeRequest(s.directory, plain, { closeRequested: true, pinned: false })
  await idle(plugin)
  await idle(plugin)
  const team = await teamStore(s.directory)
  const cancelled = await readConsultation(team, first.consultation)
  assert.deepEqual([cancelled.phase, cancelled.endedReason], ["cancelled", "closed by the user"])
  assert.deepEqual(s.client.calls.remove.toSorted(), [sessions.running, sessions.plain].sort(), "the pinned fork is kept")
  for (const id of [running, pinned, plain]) assert.equal((await requestOf(s.directory, id)).closed, true, id)
  assert.deepEqual([(await requestOf(s.directory, unopened)).status, (await requestOf(s.directory, unopened)).closed], ["refused", true], "a request closed before it opened never opens")
  assert.equal((await listConsultations(team)).length, 3)
  await idle(plugin)
  assert.equal(s.client.calls.remove.length, 2, "closing is idempotent")
  assert.equal(s.client.sessions.has(sessions.pinned), true)
})

test("a recorded side question opens on its signal, without waiting for a sweep; its fork runs as main's agent and variant, framed, with no sandbox, and a refused tool names the side fork", async (t) => {
  const s = await setup(t)
  const plugin = await s.load()
  // Main last ran as the chat agent thinker, with a variant chosen.
  Object.assign(s.client.sessions.get("ses_main").messages[0].info, { agent: "thinker", model: { providerID: "lan", modelID: "glm", variant: "high" } })
  const seen = {}
  s.client.behaviors.btw = async (ctx) => {
    const refused = (tool, args = {}) => plugin["tool.execute.before"]({ tool, sessionID: ctx.context.sessionID, callID: `call_${tool}` }, { args }).then(() => "ran", (error) => error.message)
    seen.inbox = await refused("workflow_inbox")
    seen.bash = await refused("bash", { command: "ls" })
    seen.read = await refused("read", { filePath: path.join(s.directory, "README.md") })
  }
  const id = await screenRequest(s.directory, { kind: "btw", urgency: "urgent", question: "What does the score function return?" })
  await plugin.event({ event: { type: "tui.command.execute", properties: { command: "nurel.btw:creq-00000000" } } })
  await plugin.event({ event: { type: "tui.command.execute", properties: { command: `nurel.btw:${id}` } } })
  const opened = await requestOf(s.directory, id)
  assert.equal(opened.status, "opened", "the signal opened it; no session.idle sweep ran")
  const side = await finished(s.directory, opened.consultation)
  const prompt = s.client.calls.prompt.find((call) => call.id === sessionOf(side, "btw"))
  assert.deepEqual([prompt.agent, prompt.variant, side.members[0].agent, side.urgency], ["thinker", "high", "thinker", "urgent"])
  assert.match(prompt.parts[0].text, /^\[Side question · \/btw\][\s\S]*You are not main[\s\S]*Question: What does the score function return\?$/)
  assert.deepEqual(prompt.parts[0].metadata, { nurelSide: true })
  assert.match(seen.inbox, /^You are the \/btw side fork, not main, so workflow_inbox is not available here/)
  assert.match(seen.bash, /^You are the \/btw side fork, not main, so bash is not available here/)
  assert.equal(seen.read, "ran")
  assert.deepEqual(s.sandboxes.log.created.filter((item) => item.member === "btw"), [], "no worktree is checked out for a side question")
})

test("closing a side question never deletes its fork while a generation of it still holds a lane; once the lane settles it is deleted", async (t) => {
  const s = await setup(t)
  const plugin = await s.load()
  const key = "127.0.0.1:9101"
  const lane = (leases) => ({ version: 1, key, baseURL: "http://127.0.0.1:9101/v1", physical: key, slot: null, queue: [], completed: [], revision: 1, nextTicket: 2, capacity: 2, prefillLimit: 0, reconcile: "manual", leases })
  s.client.behaviors.btw = async (ctx) => {
    await ctx.team.withStoreLock((transaction) => transaction.writeRecord(laneFile(key), lane([{ token: randomUUID(), ticket: 1, pid: process.pid, sessionID: ctx.context.sessionID, main: false, taskID: null,
      job: { kind: "council", sessionID: ctx.context.sessionID, messageID: ctx.turn.messageID }, rank: 2, reserve: 0, directory: ctx.team.workspace, modelReference: "local/main",
      deadlineAt: Date.now() + 60000, createdAt: Date.now(), state: "dispatching", prefillDone: true }])))
    return ctx.attempt("workflow_council_post", { text: "answer", verdict: "support" })
  }
  const id = await screenRequest(s.directory, { kind: "btw", urgency: "background" })
  await idle(plugin)
  const consultation = await finished(s.directory, (await requestOf(s.directory, id)).consultation)
  const session = sessionOf(consultation, "btw")
  assert.equal(consultation.members[0].released, false, "the open generation keeps the member unreleased")
  await changeRequest(s.directory, id, { closeRequested: true, pinned: false })
  await idle(plugin)
  await idle(plugin)
  assert.deepEqual(s.client.calls.remove, [], "no delete while the lane holds its generation")
  assert.notEqual((await requestOf(s.directory, id)).closed, true)
  const team = await teamStore(s.directory)
  await team.withStoreLock((transaction) => transaction.writeRecord(laneFile(key), lane([])))
  await idle(plugin)
  assert.deepEqual(s.client.calls.remove, [session])
  assert.equal((await requestOf(s.directory, id)).closed, true)
})

test("the completion check's owner is never a contradictory actor record, however new", async (t) => {
  const s = await setup(t)
  const plugin = await s.load()
  const team = await teamStore(s.directory)
  await team.registerCoordinator({ sessionID: "ses_main", directory: s.directory })
  await acceptGoal(s.directory, ["The game loads in a browser"])
  await completedPlan(s.directory)
  // A coordinator record that also carries a council member's snapshot, newer than main's.
  s.client.open("ses_mixed")
  const digest = createHash("sha256").update("ses_mixed").digest("hex")
  await team.withStoreLock((transaction) => transaction.writeRecord(`actors/${digest}.json`, { version: 1, role: "coordinator", sessionID: "ses_mixed", directory: s.directory,
    createdAt: Date.now() + 60000, member: "skeptic", snapshot: { version: 1, role: "council" } }))
  await idle(plugin)
  const [check] = await completions(s.directory)
  assert.equal(check.owner, "ses_main")
  await finished(s.directory, check.id)
})

test("a source git cannot hash by name runs no completion check and says why once; a manual consultation still runs, marked unverified", async (t) => {
  const s = await setup(t)
  s.sandboxes.source = async (directory) => ({ ...await sourceIdentity(directory), dirty: ["bad\nname.txt"], dirtyCount: 1, dirtyDigest: "unverifiable",
    reason: "git cannot be given the dirty path \"bad\\nname.txt\" by name, so the dirty files' content is not bound" })
  const plugin = await s.load()
  const team = await teamStore(s.directory)
  await team.registerCoordinator({ sessionID: "ses_main", directory: s.directory })
  await acceptGoal(s.directory, ["The game loads in a browser"])
  await completedPlan(s.directory)
  await idle(plugin)
  await idle(plugin)
  assert.deepEqual(await completions(s.directory), [])
  assert.deepEqual(s.client.calls.toasts.filter((toast) => toast.title === "Completion check cannot run").map((toast) => toast.message),
    ["The automatic completion check cannot run: the checkout has file names git cannot hash, so the result could not be bound to the exact source."])
  const [name] = await team.records("council-completions").list()
  const claim = await team.records("council-completions").read(name)
  assert.deepEqual([claim.status, claim.reason], ["not-started", "the checkout has file names git cannot hash, so the result could not be bound to the exact source"])
  const manual = await finished(s.directory, (await ask(plugin)).id)
  assert.deepEqual([manual.phase, manual.result.unverified], ["reported", true])
})

test("the comms feed gets small council entries: the opening, each post, a request, objections and the report", async (t) => {
  const s = await setup(t)
  const plugin = await s.load()
  s.client.behaviors.glimmer = async (ctx) => {
    if (ctx.kind === "discussion" && !(await listPosts(ctx.team, ctx.consultation)).some((post) => post.request))
      return ctx.post({ text: "T".repeat(5000), request: { scope: "test/", question: "R".repeat(2000) } })
    if (ctx.kind === "closing") return ctx.report({ text: "One gap", verdict: "object", objections: [{ text: "O".repeat(2000), severity: "high" }] })
    return standard(ctx)
  }
  const asked = await ask(plugin, { question: "Q".repeat(4000) })
  await until(async () => wakesTo(s.client, "ses_main").some((call) => call.text.includes("asks for an investigation")))
  await plugin.tool.workflow_council_reply.execute({ id: asked.id, request: "req-1", text: "12 passed" }, main())
  await finished(s.directory, asked.id)
  const entries = (await readTeamLog(path.join(s.directory, ".nurel", "team"))).filter((entry) => entry.type === "council")
  assert.ok(entries.every((entry) => entry.consultation === asked.id && (entry.detail === undefined || entry.detail.length <= 200)), JSON.stringify(entries))
  const events = entries.map((entry) => entry.event)
  assert.equal(events[0], "opened")
  assert.equal(events.at(-1), "reported")
  assert.deepEqual([...new Set(events)].sort(), ["objection", "opened", "post", "reported", "request"])
  const opening = entries.find((entry) => entry.event === "post" && entry.member === "skeptic")
  assert.deepEqual([opening.label, opening.verdict, opening.detail], ["A", "support", "skeptic opens"])
  assert.ok(entries.some((entry) => entry.event === "post" && entry.member === "skeptic" && entry.pass === true), "a pass is a post")
  const request = entries.find((entry) => entry.event === "request")
  assert.deepEqual([request.member, request.label], ["glimmer", "B"])
  const objection = entries.find((entry) => entry.event === "objection")
  assert.deepEqual([objection.member, objection.label, objection.detail.startsWith("high: OOO")], ["glimmer", "B", true])
  assert.equal(entries.find((entry) => entry.event === "reported").detail, "1 support, 1 object; 1 objection")
})

test("the timer's fallback sweep reads the council again only while something waits or once the team's records change", async (t) => {
  const s = await setup(t)
  t.mock.timers.enable({ apis: ["setInterval"] })
  const team = await teamStore(s.directory)
  await s.load()
  const status = s.client.session.status
  const reads = { count: 0 }
  s.client.session.status = async (...args) => { reads.count++; return status(...args) }
  const sweep = async () => {
    const before = reads.count
    t.mock.timers.tick(10000)
    await setTimeout(300)
    return reads.count - before
  }
  assert.equal(await sweep(), 1, "the first sweep reads the council")
  assert.deepEqual([await sweep(), await sweep()], [0, 0], "nothing waits and nothing changed: one folder listing, no read")
  await team.records("probe").write("change.json", { version: 1 })
  assert.equal(await sweep(), 1, "a changed record is read once")
  assert.equal(await sweep(), 0)
})
