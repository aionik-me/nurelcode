import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import { teamStore } from "../src/team-store.js"
import { HOST, processMark } from "../src/lock.js"
import { removeLast } from "./fixtures/remove-last.js"
import { openConsultation, readConsultation, listConsultations, updateConsultation, claimDriver, claimTurn, settleTurn, listTurns, publishPost, listPosts,
  answerRequest, repairAnswers, claimCompletion, settleCompletion, reportObjectionID, argumentList, objectionEntry, recordedObjections, textEntry, pruneConsultations } from "../src/council-store.js"

async function store(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-council-store-")))
  removeLast(t, directory)
  return teamStore(directory)
}

const source = { commit: "a".repeat(40), tree: "b".repeat(40), dirty: [], dirtyCount: 0, dirtyDigest: "c".repeat(64) }
const settings = { postsPerMember: 3, stepsPerTurn: 40, sandboxSetup: false }
const member = (name) => ({ name, description: `${name} member`, start: "cold", agent: "council", model: "lan/glm", effort: "default", avatar: null, color: null, snapshot: { member: name }, note: null })
const open = (team, input = {}) => openConsultation(team, { owner: "ses_main", question: "Is the game done?", members: ["skeptic", "glimmer", "sage"].map(member), source, settings, ...input })
const content = (text, extra = {}) => ({ text, verdict: "support", points: [], evidence: [], askLetter: null, request: null, pass: false, ...extra })

async function exitedPid() {
  const child = spawn("true", { stdio: "ignore" })
  await once(child, "exit")
  return child.pid
}

test("openConsultation labels members A, B, C (then AA, AB past Z), keeps the cold brief's context, and names the consultation by kind", async (t) => {
  const team = await store(t)
  const consultation = await open(team, { context: { tasks: [{ id: "task-1", agent: "coder", state: "running", title: "Board" }] } })
  assert.match(consultation.id, /^council-[a-f0-9]{8}$/)
  assert.deepEqual(consultation.members.map((item) => [item.name, item.letter, item.status, item.sessionID]),
    [["skeptic", "A", "pending", null], ["glimmer", "B", "pending", null], ["sage", "C", "pending", null]])
  assert.deepEqual((await readConsultation(team, consultation.id)).context.tasks[0].title, "Board", "what a cold brief is built from is saved")
  assert.equal(consultation.phase, "opening")
  const btw = await open(team, { kind: "btw", members: [member("btw")] })
  assert.match(btw.id, /^btw-[a-f0-9]{8}$/)
  const crowd = await open(team, { members: Array.from({ length: 30 }, (_, index) => member(`m${index}`)) })
  const labels = crowd.members.map((item) => item.letter)
  assert.equal(new Set(labels).size, 30)
  assert.ok(labels.every(Boolean))
  assert.deepEqual([labels[0], labels[25], labels[26], labels[27], labels[29]], ["A", "Z", "AA", "AB", "AD"])
  assert.deepEqual((await readConsultation(team, crowd.id)).members.map((item) => item.letter), labels, "labels are persisted")
  await assert.rejects(readConsultation(team, "council-nothere"), /Unknown consultation/)
  await assert.rejects(readConsultation(team, "../escape"), /Unknown consultation/)
})

test("claimDriver succeeds once and refuses while another live process on this host drives", async (t) => {
  const team = await store(t)
  const consultation = await open(team)
  const claimed = await claimDriver(team, consultation.id)
  assert.equal(claimed.driver.pid, process.pid)
  assert.equal(claimed.driver.host, HOST)
  assert.match(claimed.driver.token, /^[a-f0-9-]{36}$/)
  const child = spawn("sleep", ["30"], { stdio: "ignore" })
  t.after(() => { child.kill("SIGKILL") })
  await once(child, "spawn")
  await updateConsultation(team, consultation.id, (record) => ({ ...record, driver: { pid: child.pid, host: HOST, token: "live", at: Date.now() } }))
  assert.equal(await claimDriver(team, consultation.id), null)
  assert.equal((await readConsultation(team, consultation.id)).driver.token, "live")
})

test("a driver whose process ended on this host is replaced", async (t) => {
  const team = await store(t)
  const consultation = await open(team)
  const pid = await exitedPid()
  await updateConsultation(team, consultation.id, (record) => ({ ...record, driver: { pid, host: HOST, token: "dead", at: 1 } }))
  const claimed = await claimDriver(team, consultation.id)
  assert.notEqual(claimed.driver.token, "dead")
  assert.equal(claimed.driver.pid, process.pid)
})

test("driver identity: a newly claimed council driver records its process mark", async (t) => {
  const team = await store(t)
  const consultation = await open(team)
  const claimed = await claimDriver(team, consultation.id)
  assert.ok(processMark().boot && processMark().machine, "the fixture needs boot and machine identity")
  for (const [key, value] of Object.entries(processMark())) assert.equal(claimed.driver[key], value)
})

test("driver identity: a prior-boot driver cannot be kept alive by a reused live pid", async (t) => {
  const team = await store(t)
  const consultation = await open(team)
  const driver = await liveDriver(t)
  assert.ok(driver.boot && driver.machine, "the fixture needs boot and machine identity")
  await updateConsultation(team, consultation.id, (record) => ({ ...record, driver: { ...driver, boot: `prior-${driver.boot}`.slice(0, 64) } }))
  const turn = await claimTurn(team, consultation.id, { member: "skeptic", kind: "opening", text: "Frozen question", driver: driver.token })
  const dispatched = await settleTurn(team, consultation.id, turn.n, driver.token, { status: "dispatched" })
  const claimed = await claimDriver(team, consultation.id)
  assert.ok(claimed, "the original owner ended in the previous boot")
  assert.equal(claimed.driver.pid, process.pid)
  assert.notEqual(claimed.driver.token, driver.token)
  assert.deepEqual(await listTurns(team, consultation.id), [dispatched], "claiming the driver settles no unfinished member turn")
  await assert.rejects(settleTurn(team, consultation.id, turn.n, driver.token, { status: "posted" }), /driven elsewhere/)
  assert.equal(process.kill(driver.pid, 0), true, "the unrelated process using the pid stays alive")
})

test("driver identity: process start distinguishes reused pids only where the kernel exposes it", async (t) => {
  const team = await store(t)
  const consultation = await open(team)
  const driver = await liveDriver(t)
  assert.ok(driver.boot && driver.machine, "the fixture needs boot and machine identity")
  await updateConsultation(team, consultation.id, (record) => ({ ...record, driver: { ...driver, start: (driver.start ?? 0) + 1 } }))
  assert.equal(Boolean(await claimDriver(team, consultation.id)), Number.isSafeInteger(driver.start),
    "without kernel start ticks, the live pid remains uncertain and stays held")
  assert.equal(process.kill(driver.pid, 0), true)
})

test("driver identity: a driver of another machine stays held when its pid is absent here", async (t) => {
  const team = await store(t)
  const consultation = await open(team)
  assert.ok(processMark().machine, "the fixture needs machine identity")
  const driver = { pid: await exitedPid(), host: HOST, ...processMark(), machine: processMark().machine === "f".repeat(32) ? "e".repeat(32) : "f".repeat(32), token: "foreign", at: 1 }
  const before = await updateConsultation(team, consultation.id, (record) => ({ ...record, driver }))
  assert.equal(await claimDriver(team, consultation.id), null)
  assert.deepEqual(await readConsultation(team, consultation.id), before)
})

test("driver identity: an unreadable machine identity never proves the driver ended", async (t) => {
  const team = await store(t)
  const consultation = await open(team)
  const pid = await exitedPid()
  const before = await updateConsultation(team, consultation.id, (record) => ({ ...record,
    driver: { pid, host: HOST, ...processMark(), machine: "damaged-machine", token: "unknown", at: 1 } }))
  assert.equal(await claimDriver(team, consultation.id), null)
  assert.deepEqual(await readConsultation(team, consultation.id), before)
})

test("driver identity: a live legacy driver without a process mark stays held", async (t) => {
  const team = await store(t)
  const consultation = await open(team)
  const live = await liveDriver(t)
  const before = await updateConsultation(team, consultation.id, (record) => ({ ...record,
    driver: { pid: live.pid, host: live.host, token: live.token, at: live.at } }))
  assert.equal(await claimDriver(team, consultation.id), null)
  assert.deepEqual(await readConsultation(team, consultation.id), before)
})

test("driver identity: an unknown boot without a start mark cannot displace a live driver", async (t) => {
  const team = await store(t)
  const consultation = await open(team)
  const live = await liveDriver(t)
  const before = await updateConsultation(team, consultation.id, (record) => ({ ...record,
    driver: { pid: live.pid, host: live.host, machine: live.machine, boot: "?", token: live.token, at: live.at } }))
  assert.equal(await claimDriver(team, consultation.id), null)
  assert.deepEqual(await readConsultation(team, consultation.id), before)
})

async function liveDriver(t) {
  const child = spawn(process.execPath, ["--input-type=module", "-e",
    `import { HOST, processMark } from ${JSON.stringify(new URL("../src/lock.js", import.meta.url).href)}; console.log(JSON.stringify({ pid: process.pid, host: HOST, ...processMark(), token: "old-driver", at: Date.now() })); setInterval(() => {}, 1000)`],
  { stdio: ["ignore", "pipe", "inherit"] })
  const closed = once(child, "close")
  t.after(async () => { child.kill("SIGTERM"); await closed })
  const output = createInterface({ input: child.stdout })
  const [line] = await once(output, "line", { signal: AbortSignal.timeout(5000) })
  output.close()
  return JSON.parse(line)
}

test("a driver on another host is never taken over, and a finished or cancelled consultation is never driven again", async (t) => {
  const team = await store(t)
  const consultation = await open(team)
  await updateConsultation(team, consultation.id, (record) => ({ ...record, driver: { pid: process.pid, host: "elsewhere.invalid", token: "remote", at: 1 } }))
  assert.equal(await claimDriver(team, consultation.id), null)
  const cancelled = await open(team)
  await updateConsultation(team, cancelled.id, (record) => ({ ...record, phase: "cancelled" }))
  assert.equal(await claimDriver(team, cancelled.id), null)
  // A consultation that ended but has not yet told main or cleaned up is driven once more for that.
  const reported = await open(team)
  await updateConsultation(team, reported.id, (record) => ({ ...record, phase: "reported" }))
  assert.ok(await claimDriver(team, reported.id))
  await updateConsultation(team, reported.id, (record) => ({ ...record, finishedAt: Date.now() }))
  assert.equal(await claimDriver(team, reported.id), null)
})

test("claimTurn numbers turns with a fresh native message id each, only for the current driver, and never after the phase ends", async (t) => {
  const team = await store(t)
  const consultation = await open(team)
  const driver = (await claimDriver(team, consultation.id)).driver.token
  const first = await claimTurn(team, consultation.id, { member: "skeptic", kind: "opening", text: "Question one", driver })
  const second = await claimTurn(team, consultation.id, { member: "glimmer", kind: "opening", text: "Question one", driver })
  assert.deepEqual([first.n, second.n], [1, 2])
  assert.match(first.messageID, /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
  assert.notEqual(first.messageID, second.messageID)
  assert.deepEqual([first.status, first.postSeq, first.text, first.reminder], ["claimed", null, "Question one", false])
  assert.deepEqual((await listTurns(team, consultation.id)).map((turn) => turn.n), [1, 2])
  await assert.rejects(claimTurn(team, consultation.id, { member: "sage", kind: "opening", text: "x", driver: "stale" }), /driven elsewhere/)
  await updateConsultation(team, consultation.id, (record) => ({ ...record, phase: "reported" }))
  await assert.rejects(claimTurn(team, consultation.id, { member: "sage", kind: "opening", text: "x", driver }), /has ended/)
})

test("publishPost gives a turn one post, decided by the posts that name it; main's investigation answers have no turn", async (t) => {
  const team = await store(t)
  const consultation = await open(team)
  const driver = (await claimDriver(team, consultation.id)).driver.token
  const turn = await claimTurn(team, consultation.id, { member: "skeptic", kind: "opening", text: "Q", driver })
  await settleTurn(team, consultation.id, turn.n, driver, { status: "dispatched" })
  const post = await publishPost(team, consultation.id, { member: "skeptic", kind: "opening", turn: turn.n, content: content("It loads") })
  assert.deepEqual([post.seq, post.turn, post.member, post.text], [1, 1, "skeptic", "It loads"])
  assert.equal((await listTurns(team, consultation.id))[0].postSeq, 1)
  await assert.rejects(publishPost(team, consultation.id, { member: "skeptic", kind: "opening", turn: turn.n, content: content("Again") }), /one post per turn/)
  const other = await claimTurn(team, consultation.id, { member: "glimmer", kind: "opening", text: "Q", driver })
  await assert.rejects(publishPost(team, consultation.id, { member: "skeptic", kind: "opening", turn: other.n, content: content("Not mine") }), /one post per turn/)
  // A crash between the post and the turn's hint leaves a post the turn does not show.
  await settleTurn(team, consultation.id, turn.n, driver, { postSeq: null })
  await assert.rejects(publishPost(team, consultation.id, { member: "skeptic", kind: "opening", turn: turn.n, content: content("Replayed") }), /one post per turn/)
  const answer = await publishPost(team, consultation.id, { member: null, kind: "investigation", content: { text: "Main checked the import path" } })
  assert.deepEqual([answer.seq, answer.turn, answer.member], [2, null, null])
  await settleTurn(team, consultation.id, other.n, driver, { status: "no-post" })
  await assert.rejects(publishPost(team, consultation.id, { member: "glimmer", kind: "opening", turn: other.n, content: content("Late") }), /one post per turn/, "a settled turn takes no post")
  assert.deepEqual((await listPosts(team, consultation.id)).map((item) => item.seq), [1, 2])
  await updateConsultation(team, consultation.id, (record) => ({ ...record, phase: "failed" }))
  await assert.rejects(publishPost(team, consultation.id, { member: null, kind: "investigation", content: { text: "late" } }), /has ended/)
})

test("concurrent posts from different members get different sequence numbers", async (t) => {
  const team = await store(t)
  const consultation = await open(team)
  const driver = (await claimDriver(team, consultation.id)).driver.token
  const turns = await Promise.all(["skeptic", "glimmer"].map((name) => claimTurn(team, consultation.id, { member: name, kind: "opening", text: "Q", driver })))
  const posts = await Promise.all(turns.map((turn) => publishPost(team, consultation.id, { member: turn.member, kind: "opening", turn: turn.n, content: content(`From ${turn.member}`) })))
  assert.deepEqual(posts.map((post) => post.seq).toSorted(), [1, 2])
})

test("settleTurn and driver updates are fenced: a stale token or an ended consultation is refused", async (t) => {
  const team = await store(t)
  const consultation = await open(team)
  const driver = (await claimDriver(team, consultation.id)).driver.token
  const turn = await claimTurn(team, consultation.id, { member: "skeptic", kind: "opening", text: "Q", driver })
  await assert.rejects(settleTurn(team, consultation.id, turn.n, "stale", { status: "dispatched" }), /driven elsewhere/)
  await assert.rejects(updateConsultation(team, consultation.id, (record) => ({ ...record, phase: "discussion" }), { driver: "stale" }), /driven elsewhere/)
  assert.equal((await updateConsultation(team, consultation.id, (record) => ({ ...record, phase: "discussion" }), { driver })).phase, "discussion")
  // Cancelling replaces the driver: the old driver's late results change nothing.
  await updateConsultation(team, consultation.id, (record) => ({ ...record, phase: "cancelled", driver: null }))
  await assert.rejects(settleTurn(team, consultation.id, turn.n, driver, { status: "posted" }), /driven elsewhere/)
  await assert.rejects(updateConsultation(team, consultation.id, (record) => ({ ...record, phase: "closing" }), { driver }), /driven elsewhere/)
  const reported = await open(team)
  const token = (await claimDriver(team, reported.id)).driver.token
  await updateConsultation(team, reported.id, (record) => ({ ...record, phase: "reported" }), { driver: token })
  await assert.rejects(updateConsultation(team, reported.id, (record) => ({ ...record, board: {} }), { driver: token }), /has ended/, "the current driver too")
  await assert.rejects(settleTurn(team, reported.id, 1, token, { status: "posted" }), /has ended/)
  const ending = await updateConsultation(team, reported.id, (record) => record.phase === "reported" ? undefined : { ...record, phase: "failed" }, { driver: token, ending: true })
  assert.equal(ending.phase, "reported", "the ending transition checks the phase itself")
})

test("a turn's reason reaches its member once and remains fenced", async (t) => {
  const team = await store(t)
  const consultation = await open(team)
  const driver = (await claimDriver(team, consultation.id)).driver.token
  const turn = await claimTurn(team, consultation.id, { member: "skeptic", kind: "opening", text: "Q", driver })
  const reason = "A's server is retrying (1/2)"
  await settleTurn(team, consultation.id, turn.n, driver, { reason })
  const recorded = await readConsultation(team, consultation.id)
  assert.equal(recorded.members.find((member) => member.name === "skeptic").reason, reason)
  await settleTurn(team, consultation.id, turn.n, driver, { reason })
  assert.deepEqual(await readConsultation(team, consultation.id), recorded, "the same observation causes no record rewrite or revision")
  await assert.rejects(settleTurn(team, consultation.id, turn.n, "stale", { reason: "replace it" }), /driven elsewhere/)
  assert.equal((await listTurns(team, consultation.id))[0].reason, reason)
})

test("claimCompletion claims a completion key once", async (t) => {
  const team = await store(t)
  const key = "d".repeat(64)
  const first = await claimCompletion(team, key)
  assert.equal(first.claimed, true)
  assert.equal(first.record.status, "opening")
  const second = await claimCompletion(team, key)
  assert.equal(second.claimed, false)
  assert.deepEqual(second.record, first.record)
  const consultation = "council-0a1b2c3d"
  await settleCompletion(team, key, consultation)
  assert.deepEqual([(await claimCompletion(team, key)).record.status, (await claimCompletion(team, key)).record.consultation], ["opened", "council-0a1b2c3d"])
  const skipped = "e".repeat(64)
  await claimCompletion(team, skipped)
  await settleCompletion(team, skipped, null, "main's checkout has no Git commit")
  const record = (await claimCompletion(team, skipped)).record
  assert.deepEqual([record.status, record.consultation, record.reason], ["not-started", null, "main's checkout has no Git commit"], "a key that never got a check says why, and stays claimed")
})

test("listConsultations returns newest first and skips folders that are not consultations", async (t) => {
  const team = await store(t)
  assert.deepEqual(await listConsultations(team), [])
  const older = await open(team)
  await new Promise((resolve) => setTimeout(resolve, 5))
  const newer = await open(team)
  await mkdir(path.join(team.directory, "council", "notes"), { recursive: true })
  await mkdir(path.join(team.directory, "council", "council-zzzzzzzz"), { recursive: true })
  assert.deepEqual((await listConsultations(team)).map((item) => item.id), [newer.id, older.id])
  // An unreadable record fails the list, unless the caller takes it apart: then it is left out and named.
  await mkdir(path.join(team.directory, "council", "council-0badc0de"), { recursive: true })
  await writeFile(path.join(team.directory, "council", "council-0badc0de", "consultation.json"), "{ cut off")
  await assert.rejects(listConsultations(team))
  const damaged = []
  assert.deepEqual((await listConsultations(team, { damaged: (id, error) => damaged.push([id, error instanceof Error]) })).map((item) => item.id), [newer.id, older.id])
  assert.deepEqual(damaged, [["council-0badc0de", true]])
})

test("a finished consultation is read from disk once while its file is unchanged; an open one every time", async (t) => {
  const team = await store(t)
  const reads = []
  const counted = { ...team, records: (folder) => ({ ...team.records(folder), read: (name) => { reads.push(folder); return team.records(folder).read(name) } }) }
  const done = await open(team)
  const running = await open(team)
  await updateConsultation(team, done.id, (record) => ({ ...record, phase: "reported", finishedAt: Date.now() }))
  for (const _ of [1, 2, 3]) assert.deepEqual((await listConsultations(counted)).map((item) => item.id).toSorted(), [done.id, running.id].toSorted())
  assert.deepEqual([reads.filter((folder) => folder.endsWith(done.id)).length, reads.filter((folder) => folder.endsWith(running.id)).length], [1, 3])
  await updateConsultation(team, done.id, (record) => ({ ...record, read: true }))
  assert.equal((await listConsultations(counted)).find((item) => item.id === done.id).read, true, "a change to it is read")
})

test("consultations that ended long ago with every member released are pruned; recent, open or holding ones stay", async (t) => {
  const team = await store(t)
  const day = 24 * 60 * 60 * 1000
  // Its last change dates it (a cancelled one is never finished); written as it would be that long ago.
  const aged = async (days, change) => {
    const consultation = await open(team)
    await publishPost(team, consultation.id, { member: "skeptic", kind: "opening", content: content("an opening") })
    await team.withStoreLock(async (transaction) => {
      const record = await transaction.readRecord(`council/${consultation.id}/consultation.json`)
      await transaction.writeRecord(`council/${consultation.id}/consultation.json`, { ...record, phase: "reported", finishedAt: Date.now() - days * day, updatedAt: Date.now() - days * day,
        members: record.members.map((item) => ({ ...item, released: true })), ...change(record) })
    })
    return consultation.id
  }
  const old = await aged(61, () => ({}))
  const cancelled = await aged(61, () => ({ phase: "cancelled", finishedAt: undefined }))
  const recent = await aged(59, () => ({}))
  const holding = await aged(61, (record) => ({ members: record.members.map((item, index) => ({ ...item, released: index !== 0 })) }))
  const unfinished = await aged(61, () => ({ finishedAt: undefined }))
  const running = (await open(team)).id
  assert.deepEqual((await pruneConsultations(team)).toSorted(), [old, cancelled].toSorted())
  assert.deepEqual((await listConsultations(team)).map((item) => item.id).toSorted(), [recent, holding, unfinished, running].toSorted())
  await assert.rejects(readConsultation(team, old), /Unknown consultation/)
  await assert.rejects(stat(path.join(team.directory, "council", old)), { code: "ENOENT" }, "its posts and turns go with it")
})

test("answerRequest checks, posts and updates in one lock: concurrent replies give one answer", async (t) => {
  const team = await store(t)
  const consultation = await open(team)
  await updateConsultation(team, consultation.id, (record) => ({ ...record, phase: "waiting",
    requests: [{ id: "req-1", member: "skeptic", letter: "A", scope: "src/", question: "Does the import resolve?", status: "open", seq: 3 }] }))
  const change = (record, post) => ({ ...record, phase: "discussion", requests: record.requests.map((item) => item.id === post.answers ? { ...item, status: "answered", answerSeq: post.seq } : item) })
  const results = await Promise.allSettled([1, 2].map((index) => answerRequest(team, consultation.id, { request: "req-1", content: { text: `Answer ${index}` }, change })))
  assert.deepEqual(results.map((result) => result.status).toSorted(), ["fulfilled", "rejected"])
  assert.match(results.find((result) => result.status === "rejected").reason.message, /already answered/)
  const posts = await listPosts(team, consultation.id)
  assert.equal(posts.length, 1)
  assert.deepEqual([posts[0].kind, posts[0].member, posts[0].turn, posts[0].answers], ["investigation", null, null, "req-1"])
  const saved = await readConsultation(team, consultation.id)
  assert.deepEqual([saved.phase, saved.requests[0].status, saved.requests[0].answerSeq], ["discussion", "answered", 1])
  await assert.rejects(answerRequest(team, consultation.id, { request: "req-9", content: { text: "x" }, change }), /Unknown request req-9/)
  await updateConsultation(team, consultation.id, (record) => ({ ...record, phase: "reported" }))
  await assert.rejects(answerRequest(team, consultation.id, { request: "req-1", content: { text: "x" }, change }), /has ended/)
})

test("repairAnswers applies an answer post whose request update a crash lost, once, for the current driver", async (t) => {
  const team = await store(t)
  const consultation = await open(team)
  const driver = (await claimDriver(team, consultation.id)).driver.token
  await updateConsultation(team, consultation.id, (record) => ({ ...record, phase: "waiting",
    requests: [{ id: "req-1", member: "skeptic", letter: "A", scope: "src/", question: "Q", status: "open", seq: 1 }, { id: "req-2", member: "glimmer", letter: "B", scope: "test/", question: "Q2", status: "open", seq: 2 }] }))
  await team.withStoreLock((transaction) => transaction.writeRecord(`council/${consultation.id}/posts/p000001.json`,
    { version: 1, seq: 1, member: null, kind: "investigation", turn: null, answers: "req-1", text: "Answer to req-1: yes", declined: false, at: Date.now() }, { exclusive: true }))
  const change = (record, post) => ({ ...record, phase: "discussion", requests: record.requests.map((item) => item.id === post.answers ? { ...item, status: "answered", answerSeq: post.seq } : item) })
  await assert.rejects(repairAnswers(team, consultation.id, "stale", change), /driven elsewhere/)
  const repaired = await repairAnswers(team, consultation.id, driver, change)
  assert.deepEqual(repaired.requests.map((item) => [item.id, item.status, item.answerSeq ?? null]), [["req-1", "answered", 1], ["req-2", "open", null]])
  assert.equal(repaired.phase, "discussion")
  assert.equal((await repairAnswers(team, consultation.id, driver, change)).revision, repaired.revision, "nothing left to repair")
})

test("a report's objection id is derived from the consultation, the post and its place in the report", () => {
  const id = reportObjectionID("council-0a1b2c3d", 7, 0)
  assert.match(id, /^obj-[a-f0-9]{8}$/)
  assert.equal(reportObjectionID("council-0a1b2c3d", 7, 0), id)
  assert.notEqual(reportObjectionID("council-0a1b2c3d", 7, 1), id)
  assert.notEqual(reportObjectionID("council-0a1b2c3d", 8, 0), id)
})

test("list arguments arrive as lists or as JSON text; anything else is refused, and recorded text objections still read", () => {
  assert.deepEqual(argumentList(["a", "b"], "points", 10, textEntry(500)), ["a", "b"])
  assert.deepEqual(argumentList('["a", "b"]', "points", 10, textEntry(500)), ["a", "b"], "a model's JSON text counts as the list")
  assert.deepEqual(argumentList(undefined, "points", 10, textEntry(500)), [])
  assert.throws(() => argumentList("not json", "points", 10, textEntry(500)), /points must be a list of at most 10 entries/)
  assert.throws(() => argumentList(7, "points", 10, textEntry(500)), /must be a list/)
  assert.throws(() => argumentList([1], "points", 10, textEntry(500)), /points entry 1 must be text/)
  assert.deepEqual(argumentList('[{"text": "Blank canvas", "severity": "high"}, "Tests miss a wall"]', "objections", 5, objectionEntry),
    [{ text: "Blank canvas", severity: "high", evidence: [] }, { text: "Tests miss a wall", severity: "medium", evidence: [] }])
  assert.throws(() => argumentList([{ text: "" }], "objections", 5, objectionEntry), /objections entry 1 needs a text/)
  assert.deepEqual(recordedObjections({ objections: '[{"text": "x", "severity": "low"}]' }), [{ text: "x", severity: "low", evidence: [] }])
  assert.deepEqual(recordedObjections({ objections: [{ text: "y" }, { nope: 1 }] }), [{ text: "y", severity: "medium", evidence: [] }])
  assert.deepEqual(recordedObjections({ objections: '[{"text": "cut off' }), [{ text: '(as the member wrote it) [{"text": "cut off', severity: "medium", evidence: [] }],
    "broken JSON text is kept as one objection")
  assert.deepEqual(recordedObjections({ objections: [{ text: "z", evidence: Array(25).fill("e".repeat(5000)) }] })[0].evidence, Array(20).fill("e".repeat(4000)),
    "recorded evidence is clipped to what an objection holds")
  assert.equal(objectionEntry({ text: "z", evidence: Array(20).fill("e".repeat(4000)) }, "objections entry 1").evidence.length, 20)
  assert.deepEqual(recordedObjections({ objections: "" }), [])
  assert.deepEqual(recordedObjections({}), [])
})
