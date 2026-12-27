import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, readdir, realpath, writeFile, unlink, mkdir, stat, utimes } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { assessGoal, decideProposal, goalLabel, goalSnapshot, goalSummary, loadGoal, proposeGoalChange, recordCheckpoint, recordEvidence, updateGoal } from "../src/goal.js"
import { removeLast } from "./fixtures/remove-last.js"

const goalModule = new URL("../src/goal.js", import.meta.url).href

async function workspace(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-goal-")))
  removeLast(t, directory)
  return directory
}

async function confirmedGoal(directory, criteria = ["Login rejects SQL injection", "Sessions expire after 30 minutes"]) {
  const proposal = await proposeGoalChange(directory, { action: "goal", payload: { statement: "Ship a safe login flow", constraints: ["No new dependencies"], criteria }, reason: "User request", by: "nurel" })
  await decideProposal(directory, proposal.id, { accept: true, by: "user" })
  return loadGoal(directory)
}

const states = async (directory, options) => (await assessGoal(directory, await loadGoal(directory), options)).criteria
  .map((item) => [item.id, item.state, [...(item.stale ?? []).map((file) => `${file.path}:${file.reason}`), ...(item.unknown ?? []).map((file) => `${file.path}:unknown`)]])

test("a first goal is provisional until accepted, a replacement stays pending until accepted, and replacement archives the old goal with monotonic IDs", async (t) => {
  const directory = await workspace(t)
  assert.equal((await loadGoal(directory)).goal, null)
  const first = await proposeGoalChange(directory, { action: "goal", payload: { statement: "Ship a safe login flow", criteria: ["Login rejects SQL injection"] }, reason: "User request", by: "nurel" })
  assert.equal(first.id, "P1")
  assert.equal((await loadGoal(directory)).goal.provisional, true, "with no goal, main's goal applies at once, provisional")
  await decideProposal(directory, "P1", { accept: true, by: "user" })
  const active = await loadGoal(directory)
  assert.deepEqual([active.goal.id, active.criteria.map((item) => [item.id, item.rev, item.text])], ["G1", [["C1", 1, "Login rejects SQL injection"]]])
  assert.equal(await readFile(path.join(directory, ".nurel/.gitignore"), "utf8"), "*\n")
  await proposeGoalChange(directory, { action: "goal", payload: { statement: "Add password reset", criteria: ["Reset links expire"] }, reason: "Next milestone", by: "nurel" })
  assert.equal((await loadGoal(directory)).goal.id, "G1", "a replacement does not change the confirmed goal")
  await decideProposal(directory, "P2", { accept: true, by: "user" })
  const replaced = await loadGoal(directory)
  assert.equal(replaced.goal.id, "G2")
  // The user knows it as the goal it was set under: a restated goal keeps that number and counts revisions.
  assert.equal(goalLabel(active.goal), "G1")
  assert.equal(goalLabel(replaced.goal), "G1 · revised 1×")
  const archived = JSON.parse(await readFile(path.join(directory, ".nurel/goals/archive/G1.json"), "utf8"))
  assert.deepEqual([archived.goal.status, archived.criteria[0].text], ["replaced", "Login rejects SQL injection"])
  await assert.rejects(decideProposal(directory, "P2", { accept: true, by: "user" }), /P2 was already accepted/)
  await assert.rejects(decideProposal(directory, "P9", { accept: true, by: "user" }), /Unknown proposal P9/)
  await assert.rejects(proposeGoalChange(directory, { action: "goal", payload: { statement: "x", criteria: [] }, reason: "r", by: "nurel" }), /1-12 acceptance criteria/)
  await assert.rejects(proposeGoalChange(directory, { action: "goal", payload: { statement: "x", criteria: ["a"] }, reason: " ", by: "nurel" }), /A reason is required/)
})

test("a user-authored goal is confirmed directly, with criteria needed rather than invented acceptance criteria", async (t) => {
  const { setUserGoal } = await import("../src/goal.js")
  const directory = await workspace(t)
  const goal = await setUserGoal(directory, "  Ship a safe login flow  ")
  assert.equal(goal.id, "G1")
  assert.equal(goal.statement, "Ship a safe login flow")
  const ledger = await loadGoal(directory)
  assert.deepEqual(ledger.criteria, [])
  assert.deepEqual(ledger.proposals, [])
  assert.equal(ledger.history.at(-1).by, "user")
  const assessed = await assessGoal(directory, ledger)
  assert.match(goalSnapshot(assessed), /criteria needed/i)
  assert.doesNotMatch(goalSnapshot(assessed), /0\/0 met/)
  assert.equal(goalSummary(assessed).needsCriteria, true)
  const proposal = await proposeGoalChange(directory, { action: "add", payload: { text: "Login rejects injected SQL" }, reason: "Measurable check", by: "nurel" })
  assert.deepEqual((await loadGoal(directory)).criteria, [], "the model still needs user acceptance for its criteria")
  await decideProposal(directory, proposal.id, { accept: true, by: "user" })
  assert.equal((await loadGoal(directory)).criteria[0].id, "C1")
  assert.equal(goalSummary(await assessGoal(directory, await loadGoal(directory))).needsCriteria, false)
})

test("a direct user goal archives its predecessor and closes pending proposals without changing rejected proposals", async (t) => {
  const { setUserGoal } = await import("../src/goal.js")
  const directory = await workspace(t)
  await confirmedGoal(directory)
  const pending = await proposeGoalChange(directory, { action: "add", payload: { text: "Old goal criterion" }, reason: "Old scope", by: "nurel" })
  const rejected = await proposeGoalChange(directory, { action: "finish", reason: "Old completion", by: "nurel" })
  await decideProposal(directory, rejected.id, { accept: false, by: "user" })
  const before = await loadGoal(directory)
  await assert.rejects(setUserGoal(directory, " "), /statement/i)
  await assert.rejects(setUserGoal(directory, "x".repeat(1001)), /1000/)
  assert.deepEqual(await loadGoal(directory), before)
  assert.equal((await setUserGoal(directory, "Ship password reset")).id, "G2")
  const ledger = await loadGoal(directory)
  assert.deepEqual(ledger.criteria, [])
  assert.deepEqual(ledger.checkpoints, [])
  assert.equal(ledger.proposals.find((item) => item.id === pending.id).status, "superseded")
  assert.equal(ledger.proposals.find((item) => item.id === rejected.id).status, "rejected")
  await assert.rejects(decideProposal(directory, pending.id, { accept: true, by: "user" }), /already superseded/)
  const archive = JSON.parse(await readFile(path.join(directory, ".nurel/goals/archive/G1.json"), "utf8"))
  assert.equal(archive.goal.status, "replaced")
  assert.equal(archive.criteria.length, 2)
})

test("proposals are bound to the goal and criterion revision they were made against", async (t) => {
  const directory = await workspace(t)
  await confirmedGoal(directory)
  const fifteen = await proposeGoalChange(directory, { action: "revise", payload: { criterion: "C2", text: "Sessions expire after 15 minutes" }, reason: "User asked", by: "nurel" })
  const ten = await proposeGoalChange(directory, { action: "revise", payload: { criterion: "C2", text: "Sessions expire after 10 minutes" }, reason: "Alternative", by: "nurel" })
  const drop = await proposeGoalChange(directory, { action: "drop", payload: { criterion: "C1" }, reason: "Out of scope", by: "nurel" })
  const finish = await proposeGoalChange(directory, { action: "finish", payload: {}, reason: "Done", by: "nurel" })
  await decideProposal(directory, fifteen.id, { accept: true, by: "user" })
  await assert.rejects(decideProposal(directory, ten.id, { accept: true, by: "user" }), /targets revision 1 of G1\/C2, which is now revision 2; propose it again/)
  await decideProposal(directory, drop.id, { accept: false, by: "user", reason: "Still required" })
  const ledger = await loadGoal(directory)
  assert.deepEqual(ledger.criteria.map((item) => [item.id, item.rev, item.text, item.dropped]), [["C1", 1, "Login rejects SQL injection", false], ["C2", 2, "Sessions expire after 15 minutes", false]])
  assert.match(ledger.history.at(-1).change, /rejected P\d+: drop C1 \(Still required\)/)
  const replacement = await proposeGoalChange(directory, { action: "goal", payload: { statement: "Replacement", criteria: ["Other"] }, reason: "Pivot", by: "nurel" })
  await decideProposal(directory, replacement.id, { accept: true, by: "user" })
  await assert.rejects(decideProposal(directory, finish.id, { accept: true, by: "user" }), /targets goal G1, but the active goal is G2; propose it again/)
})

test("each evidence source supersedes only itself, so a passing review cannot erase a failing test", async (t) => {
  const directory = await workspace(t)
  await confirmedGoal(directory)
  await mkdir(path.join(directory, "src"))
  await writeFile(path.join(directory, "src/auth.js"), "export const login = (db, name) => db.query('SELECT ?', [name])\n")
  const record = (input) => recordEvidence(directory, { criterion: "C1", by: "nurel", source: "attested", summary: "s", files: [], ...input })
  await record({ kind: "test", outcome: "fail", command: "node --test test/auth.test.js" })
  await record({ kind: "review", outcome: "pass", files: ["src/auth.js"] })
  assert.deepEqual((await states(directory))[0], ["C1", "failing", []], "the failing test still stands")
  await record({ kind: "test", outcome: "pass", command: "node --test test/auth.test.js", files: ["src/auth.js"] })
  assert.deepEqual((await states(directory))[0], ["C1", "met", []])
  // Revising a criterion's meaning makes earlier evidence historical.
  const revise = await proposeGoalChange(directory, { action: "revise", payload: { criterion: "C1", text: "Login rejects SQL injection and logs attempts" }, reason: "Scope", by: "nurel" })
  await decideProposal(directory, revise.id, { accept: true, by: "user" })
  assert.deepEqual((await states(directory))[0], ["C1", "open", []])
  await assert.rejects(record({ kind: "test", outcome: "pass", criterion: "C1", goal: "G0" }), /Evidence targets goal G0, but the active goal is G1/)
})

test("inspected files that change, disappear, are swapped with a restored mtime, or cannot be hashed are never reported fresh", async (t) => {
  const directory = await workspace(t)
  await confirmedGoal(directory)
  await mkdir(path.join(directory, "src"))
  await writeFile(path.join(directory, "src/auth.js"), "const a = 1\n")
  await writeFile(path.join(directory, "src/session.js"), "export const ttl = 30\n")
  const evidence = await recordEvidence(directory, { criterion: "C1", kind: "test", outcome: "pass", summary: "auth tests pass", command: "node --test", files: ["src/auth.js", "./src/session.js"], source: "attested", by: "nurel" })
  assert.deepEqual(evidence.files.map((item) => [item.path, item.provenance, item.sha256.length]), [["src/auth.js", "record", 64], ["src/session.js", "record", 64]])
  assert.equal(evidence.goal, "G1")
  assert.equal(evidence.rev, 1)
  assert.deepEqual((await states(directory))[0], ["C1", "met", []])
  // Same size, original mtime restored: content identity still changes.
  const info = await stat(path.join(directory, "src/auth.js"))
  await writeFile(path.join(directory, "src/auth.js"), "const b = 2\n")
  await utimes(path.join(directory, "src/auth.js"), info.atime, info.mtime)
  assert.deepEqual((await states(directory))[0], ["C1", "stale", ["src/auth.js:changed"]])
  await unlink(path.join(directory, "src/session.js"))
  assert.deepEqual((await states(directory))[0], ["C1", "stale", ["src/auth.js:changed", "src/session.js:missing"]])
  await writeFile(path.join(directory, "big.bin"), Buffer.alloc(2048))
  const large = await recordEvidence(directory, { criterion: "C2", kind: "check", outcome: "pass", summary: "checked", files: ["big.bin"], source: "attested", by: "nurel" }, { maxBytes: 1024 })
  assert.deepEqual(large.files, [{ path: "big.bin", sha256: null, provenance: "too-large" }])
  assert.deepEqual((await states(directory, { maxBytes: 1024 }))[1], ["C2", "unverified", ["big.bin:unknown"]], "unhashable evidence never counts as met")
})

test("evidence rejects paths outside the workspace or inside .nurel, missing files and invalid fields", async (t) => {
  const directory = await workspace(t)
  await confirmedGoal(directory)
  const record = (input) => recordEvidence(directory, { criterion: "C1", kind: "test", outcome: "pass", summary: "s", source: "attested", by: "nurel", ...input })
  await assert.rejects(record({ files: ["../outside.js"] }), /outside the workspace/)
  await assert.rejects(record({ files: ["/etc/hosts"] }), /outside the workspace/)
  await assert.rejects(record({ files: [".nurel/goal.json"] }), /\.nurel state cannot be evidence/)
  await assert.rejects(record({ files: ["missing.js"] }), /missing\.js does not exist/)
  await assert.rejects(record({ criterion: "C7", files: [] }), /Unknown criterion C7/)
  await assert.rejects(record({ kind: "vibes", files: [] }), /kind must be test, check, review or manual/)
  await assert.rejects(record({ outcome: "maybe", files: [] }), /outcome must be pass or fail/)
  await assert.rejects(record({ source: "trust-me", files: [] }), /source must be attested or observed/)
})

test("independent processes contending for the ledger never lose an update, and a dead owner's lock is reclaimed", async (t) => {
  const directory = await workspace(t)
  await confirmedGoal(directory)
  const before = (await loadGoal(directory)).revision
  const writers = Array.from({ length: 6 }, (_, index) => spawn(process.execPath, ["--input-type=module", "-e",
    `const { recordCheckpoint } = await import(${JSON.stringify(goalModule)}); for (let i = 0; i < 3; i++) await recordCheckpoint(${JSON.stringify(directory)}, { summary: "writer ${index} step " + i, by: "nurel" })`]))
  const codes = await Promise.all(writers.map(async (child) => (await once(child, "exit"))[0]))
  assert.deepEqual(codes, [0, 0, 0, 0, 0, 0])
  const ledger = await loadGoal(directory)
  assert.equal(ledger.revision, before + 18)
  assert.equal(ledger.checkpoints.length, 18)
  // A lock left by a process that has exited is reclaimed instead of blocking forever.
  const exited = spawn(process.execPath, ["-e", ""])
  await once(exited, "exit")
  await writeFile(path.join(directory, ".nurel/goal.json.lock"), JSON.stringify({ token: "dead", pid: exited.pid }))
  await recordCheckpoint(directory, { summary: "after reclaim", by: "nurel" })
  assert.equal((await loadGoal(directory)).revision, before + 19)
  await Promise.all(Array.from({ length: 5 }, (_, index) => recordCheckpoint(directory, { summary: `more ${index}`, by: "nurel" })))
  assert.equal((await loadGoal(directory)).checkpoints.length, 20, "only recent checkpoints are kept")
  await assert.rejects(updateGoal(directory, () => { throw new Error("rejected change") }), /rejected change/)
  assert.equal((await loadGoal(directory)).revision, before + 24, "a failed change writes nothing")
})

test("a corrupt ledger is refused rather than silently reset, and archiving recovers from an interrupted accept", async (t) => {
  const directory = await workspace(t)
  await confirmedGoal(directory)
  // An accept interrupted after writing a partial archive leaves the proposal pending; accepting again completes it.
  await mkdir(path.join(directory, ".nurel/goals/archive"), { recursive: true })
  await writeFile(path.join(directory, ".nurel/goals/archive/G1.json"), "{ partial")
  const replacement = await proposeGoalChange(directory, { action: "goal", payload: { statement: "Next", criteria: ["One"] }, reason: "r", by: "nurel" })
  await decideProposal(directory, replacement.id, { accept: true, by: "user" })
  assert.equal(JSON.parse(await readFile(path.join(directory, ".nurel/goals/archive/G1.json"), "utf8")).goal.id, "G1")
})

// The damaged ledger's copy in .nurel/damaged, with its bytes.
async function damagedCopy(directory) {
  const names = await readdir(path.join(directory, ".nurel", "damaged"))
  assert.equal(names.length, 1, names.join(", "))
  assert.match(names[0], /^\d+-goal\.json$/)
  return { name: names[0], text: await readFile(path.join(directory, ".nurel", "damaged", names[0]), "utf8") }
}

test("a ledger that is not whole is set aside with its bytes and the goal starts empty, past every archived goal; main and the user are told once", async (t) => {
  const directory = await workspace(t)
  await confirmedGoal(directory)
  const replacement = await proposeGoalChange(directory, { action: "goal", payload: { statement: "Next", criteria: ["One"] }, reason: "r", by: "nurel" })
  await decideProposal(directory, replacement.id, { accept: true, by: "user" })
  await writeFile(path.join(directory, ".nurel/goal.json"), "{ not json")
  const fresh = await loadGoal(directory)
  const copy = await damagedCopy(directory)
  assert.equal(copy.text, "{ not json", "its bytes are kept")
  assert.deepEqual([fresh.goal, fresh.criteria, fresh.proposals], [null, [], []])
  assert.deepEqual(fresh.notice, { main: `The goal ledger was damaged and set aside (kept at .nurel/damaged/${copy.name}); re-establish the goal with workflow_goal_plan.`,
    user: `The goal ledger was damaged and set aside (kept at .nurel/damaged/${copy.name}). Main re-establishes the goal.` })
  // Work goes on: checkpoints and a new goal, which never takes archived G1's file.
  await recordCheckpoint(directory, { summary: "after the set-aside", by: "nurel" })
  const next = await proposeGoalChange(directory, { action: "goal", payload: { statement: "Again", criteria: ["Two"] }, reason: "r", by: "nurel" })
  await decideProposal(directory, next.id, { accept: true, by: "user" })
  assert.equal((await loadGoal(directory)).goal.id, "G2")
  assert.equal(JSON.parse(await readFile(path.join(directory, ".nurel/goals/archive/G1.json"), "utf8")).goal.statement, "Ship a safe login flow", "the archived goal stays")
  const { takeLedgerNotice } = await import("../src/goal.js")
  assert.equal((await takeLedgerNotice(directory)).main, fresh.notice.main)
  assert.equal(await takeLedgerNotice(directory), undefined, "told once")
})

test("a damaged ledger whose goal and criteria are still whole keeps them, without evidence; any damaged criterion starts it empty; a team's log says so", async (t) => {
  const directory = await workspace(t)
  const { teamStore } = await import("../src/team-store.js")
  const { readTeamLog } = await import("../src/team-log.js")
  const store = await teamStore(directory)
  await confirmedGoal(directory)
  const file = path.join(directory, ".nurel/goal.json")
  const whole = JSON.parse(await readFile(file, "utf8"))
  await writeFile(file, JSON.stringify({ ...whole, counters: undefined, criteria: whole.criteria.map((item) => ({ ...item, evidence: [{ id: "E9", broken: true }] })) }))
  const kept = await loadGoal(directory)
  const copy = await damagedCopy(directory)
  assert.deepEqual([kept.goal.id, kept.goal.statement, kept.goal.constraints, kept.goal.status], ["G1", "Ship a safe login flow", ["No new dependencies"], "active"])
  assert.deepEqual(kept.criteria.map((item) => [item.id, item.text, item.rev, item.dropped, item.evidence]),
    [["C1", "Login rejects SQL injection", 1, false, []], ["C2", "Sessions expire after 30 minutes", 1, false, []]])
  assert.equal(kept.notice.main, `The goal ledger was damaged and set aside (kept at .nurel/damaged/${copy.name}); goal G1 and its 2 criteria could still be read and stay, without their evidence or pending proposals: record evidence again and re-establish the rest with workflow_goal_plan.`)
  assert.ok((await readTeamLog(store.directory)).some((entry) => entry.type === "note"
    && entry.detail === `Set aside the goal ledger, which was damaged (it is not a goal ledger); its bytes are kept as .nurel/damaged/${copy.name}. Goal G1 and its criteria could still be read and stay.`))
  // A criterion that is not whole is not clean: nothing of the goal is kept.
  const again = JSON.parse(await readFile(file, "utf8"))
  await writeFile(file, JSON.stringify({ ...again, counters: undefined, criteria: [again.criteria[0], { ...again.criteria[1], text: 42 }] }))
  assert.deepEqual([(await loadGoal(directory)).goal, (await loadGoal(directory)).criteria], [null, []])
})

test("processes that meet one damaged ledger at once set it aside once, and all read the same fresh ledger", { timeout: 30000 }, async (t) => {
  const directory = await workspace(t)
  await confirmedGoal(directory)
  await writeFile(path.join(directory, ".nurel/goal.json"), "{ not json")
  const readers = Array.from({ length: 4 }, () => spawn(process.execPath, ["--input-type=module", "-e",
    `const { loadGoal } = await import(${JSON.stringify(goalModule)}); process.stdout.write(JSON.stringify((await loadGoal(${JSON.stringify(directory)})).notice))`], { stdio: ["ignore", "pipe", "inherit"] }))
  const outputs = await Promise.all(readers.map(async (reader) => {
    const chunks = []
    reader.stdout.on("data", (chunk) => chunks.push(chunk))
    assert.equal((await once(reader, "exit"))[0], 0)
    return Buffer.concat(chunks).toString()
  }))
  const copy = await damagedCopy(directory)
  assert.equal(copy.text, "{ not json")
  assert.deepEqual(new Set(outputs).size, 1, "one fresh ledger, one notice")
  assert.match(outputs[0], new RegExp(`kept at \\.nurel/damaged/${copy.name.replace(".", "\\.")}`))
})

test("a reader without the lock never finds the ledger missing while a damaged one is set aside", async (t) => {
  const directory = await workspace(t)
  await confirmedGoal(directory)
  const file = path.join(directory, ".nurel/goal.json")
  await writeFile(file, "{ not json")
  // Lock-free reads, as loadGoal makes, racing the set-aside: each sees the damaged or the fresh ledger.
  const seen = []
  const settled = loadGoal(directory).finally(() => { seen.done = true })
  while (!seen.done) seen.push(await readFile(file, "utf8").then((text) => text === "{ not json" ? "damaged" : "fresh", (error) => error.code))
  assert.match((await settled).notice.main, /damaged and set aside/)
  assert.deepEqual([...new Set(seen)].filter((item) => !["damaged", "fresh"].includes(item)), [], "never missing")
  assert.equal((await damagedCopy(directory)).text, "{ not json", "the damaged bytes are kept")
})

test("the snapshot names its goal revision, keeps failures and staleness first and labels truncation", async (t) => {
  const directory = await workspace(t)
  assert.equal(goalSnapshot(await assessGoal(directory, await loadGoal(directory))), "")
  await proposeGoalChange(directory, { action: "goal", payload: { statement: "Ship a safe login flow", criteria: ["Login rejects SQL injection"] }, reason: "User request", by: "nurel" })
  assert.match(goalSnapshot(await assessGoal(directory, await loadGoal(directory)), { at: "2026-10-09T06:00:00Z" }),
    /^\[Goal ledger snapshot G1 r\d+ · 2026-10-09T06:00:00Z — call workflow_goal_status for the current state\]\nGoal G1 \(provisional: the user has not confirmed it; its criteria are your plan\): Ship a safe login flow/)
  await decideProposal(directory, "P1", { accept: true, by: "user" })
  for (let index = 0; index < 11; index++)
    await decideProposal(directory, (await proposeGoalChange(directory, { action: "add", payload: { text: `Criterion number ${index} ${"detail ".repeat(12)}` }, reason: "r", by: "nurel" })).id, { accept: true, by: "user" })
  await recordEvidence(directory, { criterion: "C12", kind: "test", outcome: "fail", summary: "fails", command: "node --test", files: [], source: "attested", by: "nurel" })
  await proposeGoalChange(directory, { action: "add", payload: { text: "x".repeat(400) }, reason: "r", by: "nurel" })
  await recordCheckpoint(directory, { summary: "Parameterized the login query", next: "Run auth tests", by: "nurel" })
  const later = new Date(Date.now() + 50 * 60000).toISOString()
  const snapshot = goalSnapshot(await assessGoal(directory, await loadGoal(directory)), { at: later })
  assert.ok(snapshot.length <= 1200, `snapshot is ${snapshot.length} characters`)
  assert.ok(snapshot.startsWith(`[Goal ledger snapshot G1 r`) && snapshot.includes(` · ${later} — call workflow_goal_status for the current state]\nGoal G1: Ship a safe login flow\n`))
  assert.match(snapshot, /Criteria \(0\/12 met\): C12 failing — Criterion number 10/, "failing criteria are listed first")
  assert.match(snapshot, /\(\+\d+ more criteria; see workflow_goal_status\)/)
  assert.match(snapshot, /Awaiting user confirmation: P\d+ add "x{20,}…"/)
  assert.match(snapshot, /Last checkpoint 50 min ago: Parameterized the login query\. Next: Run auth tests\nNo checkpoint for 50 min: record one at the next milestone\.$/)
})

test("status sources explain a failing state, and history trimming keeps only current sources when they exceed the bound", async (t) => {
  const directory = await workspace(t)
  await confirmedGoal(directory)
  const record = (input) => recordEvidence(directory, { criterion: "C1", kind: "check", outcome: "pass", summary: "ok", source: "attested", by: "nurel", files: [], ...input })
  await record({ kind: "test", outcome: "fail", command: "node --test test/auth.test.js", summary: "auth test fails" })
  for (let index = 0; index < 4; index++) await record({ command: `lint ${index}` })
  const criterion = (await assessGoal(directory, await loadGoal(directory))).criteria[0]
  assert.equal(criterion.state, "failing")
  assert.deepEqual([criterion.sources[0].state, criterion.sources[0].command, criterion.sources[0].summary], ["failing", "node --test test/auth.test.js", "auth test fails"])
  for (let index = 0; index < 50; index++) await record({ command: `source ${index}` })
  for (let index = 0; index < 10; index++) await record({ command: `source ${index}`, summary: "rerun" })
  const kept = (await loadGoal(directory)).criteria[0].evidence
  assert.equal(kept.length, 55, "the 55 current sources are kept and superseded reruns are dropped")
  assert.ok(kept.some((item) => item.command === "node --test test/auth.test.js" && item.outcome === "fail"))
})

test("the UI summary counts criterion states and lists proposals awaiting the user", async (t) => {
  const directory = await workspace(t)
  assert.deepEqual(goalSummary(await assessGoal(directory, await loadGoal(directory))), { goal: null, total: 0, needsCriteria: false, done: false, met: 0, failing: 0, stale: 0, unverified: 0, open: 0, blocked: [], pending: [] })
  await confirmedGoal(directory)
  await recordEvidence(directory, { criterion: "C1", kind: "test", outcome: "pass", command: "node --test", summary: "ok", source: "attested", by: "nurel", files: [] })
  await recordEvidence(directory, { criterion: "C2", kind: "test", outcome: "fail", command: "node --test session", summary: "fails", source: "attested", by: "nurel", files: [] })
  await proposeGoalChange(directory, { action: "add", payload: { text: "Audit log" }, reason: "Compliance", by: "nurel" })
  assert.deepEqual(goalSummary(await assessGoal(directory, await loadGoal(directory))), {
    goal: { id: "G1", label: "G1", statement: "Ship a safe login flow", finish: "Finish: Solid" }, total: 2, needsCriteria: false, done: false, met: 1, failing: 1, stale: 0, unverified: 0, open: 0, blocked: [],
    pending: [{ id: "P2", action: "add", text: 'add "Audit log"', reason: "Compliance", by: "nurel" }],
  })
  // Its failing check passes: every main criterion is met, so the goal is done.
  await recordEvidence(directory, { criterion: "C2", kind: "test", outcome: "pass", command: "node --test session", summary: "ok", source: "attested", by: "nurel", files: [] })
  assert.deepEqual(goalSummary(await assessGoal(directory, await loadGoal(directory))).done, true)
})

test("criteria are main unless the user accepts them as secondary; revise may change only the priority", async (t) => {
  const directory = await workspace(t)
  await confirmedGoal(directory)
  const added = await proposeGoalChange(directory, { action: "add", payload: { text: "Docs describe the login flow", priority: "secondary" }, reason: "Nice to have", by: "nurel" })
  await decideProposal(directory, added.id, { accept: true, by: "user" })
  const promoted = await proposeGoalChange(directory, { action: "revise", payload: { criterion: "C2", priority: "secondary" }, reason: "Less urgent", by: "nurel" })
  await decideProposal(directory, promoted.id, { accept: true, by: "user" })
  const ledger = await loadGoal(directory)
  assert.deepEqual(ledger.criteria.map((item) => [item.id, item.priority ?? "main", item.text]),
    [["C1", "main", "Login rejects SQL injection"], ["C2", "secondary", "Sessions expire after 30 minutes"], ["C3", "secondary", "Docs describe the login flow"]])
  await assert.rejects(proposeGoalChange(directory, { action: "add", payload: { text: "x", priority: "urgent" }, reason: "r", by: "nurel" }), /priority is main or secondary/)
  assert.match(goalSnapshot(await assessGoal(directory, ledger)), /C1 open — Login rejects SQL injection · C2 \(secondary\) open/)
})

test("the exact reviewed video stays unverified while pending or disputed, even after a rename or a gallery prune", async (t) => {
  const { superviseTake, readBible, setFinding } = await import("../src/continuity.js")
  const directory = await workspace(t)
  await confirmedGoal(directory, ["Continuous flight", "The file plays"])
  await writeFile(path.join(directory, "opening.mp4"), "take one")
  const review = { criterion: "C1", kind: "review", outcome: "pass", summary: "looks right", files: ["opening.mp4"], source: "attested", by: "nurel" }
  const evidence = await recordEvidence(directory, review)
  await recordEvidence(directory, { ...review, criterion: "C2", kind: "test", command: "npm test" })
  const assess = async () => assessGoal(directory, await loadGoal(directory))
  const shot = { id: "view-1-aaaaaaaa", file: "flight.mp4", frames: ["view-1-aaaaaaaa.png"], sha256: evidence.files[0].sha256, at: Date.now() }
  await superviseTake({ workspace: directory, shot: { ...shot, id: "view-2-bbbbbbbb" } })
  assert.match(goalSnapshot(await assess()), /visual review incomplete/)
  const started = Promise.withResolvers()
  const answer = Promise.withResolvers()
  const job = superviseTake({ workspace: directory, shot, session: "main", reader: { model: "v", ask: () => {
    started.resolve()
    return answer.promise
  } } })
  await started.promise
  const pending = await assess()
  answer.resolve('{"severity":"major","kind":"tracking","what":"The wings disappear."}')
  await job
  assert.deepEqual(pending.criteria.map((item) => item.state), ["unverified", "met"])
  assert.match(goalSnapshot(pending), /continuity review pending/)
  const [finding] = (await readBible(directory)).findings
  const disputed = await assess()
  const repeated = await recordEvidence(directory, review)
  assert.ok(repeated.reviewHold.includes(finding.id))
  assert.equal((await loadGoal(directory)).criteria[0].evidence.at(-1).reviewHold, undefined)
  assert.deepEqual(disputed.criteria.map((item) => item.state), ["unverified", "met"])
  assert.ok(goalSnapshot(disputed).includes(finding.id))
  await setFinding(directory, finding.id, "dismissed")
  assert.equal((await assess()).criteria[0].state, "met")
  await setFinding(directory, finding.id, "open")
  assert.equal((await assess()).criteria[0].state, "unverified")
  await writeFile(path.join(directory, "opening.mp4"), "take two")
  assert.equal((await assess()).criteria[0].state, "stale")
  await recordEvidence(directory, review)
  assert.equal((await assess()).criteria[0].state, "met")
})

test("older video reviews reconcile through the saved MP4 hash without a path match", async (t) => {
  const directory = await workspace(t)
  await confirmedGoal(directory, ["Check an animation"])
  await writeFile(path.join(directory, "final.mp4"), "mp4 version")
  const evidence = await recordEvidence(directory, { criterion: "C1", kind: "review", outcome: "pass", summary: "visible",
    files: ["final.mp4"], source: "attested", by: "nurel" })
  const id = "view-1-aaaaaaaa"
  const folder = path.join(directory, ".nurel")
  await mkdir(path.join(folder, "continuity"), { recursive: true })
  await mkdir(path.join(folder, "screenshots"), { recursive: true })
  await writeFile(path.join(folder, "screenshots", `${id}.json`), JSON.stringify({ version: 1, id, kind: "video", frames: [`${id}.png`],
    file: "first.webm", sha256: "f".repeat(64), mp4Sha256: evidence.files[0].sha256 }))
  await writeFile(path.join(folder, "continuity", "dance.json"), JSON.stringify({ version: 1, plan: "dance", takes: { [id]: { checked: "checked" } },
    findings: [{ id: "F-stop", shot: id, severity: "major", status: "open" }] }))
  const assessed = await assessGoal(directory, await loadGoal(directory))
  assert.equal(assessed.criteria[0].state, "unverified")
  assert.match(goalSnapshot(assessed), /F-stop/)
})
