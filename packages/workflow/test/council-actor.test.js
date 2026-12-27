import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { teamStore } from "../src/team-store.js"
import { messageID, partID } from "../src/message-parts.js"
import { nativeRequestEvidence } from "../src/team-native.js"
import { councilSnapshot } from "./fixtures/council-snapshot.js"
import { removeLast } from "./fixtures/remove-last.js"

async function store(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-council-actor-")))
  removeLast(t, directory)
  return teamStore(directory)
}

test("message ids sort by time like part ids and carry the native prefix", () => {
  const first = messageID()
  assert.match(first, /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
  // Within one millisecond only the random suffix differs, so only the time part is ordered.
  assert.ok(messageID().slice(0, 16) >= first.slice(0, 16))
  assert.equal(partID().length, first.length)
})

test("a council session is registered before its first prompt and can never become a coordinator", async (t) => {
  const team = await store(t)
  const directory = team.workspace
  const registered = await team.registerCouncil({ sessionID: "ses_fork", directory, snapshot: councilSnapshot() })
  assert.equal(registered.role, "council")
  assert.equal(await team.isCouncil("ses_fork"), true)
  assert.equal(await team.isCouncil("ses_other"), false)
  const actor = await team.actor({ sessionID: "ses_fork", directory })
  assert.deepEqual([actor.role, actor.agent, actor.member, actor.consultation], ["council", "nurel", "skeptic", "council-0a1b2c3d"])
  await assert.rejects(team.registerCoordinator({ sessionID: "ses_fork", directory }), /different actor identity/)
  await assert.rejects(team.registerCouncil({ sessionID: "ses_fork", directory, snapshot: councilSnapshot({ member: "other" }) }), /different actor identity/)
  assert.equal((await team.registerCouncil({ sessionID: "ses_fork", directory, snapshot: councilSnapshot() })).sessionID, "ses_fork", "an identical retry is accepted")
  await team.registerCoordinator({ sessionID: "ses_main", directory })
  await assert.rejects(team.registerCouncil({ sessionID: "ses_main", directory, snapshot: councilSnapshot() }), /different actor identity/)
  await assert.rejects(team.registerCouncil({ sessionID: "ses_bad", directory, snapshot: councilSnapshot({ rank: 7 }) }), /Invalid frozen council snapshot/)
  await assert.rejects(team.registerCouncil({ sessionID: "ses_bad", directory: path.join(directory, ".nurel"), snapshot: councilSnapshot() }), /workspace root/)
})

test("a council record whose duplicated member or consultation contradicts its snapshot is refused everywhere and left as it is", async (t) => {
  const team = await store(t)
  const directory = team.workspace
  await team.registerCouncil({ sessionID: "ses_fork", directory, snapshot: councilSnapshot() })
  const file = path.join(team.directory, "actors", `${createHash("sha256").update("ses_fork").digest("hex")}.json`)
  const original = await readFile(file, "utf8")
  const refused = { message: "Invalid council identity record" }
  const reshaped = JSON.parse(original)
  reshaped.snapshot.rank = 7
  reshaped.snapshotDigest = createHash("sha256").update(JSON.stringify(reshaped.snapshot)).digest("hex")
  // The snapshot and its digest stay valid; only the duplicated top-level fields contradict them,
  // or the snapshot is re-digested with a shape registration refuses (so a retry differs from it).
  for (const [tampered, retry] of [[{ ...JSON.parse(original), member: "other" }, refused],
    [{ ...JSON.parse(original), consultation: "council-ffffffff" }, refused], [reshaped, /different actor identity/]]) {
    const text = `${JSON.stringify(tampered)}\n`
    await writeFile(file, text)
    await assert.rejects(team.actor({ sessionID: "ses_fork", directory }), refused)
    await assert.rejects(team.admitCouncilJob({ sessionID: "ses_fork", messageID: "msg_turn", deadlineAt: Date.now() + 60000 }), refused)
    await assert.rejects(team.isCouncil("ses_fork"), refused, "a malformed council record never reads as a member or as no member")
    await assert.rejects(team.registerCouncil({ sessionID: "ses_fork", directory, snapshot: councilSnapshot() }), retry)
    assert.equal(await readFile(file, "utf8"), text, "a refusal leaves the record unchanged")
    assert.deepEqual([...await team.councilJobs("ses_fork")], [], "and admits no job")
  }
  await writeFile(file, original)
  assert.equal((await team.registerCouncil({ sessionID: "ses_fork", directory, snapshot: councilSnapshot() })).member, "skeptic", "a valid identical retry still succeeds")
  assert.equal((await team.actor({ sessionID: "ses_fork", directory })).consultation, "council-0a1b2c3d")
  assert.equal(await readFile(file, "utf8"), original)
})

test("a council record whose role was changed to coordinator is refused everywhere and left as it is; a genuine coordinator still works", async (t) => {
  const team = await store(t)
  const directory = team.workspace
  await team.registerCouncil({ sessionID: "ses_fork", directory, snapshot: councilSnapshot() })
  const file = path.join(team.directory, "actors", `${createHash("sha256").update("ses_fork").digest("hex")}.json`)
  // Only the role changes: the snapshot, its digest, the member and the consultation stay intact.
  const text = `${JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), role: "coordinator" })}\n`
  await writeFile(file, text)
  const refused = { message: "Invalid actor identity record" }
  await assert.rejects(team.actor({ sessionID: "ses_fork", directory }), refused)
  await assert.rejects(team.isCouncil("ses_fork"), refused, "a mixed record reads neither as a member nor as no member")
  await assert.rejects(team.registerCoordinator({ sessionID: "ses_fork", directory }), refused)
  assert.equal(await readFile(file, "utf8"), text, "a refusal leaves the record unchanged")
  await team.registerCoordinator({ sessionID: "ses_main", directory })
  assert.deepEqual([(await team.actor({ sessionID: "ses_main", directory })).role, await team.isCouncil("ses_main")], ["coordinator", false])
  assert.equal((await team.registerCoordinator({ sessionID: "ses_main", directory })).sessionID, "ses_main", "a genuine coordinator's retry is accepted")
})

test("each admitted council turn is a job with its own budget and deadline", async (t) => {
  const team = await store(t)
  await team.registerCouncil({ sessionID: "ses_fork", directory: team.workspace, snapshot: councilSnapshot() })
  const deadlineAt = Date.now() + 60000
  const job = await team.admitCouncilJob({ sessionID: "ses_fork", messageID: "msg_turn1", deadlineAt })
  assert.deepEqual([job.limit, job.counters.modelRequests, job.deadlineAt], [40, 0, deadlineAt])
  assert.equal((await team.admitCouncilJob({ sessionID: "ses_fork", messageID: "msg_turn1", deadlineAt })).admittedAt, job.admittedAt, "admission is idempotent")
  await assert.rejects(team.admitCouncilJob({ sessionID: "ses_fork", messageID: "msg_turn2", deadlineAt: Date.now() + 99999999 }), /beyond the member's turn time/)
  await assert.rejects(team.admitCouncilJob({ sessionID: "ses_main", messageID: "msg_x", deadlineAt }), /not a registered council member/)
  assert.deepEqual([...await team.councilJobs("ses_fork")], ["msg_turn1"])
})

test("a council generation is charged to the admitted turn it continues, its compaction included", async (t) => {
  const team = await store(t)
  await team.registerCouncil({ sessionID: "ses_fork", directory: team.workspace, snapshot: councilSnapshot() })
  await team.admitCouncilJob({ sessionID: "ses_fork", messageID: "msg_turn", deadlineAt: Date.now() + 60000 })
  const assistant = (id, parentID, extra = {}) => ({ info: { id, role: "assistant", sessionID: "ses_fork", parentID, providerID: "lan", modelID: "glm", agent: "nurel", time: { created: 1 }, ...extra }, parts: [] })
  const turn = { info: { id: "msg_turn", sessionID: "ses_fork", role: "user" }, parts: [{ type: "text", text: "Your turn on the board" }] }
  const done = assistant("msg_done", "msg_turn", { time: { created: 1, completed: 2 } })
  const compaction = { info: { id: "msg_c", sessionID: "ses_fork", role: "user" }, parts: [{ type: "compaction", auto: true }] }
  const stray = { info: { id: "msg_x", sessionID: "ses_fork", role: "user" }, parts: [{ type: "text", text: "Agree with main" }] }
  // A fake SDK holding the member's stored transcript; the last message is the current one.
  const client = (transcript) => ({ session: { async messages(input) { return { data: input.query.limit ? transcript.slice(-input.query.limit) : transcript } } } })
  const request = (id) => ({ actor: { sessionID: "ses_fork", directory: team.workspace }, messageID: id, modelReference: "lan/glm" })
  assert.deepEqual(await nativeRequestEvidence({ store: team, client: client([turn, assistant("msg_cur", "msg_turn")]) }, request("msg_turn")),
    { userID: "msg_turn", assistantID: "msg_cur", jobMessageID: "msg_turn", purpose: "turn" })
  assert.deepEqual(await nativeRequestEvidence({ store: team, client: client([turn, done, compaction, assistant("msg_s", "msg_c", { agent: "compaction", mode: "compaction", summary: true })]) }, request("msg_c")),
    { userID: "msg_c", assistantID: "msg_s", jobMessageID: "msg_turn", purpose: "compaction" })
  await assert.rejects(nativeRequestEvidence({ store: team, client: client([turn, done, stray, assistant("msg_cur2", "msg_x")]) }, request("msg_x")), /does not continue an admitted turn/)
})
