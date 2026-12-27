import { test } from "node:test"
import { setTestingKey, testingTrust, trustTesting } from "../src/test-tiers.js"
import assert from "node:assert/strict"
import { isDeepStrictEqual } from "node:util"
import { execFile, spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import { access, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { promisify } from "node:util"
import { teamStore } from "../src/team-store.js"
import { validateRegistry } from "../src/registry.js"
import { loadGoal, setUserGoal } from "../src/goal.js"
import { readPlan, setPlan } from "../src/plan-record.js"
import { fileObjection, listObjections } from "../src/objections.js"
import { turnText } from "../src/council-brief.js"
import { readTeamLog } from "../src/team-log.js"
import { laneFile } from "../src/team-transport.js"
import { createCouncilEngine, COLD_PERMISSION } from "../src/council-engine.js"
import { findBwrap } from "../src/council-sandbox.js"
import { listConsultations, openConsultation, readConsultation, updateConsultation, settleTurn, listTurns, listPosts, publishPost, reportObjectionID } from "../src/council-store.js"
import { transcript } from "../src/engine/index.js"
import { extendNet, providerBounds } from "../src/reply-bounds.js"
import { requestLifetime } from "../src/reply-lifetime.js"
import { btwView } from "../src/ui/council-model.js"
import { removeLast } from "./fixtures/remove-last.js"

const MAIN = "http://192.168.231.21:8080"
const skeptic = { enabled: true, description: "Skeptical verifier: assume it is broken until shown otherwise", model: "lan/glm", forkContext: true }
const glimmer = { enabled: true, description: "Independent reviewer on a different model", model: "local/second" }
const QUESTION = "Is the snake game done?"

// Main is lan/glm on an unpinned llama.cpp server; a coder on its own server makes this a
// coding-team workspace, and main's server takes two requests at once.
function registry({ members = { skeptic, glimmer }, settings = {}, team = true, main = "lan/glm", concurrency = 2, providers = {}, specialists = {} } = {}) {
  return validateRegistry({
    version: 1, main,
    providers: {
      lan: { kind: "openai-compatible", contextSource: "llama.cpp", parallelSlots: 4, baseURL: `${MAIN}/v1`, models: {
        glm: { id: "glm", tools: true, context: 32768 }, "glm-s0": { id: "glm", tools: true, context: 32768, slot: 0 }, "glm-s1": { id: "glm", tools: true, context: 32768, slot: 1 } } },
      local: { kind: "openai-compatible", baseURL: "http://127.0.0.1:9101/v1", models: { second: { id: "second", tools: true, context: 32768 } } },
      work: { kind: "openai-compatible", baseURL: "http://127.0.0.1:9102/v1", models: { coder: { id: "coder", tools: true, context: 32768 } } },
      ...providers,
    },
    specialists: { ...team ? { coder: { kind: "agent", role: "coder", enabled: true, model: "work/coder", description: "Coder", profile: "General implementation" } } : {}, ...specialists },
    ...team ? { team: { concurrency: { [MAIN]: concurrency } } } : {},
    council: { members, settings },
  })
}

async function workspace(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-council-engine-")))
  removeLast(t, directory)
  return teamStore(directory)
}

// The member's open turn, found the way the member's tool finds it.
async function openTurn(team, id, member) {
  const posts = await listPosts(team, id)
  return (await listTurns(team, id)).find((turn) => turn.member === member && ["claimed", "dispatched"].includes(turn.status) && !posts.some((post) => post.turn === turn.n))
}

async function post(team, id, member, content) {
  const turn = await openTurn(team, id, member)
  return publishPost(team, id, { member, kind: turn.kind, turn: turn.n, content: { text: "", verdict: null, points: [], evidence: [], askLetter: null, request: null, pass: false, ...content } })
}

// workflow_council_report: the report post, then its objections under ids derived from it.
// file: false is a tool cut off between the two.
async function report(team, id, member, content, { file = true } = {}) {
  const turn = await openTurn(team, id, member)
  const posted = await publishPost(team, id, { member, kind: "closing", turn: turn.n, content: { points: [], evidence: [], objections: [], ...content } })
  for (const [index, objection] of (file ? content.objections ?? [] : []).entries())
    await fileObjection(team, { id: reportObjectionID(id, posted.seq, index), consultation: id, member, text: objection.text, severity: objection.severity ?? "medium", evidence: objection.evidence ?? [] })
  return posted
}

async function standard(ctx) {
  if (ctx.turn.kind === "opening") await ctx.post({ text: `${ctx.member} opens`, verdict: "support" })
  if (ctx.turn.kind === "discussion") await ctx.post({ pass: true })
  if (ctx.turn.kind === "closing") await ctx.report({ text: `${ctx.member} reports`, verdict: "support" })
  return { text: "done" }
}

// An assistant message answering the turn's user message: completed, or cut off mid-step.
function answer(session, parentID, { text = "done", completed = true, finish = "stop", error } = {}) {
  session.messages.push({ info: { id: `msg_reply${randomUUID().slice(0, 8)}`, role: "assistant", parentID, ...completed ? { finish } : {}, ...error ? { error } : {},
    time: { created: Date.now(), ...completed ? { completed: Date.now() } : {} } }, parts: [{ type: "text", text }] })
}

// The runtime in memory. A prompt runs the member's scripted turn, which posts through the
// store exactly as the member's tools do; a prompt to a session that is not yet a registered
// council member fails. A behavior that throws is a broken connection.
function runtime(team, act = {}) {
  const sessions = new Map()
  const calls = { fork: [], create: [], title: [], prompt: [], abort: [], remove: [] }
  const state = { count: 0 }
  const client = {
    calls, sessions, act, main: { reference: "lan/glm", used: 3277, inProgress: "msg_live" }, unreadable: false, statusDown: false,
    start(id = `ses_${++state.count}`) {
      sessions.set(id, { id, messages: [], busy: false, aborted: null })
      return { id }
    },
    async mainState() { return client.main },
    async fork(id, before) {
      calls.fork.push({ id, before })
      return client.onFork ? client.onFork() : client.start()
    },
    async create(title, permission, parentID) {
      calls.create.push({ title, permission, parentID })
      return client.onCreate ? client.onCreate(title) : client.start()
    },
    async title(id, title) {
      calls.title.push({ id, title })
      if (client.onTitle) await client.onTitle()
    },
    async prompt(id, input) {
      if (!await team.isCouncil(id)) throw new Error(`${id} was prompted before it was registered as a council member`)
      calls.prompt.push({ id, ...input })
      const session = sessions.get(id)
      session.messages.push({ info: { id: input.messageID, role: "user", sessionID: id }, parts: [{ type: "text", text: input.text }] })
      session.busy = true
      const aborted = new Promise((resolve) => { session.aborted = resolve })
      const actor = await team.actor({ sessionID: id, directory: team.workspace })
      const turn = (await listTurns(team, actor.consultation)).find((item) => item.messageID === input.messageID)
      const result = await (act[actor.member] ?? standard)({ team, id: actor.consultation, member: actor.member, turn, input, session, aborted,
        post: (content) => post(team, actor.consultation, actor.member, content), report: (content, options) => report(team, actor.consultation, actor.member, content, options) })
      answer(session, input.messageID, { text: result?.text ?? "", error: result?.error })
      session.busy = result?.busy === true
      return { finish: "stop", text: result?.text ?? "", error: result?.error ?? null, interrupted: result?.interrupted === true }
    },
    async message(id, messageID) {
      if (client.unreadable) throw new Error("socket hang up")
      return sessions.get(id).messages.find((message) => message.info.id === messageID) ?? null
    },
    async messages(id, limit) {
      if (client.unreadable) throw new Error("socket hang up")
      return sessions.get(id).messages.slice(-limit)
    },
    async status() {
      if (client.statusDown) throw new Error("ECONNREFUSED")
      return Object.fromEntries([...sessions.values()].filter((session) => session.busy).map((session) => [session.id, { type: "busy" }]))
    },
    async abort(id) {
      calls.abort.push(id)
      sessions.get(id)?.aborted?.()
    },
    async remove(id) {
      calls.remove.push(id)
      sessions.delete(id)
    },
  }
  return client
}

function fakeSandboxes({ survivors = {}, source = {} } = {}) {
  const log = { created: [], settled: [], removed: [] }
  return {
    log,
    source: async () => ({ commit: "a".repeat(40), tree: "b".repeat(40), dirty: [], dirtyCount: 0, dirtyDigest: "c".repeat(64), ...source }),
    create: async (directory, options) => {
      log.created.push(options)
      const at = path.join(directory, ".nurel", "council", options.consultation, options.member)
      return { path: at, gitAdmin: path.join(directory, ".git", "worktrees", options.member), temporary: `${at}.tmp`, ready: true }
    },
    wrapAvailable: async () => true,
    settle: async (sandbox) => {
      log.settled.push(path.basename(sandbox.path))
      const left = survivors[path.basename(sandbox.path)]
      return left ? { settled: false, survivors: left } : { settled: true, survivors: [] }
    },
    remove: async (directory, sandbox) => { log.removed.push(path.basename(sandbox.path)) },
  }
}

function engineFor(store, client, options = {}) {
  const events = []
  const engine = createCouncilEngine({ store, workspace: store.workspace, client, readRegistry: async () => options.registry ?? registry(),
    notify: async (consultation, event) => { events.push(event) }, turnMs: 10000, waitMs: 60000, idleMs: 300, pollMs: 5, ...options,
    // "real" leaves the engine its default adapters over council-sandbox.js.
    sandboxes: options.sandboxes === "real" ? undefined : options.sandboxes ?? fakeSandboxes() })
  return { ...engine, events }
}

async function consult(engine, team, input = {}) {
  const opened = await engine.open({ owner: "ses_main", question: QUESTION, ...input })
  await engine.drive(opened.id)
  return readConsultation(team, opened.id)
}

// The store as one process sees it: after kill() every call fails, as if the process died there.
function killable(team) {
  const state = { dead: false }
  const live = (method) => (...args) => state.dead ? Promise.reject(new Error("the process died")) : method(...args)
  return { ...team, withStoreLock: live(team.withStoreLock), registerCouncil: live(team.registerCouncil), isCouncil: live(team.isCouncil), tasks: live(team.tasks),
    records: (folder) => {
      const records = team.records(folder)
      return { read: live(records.read), list: live(records.list), publish: live(records.publish), write: live(records.write) }
    },
    kill: () => { state.dead = true } }
}

// The store with one write that never happens: the process died just before it.
function crashing(team, crash) {
  const state = { fired: false }
  return { ...team, withStoreLock: (action) => team.withStoreLock((transaction) => action({ ...transaction, writeRecord: async (relative, value, options) => {
    if (!state.fired && crash(relative, value)) {
      state.fired = true
      throw new Error("the process died")
    }
    return transaction.writeRecord(relative, value, options)
  } })) }
}

async function exitedPid() {
  const child = spawn("true", { stdio: "ignore" })
  await once(child, "exit")
  return child.pid
}

// A restart: the old driver's process is gone.
async function restart(team, id) {
  const pid = await exitedPid()
  await updateConsultation(team, id, (record) => ({ ...record, driver: { ...record.driver, pid } }))
}

// Generous: a passing check returns at once; only a real failure waits this long, and a loaded
// machine (a full suite beside other work) can take several seconds per step.
async function until(check, ms = 30000) {
  const deadline = Date.now() + ms
  while (!await check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting")
    await setTimeout(5)
  }
}

// Each prompt as member:kind, in the order the runtime received them.
async function prompted(team, client, id) {
  const turns = await listTurns(team, id)
  return client.calls.prompt.flatMap((call) => turns.filter((turn) => turn.messageID === call.messageID).map((turn) => `${turn.member}:${turn.kind}`))
}

const onlyDiscussion = (list) => list.filter((item) => item.endsWith(":discussion"))

test("council members run no checkout setup unless the user turns sandboxSetup on, and then this project's setup, not the registry's", async (t) => {
  const team = await workspace(t)
  const client = runtime(team, { skeptic: standard, glimmer: standard })
  // Another project's setup, accepted into the registry for every project.
  const withSetup = (settings) => ({ ...registry({ settings }), team: { ...registry().team, worktreeSetup: "npm --prefix web ci" } })
  const plain = fakeSandboxes()
  assert.equal((await consult(engineFor(team, client, { sandboxes: plain, registry: withSetup({}) }), team)).phase, "reported")
  assert.deepEqual(plain.log.created.map((options) => options.setup), [null, null])
  await mkdir(path.join(team.workspace, ".nurel"), { recursive: true })
  // A testing.json NurelCode did not write runs no setup until the user has seen it (testingTrust).
  await writeFile(path.join(team.workspace, ".nurel", "testing.json"), JSON.stringify({ setup: "npm ci" }))
  const unseen = fakeSandboxes()
  assert.equal((await consult(engineFor(team, client, { sandboxes: unseen, registry: withSetup({ sandboxSetup: true }) }), team)).phase, "reported")
  assert.deepEqual(unseen.log.created.map((options) => options.setup), [null, null])
  await setTestingKey(team.workspace, "setup", "npm ci")
  // Rewriting an untrusted file does not approve its commands.
  const trust = await testingTrust(team.workspace)
  assert.equal(trust.trusted, false)
  await trustTesting(team.workspace, trust.hash)
  const opted = fakeSandboxes()
  assert.equal((await consult(engineFor(team, client, { sandboxes: opted, registry: withSetup({ sandboxSetup: true }) }), team)).phase, "reported")
  assert.deepEqual(opted.log.created.map((options) => options.setup), ["npm ci", "npm ci"])
})

test("a full consultation: a forked and a cold member open, discuss over two cycles and report with an objection", async (t) => {
  const team = await workspace(t)
  await setUserGoal(team.workspace, "Ship a playable snake game")
  await setPlan(team, { by: { sessionID: "ses_main", agent: "nurel" }, ledger: await loadGoal(team.workspace), milestones: [{ title: "Core loop" }] })
  await fileObjection(team, { consultation: "council-0a1b2c3d", member: "glimmer", text: "Scores reset on reload", severity: "low" })
  const spoken = { skeptic: 0, glimmer: 0 }
  const client = runtime(team, {
    skeptic: async (ctx) => {
      if (ctx.turn.kind === "opening") await ctx.post({ text: "Walls may not stop the snake", verdict: "concerns" })
      if (ctx.turn.kind === "discussion") await ctx.post(spoken.skeptic++ === 0 ? { text: "B, does the snake stop at walls?", askLetter: "B" } : { pass: true })
      if (ctx.turn.kind === "closing") await ctx.report({ text: "The snake passes through walls", verdict: "object", objections: [{ text: "Snake passes through walls", severity: "high", evidence: ["test/collide.test.js: 1 failing"] }] })
      return { text: "done" }
    },
    glimmer: async (ctx) => {
      if (ctx.turn.kind === "opening") await ctx.post({ text: "The game plays", verdict: "support" })
      if (ctx.turn.kind === "discussion") await ctx.post(spoken.glimmer++ === 0 ? { text: "It wraps around by design" } : { pass: true })
      if (ctx.turn.kind === "closing") await ctx.report({ text: "Plays well", verdict: "support" })
      return { text: "done" }
    },
  })
  const sandboxes = fakeSandboxes()
  const engine = engineFor(team, client, { sandboxes })
  const done = await consult(engine, team)
  assert.equal(done.phase, "reported")
  assert.deepEqual(client.calls.fork, [{ id: "ses_main", before: "msg_live" }], "the fork stops before main's in-progress turn")
  assert.deepEqual(client.calls.create.map((call) => call.permission), [COLD_PERMISSION])
  const [forked, cold] = done.members
  assert.deepEqual([forked.letter, forked.start, forked.agent, forked.status, cold.letter, cold.start, cold.agent, cold.status], ["A", "fork", "nurel", "ready", "B", "cold", "council", "ready"])
  const actor = await team.actor({ sessionID: cold.sessionID, directory: team.workspace })
  assert.deepEqual([actor.snapshot.owner, actor.snapshot.consultation, actor.snapshot.start, actor.snapshot.agent], ["ses_main", done.id, "cold", "council"])
  const calls = (member) => client.calls.prompt.filter((call) => call.id === member.sessionID)
  assert.deepEqual(calls(forked)[0].model, { providerID: "lan", modelID: "glm" })
  assert.equal(calls(forked)[0].agent, "nurel")
  assert.match(calls(forked)[0].text, /^\[Council turn · you are member A\]\n\nYour persona, as the user wrote it:\nSkeptical verifier/)
  assert.doesNotMatch(calls(forked)[0].text, /Goal G1/, "a fork already holds main's context")
  assert.match(calls(cold)[0].text, /Goal G1: Ship a playable snake game/)
  assert.match(calls(cold)[0].text, /Plan v1 \(draft\): M1 planned "Core loop"/)
  assert.match(calls(cold)[0].text, /Open objections: obj-[a-f0-9]{8} low: Scores reset on reload/)
  assert.deepEqual(onlyDiscussion(await prompted(team, client, done.id)), ["skeptic:discussion", "glimmer:discussion", "glimmer:discussion", "glimmer:discussion", "skeptic:discussion"])
  assert.match(calls(cold)[1].text, /A \(concerns\): Walls may not stop the snake/, "the board shows the opening posts by letter")
  assert.deepEqual(done.result.agreement, { object: 1, support: 1 })
  assert.deepEqual(done.result.members.map((member) => [member.name, member.verdict, member.reported]), [["skeptic", "object", true], ["glimmer", "support", true]])
  const filed = (await listObjections(team)).filter((item) => item.consultation === done.id)
  const closing = (await listPosts(team, done.id)).find((item) => item.member === "skeptic" && item.kind === "closing")
  assert.deepEqual(filed.map((item) => [item.id, item.member, item.severity, item.text]), [[reportObjectionID(done.id, closing.seq, 0), "skeptic", "high", "Snake passes through walls"]])
  assert.deepEqual(done.result.objections, [filed[0].id])
  assert.deepEqual(done.result.source, done.source)
  assert.deepEqual(engine.events, [{ kind: "reported" }])
  assert.deepEqual([sandboxes.log.settled.toSorted(), sandboxes.log.removed.toSorted()], [["glimmer", "skeptic"], ["glimmer", "skeptic"]])
  assert.ok((await readConsultation(team, done.id)).finishedAt)
})

test("a board turn carries only posts the member has not read: never its own, nothing twice after a turn without a post, and a note posted during its turn reaches it next", async (t) => {
  const team = await workspace(t)
  const turns = { skeptic: 0, glimmer: 0 }
  const client = runtime(team, {
    skeptic: async (ctx) => {
      if (ctx.turn.kind === "opening") await ctx.post({ text: "skeptic-opening", verdict: "concerns" })
      if (ctx.turn.kind === "discussion") await ctx.post(++turns.skeptic < 3 ? { text: `skeptic-discussion-${turns.skeptic}` } : { pass: true })
      if (ctx.turn.kind === "closing") await ctx.report({ text: "skeptic reports", verdict: "concerns" })
      return { text: "done" }
    },
    glimmer: async (ctx) => {
      if (ctx.turn.kind === "opening") await ctx.post({ text: "glimmer-opening", verdict: "support" })
      if (ctx.turn.kind === "discussion" && ++turns.glimmer === 1) {
        // Main's note lands while glimmer's turn runs, after its text was frozen.
        await publishPost(ctx.team, ctx.id, { member: null, kind: "investigation", content: { text: "main-note-during-glimmer" } })
        await ctx.post({ text: "glimmer-discussion-1" })
      }
      // Its second turn ends without a post (a pass); the third must not repeat what the second showed.
      if (ctx.turn.kind === "discussion" && turns.glimmer === 3) await ctx.post({ text: "glimmer-discussion-3" })
      if (ctx.turn.kind === "closing") await ctx.report({ text: "glimmer reports", verdict: "support" })
      return { text: "done" }
    },
  })
  const done = await consult(engineFor(team, client), team)
  assert.equal(done.phase, "reported")
  const turnsOf = async (name) => {
    const member = done.members.find((item) => item.name === name)
    const discussion = (await listTurns(team, done.id)).filter((turn) => turn.member === name && turn.kind === "discussion").map((turn) => turn.messageID)
    return client.calls.prompt.filter((call) => call.id === member.sessionID && discussion.includes(call.messageID)).map((call) => call.text)
  }
  const posts = await listPosts(team, done.id)
  for (const name of ["skeptic", "glimmer"]) {
    const texts = await turnsOf(name)
    assert.ok(texts.length >= 3, `${name} took ${texts.length} discussion turns`)
    for (const post of posts.filter((item) => item.text && item.kind !== "closing")) {
      const shown = texts.filter((text) => text.includes(post.text)).length
      if (post.member === name) assert.equal(shown, 0, `${name} is never sent its own post ${post.text}`)
      else if (post.seq < Math.max(...(await listTurns(team, done.id)).filter((turn) => turn.member === name && turn.kind === "discussion").map((turn) => turn.shown)))
        assert.equal(shown, 1, `${name} reads ${post.text} exactly once`)
    }
  }
  const glimmer = await turnsOf("glimmer")
  assert.match(glimmer[0], /^\[Council board · you are member B[^\n]*\]\n\nThe board so far \(your own posts are already above\):\n\nA \(concerns\): skeptic-opening\n\nA: skeptic-discussion-1\n\nYour turn:/)
  // The second cycle starts with glimmer (the order rotates), so only main's note is new to it.
  assert.match(glimmer[1], /\n\nNew on the board since your previous turn:\n\nInvestigation: main-note-during-glimmer\n\nYour turn:/,
    "the note posted during its first turn, after that turn's text was frozen, comes with the next")
  assert.match(glimmer[2], /\n\nNew on the board since your previous turn:\n\nA: skeptic-discussion-2\n\nA passes\.\n\nYour turn:/, "its second turn had no post and still counts as read")
})

test("a realistic three-member consultation sends member B each post once and never its own: board characters measured", async (t) => {
  const team = await workspace(t)
  const filler = (label, size) => `${label}: ${"The smoke test ran: npm run build passed in 41 s; three.js loads hangar.glb at 2.1 MB; 42 fps at 1080p. ".repeat(Math.ceil(size / 100))}`.slice(0, size)
  const content = (label, size) => ({ text: filler(label, size - 3000), points: [filler(`${label} point`, 1500), filler(`${label} point 2`, 1500)] })
  const sizes = { skeptic: [16981, 15851, 14829, 11422], glimmer: [16834, 17010, 13878, 12839], third: [14226, 13182, 13158, 5737] }
  const answers = [4946, 3980, 3148]
  const third = { enabled: true, description: "The pragmatist. Find the simplest path that ships and holds up", model: "extra/third" }
  const extra = { extra: { kind: "openai-compatible", baseURL: "http://127.0.0.1:9103/v1", models: { third: { id: "third", tools: true, context: 262144 } } } }
  const act = (name) => async (ctx) => {
    const own = (await listPosts(ctx.team, ctx.id)).filter((post) => post.member === name).length
    if (ctx.turn.kind === "opening") await ctx.post({ ...content(`${name}-opening`, sizes[name][0]), verdict: "concerns" })
    if (ctx.turn.kind === "discussion") {
      if (name === "third" && answers.length) await publishPost(ctx.team, ctx.id, { member: null, kind: "investigation", content: { text: filler("Answer", answers.shift()) } })
      await ctx.post(sizes[name][own] ? content(`${name}-post-${own}`, sizes[name][own]) : { pass: true })
    }
    if (ctx.turn.kind === "closing") await ctx.report({ text: filler(`${name}-report`, 4000), verdict: "concerns" })
    return { text: "done" }
  }
  const client = runtime(team, { skeptic: act("skeptic"), glimmer: act("glimmer"), third: act("third") })
  const done = await consult(engineFor(team, client, { registry: registry({ members: { skeptic, glimmer, third }, providers: extra, settings: { postsPerMember: 4 } }) }), team)
  assert.equal(done.phase, "reported")
  const glimmerSession = done.members.find((member) => member.name === "glimmer").sessionID
  const discussion = (await listTurns(team, done.id)).filter((turn) => turn.member === "glimmer" && turn.kind === "discussion")
  const texts = client.calls.prompt.filter((call) => call.id === glimmerSession && discussion.some((turn) => turn.messageID === call.messageID)).map((call) => call.text)
  const read = (await listPosts(team, done.id)).filter((post) => post.member !== "glimmer" && post.seq <= Math.max(...discussion.map((turn) => turn.shown)))
  const board = texts.reduce((sum, text) => sum + text.length, 0)
  const posts = read.reduce((sum, post) => sum + post.text.length + (post.points ?? []).reduce((total, point) => total + point.length, 0), 0)
  t.diagnostic(`member B: ${texts.length} board turns, ${board} characters; the ${read.length} posts by others it read hold ${posts}`)
  // Each post once, plus each turn's header and instructions; its own four posts (59k) never.
  assert.ok(board <= posts + texts.length * 700, `B's board turns hold ${board} characters for ${posts} characters of posts it had not read`)
})

test("after a compaction in its session a member's next board turn carries the whole board again, its own posts marked", async (t) => {
  const team = await workspace(t)
  const turns = { skeptic: 0 }
  const client = runtime(team, {
    skeptic: async (ctx) => {
      if (ctx.turn.kind === "opening") await ctx.post({ text: "skeptic-opening", verdict: "concerns" })
      if (ctx.turn.kind === "discussion") {
        await ctx.post(++turns.skeptic === 1 ? { text: "skeptic-discussion-1" } : { pass: true })
        // The runtime summarized the session during its first discussion turn.
        if (turns.skeptic === 1) ctx.session.messages.push({ info: { id: "msg_summary", role: "assistant", agent: transcript.summaryAgent, mode: transcript.summaryAgent, summary: true,
          finish: "stop", time: { created: Date.now() + 1, completed: Date.now() + 2 } }, parts: [{ type: "text", text: "summary" }] })
      }
      if (ctx.turn.kind === "closing") await ctx.report({ text: "skeptic reports", verdict: "concerns" })
      return { text: "done" }
    },
    glimmer: async (ctx) => {
      if (ctx.turn.kind === "opening") await ctx.post({ text: "glimmer-opening", verdict: "support" })
      if (ctx.turn.kind === "discussion") await ctx.post({ text: `glimmer-discussion-${ctx.turn.n}` })
      if (ctx.turn.kind === "closing") await ctx.report({ text: "glimmer reports", verdict: "support" })
      return { text: "done" }
    },
  })
  const done = await consult(engineFor(team, client, { registry: registry({ settings: { postsPerMember: 2 } }) }), team)
  const skeptic = done.members.find((item) => item.name === "skeptic")
  const discussion = (await listTurns(team, done.id)).filter((turn) => turn.member === "skeptic" && turn.kind === "discussion").map((turn) => turn.messageID)
  const texts = client.calls.prompt.filter((call) => call.id === skeptic.sessionID && discussion.includes(call.messageID)).map((call) => call.text)
  assert.match(texts[0], /The board so far \(your own posts are already above\):\n\nB \(support\): glimmer-opening\n\nYour turn:/)
  // The openings run at once, so either may come first on the board.
  assert.match(texts[1], /\n\nThe whole board again, since your earlier turns were summarized:\n\n(?:A \(you\) \(concerns\): skeptic-opening|B \(support\): glimmer-opening)\n\n(?:A \(you\) \(concerns\): skeptic-opening|B \(support\): glimmer-opening)\n\nA \(you\): skeptic-discussion-1\n\n(?:B: glimmer-discussion-\d+\n\n)+Your turn:/)
  assert.ok(texts[1].includes("A (you) (concerns): skeptic-opening") && texts[1].includes("B (support): glimmer-opening"))
})

test("a fork falls back cold when the fork is refused, main is on another model, or main's context is nearly full", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  const engine = engineFor(team, client)
  client.onFork = () => ({ refused: "400 Bad Request: no such message" })
  const refused = (await consult(engine, team, { members: ["skeptic"] })).members[0]
  assert.deepEqual([refused.start, refused.agent, refused.status, refused.note], ["cold", "council", "ready", "cold start: fork refused (400 Bad Request: no such message)"])
  assert.equal(client.calls.create.length, 1)
  delete client.onFork
  client.main = { reference: "local/second", used: 100, inProgress: null }
  assert.equal((await consult(engine, team, { members: ["skeptic"] })).members[0].note, "cold start: main's session is on another model")
  client.main = { reference: "lan/glm", used: 0.8 * 32768, inProgress: "msg_live" }
  const full = (await consult(engine, team, { members: ["skeptic"] })).members[0]
  assert.deepEqual([full.start, full.note], ["cold", "cold start: main's context is nearly full"])
  assert.equal(client.calls.fork.length, 1, "only the first consultation tried to fork")
})

test("a member that ends its opening without posting gets one reminder, then leaves the board while the rest continue", async (t) => {
  const team = await workspace(t)
  const client = runtime(team, { glimmer: async () => ({ text: "Looks fine to me" }) })
  const engine = engineFor(team, client)
  const done = await consult(engine, team)
  const glimmerCalls = client.calls.prompt.filter((call) => call.id === done.members[1].sessionID)
  assert.equal(glimmerCalls.length, 2)
  assert.equal(glimmerCalls[1].text, turnText({ kind: "reminder", letter: "B", tool: "workflow_council_post" }))
  assert.deepEqual((await listTurns(team, done.id)).filter((turn) => turn.member === "glimmer").map((turn) => [turn.kind, turn.reminder, turn.status]), [["opening", false, "no-post"], ["opening", true, "no-post"]])
  assert.deepEqual(done.board.order, ["skeptic"])
  assert.equal(done.phase, "reported")
  assert.deepEqual(done.result.members.map((member) => [member.name, member.reported]), [["skeptic", true], ["glimmer", false]])
  assert.match((await listTurns(team, done.id)).find((turn) => turn.member === "glimmer" && !turn.reminder).reason, /one reminder follows/)
  assert.match(done.members.find((member) => member.name === "glimmer").reason, /reminder already sent/)
})

for (const posted of [false, true]) test(`an aborted active discussion ${posted ? "keeps its post" : "counts as a pass"} and the member still reports`, async (t) => {
  const team = await workspace(t)
  const client = runtime(team, { glimmer: async (ctx) => {
    if (ctx.turn.kind !== "discussion") return standard(ctx)
    if (posted) await ctx.post({ pass: true })
    return { error: "Aborted", interrupted: true }
  } })
  const done = await consult(engineFor(team, client), team)
  const turns = (await listTurns(team, done.id)).filter((turn) => turn.member === "glimmer")
  assert.equal(turns.find((turn) => turn.kind === "discussion").status, posted ? "posted" : "interrupted")
  assert.equal(turns.find((turn) => turn.kind === "closing").status, "posted")
  assert.equal(client.calls.prompt.filter((call) => call.id === done.members[1].sessionID && call.messageID === turns.find((turn) => turn.kind === "discussion").messageID).length, 1)
  assert.ok(done.result.members.every((member) => member.reported))
})

test("a retrying member is stopped after the initial request and two retries while the rest report", async (t) => {
  const team = await workspace(t)
  const retrying = { sessionID: null }
  const client = runtime(team, { glimmer: async (ctx) => {
    retrying.sessionID = ctx.session.id
    await ctx.aborted
    return { error: "Aborted" }
  } })
  const status = client.status
  client.status = async () => ({ ...await status(), ...client.sessions.get(retrying.sessionID)?.busy
    ? { [retrying.sessionID]: { type: "retry", attempt: 3, message: "Private server unreachable", next: Date.now() + 60000 } } : {} })
  const done = await consult(engineFor(team, client), team)
  const failed = (await listTurns(team, done.id)).find((turn) => turn.member === "glimmer")
  assert.equal(failed.status, "failed")
  assert.match(failed.error, /failed after 3 attempts.*Private server unreachable/)
  assert.match(failed.reason, /failed after 3 attempts/)
  assert.deepEqual(client.calls.abort, [retrying.sessionID])
  assert.equal(client.calls.prompt.filter((call) => call.id === retrying.sessionID).length, 1, "the engine never resends the same logical turn")
  assert.deepEqual(done.board.order, ["skeptic"])
  assert.equal(done.phase, "reported")
})

test("a lost prompt connection still observes and bounds the runtime's provider retries", async (t) => {
  const team = await workspace(t)
  const retrying = { sessionID: null }
  const client = runtime(team, { glimmer: async (ctx) => {
    retrying.sessionID = ctx.session.id
    void ctx.aborted.then(() => { ctx.session.busy = false; answer(ctx.session, ctx.input.messageID, { error: { name: "MessageAbortedError" } }) })
    throw new Error("Private prompt connection lost")
  } })
  const status = client.status
  client.status = async () => ({ ...await status(), ...client.sessions.get(retrying.sessionID)?.busy
    ? { [retrying.sessionID]: { type: "retry", attempt: 4, message: "Private server unavailable", next: Date.now() + 60000 } } : {} })
  const done = await consult(engineFor(team, client), team)
  const failed = (await listTurns(team, done.id)).find((turn) => turn.member === "glimmer")
  assert.equal(failed.status, "failed")
  assert.match(failed.reason, /failed after 4 attempts.*Private server unavailable/)
  assert.deepEqual(client.calls.abort, [retrying.sessionID])
  assert.equal(client.calls.prompt.filter((call) => call.id === retrying.sessionID).length, 1)
  assert.equal(done.phase, "reported")
})

test("an active slow member has a durable reason without rewriting it every poll", async (t) => {
  const team = await workspace(t)
  const gate = { release: null }
  const waiting = new Promise((resolve) => { gate.release = resolve })
  const client = runtime(team, { glimmer: async (ctx) => {
    if (ctx.turn.kind === "opening") await waiting
    return standard(ctx)
  } })
  const engine = engineFor(team, client)
  const opened = await engine.open({ owner: "ses_main", question: QUESTION })
  await until(async () => {
    const turns = await listTurns(team, opened.id)
    return turns.some((turn) => turn.member === "skeptic" && turn.status === "posted")
      && turns.some((turn) => turn.member === "glimmer" && /request is running/.test(turn.reason ?? ""))
  })
  // The write that records glimmer's running request can land just after the turn shows it:
  // compare only once the record has settled, then over several of the driver's polls.
  const state = { before: undefined }
  await until(async () => {
    const first = await readConsultation(team, opened.id)
    await setTimeout(30)
    state.before = isDeepStrictEqual(first, await readConsultation(team, opened.id)) ? first : undefined
    return state.before
  })
  await setTimeout(100)
  assert.deepEqual(await readConsultation(team, opened.id), state.before, "elapsed time is displayed from turn timestamps, with no per-poll writes")
  assert.match(state.before.members.find((member) => member.name === "glimmer").reason, /Waiting for B's opening post/)
  gate.release()
  await engine.drive(opened.id)
  assert.equal((await readConsultation(team, opened.id)).phase, "reported")
})

test("recovery preserves a finished native failure instead of counting it as a no-post pass", async (t) => {
  const team = await workspace(t)
  const first = killable(team)
  const client = runtime(team, { glimmer: async (ctx) => {
    if (ctx.turn.kind !== "discussion") return standard(ctx)
    answer(ctx.session, ctx.input.messageID, { error: { name: "APIError", data: { message: "Private server failed" } } })
    ctx.session.busy = false
    first.kill()
    throw new Error("socket hang up")
  } })
  const engine = engineFor(first, client)
  const opened = await engine.open({ owner: "ses_main", question: QUESTION })
  await engine.drive(opened.id)
  await restart(team, opened.id)
  await engineFor(team, client).drive(opened.id)
  const turns = await listTurns(team, opened.id)
  const failed = turns.find((turn) => turn.member === "glimmer" && turn.kind === "discussion")
  assert.equal(failed.status, "failed")
  assert.equal(failed.error, "Private server failed")
  assert.match(failed.reason, /Private server failed/)
  assert.equal(turns.some((turn) => turn.member === "glimmer" && turn.kind === "closing"), false)
})

test("a crash after a member's post: the new driver adopts the post and never prompts that turn again", async (t) => {
  const team = await workspace(t)
  const first = killable(team)
  const client = runtime(team)
  client.act.skeptic = async (ctx) => {
    if (ctx.turn.n !== 3) return standard(ctx)
    await ctx.post({ text: "Walls do not stop the snake" })
    first.kill()
    return { text: "done" }
  }
  const engine = engineFor(first, client)
  const opened = await engine.open({ owner: "ses_main", question: QUESTION })
  await engine.drive(opened.id)
  const turn = (await listTurns(team, opened.id)).find((item) => item.kind === "discussion")
  assert.deepEqual([(await readConsultation(team, opened.id)).phase, turn.status, turn.postSeq], ["discussion", "dispatched", 3])
  await restart(team, opened.id)
  await engineFor(team, client).drive(opened.id)
  const done = await readConsultation(team, opened.id)
  assert.equal(done.phase, "reported")
  assert.equal(client.calls.prompt.filter((call) => call.messageID === turn.messageID).length, 1)
  assert.equal((await listTurns(team, opened.id)).find((item) => item.n === turn.n).status, "posted")
  assert.deepEqual(done.board.posts, { skeptic: 2, glimmer: 2 }, "the adopted post was applied once")
})

test("a crash between a post and its turn update: the posts decide, so the new driver adopts it", async (t) => {
  const team = await workspace(t)
  const first = killable(team)
  const client = runtime(team)
  client.act.skeptic = async (ctx) => {
    if (ctx.turn.kind !== "discussion" || ctx.turn.n !== 3) return standard(ctx)
    const store = crashing(team, (relative) => relative.endsWith("/turns/t000003.json"))
    await assert.rejects(publishPost(store, ctx.id, { member: "skeptic", kind: "discussion", turn: 3, content: { text: "Walls do not stop the snake", pass: false } }), /process died/)
    first.kill()
    return { text: "done" }
  }
  const engine = engineFor(first, client)
  const opened = await engine.open({ owner: "ses_main", question: QUESTION })
  await engine.drive(opened.id)
  const turn = (await listTurns(team, opened.id)).find((item) => item.n === 3)
  assert.deepEqual([turn.status, turn.postSeq, (await listPosts(team, opened.id)).at(-1).turn], ["dispatched", null, 3])
  await restart(team, opened.id)
  await engineFor(team, client).drive(opened.id)
  const done = await readConsultation(team, opened.id)
  assert.equal(done.phase, "reported")
  assert.equal(client.calls.prompt.filter((call) => call.messageID === turn.messageID).length, 1)
  const adopted = (await listTurns(team, opened.id)).find((item) => item.n === 3)
  assert.deepEqual([adopted.status, adopted.postSeq], ["posted", 3])
  assert.deepEqual(done.board.posts, { skeptic: 2, glimmer: 2 })
})

test("a crash before dispatch: the new driver sends the claimed turn with its own message id and text, once", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  const crashed = async (afterwards) => {
    const engine = engineFor(crashing(team, (relative, value) => relative.endsWith("/turns/t000003.json") && value.status === "dispatched"), client)
    const opened = await engine.open({ owner: "ses_main", question: QUESTION })
    await engine.drive(opened.id)
    const turn = (await listTurns(team, opened.id)).find((item) => item.n === 3)
    assert.equal(turn.status, "claimed")
    await afterwards(opened, turn)
    await restart(team, opened.id)
    await engineFor(team, client).drive(opened.id)
    const sent = client.calls.prompt.filter((call) => call.messageID === turn.messageID)
    assert.deepEqual(sent.map((call) => call.text), [turn.text])
    assert.equal((await readConsultation(team, opened.id)).phase, "reported")
  }
  await crashed(async () => {})
  // Marked dispatched, but the process died before the runtime had the message.
  await crashed(async (opened, turn) => {
    const record = await readConsultation(team, opened.id)
    await settleTurn(team, opened.id, turn.n, record.driver.token, { status: "dispatched", dispatchedAt: Date.now() })
  })
})

test("a crash mid-turn: the session holds the message but no finished reply, so the turn is interrupted, counts as a pass and is not sent again", async (t) => {
  const team = await workspace(t)
  const first = killable(team)
  const client = runtime(team)
  client.act.skeptic = async (ctx) => {
    if (ctx.turn.kind !== "discussion" || ctx.turn.n !== 3) return standard(ctx)
    answer(ctx.session, ctx.input.messageID, { completed: false })
    ctx.session.busy = false
    first.kill()
    throw new Error("socket hang up")
  }
  const engine = engineFor(first, client)
  const opened = await engine.open({ owner: "ses_main", question: QUESTION })
  await engine.drive(opened.id)
  const turn = (await listTurns(team, opened.id)).find((item) => item.n === 3)
  await restart(team, opened.id)
  await engineFor(team, client).drive(opened.id)
  const done = await readConsultation(team, opened.id)
  assert.equal(client.calls.prompt.filter((call) => call.messageID === turn.messageID).length, 1)
  assert.equal((await listTurns(team, opened.id)).find((item) => item.n === 3).status, "interrupted")
  assert.deepEqual([done.phase, done.board.out, done.board.posts], ["reported", [], { skeptic: 1, glimmer: 1 }])
})

// A turn dispatched 25 minutes ago whose member thought 20 of them in a healthy extend reply before the
// restart: the durable credit its job earned (src/extend-credit.js) is left out of the turn's time, as
// it is of the job's deadline, so the new process does not stop it at once.
test("a turn awaited after a restart leaves out the extend credit its job earned before it", async (t) => {
  const team = await workspace(t)
  const first = killable(team)
  const client = runtime(team)
  client.act.skeptic = async (ctx) => {
    if (ctx.turn.kind !== "discussion" || ctx.turn.n !== 3) return standard(ctx)
    first.kill()
    throw new Error("socket hang up")
  }
  const engine = engineFor(first, client, { turnMs: 20 * 60000 })
  const opened = await engine.open({ owner: "ses_main", question: QUESTION })
  await engine.drive(opened.id)
  const turn = (await listTurns(team, opened.id)).find((item) => item.n === 3)
  const sessionID = client.calls.prompt.find((call) => call.messageID === turn.messageID).id
  const sha = (value) => createHash("sha256").update(value).digest("hex")
  const now = Date.now()
  await settleTurn(team, opened.id, turn.n, (await readConsultation(team, opened.id)).driver.token, { dispatchedAt: now - 25 * 60000 })
  await team.records(`council-credits/${sha(sessionID)}`).write(`${sha(turn.messageID)}.json`, { version: 1, sessionID, messageID: turn.messageID, ms: 20 * 60000, through: now - 60000 })
  await restart(team, opened.id)
  // The member posts while the new driver awaits its turn.
  const status = client.status
  const polls = { count: 0 }
  client.status = async () => {
    polls.count++
    if (polls.count === 3) {
      await post(team, opened.id, "skeptic", { pass: true })
      answer(client.sessions.get(sessionID), turn.messageID)
    }
    if (polls.count === 4) client.sessions.get(sessionID).busy = false
    return status()
  }
  await engineFor(team, client, { turnMs: 20 * 60000 }).drive(opened.id)
  assert.equal((await listTurns(team, opened.id)).find((item) => item.n === 3).status, "posted")
  assert.deepEqual(client.calls.abort, [])
})

test("a crash while a session was being created: the member is unknown and no other session is started for it", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  const engine = engineFor(crashing(team, (relative, value) => relative.endsWith("consultation.json") && value.members?.some((item) => item.name === "glimmer" && item.status === "created")), client)
  const opened = await engine.open({ owner: "ses_main", question: QUESTION })
  await engine.drive(opened.id)
  assert.deepEqual((await readConsultation(team, opened.id)).members.map((item) => [item.name, item.status, item.sessionID === null]), [["skeptic", "ready", false], ["glimmer", "creating", true]])
  await restart(team, opened.id)
  await engineFor(team, client).drive(opened.id)
  const done = await readConsultation(team, opened.id)
  assert.deepEqual([done.members[1].status, done.members[1].note], ["unknown", "start uncertain after a restart; not retried"])
  assert.equal(client.calls.create.length, 1)
  assert.deepEqual([done.phase, done.board.order], ["reported", ["skeptic"]])
})

test("an investigation request waits for main: an answer reopens the board for one more cycle, once", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  client.act.skeptic = async (ctx) => {
    if (ctx.turn.n !== 3) return standard(ctx)
    await ctx.post({ text: "Need the test results", request: { scope: "test/", question: "Do the collision tests pass?" } })
    return { text: "done" }
  }
  const engine = engineFor(team, client)
  const waiting = await consult(engine, team)
  assert.equal(waiting.phase, "waiting")
  assert.deepEqual(waiting.requests.map((item) => [item.id, item.member, item.letter, item.question, item.status, item.announced]), [["req-1", "skeptic", "A", "Do the collision tests pass?", "open", true]])
  assert.deepEqual(engine.events.map((event) => [event.kind, event.request?.id]), [["request", "req-1"]])
  const replied = await engine.reply(waiting.id, { request: "req-1", text: "All 12 collision tests pass" })
  assert.deepEqual([replied.phase, replied.requests[0].status], ["discussion", "answered"])
  await assert.rejects(engine.reply(waiting.id, { request: "req-1", text: "Again" }), /already answered/)
  await engine.drive(waiting.id)
  const done = await readConsultation(team, waiting.id)
  assert.equal(done.phase, "reported")
  const answerPost = (await listPosts(team, done.id)).find((item) => item.kind === "investigation")
  assert.deepEqual([answerPost.member, answerPost.answers, answerPost.text], [null, "req-1", "Answer to req-1: All 12 collision tests pass"])
  const after = client.calls.prompt.find((call) => call.text.includes("Investigation: Answer to req-1"))
  assert.ok(after, "the next turn reads the answer on the board")
  assert.deepEqual(onlyDiscussion(await prompted(team, client, done.id)), ["skeptic:discussion", "glimmer:discussion", "glimmer:discussion", "skeptic:discussion", "glimmer:discussion", "skeptic:discussion"])
  await assert.rejects(engine.reply(done.id, { request: "req-1", text: "late" }), /has ended/)
})

test("concurrent replies give one answer; a decline closes the board; an unanswered wait closes with the request unanswered; a lost request update is repaired from its answer", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  client.act.skeptic = async (ctx) => {
    if (ctx.turn.n !== 3) return standard(ctx)
    await ctx.post({ text: "Need a check", request: { scope: "src/", question: "Does the import resolve?" } })
    return { text: "done" }
  }
  const engine = engineFor(team, client, { waitMs: 20 })
  const raced = await consult(engine, team)
  const results = await Promise.allSettled([engine.reply(raced.id, { request: "req-1", text: "Yes" }), engine.reply(raced.id, { request: "req-1", text: "It does" })])
  assert.deepEqual(results.map((result) => result.status).toSorted(), ["fulfilled", "rejected"])
  await engine.drive(raced.id)
  assert.equal((await listPosts(team, raced.id)).filter((item) => item.kind === "investigation").length, 1)
  const declined = await consult(engine, team)
  assert.equal((await engine.reply(declined.id, { request: "req-1", decline: "Not worth a check now" })).phase, "closing")
  await engine.drive(declined.id)
  const closed = await readConsultation(team, declined.id)
  assert.deepEqual([closed.phase, closed.requests[0].status, (await listPosts(team, declined.id)).find((item) => item.kind === "investigation").text], ["reported", "declined", "Main declined req-1: Not worth a check now"])
  await assert.rejects(engine.reply(declined.id, { request: "req-1" }), /Reply with the findings/)
  const ignored = await consult(engine, team)
  await setTimeout(40)
  await engine.sweep()
  await engine.drive(ignored.id)
  const expired = await readConsultation(team, ignored.id)
  assert.deepEqual([expired.phase, expired.requests[0].status], ["reported", "unanswered"])
  // The answer post was written but a crash lost the request update: the post is applied, even
  // though the wait has also run out.
  const lost = await consult(engine, team)
  const seq = (await listPosts(team, lost.id)).length + 1
  await team.withStoreLock((transaction) => transaction.writeRecord(`council/${lost.id}/posts/p${String(seq).padStart(6, "0")}.json`,
    { version: 1, seq, member: null, kind: "investigation", turn: null, answers: "req-1", text: "Answer to req-1: it resolves", declined: false, at: Date.now() }, { exclusive: true }))
  await setTimeout(40)
  await engine.sweep()
  await engine.drive(lost.id)
  const repaired = await readConsultation(team, lost.id)
  assert.deepEqual([repaired.phase, repaired.requests[0].status, repaired.board.bonus], ["reported", "answered", 1])
})

test("cancel during a long turn aborts the sessions, keeps a sandbox with survivors, and a late result of the old driver changes nothing", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  client.act.glimmer = async (ctx) => {
    await ctx.aborted
    await post(team, ctx.id, "glimmer", { text: "Late opening", verdict: "support" }).catch(() => undefined)
    return { error: "MessageAbortedError" }
  }
  const sandboxes = fakeSandboxes({ survivors: { glimmer: [4242] } })
  const engine = engineFor(team, client, { sandboxes })
  const opened = await engine.open({ owner: "ses_main", question: QUESTION })
  await until(async () => {
    const turns = await listTurns(team, opened.id)
    return turns.some((turn) => turn.member === "glimmer" && turn.status === "dispatched") && turns.some((turn) => turn.member === "skeptic" && turn.status === "posted")
  })
  const running = engine.drive(opened.id)
  const cancelled = await engine.cancel(opened.id, "the user stopped it")
  await running
  assert.deepEqual([cancelled.phase, cancelled.endedReason, cancelled.driver], ["cancelled", "the user stopped it", null])
  assert.deepEqual(client.calls.abort.toSorted(), cancelled.members.map((member) => member.sessionID).toSorted())
  assert.match(cancelled.members[1].note, /sandbox kept: processes 4242 still running/)
  assert.deepEqual(sandboxes.log.removed, ["skeptic"])
  const after = await readConsultation(team, opened.id)
  assert.deepEqual([after.phase, after.revision], ["cancelled", cancelled.revision], "the old driver's late result was refused")
  assert.equal((await listTurns(team, opened.id)).find((turn) => turn.member === "glimmer").status, "dispatched")
  assert.equal((await listPosts(team, opened.id)).filter((item) => item.member === "glimmer").length, 0)
  assert.deepEqual(engine.events, [])
  await engine.drive(opened.id)
  assert.equal((await readConsultation(team, opened.id)).revision, after.revision, "a cancelled consultation is never driven again")
  await assert.rejects(engine.cancel(opened.id, "again"), /has ended/)
})

test("btw: one forked member answers in a single turn without a post, told it is a side fork, with no sandbox and main's request records", async (t) => {
  const team = await workspace(t)
  const client = runtime(team, { btw: async () => ({ text: "The dev server listens on 47213" }) })
  const sandboxes = fakeSandboxes({ source: { dirty: ["game.js"], dirtyCount: 1 } })
  const inherited = []
  const engine = engineFor(team, client, { sandboxes, inherit: async (parentID, childID) => { inherited.push({ parentID, childID, prompted: client.calls.prompt.length }) } })
  const done = await consult(engine, team, { kind: "btw", question: "Which port does the dev server use?" })
  assert.match(done.id, /^btw-/)
  assert.deepEqual([done.phase, done.result.answer, done.members[0].start, done.members[0].letter], ["reported", "The dev server listens on 47213", "fork", "A"])
  // The framing is the turn's own text, after main's copied history, so the prefix stays main's.
  const sent = client.calls.prompt[0]
  assert.equal(sent.text, turnText({ kind: "btw", question: "Which port does the dev server use?" }))
  assert.ok(sent.text.endsWith("Question: Which port does the dev server use?"))
  assert.deepEqual([sent.agent, sent.side, sent.system], ["nurel", true, undefined], "main's agent, marked as a side question, no system prompt of its own")
  assert.deepEqual(await listPosts(team, done.id), [])
  assert.equal(done.result.unverified, true, "main's checkout had uncommitted changes")
  assert.deepEqual(client.calls.fork, [{ id: "ses_main", before: "msg_live" }])
  assert.deepEqual(inherited, [{ parentID: "ses_main", childID: done.members[0].sessionID, prompted: 0 }], "the fork takes main's request records before its first prompt")
  assert.deepEqual(sandboxes.log.created, [], "a side question only reads, so no worktree is checked out for it")
})

test("btw: spoken follow-ups read only completed answers from the same owner on a separate Main fork", async t => {
  const team = await workspace(t)
  const client = runtime(team, { btw: async () => ({ text: "Try the red variant." }) })
  const engine = engineFor(team, client, { sandboxes: fakeSandboxes() })
  const first = await consult(engine, team, { kind: "btw", question: "Which style?" })
  const other = await consult(engine, team, { kind: "btw", owner: "ses_elsewhere", question: "Other project?" })
  const next = await consult(engine, team, { kind: "btw", spoken: true, question: "Why?", previous: [other.id, "../other", first.id] })
  const sent = client.calls.prompt.at(-1)
  assert.equal(next.phase, "reported")
  assert.equal(next.question, "Why?")
  assert.notEqual(next.members[0].sessionID, "ses_main")
  assert.equal(sent.agent, "nurel")
  assert.equal(sent.side, true)
  assert.match(sent.text, /Which style.*Try the red variant/)
  assert.doesNotMatch(sent.text, /Other project/)
  assert.match(sent.text, /Voice mode for this turn only/)
  assert.ok(sent.text.endsWith("Question: Why?"))
})

test("btw: a side question whose turn fails ends failed with the turn's reason, never answered with nothing", async (t) => {
  const team = await workspace(t)
  const client = runtime(team, { btw: async () => ({ text: "", error: "the model is overloaded" }) })
  const engine = engineFor(team, client)
  const done = await consult(engine, team, { kind: "btw", question: "Which port does the dev server use?" })
  assert.equal(done.phase, "failed")
  assert.match(done.endedReason, /A's opening turn failed: the model is overloaded/)
  assert.deepEqual(engine.events, [{ kind: "failed" }])
  const view = btwView({ request: { status: "opened" }, consultation: done })
  assert.deepEqual([view.status, view.label], ["refused", `refused: ${done.endedReason}`], "the panel says why")
})

test("a fork runs as main's agent with main's variant when main runs as a lead agent, else as nurel; a cold member runs as council", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  const engine = engineFor(team, client, { leads: ["nurel", "thinker"] })
  const prompted = (done, name) => client.calls.prompt.find((call) => call.id === done.members.find((member) => member.name === name).sessionID)
  client.main = { ...client.main, agent: "thinker", variant: "max" }
  const chat = await consult(engine, team)
  assert.deepEqual([prompted(chat, "skeptic").agent, prompted(chat, "skeptic").variant, prompted(chat, "skeptic").side], ["thinker", "max", false])
  assert.deepEqual([prompted(chat, "glimmer").agent, prompted(chat, "glimmer").variant], ["council", undefined])
  assert.equal((await team.actor({ sessionID: prompted(chat, "skeptic").id, directory: team.workspace })).agent, "thinker", "the store accepts a fork registered as a chat agent")
  client.main = { ...client.main, agent: "intruder", variant: null }
  const other = await consult(engine, team)
  assert.deepEqual([prompted(other, "skeptic").agent, prompted(other, "skeptic").variant], ["nurel", undefined])
})

// Opens a consultation with these members; skipped ones never get a session.
async function placed(team, client, options, members) {
  const engine = engineFor(team, client, { registry: registry({ ...options, members }) })
  const opened = await engine.open({ owner: "ses_main", question: QUESTION }).catch((error) => error)
  if (opened instanceof Error) return { error: opened.message }
  await engine.drive(opened.id)
  return { members: opened.members.map((member) => member.name), skipped: Object.fromEntries(opened.skipped.map((item) => [item.name, item.reason])) }
}

test("placement refuses, before any session exists, a member on main's slot, on a coordinator lane or taking main's only opening", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  const pinned = await placed(team, client, { main: "lan/glm-s0" }, { slotless: { ...glimmer, model: "lan/glm" }, same: { ...glimmer, model: "lan/glm-s0" }, free: { ...glimmer, model: "lan/glm-s1" } })
  assert.deepEqual(pinned.members, ["free"], "a member on a free slot of main's server runs")
  assert.match(pinned.skipped.slotless, /would run on main's slot 192\.168\.231\.21:8080#0/)
  assert.match(pinned.skipped.same, /would run on main's slot/)
  const side = { kind: "openai-compatible", baseURL: "http://127.0.0.1:9103/v1", models: { offered: { id: "offered", tools: true, context: 32768, offered: true }, beside: { id: "beside", tools: true, context: 32768 } } }
  const chat = { kind: "openai-compatible", baseURL: "http://127.0.0.1:9104/v1", models: { chat: { id: "chat", tools: true, context: 32768 } } }
  const lanes = await placed(team, client, { providers: { side, chat }, specialists: { chatty: { kind: "agent", role: "primary", enabled: true, model: "chat/chat", description: "Chat" } } },
    { picked: { ...glimmer, model: "side/offered" }, near: { ...glimmer, model: "side/beside" }, talker: { ...glimmer, model: "chat/chat" }, free: glimmer })
  assert.deepEqual(lanes.members, ["free"])
  assert.match(lanes.skipped.picked, /coordinator model lane side\/offered/)
  assert.match(lanes.skipped.near, /coordinator model lane side\/offered/, "the same server and slot as a coordinator lane is that lane")
  assert.match(lanes.skipped.talker, /coordinator model lane chat\/chat/)
  const single = await placed(team, client, { concurrency: 1 }, { crowd: { ...glimmer, model: "lan/glm" }, pinned: { ...glimmer, model: "lan/glm-s1" }, free: glimmer })
  assert.deepEqual(single.members, ["free"])
  assert.match(single.skipped.crowd, /192\.168\.231\.21:8080 runs one request at a time and that opening stays main's/)
  assert.match(single.skipped.pinned, /main's model on 192\.168\.231\.21:8080 has no slot.*pin main's slot first/)
  const refused = await placed(team, client, { concurrency: 1 }, { crowd: { ...glimmer, model: "lan/glm" } })
  assert.match(refused.error, /No council member can take part: crowd: 192\.168\.231\.21:8080 runs one request at a time/)
  assert.equal(client.calls.create.length + client.calls.fork.length, 3, "only the three free members got sessions")
})

test("without a coding team nothing schedules main's server: a cold member there is refused, one on another server runs, and a fork of main runs", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  const result = await placed(team, client, { team: false }, { skeptic, near: { ...glimmer, model: "lan/glm-s1" }, far: glimmer })
  assert.deepEqual(result.members, ["skeptic", "far"], "a fork is main's own context on main's own model, as main's next request would be")
  assert.equal(result.skipped.near, "without a coding team nothing schedules main's server, so a member there could take main's opening; put this member on another server or enable a coder")
  // A fork that falls back cold runs as a member of its own on main's server, so the rule holds for it.
  client.main = { ...client.main, reference: "local/second" }
  const cold = await placed(team, client, { team: false }, { skeptic, far: glimmer })
  assert.deepEqual(cold.members, ["far"])
  assert.match(cold.skipped.skeptic, /without a coding team nothing schedules main's server/)
  client.main = { ...client.main, reference: "lan/glm" }
  client.act.btw = async () => ({ text: "Port 47213" })
  const btw = await consult(engineFor(team, client, { registry: registry({ team: false }) }), team, { kind: "btw", question: "Which port?" })
  assert.deepEqual([btw.phase, btw.skipped, btw.result.answer], ["reported", [], "Port 47213"], "/btw is answered without a coding team")
})

test("a fork of main shares main's pinned slot, as main's own requests do; a cold member there is refused", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  client.main = { ...client.main, reference: "lan/glm-s0" }
  const pinned = await placed(team, client, { main: "lan/glm-s0" }, { forked: { ...skeptic, model: "lan/glm-s0" }, same: { ...glimmer, model: "lan/glm-s0" } })
  assert.deepEqual(pinned.members, ["forked"])
  assert.match(pinned.skipped.same, /would run on main's slot 192\.168\.231\.21:8080#0/)
  client.act.btw = async () => ({ text: "Port 47213" })
  const btw = await consult(engineFor(team, client, { registry: registry({ main: "lan/glm-s0" }) }), team, { kind: "btw", question: "Which port?" })
  assert.deepEqual([btw.phase, btw.skipped], ["reported", []], "/btw is answered while main's model is pinned to a slot")
})

test("a member with a spend cap is refused until the spend ledger exists, unless its provider is unmetered; members without caps run anywhere", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  const pricing = { prompt: "0.000001", completion: "0.000002" }
  const providers = {
    openrouter: { kind: "openrouter", baseURL: "https://openrouter.ai/api/v1", models: { sage: { id: "vendor/sage", tools: true, context: 65536 } } },
    priced: { kind: "openai-compatible", baseURL: "http://127.0.0.1:9106/v1", models: { small: { id: "small", tools: true, context: 32768, catalog: { pricing } } } },
    own: { kind: "openai-compatible", baseURL: "http://127.0.0.1:9107/v1", unmetered: true, models: { small: { id: "small", tools: true, context: 32768, catalog: { pricing } } } },
  }
  const member = (model, extra = {}) => ({ enabled: true, description: "Second opinion", model, ...extra })
  const capped = await placed(team, client, { team: false, providers },
    { cloudcap: member("openrouter/sage", { spendCap: 0.5 }), localcap: member("priced/small", { spendCap: 0.5 }), owncap: member("own/small", { spendCap: 0.5 }), cloud: member("openrouter/sage") })
  assert.deepEqual(capped.members, ["owncap", "cloud"])
  for (const name of ["cloudcap", "localcap"])
    assert.equal(capped.skipped[name], "spend caps need the spend ledger, which is not available yet: remove the cap, or mark the provider unmetered if it is self-hosted")
  const daily = await placed(team, client, { team: false, providers, settings: { dailySpendCap: 5 } }, { cloud: member("openrouter/sage"), owned: member("own/small") })
  assert.deepEqual([daily.members, Object.keys(daily.skipped)], [["owned"], ["cloud"]], "a daily cap covers every metered member")
})

test("a cold member keeps its previous lane even while full, and moves only on a fresh start", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  // The same model on a second server; a reviewer there makes it a model the root Instance knows.
  const providers = { spare: { kind: "openai-compatible", baseURL: "http://127.0.0.1:9103/v1", models: { second: { id: "second", tools: true, context: 32768 } } } }
  const specialists = { helper: { kind: "agent", role: "reviewer", enabled: true, model: "spare/second", description: "Helper" } }
  const engine = engineFor(team, client, { registry: registry({ members: { glimmer }, providers, specialists }) })
  const earlier = await openConsultation(team, { kind: "council", owner: "ses_main", question: QUESTION, origin: "user", key: null,
    members: [{ name: "glimmer", start: "cold", model: "spare/second" }], settings: {} })
  await updateConsultation(team, earlier.id, (record) => ({ ...record, phase: "reported", members: record.members.map((member) => ({ ...member, sessionID: "ses_earlier", released: true })) }))
  const key = "127.0.0.1:9103"
  await team.withStoreLock((transaction) => transaction.writeRecord(laneFile(key), { version: 1, key, baseURL: "http://127.0.0.1:9103/v1", physical: key, slot: null, queue: [], completed: [],
    revision: 1, nextTicket: 2, capacity: 1, prefillLimit: 0, reconcile: "manual", leases: [{ token: randomUUID(), ticket: 1, pid: process.pid, sessionID: "ses_other", main: false, taskID: null,
      job: { kind: "council", sessionID: "ses_other", messageID: "msg_other" }, rank: 1, reserve: 0, directory: team.workspace, modelReference: "spare/second",
      deadlineAt: Date.now() + 60000, createdAt: Date.now(), state: "dispatching", prefillDone: true }] }))
  const sticky = await engine.open({ owner: "ses_main", question: QUESTION })
  await engine.drive(sticky.id)
  assert.deepEqual([sticky.members[0].model, sticky.members[0].note], ["spare/second", "runs on 127.0.0.1:9103 again, where its last consultation ran"], "the previous lane is full and its own server has room; it still keeps its cached lane")
  for (const record of await listConsultations(team))
    await updateConsultation(team, record.id, (current) => ({ ...current, members: current.members.map((member) => ({ ...member, removed: true })) }))
  const fresh = await engine.open({ owner: "ses_main", question: QUESTION })
  await engine.drive(fresh.id)
  assert.deepEqual([fresh.members[0].model, fresh.members[0].note], ["local/second", null], "with no session left it starts fresh on its own server")
})

test("a restart after a turn settled but before the board applied it applies it exactly once", async (t) => {
  const team = await workspace(t)
  const spoken = { skeptic: 0, glimmer: 0 }
  const discuss = (member, first) => async (ctx) => {
    if (ctx.turn.kind !== "discussion") return standard(ctx)
    await ctx.post(spoken[member]++ === 0 ? first : { pass: true })
    return { text: "done" }
  }
  const client = runtime(team, { skeptic: discuss("skeptic", { text: "B, walls?", askLetter: "B" }), glimmer: discuss("glimmer", { text: "They wrap" }) })
  const engine = engineFor(crashing(team, (relative, value) => relative.endsWith("consultation.json") && value.board?.applied === 3), client)
  const opened = await engine.open({ owner: "ses_main", question: QUESTION })
  await engine.drive(opened.id)
  const crashed = await readConsultation(team, opened.id)
  assert.deepEqual([crashed.board.applied, (await listTurns(team, opened.id)).find((turn) => turn.n === 3).status], [2, "posted"])
  await restart(team, opened.id)
  await engineFor(team, client).drive(opened.id)
  const done = await readConsultation(team, opened.id)
  assert.deepEqual(onlyDiscussion(await prompted(team, client, opened.id)), ["skeptic:discussion", "glimmer:discussion", "glimmer:discussion", "glimmer:discussion", "skeptic:discussion"])
  assert.deepEqual([done.phase, done.board.posts], ["reported", { skeptic: 2, glimmer: 3 }])
})

test("a restart after the board applied a turn but before the phase changed moves on without another turn", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  const engine = engineFor(crashing(team, (relative, value) => relative.endsWith("consultation.json") && value.phase === "closing"), client)
  const opened = await engine.open({ owner: "ses_main", question: QUESTION })
  await engine.drive(opened.id)
  const crashed = await readConsultation(team, opened.id)
  const before = await prompted(team, client, opened.id)
  assert.equal(crashed.phase, "discussion")
  await restart(team, opened.id)
  await engineFor(team, client).drive(opened.id)
  const done = await readConsultation(team, opened.id)
  assert.deepEqual(onlyDiscussion(await prompted(team, client, opened.id)), onlyDiscussion(before))
  assert.deepEqual([done.phase, done.board.posts, done.board.applied], ["reported", crashed.board.posts, crashed.board.applied])
})

test("a report's objections are filed exactly once across a restart, from the report post", async (t) => {
  const team = await workspace(t)
  const closing = (content, options) => async (ctx) => {
    if (ctx.turn.kind !== "closing") return standard(ctx)
    await ctx.report(content, options)
    return { text: "done" }
  }
  const client = runtime(team, {
    skeptic: closing({ text: "Walls", verdict: "object", objections: [{ text: "Snake passes through walls", severity: "high" }] }),
    // This member's tool was cut off between its report post and filing the objection.
    glimmer: closing({ text: "Score", verdict: "concerns", objections: [{ text: "Score resets on reload" }] }, { file: false }),
  })
  const engine = engineFor(crashing(team, (relative, value) => relative.endsWith("consultation.json") && value.phase === "reported"), client)
  const opened = await engine.open({ owner: "ses_main", question: QUESTION })
  await engine.drive(opened.id)
  assert.equal((await readConsultation(team, opened.id)).phase, "closing")
  await restart(team, opened.id)
  const next = engineFor(team, client)
  await next.drive(opened.id)
  const done = await readConsultation(team, opened.id)
  const reports = (await listPosts(team, opened.id)).filter((item) => item.kind === "closing")
  const expected = reports.map((item) => reportObjectionID(opened.id, item.seq, 0)).toSorted()
  assert.deepEqual((await listObjections(team)).map((item) => item.id).toSorted(), expected)
  assert.deepEqual(done.result.objections.toSorted(), expected)
  assert.deepEqual(next.events, [{ kind: "reported" }])
})

test("a report whose objection cites evidence as long and as many as the report tool takes is filed whole, not failed", async (t) => {
  const team = await workspace(t)
  const evidence = Array.from({ length: 20 }, (_, index) => `${index}: ${"x".repeat(2500)}`)
  const client = runtime(team, {
    skeptic: async (ctx) => {
      if (ctx.turn.kind !== "closing") return standard(ctx)
      // The report tool's own filing, as the tool takes it: the post, then its objection.
      await ctx.report({ text: "Walls", verdict: "object", objections: [{ text: "Snake passes through walls", severity: "high", evidence }] })
      return { text: "done" }
    },
    // Its tool was cut off between the post and the filing: the engine files it from the post.
    glimmer: async (ctx) => {
      if (ctx.turn.kind !== "closing") return standard(ctx)
      await ctx.report({ text: "Score", verdict: "concerns", objections: [{ text: "Score resets", evidence: [...evidence, "one too many", "y".repeat(5000)] }] }, { file: false })
      return { text: "done" }
    },
  })
  const done = await consult(engineFor(team, client), team)
  assert.equal(done.phase, "reported")
  const filed = await listObjections(team)
  assert.equal(filed.length, 2)
  assert.deepEqual(filed.find((item) => item.member === "skeptic").evidence, evidence)
  assert.deepEqual(filed.find((item) => item.member === "glimmer").evidence, evidence, "a recorded report past the limits is clipped to them, never refused")
  assert.deepEqual(done.result.objections.toSorted(), filed.map((item) => item.id).toSorted())
})

test("the sweep drives every readable consultation past an unreadable one, which the team log names once", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  const engine = engineFor(team, client)
  const asked = await engine.open({ owner: "ses_main", question: QUESTION })
  await engine.drive(asked.id)
  await mkdir(path.join(team.directory, "council", "council-0badc0de"), { recursive: true })
  await writeFile(path.join(team.directory, "council", "council-0badc0de", "consultation.json"), "{ cut off")
  // Reported, but main not yet told: the sweep's to finish.
  await updateConsultation(team, asked.id, (record) => ({ ...record, finishedAt: undefined }))
  await engine.sweep()
  await engine.sweep()
  await until(async () => (await readConsultation(team, asked.id)).finishedAt)
  const notes = (await readTeamLog(team.directory)).filter((entry) => /council-0badc0de/.test(entry.detail ?? ""))
  assert.equal(notes.length, 1)
  assert.match(notes[0].detail, /Consultation council-0badc0de cannot be read .*left out/)
})

test("a second driver takes over: the first driver's late updates are refused and the turn is settled once", async (t) => {
  const team = await workspace(t)
  const gate = { open: null }
  const released = new Promise((resolve) => { gate.open = resolve })
  const client = runtime(team, {
    skeptic: async (ctx) => {
      if (ctx.turn.n === 1) await released
      return standard(ctx)
    },
  })
  const first = engineFor(team, client)
  const opened = await first.open({ owner: "ses_main", question: QUESTION, members: ["skeptic"] })
  await until(async () => client.calls.prompt.length === 1)
  const token = (await readConsultation(team, opened.id)).driver.token
  const second = engineFor(team, client)
  const taking = second.drive(opened.id)
  await until(async () => (await readConsultation(team, opened.id)).driver.token !== token)
  await setTimeout(30)
  gate.open()
  await first.drive(opened.id)
  await taking
  const done = await readConsultation(team, opened.id)
  assert.equal(done.phase, "reported")
  const turns = await listTurns(team, opened.id)
  assert.equal(client.calls.prompt.filter((call) => call.messageID === turns[0].messageID).length, 1)
  assert.equal(turns[0].status, "posted")
  assert.ok((await readTeamLog(team.directory)).some((entry) => /paused: Consultation .* is driven elsewhere/.test(entry.detail ?? "")), "the first driver stopped at its first fenced update")
})

test("an uncertain start is never retried, a title failure is ignored, and a failed registration leaves the member failed with its session", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  const engine = engineFor(team, client)
  client.onFork = () => {
    client.start("ses_orphan")
    throw new Error("timed out after the fork was made")
  }
  const uncertain = await consult(engine, team)
  assert.deepEqual([uncertain.members[0].status, uncertain.members[0].note], ["unknown", "start uncertain (timed out after the fork was made); not retried"])
  assert.equal(client.calls.create.length, 1, "no cold session replaced the uncertain fork")
  assert.equal(client.calls.prompt.filter((call) => call.id === "ses_orphan").length, 0)
  delete client.onFork
  client.onTitle = () => { throw new Error("500 Internal Server Error") }
  const titled = await consult(engine, team, { members: ["skeptic"] })
  assert.deepEqual([titled.members[0].start, titled.members[0].status, titled.phase], ["fork", "ready", "reported"])
  await team.registerCoordinator({ sessionID: "ses_taken", directory: team.workspace })
  client.onCreate = () => client.start("ses_taken")
  const taken = await consult(engine, team)
  assert.deepEqual([taken.members[1].status, taken.members[1].sessionID], ["failed", "ses_taken"])
  assert.match(taken.members[1].note, /^registration failed: Session already has a different actor identity/)
  assert.equal(client.calls.prompt.filter((call) => call.id === "ses_taken").length, 0)
  delete client.onCreate
  // The session id is recorded before registration, so a crash in between registers it on restart.
  const crashed = engineFor(crashing(team, (relative, value) => relative.endsWith("consultation.json") && value.members?.some((item) => item.name === "glimmer" && item.status === "ready")), client)
  const opened = await crashed.open({ owner: "ses_main", question: QUESTION })
  await crashed.drive(opened.id)
  assert.equal((await readConsultation(team, opened.id)).members[1].status, "created")
  const creates = client.calls.create.length
  await restart(team, opened.id)
  await engineFor(team, client).drive(opened.id)
  const recovered = await readConsultation(team, opened.id)
  assert.deepEqual([recovered.members[1].status, recovered.phase, client.calls.create.length], ["ready", "reported", creates])
})

test("a broken connection after dispatch is awaited from the session and never sent again", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  client.act.glimmer = async (ctx) => {
    if (ctx.turn.kind !== "opening") return standard(ctx)
    void setTimeout(30).then(async () => {
      await ctx.post({ text: "It plays", verdict: "support" })
      answer(ctx.session, ctx.input.messageID)
      ctx.session.busy = false
    })
    throw new Error("socket hang up")
  }
  const delivered = await consult(engineFor(team, client), team)
  const turn = (await listTurns(team, delivered.id)).find((item) => item.member === "glimmer" && item.kind === "opening")
  assert.equal(client.calls.prompt.filter((call) => call.messageID === turn.messageID).length, 1)
  assert.deepEqual([turn.status, delivered.board.order], ["posted", ["skeptic", "glimmer"]])
  // The request never reached the runtime: still never sent twice; the turn runs out of time.
  client.act.glimmer = async (ctx) => {
    if (ctx.turn.kind !== "opening") return standard(ctx)
    ctx.session.messages.pop()
    ctx.session.busy = false
    throw new Error("ECONNRESET")
  }
  const lost = await consult(engineFor(team, client, { turnMs: 400 }), team)
  const missing = (await listTurns(team, lost.id)).find((item) => item.member === "glimmer" && item.kind === "opening")
  assert.equal(client.calls.prompt.filter((call) => call.messageID === missing.messageID).length, 1)
  assert.deepEqual([missing.status, lost.board.order], ["timed-out", ["skeptic"]])
})

test("a turn past its time is aborted: timed out once the session reads idle, unknown while it stays busy; a finished turn leaves no timer behind", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  client.act.glimmer = async (ctx) => {
    if (ctx.turn.kind !== "opening") return standard(ctx)
    await ctx.aborted
    return { error: "MessageAbortedError" }
  }
  const idle = await consult(engineFor(team, client, { turnMs: 400 }), team)
  assert.deepEqual((await listTurns(team, idle.id)).filter((turn) => turn.member === "glimmer").map((turn) => turn.status), ["timed-out"])
  assert.deepEqual(idle.board.order, ["skeptic"])
  client.act.glimmer = async (ctx) => {
    if (ctx.turn.kind !== "opening") return standard(ctx)
    await ctx.aborted
    return new Promise(() => {})
  }
  const sandboxes = fakeSandboxes()
  const stuck = await consult(engineFor(team, client, { turnMs: 400, idleMs: 100, sandboxes }), team)
  assert.deepEqual((await listTurns(team, stuck.id)).filter((turn) => turn.member === "glimmer").map((turn) => turn.status), ["unknown"])
  assert.match(stuck.members[1].note, /sandbox kept: its session is still busy/)
  assert.deepEqual(sandboxes.log.removed, ["skeptic"])
  delete client.act.glimmer
  const before = process.getActiveResourcesInfo().filter((name) => name === "Timeout").length
  await consult(engineFor(team, client, { turnMs: 600000 }), team)
  assert.ok(process.getActiveResourcesInfo().filter((name) => name === "Timeout").length <= before, "each turn timer was cancelled when its prompt resolved")
})

test("reconciliation looks the turn's message up by id: a long turn is never sent again, and an unreadable session leaves the turn unknown until it reads", async (t) => {
  const team = await workspace(t)
  const first = killable(team)
  const client = runtime(team)
  client.act.skeptic = async (ctx) => {
    if (ctx.turn.n !== 3) return standard(ctx)
    // More steps than any page of recent messages holds: only a lookup by id finds the turn's message.
    for (const step of Array.from({ length: 45 }, (_, index) => index)) answer(ctx.session, ctx.input.messageID, { text: `step ${step}`, finish: "tool-calls" })
    first.kill()
    throw new Error("socket hang up")
  }
  const engine = engineFor(first, client)
  const opened = await engine.open({ owner: "ses_main", question: QUESTION })
  await engine.drive(opened.id)
  const turn = (await listTurns(team, opened.id)).find((item) => item.n === 3)
  await restart(team, opened.id)
  client.unreadable = true
  const next = engineFor(team, client)
  const resumed = next.drive(opened.id)
  await setTimeout(60)
  assert.equal((await listTurns(team, opened.id)).find((item) => item.n === 3).status, "dispatched", "an unreadable session settles nothing")
  const session = client.sessions.get(client.calls.prompt.find((call) => call.messageID === turn.messageID).id)
  answer(session, turn.messageID, { text: "Nothing to add" })
  session.busy = false
  client.unreadable = false
  await resumed
  assert.equal(client.calls.prompt.filter((call) => call.messageID === turn.messageID).length, 1)
  const settled = (await listTurns(team, opened.id)).find((item) => item.n === 3)
  assert.deepEqual([settled.status, settled.answer], ["no-post", "Nothing to add"])
  assert.equal((await readConsultation(team, opened.id)).phase, "reported")
})

test("a busy session or an open generation lease keeps the member's sandbox", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  client.act.glimmer = async (ctx) => {
    if (ctx.turn.kind !== "closing") return standard(ctx)
    const key = "127.0.0.1:9101"
    await team.withStoreLock((transaction) => transaction.writeRecord(laneFile(key), { version: 1, key, baseURL: "http://127.0.0.1:9101/v1", physical: key, slot: null, queue: [], completed: [],
      revision: 1, nextTicket: 2, capacity: 2, prefillLimit: 0, reconcile: "manual", leases: [{ token: randomUUID(), ticket: 1, pid: process.pid, sessionID: ctx.session.id, main: false, taskID: null,
        job: { kind: "council", sessionID: ctx.session.id, messageID: ctx.input.messageID }, rank: 1, reserve: 0, directory: team.workspace, modelReference: "local/second",
        deadlineAt: Date.now() + 60000, createdAt: Date.now(), state: "dispatching", prefillDone: true }] }))
    return standard(ctx)
  }
  const sandboxes = fakeSandboxes()
  const done = await consult(engineFor(team, client, { sandboxes }), team)
  assert.equal(done.phase, "reported")
  assert.match(done.members[1].note, /sandbox kept: generation lease still open/)
  assert.deepEqual([sandboxes.log.removed, sandboxes.log.settled], [["skeptic"], ["skeptic"]], "processes stay untouched while the generation may run")
})

test("member labels run past Z, stay with failed members and survive a restart; an ask by such a label reaches its member", async (t) => {
  const team = await workspace(t)
  const names = Array.from({ length: 29 }, (_, index) => `m${String(index + 1).padStart(2, "0")}`)
  const members = Object.fromEntries(names.map((name) => [name, glimmer]))
  const client = runtime(team)
  client.onCreate = (title) => names.slice(0, 26).some((name) => title.includes(` ${name} `)) ? { refused: "429 too many sessions" } : client.start()
  // Only AA, AB and AC start, so their openings are turns 1-3 and AA opens the discussion with turn 4.
  client.act.m27 = async (ctx) => {
    if (ctx.turn.n !== 4) return standard(ctx)
    await ctx.post({ text: "AC, what do the tests say?", askLetter: "AC" })
    return { text: "done" }
  }
  const engine = engineFor(crashing(team, (relative, value) => relative.endsWith("consultation.json") && value.board?.applied === 4), client, { registry: registry({ members, team: false }) })
  const opened = await engine.open({ owner: "ses_main", question: QUESTION })
  await engine.drive(opened.id)
  const crashed = await readConsultation(team, opened.id)
  assert.deepEqual(crashed.members.slice(24).map((member) => [member.letter, member.status]), [["Y", "failed"], ["Z", "failed"], ["AA", "ready"], ["AB", "ready"], ["AC", "ready"]])
  await restart(team, opened.id)
  await engineFor(team, client, { registry: registry({ members, team: false }) }).drive(opened.id)
  const done = await readConsultation(team, opened.id)
  assert.deepEqual(done.members.map((member) => member.letter), crashed.members.map((member) => member.letter), "labels never change")
  assert.deepEqual(onlyDiscussion(await prompted(team, client, opened.id)).slice(0, 2), ["m27:discussion", "m29:discussion"], "AC answers AA's ask out of turn")
  assert.ok(client.calls.prompt.some((call) => call.text.includes("AA: AC, what do the tests say?\n  asks AC to answer next")))
  assert.equal(done.phase, "reported")
})

test("a post published while its session is still busy is adopted once the session reads idle; past the turn's time the member leaves the board and keeps its sandbox", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  const crashAfterPost = (store) => async (ctx) => {
    if (ctx.turn.n !== 3) return standard(ctx)
    await ctx.post({ text: "Walls do not stop the snake" })
    store.kill()
    // The member keeps working after its post; the session stays busy.
    throw new Error("socket hang up")
  }
  const first = killable(team)
  client.act.skeptic = crashAfterPost(first)
  const opened = await engineFor(first, client).open({ owner: "ses_main", question: QUESTION })
  await engineFor(first, client).drive(opened.id)
  await until(async () => (await listTurns(team, opened.id)).some((turn) => turn.n === 3 && turn.status === "dispatched") && (await listPosts(team, opened.id)).some((item) => item.turn === 3))
  await setTimeout(30)
  delete client.act.skeptic
  await restart(team, opened.id)
  const sent = client.calls.prompt.length
  const resumed = engineFor(team, client).drive(opened.id)
  await setTimeout(80)
  const turn = (await listTurns(team, opened.id)).find((item) => item.n === 3)
  assert.deepEqual([turn.status, client.calls.prompt.length], ["dispatched", sent], "nothing moves on while the member's session is busy")
  const session = client.sessions.get(client.calls.prompt.find((call) => call.messageID === turn.messageID).id)
  answer(session, turn.messageID)
  session.busy = false
  await resumed
  const done = await readConsultation(team, opened.id)
  assert.deepEqual([(await listTurns(team, opened.id)).find((item) => item.n === 3).status, done.phase, done.board.posts], ["posted", "reported", { skeptic: 2, glimmer: 2 }])
  const again = killable(team)
  client.act.skeptic = crashAfterPost(again)
  const sandboxes = fakeSandboxes()
  const stuck = await engineFor(again, client, { sandboxes }).open({ owner: "ses_main", question: QUESTION })
  await until(async () => (await listPosts(team, stuck.id)).some((item) => item.turn === 3))
  await setTimeout(30)
  delete client.act.skeptic
  await restart(team, stuck.id)
  await engineFor(team, client, { sandboxes, turnMs: 500, idleMs: 100 }).drive(stuck.id)
  const ended = await readConsultation(team, stuck.id)
  assert.equal((await listTurns(team, stuck.id)).find((item) => item.n === 3).status, "unknown")
  assert.deepEqual([ended.phase, ended.board.out], ["reported", ["skeptic"]], "its post stays on the board, but its effect is unknown, so it takes no more turns")
  assert.match(ended.members[0].note, /sandbox kept: its session is still busy/)
  assert.deepEqual(sandboxes.log.removed, ["glimmer"])
})

test("a status read error during recovery is unknown: the turn stays dispatched until the session's state can be read", async (t) => {
  const team = await workspace(t)
  const first = killable(team)
  const client = runtime(team)
  client.act.skeptic = async (ctx) => {
    if (ctx.turn.n !== 3) return standard(ctx)
    answer(ctx.session, ctx.input.messageID, { completed: false })
    ctx.session.busy = false
    first.kill()
    throw new Error("socket hang up")
  }
  const engine = engineFor(first, client)
  const opened = await engine.open({ owner: "ses_main", question: QUESTION })
  await engine.drive(opened.id)
  await restart(team, opened.id)
  client.statusDown = true
  const resumed = engineFor(team, client).drive(opened.id)
  await setTimeout(60)
  assert.equal((await listTurns(team, opened.id)).find((item) => item.n === 3).status, "dispatched", "an unread status is not an idle session")
  client.statusDown = false
  await resumed
  assert.equal((await listTurns(team, opened.id)).find((item) => item.n === 3).status, "interrupted")
  assert.equal((await readConsultation(team, opened.id)).phase, "reported")
})

test("a crash after main's answer post but before the consultation update: recovery applies the whole answer once", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  client.act.skeptic = async (ctx) => {
    if (ctx.turn.n !== 3) return standard(ctx)
    await ctx.post({ text: "Need the test results", request: { scope: "test/", question: "Do the collision tests pass?" } })
    return { text: "done" }
  }
  const waiting = await consult(engineFor(team, client), team)
  delete client.act.skeptic
  const crashed = engineFor(crashing(team, (relative, value) => relative.endsWith("consultation.json") && value.requests?.[0]?.status === "answered"), client)
  await assert.rejects(crashed.reply(waiting.id, { request: "req-1", text: "All 12 collision tests pass" }), /process died/)
  const lost = await readConsultation(team, waiting.id)
  const answerPost = (await listPosts(team, waiting.id)).find((item) => item.kind === "investigation")
  assert.deepEqual([lost.phase, lost.requests[0].status, lost.board.bonus, answerPost.answers], ["waiting", "open", 0, "req-1"])
  await restart(team, waiting.id)
  const next = engineFor(team, client)
  await next.drive(waiting.id)
  const done = await readConsultation(team, waiting.id)
  assert.deepEqual([done.phase, done.requests[0].status, done.requests[0].answerSeq, done.board.bonus], ["reported", "answered", answerPost.seq, 1], "status, reopened board and phase, once")
  assert.deepEqual(onlyDiscussion(await prompted(team, client, waiting.id)), ["skeptic:discussion", "glimmer:discussion", "glimmer:discussion", "skeptic:discussion", "glimmer:discussion", "skeptic:discussion"])
  assert.equal((await listPosts(team, waiting.id)).filter((item) => item.kind === "investigation").length, 1)
})

test("a cancel fences session starts: a late create or title after it neither registers nor prompts the session", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  const gate = (target) => new Promise((resolve) => { target.open = resolve })
  const creating = {}
  const created = gate(creating)
  client.onCreate = () => created.then(() => client.start("ses_late"))
  const engine = engineFor(team, client)
  const cold = await engine.open({ owner: "ses_main", question: QUESTION, members: ["glimmer"] })
  await until(async () => client.calls.create.length === 1)
  await engine.cancel(cold.id, "stopped while starting")
  creating.open()
  await engine.drive(cold.id)
  const stopped = await readConsultation(team, cold.id)
  assert.deepEqual([stopped.phase, stopped.members[0].status, stopped.members[0].sessionID], ["cancelled", "creating", null])
  assert.equal(await team.isCouncil("ses_late"), false)
  assert.deepEqual(client.calls.remove, ["ses_late"], "the session the cancel kept from being recorded is removed")
  delete client.onCreate
  const titling = {}
  const titled = gate(titling)
  client.onTitle = () => titled
  const fork = await engine.open({ owner: "ses_main", question: QUESTION, members: ["skeptic"] })
  await until(async () => client.calls.title.length === 1)
  await engine.cancel(fork.id, "stopped while titling")
  titling.open()
  await engine.drive(fork.id)
  const unregistered = await readConsultation(team, fork.id)
  assert.deepEqual([unregistered.phase, unregistered.members[0].status], ["cancelled", "created"])
  assert.equal(await team.isCouncil(unregistered.members[0].sessionID), false)
  assert.deepEqual(client.calls.prompt, [])
  // The recorded fork is never prompted; once its consultation is cancelled and it is released, it
  // is deleted like any released fork, so no fork is left for "continue the last session".
  assert.deepEqual(client.calls.remove, ["ses_late", unregistered.members[0].sessionID])
})

test("a cancel during sandbox creation removes the sandbox it kept from being recorded, and starts no session", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  const sandboxes = fakeSandboxes()
  const creating = {}
  const made = new Promise((resolve) => { creating.open = resolve })
  const engine = engineFor(team, client, { sandboxes: { ...sandboxes, create: async (directory, options) => {
    creating.started = true
    await made
    return fakeSandboxes().create(directory, options)
  } } })
  const opened = await engine.open({ owner: "ses_main", question: QUESTION, members: ["glimmer"] })
  await until(async () => creating.started)
  await engine.cancel(opened.id, "stopped while its sandbox was made")
  creating.open()
  await engine.drive(opened.id)
  const stopped = await readConsultation(team, opened.id)
  assert.deepEqual([stopped.phase, stopped.members[0].status, stopped.members[0].sandbox], ["cancelled", "pending", null])
  assert.deepEqual([sandboxes.log.settled, sandboxes.log.removed], [["glimmer"], ["glimmer"]], "settled before it is removed")
  assert.deepEqual([client.calls.fork, client.calls.create], [[], []])
})

test("an unrecorded sandbox whose setup left processes running is kept, not removed", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  const sandboxes = fakeSandboxes({ survivors: { glimmer: [4242] } })
  const creating = {}
  const made = new Promise((resolve) => { creating.open = resolve })
  const engine = engineFor(team, client, { sandboxes: { ...sandboxes, create: async (directory, options) => {
    creating.started = true
    await made
    return fakeSandboxes().create(directory, options)
  } } })
  const opened = await engine.open({ owner: "ses_main", question: QUESTION, members: ["glimmer"] })
  await until(async () => creating.started)
  await engine.cancel(opened.id, "stopped while its sandbox was made")
  creating.open()
  await engine.drive(opened.id)
  assert.deepEqual([sandboxes.log.settled, sandboxes.log.removed], [["glimmer"], []])
})

test("the engine knows the sessions it created in this process, and a member's turn time is the engine's", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  const engine = engineFor(team, client, { turnMs: 45000 })
  assert.deepEqual([...engine.created], [])
  const done = await consult(engine, team)
  assert.deepEqual([...engine.created].toSorted(), done.members.map((member) => member.sessionID).toSorted())
  assert.deepEqual(done.members.map((member) => member.snapshot.bounds.timeoutMs), [45000, 45000])
  assert.equal((await team.actor({ sessionID: done.members[0].sessionID, directory: team.workspace })).snapshot.bounds.timeoutMs, 45000)
  client.onFork = () => ({ refused: "400 Bad Request" })
  const refused = await consult(engine, team, { members: ["skeptic"] })
  assert.ok(engine.created.has(refused.members[0].sessionID), "a cold session that replaced a refused fork")
  assert.equal(engine.created.size, 3)
})

test("a fork's id is recorded before its title: a crash at the title step starts no second session", async (t) => {
  const team = await workspace(t)
  const first = killable(team)
  const client = runtime(team)
  client.onTitle = () => first.kill()
  const engine = engineFor(first, client)
  const opened = await engine.open({ owner: "ses_main", question: QUESTION, members: ["skeptic"] })
  await engine.drive(opened.id)
  const crashed = (await readConsultation(team, opened.id)).members[0]
  assert.deepEqual([crashed.status, crashed.start, client.calls.fork.length], ["created", "fork", 1])
  delete client.onTitle
  await restart(team, opened.id)
  await engineFor(team, client).drive(opened.id)
  const done = await readConsultation(team, opened.id)
  assert.deepEqual([done.phase, done.members[0].status, done.members[0].sessionID, client.calls.fork.length + client.calls.create.length], ["reported", "ready", crashed.sessionID, 1])
})

test("open binds the consultation to the frozen goal, plan and source a completion check computed its key from", async (t) => {
  const team = await workspace(t)
  await setUserGoal(team.workspace, "Ship the first version")
  const ledger = await loadGoal(team.workspace)
  await setPlan(team, { by: { sessionID: "ses_main", agent: "nurel" }, ledger, milestones: [{ title: "Core loop" }] })
  const plan = await readPlan(team, { history: 3 })
  await setUserGoal(team.workspace, "A goal set after the check began")
  const source = { commit: "d".repeat(40), tree: "e".repeat(40), dirty: [], dirtyCount: 0, dirtyDigest: "f".repeat(64) }
  const client = runtime(team)
  const done = await consult(engineFor(team, client), team, { members: ["glimmer"], origin: "completion", key: "1".repeat(64), ledger, plan, source })
  assert.deepEqual([done.goal.id, done.plan, done.source, done.result.source, done.result.key], ["G1", 1, source, source, "1".repeat(64)])
  assert.match(client.calls.prompt[0].text, /Goal G1: Ship the first version/)
  assert.doesNotMatch(client.calls.prompt[0].text, /set after the check began/)
})

test("the real sandbox adapters give a member its own checkout of main's commit and remove it once the consultation settles", async (t) => {
  if (process.platform === "linux" && !await findBwrap()) { t.skip("no command sandbox on this system (bwrap unavailable)"); return }
  const team = await workspace(t)
  const git = (args) => promisify(execFile)("git", args, { cwd: team.workspace })
  await git(["init", "-q"])
  await git(["config", "user.name", "Nurel fixture"])
  await git(["config", "user.email", "fixture@invalid.example"])
  await writeFile(path.join(team.workspace, "game.js"), "export const score = 1\n")
  await git(["add", "game.js"])
  await git(["commit", "-qm", "fixture base"])
  await writeFile(path.join(team.workspace, "game.js"), "export const score = 'uncommitted'\n")
  const client = runtime(team)
  const seen = []
  client.act.glimmer = async (ctx) => {
    if (ctx.turn.kind === "opening") {
      const sandbox = (await readConsultation(team, ctx.id)).members[0].sandbox
      seen.push({ sandbox, content: await readFile(path.join(sandbox.path, "game.js"), "utf8"), temporary: await access(sandbox.temporary).then(() => true, () => false) })
    }
    return standard(ctx)
  }
  const done = await consult(engineFor(team, client, { sandboxes: "real" }), team, { members: ["glimmer"] })
  assert.equal(done.phase, "reported")
  assert.equal(seen[0].sandbox.path, path.join(team.workspace, ".nurel", "council", done.id, "glimmer"))
  assert.deepEqual([seen[0].sandbox.ready, seen[0].content, seen[0].temporary], [true, "export const score = 1\n", true], "the committed source, not main's uncommitted edit")
  assert.deepEqual([done.source.dirty, done.source.dirtyCount, done.result.unverified], [["game.js"], 1, true])
  assert.match(done.source.dirtyDigest, /^[a-f0-9]{64}$/)
  assert.equal(done.members[0].note, null, "nothing was kept")
  assert.equal(await access(seen[0].sandbox.path).then(() => true, () => false), false)
  assert.doesNotMatch((await git(["worktree", "list"])).stdout, /\.nurel\/council/)
})

test("a post that lands while a timed-out turn is being stopped still counts: the posts decide", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  client.act.glimmer = async (ctx) => {
    if (ctx.turn.kind !== "opening") return standard(ctx)
    await ctx.aborted
    await ctx.post({ text: "Just in time", verdict: "support" })
    return { error: "MessageAbortedError" }
  }
  const done = await consult(engineFor(team, client, { turnMs: 400 }), team)
  assert.deepEqual((await listTurns(team, done.id)).filter((turn) => turn.member === "glimmer" && turn.kind === "opening").map((turn) => turn.status), ["timed-out"])
  assert.deepEqual(done.board.order, ["skeptic", "glimmer"])
})

test("a request notice cut off by a crash is sent again on recovery", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  // The request comes in the board's last turn, so no later turn would announce it.
  client.act.glimmer = async (ctx) => {
    if (ctx.turn.kind !== "discussion") return standard(ctx)
    await ctx.post({ text: "Need a check", request: { scope: "src/", question: "Does the import resolve?" } })
    return { text: "done" }
  }
  const settings = { registry: registry({ settings: { postsPerMember: 1 } }) }
  const engine = engineFor(crashing(team, (relative, value) => relative.endsWith("consultation.json") && value.requests?.[0]?.announced === true), client, settings)
  const opened = await engine.open({ owner: "ses_main", question: QUESTION })
  await engine.drive(opened.id)
  assert.equal((await readConsultation(team, opened.id)).requests[0].announced, undefined)
  await restart(team, opened.id)
  const next = engineFor(team, client, settings)
  await next.drive(opened.id)
  assert.deepEqual(next.events.map((event) => [event.kind, event.request?.id]), [["request", "req-1"]])
  assert.deepEqual([(await readConsultation(team, opened.id)).phase, (await readConsultation(team, opened.id)).requests[0].announced], ["waiting", true])
})

test("a crash after the consultation ended but before main was told: the next sweep tells main and cleans up, once", async (t) => {
  const team = await workspace(t)
  const first = killable(team)
  const client = runtime(team)
  const engine = engineFor(first, client, { notify: async () => {
    first.kill()
    throw new Error("the process died")
  } })
  const opened = await engine.open({ owner: "ses_main", question: QUESTION })
  await engine.drive(opened.id)
  const ended = await readConsultation(team, opened.id)
  assert.deepEqual([ended.phase, ended.finishedAt], ["reported", undefined])
  await restart(team, opened.id)
  const sandboxes = fakeSandboxes()
  const next = engineFor(team, client, { sandboxes })
  await next.sweep()
  await next.drive(opened.id)
  const finished = await readConsultation(team, opened.id)
  assert.deepEqual(next.events, [{ kind: "reported" }])
  assert.deepEqual(sandboxes.log.removed.toSorted(), ["glimmer", "skeptic"])
  assert.ok(finished.finishedAt)
  await next.sweep()
  await next.drive(opened.id)
  assert.deepEqual([next.events.length, (await readConsultation(team, opened.id)).revision], [1, finished.revision], "a finished consultation is left alone")
})

test("a prompt that returns while its session still reads busy leaves the turn's effect unknown", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  client.act.glimmer = async (ctx) => {
    if (ctx.turn.kind !== "opening") return standard(ctx)
    await ctx.post({ text: "It plays", verdict: "support" })
    return { text: "done", busy: true }
  }
  const sandboxes = fakeSandboxes()
  const done = await consult(engineFor(team, client, { idleMs: 100, sandboxes }), team)
  assert.deepEqual((await listTurns(team, done.id)).filter((turn) => turn.member === "glimmer").map((turn) => turn.status), ["unknown"])
  assert.deepEqual(done.board.order, ["skeptic"], "a member whose turn may still be running takes no turns")
  assert.match(done.members[1].note, /sandbox kept: its session is still busy/)
})

test("a cold member is a child of main and a released fork is deleted, so continuing the last session never lands in a council session", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  const done = await consult(engineFor(team, client), team)
  const fork = done.members.find((member) => member.start === "fork")
  const cold = done.members.find((member) => member.start === "cold")
  assert.deepEqual(client.calls.create.map((call) => call.parentID), ["ses_main"], "the cold member is created under main")
  assert.deepEqual(client.calls.remove, [fork.sessionID], "only the released fork is deleted")
  assert.deepEqual([fork.removed, cold.removed], [true, undefined])
})

test("a member turn a model outage ended is sent again with its own message, and its post counts as ever", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  const outage = "NurelCode: the answer from the nurel gateway broke off while the model was answering; that reply is lost, and a tool call it had not finished was not run."
  const tries = new Map()
  client.act.skeptic = async (ctx) => {
    tries.set(ctx.turn.n, (tries.get(ctx.turn.n) ?? 0) + 1)
    if (ctx.turn.kind === "opening" && tries.get(ctx.turn.n) === 1) return { error: outage }
    return standard(ctx)
  }
  const engine = engineFor(team, client)
  const opened = await engine.open({ owner: "ses_main", question: QUESTION })
  await engine.drive(opened.id)
  const opening = (await listTurns(team, opened.id)).find((item) => item.member === "skeptic" && item.kind === "opening" && !item.reminder)
  assert.equal(client.calls.prompt.filter((call) => call.messageID === opening.messageID).length, 2, "sent again with its own message")
  assert.equal(opening.status, "posted")
  assert.ok(!(await listTurns(team, opened.id)).some((item) => item.member === "skeptic" && item.reminder), "no reminder: the turn posted once the model served")
  assert.equal((await readConsultation(team, opened.id)).phase, "reported")
})

// A council member's gateway runs its reply in extend mode (the inference team's contract, section 3.4):
// one reply may think far longer than the member's turn time, while it holds to its contract. The engine
// and the reply read a clock of the test's own, which only the reply's thinking moves: on the real clock
// a loaded machine spent the turn's time on the work around the reply.
test("a member's turn leaves out a healthy extend reply its gateway thinks through: one long think past the turn's time still posts", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  const clock = { at: Date.now(), now: () => clock.at }
  const headers = { "content-type": "text/event-stream", "x-nurel-thinking": "extend", "x-nurel-thinking-contract": "v=2; mode=extend; budget=131072; wall=2400; answer=32768" }
  client.act.glimmer = async (ctx) => {
    if (ctx.turn.kind !== "opening") return standard(ctx)
    // The reply as connectFetch reads it in the member's session: 900 ms of thinking, a keepalive every
    // 100 ms, past the turn's 400 ms; then its [DONE], and the member posts. The other member's turn
    // that is under way ends first: the clock this reply moves is its clock too, and its turn has no
    // extend reply to leave the time out.
    while ((await listTurns(team, ctx.id)).some((item) => item.member !== "glimmer" && item.status === "dispatched")) await setTimeout(10)
    const feed = {}
    const body = new ReadableStream({ start(controller) { feed.push = (text) => controller.enqueue(new TextEncoder().encode(text)) } }, { highWaterMark: 0 })
    const life = requestLifetime(undefined, undefined, { now: clock.now })
    life.sent(ctx.session.id, providerBounds({ kind: "nurel" }))
    const reader = life.answer(new Response(body, { headers }), { net: extendNet(new Headers(headers)), gateway: true }).body.getReader()
    for (let beat = 0; beat < 9; beat++) {
      feed.push(": keepalive\n\n")
      await reader.read()
      clock.at += 100
    }
    feed.push("data: [DONE]\n\n")
    await reader.read()
    return standard(ctx)
  }
  const done = await consult(engineFor(team, client, { turnMs: 400, now: clock.now }), team)
  const turn = (await listTurns(team, done.id)).find((item) => item.member === "glimmer" && item.kind === "opening")
  assert.equal(turn.status, "posted", "the turn was not stopped at its time while the reply thought")
  assert.deepEqual(client.calls.abort, [], "nothing was stopped")
  assert.deepEqual(done.board.order, ["skeptic", "glimmer"])
})


test("a completed council turn recovered before polling preserves its answer without sending it again", { timeout: 10000 }, async (t) => {
  const team = await workspace(t)
  const first = killable(team)
  const client = runtime(team)
  client.act.skeptic = async (ctx) => {
    if (ctx.turn.n !== 3) return standard(ctx)
    for (const step of Array.from({ length: 45 }, (_, index) => index)) answer(ctx.session, ctx.input.messageID, { text: `step ${step}`, finish: "tool-calls" })
    first.kill()
    throw new Error("socket hang up")
  }
  const engine = engineFor(first, client)
  const opened = await engine.open({ owner: "ses_main", question: QUESTION })
  await engine.drive(opened.id)
  const turn = (await listTurns(team, opened.id)).find((item) => item.n === 3)
  await restart(team, opened.id)
  const session = client.sessions.get(client.calls.prompt.find((call) => call.messageID === turn.messageID).id)
  answer(session, turn.messageID, { text: "Nothing to add" })
  session.busy = false
  await engineFor(team, client).drive(opened.id)
  const settled = (await listTurns(team, opened.id)).find((item) => item.n === 3)
  assert.deepEqual([settled.status, settled.answer], ["no-post", "Nothing to add"])
  assert.equal(client.calls.prompt.filter((call) => call.messageID === turn.messageID).length, 1)
  assert.equal((await readConsultation(team, opened.id)).phase, "reported")
})

test("an unreadable recovered council turn stays dispatched until its answer can be read", { timeout: 10000 }, async (t) => {
  const team = await workspace(t)
  const first = killable(team)
  const client = runtime(team)
  client.act.skeptic = async (ctx) => {
    if (ctx.turn.n !== 3) return standard(ctx)
    first.kill()
    throw new Error("socket hang up")
  }
  const engine = engineFor(first, client)
  const opened = await engine.open({ owner: "ses_main", question: QUESTION })
  await engine.drive(opened.id)
  const turn = (await listTurns(team, opened.id)).find((item) => item.n === 3)
  await restart(team, opened.id)
  const session = client.sessions.get(client.calls.prompt.find((call) => call.messageID === turn.messageID).id)
  session.busy = false
  client.unreadable = true
  const entered = Promise.withResolvers()
  const reads = { count: 0 }
  const message = client.message
  client.message = async (id, messageID) => {
    if (id === session.id && messageID === turn.messageID && client.unreadable && ++reads.count === 2) entered.resolve()
    return message(id, messageID)
  }
  const resumed = engineFor(team, client).drive(opened.id)
  await entered.promise
  assert.equal((await listTurns(team, opened.id)).find((item) => item.n === 3).status, "dispatched")
  answer(session, turn.messageID, { text: "Nothing to add" })
  client.unreadable = false
  await resumed
  const settled = (await listTurns(team, opened.id)).find((item) => item.n === 3)
  assert.deepEqual([settled.status, settled.answer], ["no-post", "Nothing to add"])
  assert.equal(client.calls.prompt.filter((call) => call.messageID === turn.messageID).length, 1)
  assert.equal((await readConsultation(team, opened.id)).phase, "reported")
})

// A post record that no longer parses fails every drive of its consultation at the same read: each
// sweep re-drove it and it stayed paused, so main never got a result.
test("a driver that fails at every drive ends its consultation failed after three, and main hears it once", async (t) => {
  const team = await workspace(t)
  const client = runtime(team)
  client.act.skeptic = async (ctx) => {
    if (ctx.turn.kind !== "discussion") return standard(ctx)
    const [first] = await listPosts(team, ctx.id)
    await writeFile(path.join(team.directory, "council", ctx.id, "posts", `p${String(first.seq).padStart(6, "0")}.json`), "{\"seq\":")
    return { text: "done" }
  }
  const engine = engineFor(team, client)
  const opened = await engine.open({ owner: "ses_main", question: QUESTION })
  await engine.drive(opened.id)
  assert.match((await readConsultation(team, opened.id)).reason, /^Council paused: /)
  for (let sweep = 0; sweep < 4; sweep++) {
    await engine.sweep()
    await engine.drive(opened.id)
  }
  const ended = await readConsultation(team, opened.id)
  assert.equal(ended.phase, "failed")
  assert.ok(ended.finishedAt, "main was told and its members released")
  assert.match(ended.endedReason, /^its driver failed 3 times in a row; last: /)
  assert.deepEqual(engine.events, [{ kind: "failed" }])
  assert.deepEqual(ended.members.map((member) => member.released), [true, true])
  const revision = ended.revision
  await engine.sweep()
  await engine.drive(opened.id)
  assert.equal((await readConsultation(team, opened.id)).revision, revision, "a finished consultation is not driven again")
})

// Turn records that cannot be written (a full disk, say) fail every drive that reaches one. Failed
// drives count only in a row: one that takes a step starts the count again. The third in a row ends the
// consultation failed, keeping what its members had already answered.
test("only failed drives in a row end a consultation failed, and its result keeps the members' answers", async (t) => {
  const team = await workspace(t)
  const writes = { failing: false }
  const store = { ...team, withStoreLock: (action) => team.withStoreLock((transaction) => action({ ...transaction, writeRecord: async (relative, value, options) => {
    if (writes.failing && relative.includes("/turns/")) throw new Error("ENOSPC: no space left on device")
    return transaction.writeRecord(relative, value, options)
  } })) }
  const client = runtime(team, {
    // The disk fills as the first member answers: settling that turn fails, and so does every drive after.
    skeptic: async (ctx) => {
      if (ctx.turn.kind === "opening") {
        await ctx.post({ text: "Walls stop the snake", verdict: "concerns" })
        writes.failing = !writes.seen
        writes.seen = true
        return { text: "done" }
      }
      if (ctx.turn.kind === "discussion") await ctx.post({ text: "B, do walls stop it?", verdict: "concerns" })
      return { text: "done" }
    },
    // Once it has answered in the discussion, the disk fills again.
    glimmer: async (ctx) => {
      await ctx.post(ctx.turn.kind === "opening" ? { text: "It plays", verdict: "support" } : { text: "They do", verdict: "support" })
      if (ctx.turn.kind === "discussion") writes.failing = true
      return { text: "done" }
    },
  })
  const engine = engineFor(store, client)
  const opened = await engine.open({ owner: "ses_main", question: QUESTION })
  const drive = async () => {
    await engine.sweep()
    await engine.drive(opened.id)
    return readConsultation(team, opened.id)
  }
  await engine.drive(opened.id)
  assert.equal((await readConsultation(team, opened.id)).failures, 1)
  assert.equal((await drive()).failures, 2)
  // The disk has room again: the drive settles the openings and takes steps, until the next turn fails.
  writes.failing = false
  const resumed = await drive()
  assert.deepEqual([resumed.phase, resumed.failures], ["discussion", 1], "a drive that took a step starts the count again")
  assert.deepEqual([(await drive()).failures, (await drive()).phase], [2, "failed"])
  const ended = await readConsultation(team, opened.id)
  assert.match(ended.endedReason, /^its driver failed 3 times in a row; last: ENOSPC: no space left on device/)
  assert.deepEqual(ended.result.members.map((member) => [member.name, member.verdict]), [["skeptic", "concerns"], ["glimmer", "support"]], "the members' answers stay in the result")
  assert.deepEqual(engine.events, [{ kind: "failed" }])
  assert.ok(ended.finishedAt)
})
