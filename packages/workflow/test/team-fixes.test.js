import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { prepareTaskCandidate, runGit } from "../src/team-worktree.js"
import { effectiveTaskBase } from "../src/team-base.js"
import { createReviewWorktree } from "../src/team-review-worktree.js"
import { createTaskRunner } from "../src/team-runner.js"
import { createReviewExecution } from "../src/team-review-execution.js"
import { createReviewChecks } from "../src/team-review-checks.js"
import { createTaskFixes } from "../src/team-fixes.js"
import { createTeamBroker } from "../src/team-broker.js"
import { mailStatus, sendMail } from "../src/team-mail.js"
import { registerAdmissionHook } from "../src/team-admission-hooks.js"
import { reviewTask } from "./fixtures/review-task.js"
import { rebaseTask } from "./fixtures/rebase-task.js"
import { fakeGodot } from "./fixtures/fake-godot.js"
import { partsModel } from "./fixtures/glb.js"
import { createTaskRebases } from "../src/team-rebase.js"
import { DEFAULT_RISKY, DEFAULT_TIERS } from "../src/test-tiers.js"

async function fixture(t, { approved = false, complete = true, rebased = false, ...options } = {}) {
  const setup = await reviewTask(t, { testCommand: approved ? "node -e 'process.exit(1)'" : "node --version", ...options })
  if (rebased) {
    setup.rebased = await advanceBase(setup)
    const task = await setup.store.task(setup.task.id)
    const candidate = await prepareTaskCandidate(setup.workspace, task)
    await setup.store.transition(task.id, { revision: task.revision, state: "waiting-review", candidate })
    setup.review = await setup.admissions.request(setup.coordinator, { taskID: task.id, reviewer: "code-review" })
    await createReviewWorktree(setup.workspace, setup.review)
  }
  const runner = createTaskRunner(setup.store)
  const held = await runner.acquire(setup.task.id)
  const original = await runner.admit(held.ticket, { kind: "task", text: setup.task.prompt, system: "Original frozen system\n\nKeep bytes  \n" })
  await runner.bind(await setup.store.actor({ sessionID: setup.task.sessionID, directory: setup.task.worktree }), { partID: original.payload.parts[0].id, messageID: "msg_coder_user" })
  await runner.complete(held.ticket, original.id, { assistantID: "msg_coder_final" })
  await runner.release(held.ticket)
  await setup.state("reviewing")
  const execution = createReviewExecution(setup.store)
  const owned = await execution.acquire(setup.review.id)
  await execution.confirmSession(owned.ticket, { id: "ses_review", directory: setup.review.directory, parentID: setup.coordinator.sessionID, title: `Nurel review ${setup.review.id}` })
  await setup.store.registerReviewer({ sessionID: "ses_review", directory: setup.review.directory, agent: setup.review.reviewer.agent, parentSessionID: setup.coordinator.sessionID })
  const input = await execution.admit(owned.ticket, { text: "Review candidate", system: "Frozen reviewer system", planNotes: false })
  await execution.dispatch(owned.ticket)
  const actor = await setup.store.actor({ sessionID: "ses_review", directory: setup.review.directory })
  await execution.bind(actor, { partID: input.payload.parts[0].id, messageID: "msg_review_user" })
  await execution.verdict(actor, { userID: "msg_review_user", assistantID: "msg_verdict" }, { approved, findings: approved ? "No findings" : "Fix the ownership check in src/api/app.js" })
  if (complete) await execution.complete(owned.ticket, { userID: "msg_review_user", assistantID: "msg_review_final" })
  await execution.release(owned.ticket, { interrupted: !complete })
  const { createTaskFixes } = await import("../src/team-fixes.js")
  return { ...setup, runner, execution, reviewTicket: owned.ticket, fixes: createTaskFixes({ store: setup.store }), original }
}

async function attachBroker(setup) {
  const controls = { busy: false, failPrompt: false, calls: [], messages: [] }
  let broker
  const client = { session: {
    status: async () => ({ data: controls.busy ? { [setup.task.sessionID]: { type: "busy" } } : {} }),
    messages: async (args) => ({ data: controls.messages.slice(-args.query.limit) }),
    prompt: async (args) => {
      controls.calls.push(args)
      const actor = await setup.store.actor({ sessionID: args.path.id, directory: args.query.directory })
      const input = await broker.runner.bind(actor, { partID: args.body.parts[0].id, messageID: args.body.messageID ?? "msg_fix_user" })
      if (controls.failPrompt) { controls.failPrompt = false; throw new Error("Simulated lost fix response") }
      const info = { id: "msg_fix_final", role: "assistant", agent: "nurel-writer", sessionID: args.path.id, parentID: input.messageID,
        providerID: args.body.model.providerID, modelID: args.body.model.modelID, time: { completed: Date.now() }, finish: "stop" }
      controls.messages = [{ info, parts: [{ type: "text", text: "Fix finished" }] }]
      return { data: controls.messages[0] }
    },
  } }
  broker = await createTeamBroker({ workspace: setup.workspace, client, readRegistry: async () => setup.registry,
    systemFor: () => assert.fail("fix rebuilt its original system") })
  return { broker, controls }
}

// Consumer-boundary fixture only: root-authored evidence around actual private
// Git. It does not authorize a publisher to rebase a task during native repairs.
async function advanceBase(setup, { publish = true } = {}) {
  const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
  const task = await setup.store.task(setup.task.id)
  const fromBase = await effectiveTaskBase(setup.workspace, task)
  const object = async (directory) => ({ commit: (await runGit(directory, ["rev-parse", "HEAD"])).toString().trim(), tree: (await runGit(directory, ["rev-parse", "HEAD^{tree}"])).toString().trim() })
  const writerBefore = await object(task.worktree)
  await writeFile(path.join(setup.workspace, "parallel.txt"), "Parallel coder's change\n")
  await setup.git(["add", "parallel.txt"])
  await setup.git(["commit", "-qm", "parallel coder merge"])
  const target = { ...await object(setup.workspace), branch: await setup.git(["symbolic-ref", "--short", "HEAD"]) }
  await runGit(task.worktree, ["-c", "core.editor=true", "rebase", "--onto", target.commit, fromBase.commit])
  const payload = { version: 1, id: `${task.id}-${fromBase.sequence + 1}`, phase: "rebased", operationID: `rebase-${randomUUID().replaceAll("-", "")}`,
    taskID: task.id, snapshotDigest: task.snapshotDigest, sequence: fromBase.sequence + 1, target,
    fromBase: { commit: fromBase.commit, tree: fromBase.tree, receiptID: fromBase.receiptID }, toBase: { commit: target.commit, tree: target.tree },
    priorCandidate: setup.review.candidate, priorReviewID: setup.review.id, verdictDigest: hash({ fixture: "opaque prior verdict" }), checkDigest: hash({ fixture: "opaque prior check" }),
    writerBefore, writerAfter: await object(task.worktree), writeEpoch: task.writeEpoch, publishedAt: Date.now() }
  const receipt = { ...payload, digest: hash(payload) }
  if (publish) await setup.store.records("rebases").publish(`${receipt.id}.json`, receipt)
  return receipt
}

test("a rejection repair on a valid completed base retains the frozen system, scope and budgets", async (t) => {
  const setup = await fixture(t, { rebased: true })
  const before = await setup.store.task(setup.task.id)
  const fix = await setup.fixes.prepare(setup.review.id, "rejection")
  assert.equal(setup.review.baseReceiptID, setup.rebased.id)
  assert.deepEqual(await setup.fixes.inspect(setup.task.id), fix)
  const held = await setup.runner.acquire(setup.task.id)
  t.after(() => setup.runner.release(held.ticket, { interrupted: true }).catch(() => {}))
  await setup.runner.admit(held.ticket, { id: fix.payload.admissionID, kind: "fix", text: fix.payload.text, system: fix.payload.system, planNotes: true })
  assert.equal((await setup.fixes.acknowledge(setup.task.id, fix.payload.admissionID)).status, "admitted")
  const after = await setup.store.task(setup.task.id)
  for (const field of ["sessionID", "snapshotDigest", "snapshot", "deadlineAt", "counters", "baseCommit", "baseTree"]) assert.deepEqual(after[field], before[field])
  assert.equal(after.writeEpoch, before.writeEpoch + 1)
  assert.equal(fix.payload.system, setup.original.payload.system)
  assert.deepEqual(fix.payload.candidate, setup.review.candidate)
})

test("an exact failed v2 check on a completed base authorizes a test repair", async (t) => {
  const setup = await fixture(t, { rebased: true, approved: true })
  await setup.state("approved")
  await setup.state("testing")
  const check = await createReviewChecks({ store: setup.store }).execute(setup.review.id, "test")
  assert.equal(check.version, 2)
  assert.equal(check.baseReceiptID, setup.rebased.id)
  const fix = await setup.fixes.prepare(setup.review.id, "test")
  assert.equal(fix.payload.source, "test")
  assert.deepEqual(await setup.fixes.inspect(setup.task.id), fix)
})

test("a force-moved target invalidates rebased repair provenance before publishing an intent", async (t) => {
  const setup = await fixture(t, { rebased: true })
  await setup.git(["reset", "--hard", setup.task.baseCommit])
  await assert.rejects(setup.fixes.prepare(setup.review.id, "rejection"), /ancestry|base/i)
  const task = await setup.store.task(setup.task.id)
  assert.equal(task.state, "reviewing")
  assert.equal(task.writeEpoch, 0)
  assert.equal((await setup.store.records("fix-intents").list()).length, 0)
})

test("the final repair acknowledgement rechecks a base published after intent inspection", async (t) => {
  const setup = await fixture(t)
  const fix = await setup.fixes.prepare(setup.review.id, "rejection")
  const held = await setup.runner.acquire(setup.task.id)
  t.after(() => setup.runner.release(held.ticket, { interrupted: true }).catch(() => {}))
  await setup.runner.admit(held.ticket, { id: fix.payload.admissionID, kind: "fix", text: fix.payload.text, system: fix.payload.system, planNotes: true })
  const receipt = await advanceBase(setup, { publish: false })
  let inspected = false
  let published = false
  const store = { ...setup.store, records(folder) {
    const records = setup.store.records(folder)
    if (folder !== `admissions/${setup.task.id}`) return records
    return { ...records, async read(name) {
      const record = await records.read(name)
      if (name === `${fix.payload.admissionID}.json`) inspected = true
      return record
    } }
  }, async withStoreLock(action) {
    if (inspected && !published) {
      published = true
      await setup.store.withStoreLock(() => setup.store.records("rebases").publish(`${receipt.id}.json`, receipt))
    }
    return setup.store.withStoreLock(action)
  } }
  const { createTaskFixes } = await import("../src/team-fixes.js")
  await assert.rejects(createTaskFixes({ store }).acknowledge(setup.task.id, fix.payload.admissionID), /base.*changed|effective.*base/i)
  assert.equal(published, true, "The base changed between inspection and final acknowledgement")
  assert.equal((await setup.store.records("fix-intents").read(`${setup.task.id}-${fix.payload.writeEpoch}.json`)).status, "prepared")
})

test("a completed base change invalidates prepared repair lookup and idempotent repair preparation", async (t) => {
  const setup = await fixture(t)
  const fix = await setup.fixes.prepare(setup.review.id, "rejection")
  const before = await setup.store.task(setup.task.id)
  await advanceBase(setup)
  await assert.rejects(setup.fixes.inspect(setup.task.id), /base.*changed|effective.*base/i)
  await assert.rejects(setup.fixes.prepare(setup.review.id, "rejection"), /base.*changed|effective.*base/i)
  assert.deepEqual(await setup.store.task(setup.task.id), before)
  assert.deepEqual(await setup.store.records("fix-intents").read(`${before.id}-${before.writeEpoch}.json`), fix)
})

test("repair acknowledgement cannot admit an old-base intent after its task base changes", async (t) => {
  const setup = await fixture(t)
  const fix = await setup.fixes.prepare(setup.review.id, "rejection")
  const held = await setup.runner.acquire(setup.task.id)
  t.after(() => setup.runner.release(held.ticket, { interrupted: true }).catch(() => {}))
  await setup.runner.admit(held.ticket, { id: fix.payload.admissionID, kind: "fix", text: fix.payload.text, system: fix.payload.system, planNotes: true })
  await advanceBase(setup)
  await assert.rejects(setup.fixes.acknowledge(setup.task.id, fix.payload.admissionID), /base.*changed|effective.*base/i)
  assert.equal((await setup.store.records("fix-intents").read(`${setup.task.id}-${fix.payload.writeEpoch}.json`)).status, "prepared")
})

test("an admitted repair remains historical after its task base changes", async (t) => {
  const setup = await fixture(t)
  const fix = await setup.fixes.prepare(setup.review.id, "rejection")
  const held = await setup.runner.acquire(setup.task.id)
  t.after(() => setup.runner.release(held.ticket, { interrupted: true }).catch(() => {}))
  await setup.runner.admit(held.ticket, { id: fix.payload.admissionID, kind: "fix", text: fix.payload.text, system: fix.payload.system, planNotes: true })
  const admitted = await setup.fixes.acknowledge(setup.task.id, fix.payload.admissionID)
  await advanceBase(setup)
  await assert.rejects(setup.fixes.inspect(setup.task.id), /base.*changed|effective.*base/i)
  assert.deepEqual(await setup.store.records("fix-intents").read(`${setup.task.id}-${fix.payload.writeEpoch}.json`), admitted)
})

test("old-base repair error publication cannot describe the new base even with its original local owner", async (t) => {
  const setup = await fixture(t)
  const fix = await setup.fixes.prepare(setup.review.id, "rejection")
  await advanceBase(setup)
  await assert.rejects(setup.fixes.failure(fix, { kind: "review", ...setup.reviewTicket }, "Stale repair error"), /base.*changed|effective.*base/i)
  assert.equal(await setup.store.records("fix-errors").read(`${setup.task.id}.json`), undefined)
})

test("damaged latest base evidence cannot be bypassed through historical repair lookup", async (t) => {
  const setup = await fixture(t)
  await setup.fixes.prepare(setup.review.id, "rejection")
  const receipt = await advanceBase(setup)
  await setup.store.records("rebases").write(`${receipt.id}.json`, { ...receipt, digest: "0".repeat(64) })
  await assert.rejects(setup.fixes.inspect(setup.task.id), /damaged.*base.*receipt/i)
})

test("a rejected confirmed review publishes one durable fix before clearing its exact candidate", async (t) => {
  const setup = await fixture(t)
  const before = await setup.store.task(setup.task.id)
  const fix = await setup.fixes.prepare(setup.review.id, "rejection")
  const task = await setup.store.task(before.id)
  assert.equal(task.state, "fixing")
  assert.equal(task.writeEpoch, before.writeEpoch + 1)
  assert.equal(task.reviewID, null)
  assert.equal(task.candidate, null)
  assert.deepEqual(fix.payload.candidate, setup.review.candidate)
  assert.equal(fix.payload.reviewID, setup.review.id)
  assert.equal(fix.payload.system, setup.original.payload.system)
  assert.match(fix.payload.text, /ownership check/)
  assert.equal(fix.status, "prepared")
  const recovered = await setup.fixes.inspect(task.id)
  assert.deepEqual(recovered, fix)
  assert.equal((await setup.fixes.prepare(setup.review.id, "rejection")).payload.admissionID, fix.payload.admissionID)
  assert.equal((await setup.store.task(task.id)).writeEpoch, task.writeEpoch)
})

test("an unfinished reviewer cannot authorize a fix even after publishing rejection text", async (t) => {
  const setup = await fixture(t, { complete: false })
  await assert.rejects(setup.fixes.prepare(setup.review.id, "rejection"), /confirmed completed review/)
  assert.equal((await setup.store.task(setup.task.id)).state, "reviewing")
})

test("an approved review never authorizes a rejection fix", async (t) => {
  const setup = await fixture(t, { approved: true })
  await assert.rejects(setup.fixes.prepare(setup.review.id, "rejection"), /rejected verdict/)
  assert.equal((await setup.store.task(setup.task.id)).state, "reviewing")
})

test("a failed real exact-candidate check authorizes a bounded test repair", async (t) => {
  const setup = await fixture(t, { approved: true })
  await setup.state("approved")
  await setup.state("testing")
  const check = await createReviewChecks({ store: setup.store }).execute(setup.review.id, "test")
  assert.equal(check.status, "failed")
  assert.equal(check.verifiedAfter, true)
  const fix = await setup.fixes.prepare(setup.review.id, "test")
  assert.match(fix.payload.text, /Broker-run exact-candidate check failed/)
  assert.equal(fix.payload.source, "test")
  assert.equal((await setup.store.task(setup.task.id)).state, "fixing")
})

// An approval is no content rejection, so approve → gate fails → fix used no review round, and only the
// deadline bounded it. The fixes after failed gate checks are bounded by team.reviewRounds on their own.
test("fixes after failed gate checks are bounded by the task's review rounds", async (t) => {
  const setup = await fixture(t, { approved: true })
  await setup.state("approved")
  await setup.state("testing")
  const check = await createReviewChecks({ store: setup.store }).execute(setup.review.id, "test")
  assert.equal(check.status, "failed")
  const task = await setup.store.task(setup.task.id)
  const { gateFixes } = await import("../src/team-review-accounting.js")
  assert.equal(await gateFixes(setup.store, task), 0)
  // The fixes earlier gate failures already gave its coder, one per round.
  const intents = setup.store.records("fix-intents")
  for (let index = 0; index < task.snapshot.team.reviewRounds; index++)
    await intents.write(`${task.id}-earlier-${index}.json`, { version: 1, status: "admitted", payload: { taskID: task.id, source: index % 2 ? "setup" : "test", writeEpoch: task.writeEpoch } })
  await intents.write(`${task.id}-earlier-rejection.json`, { version: 1, status: "admitted", payload: { taskID: task.id, source: "rejection", writeEpoch: task.writeEpoch } })
  assert.equal(await gateFixes(setup.store, task), task.snapshot.team.reviewRounds, "rejection fixes are review rounds, counted there")
  await assert.rejects(setup.fixes.prepare(setup.review.id, "test"), new RegExp(`Task gate-fix bound reached: its coder already fixed ${task.snapshot.team.reviewRounds} failed merge-gate checks`))
  assert.equal((await setup.store.task(setup.task.id)).state, "testing", "no fix was started")
})

// A Godot game whose script holds BROKEN, which Godot's check fails at res://main.gd:2; its import
// cache ignored and its script's .uid committed.
const GAME = (folder = "") => Object.fromEntries(Object.entries({ ".gitignore": ".godot/\n", "project.godot": "config_version=5\n\n[application]\nrun/main_scene=\"res://main.tscn\"\n",
  "main.tscn": "[gd_scene format=3]\n\n[ext_resource type=\"Script\" path=\"res://main.gd\" id=\"1\"]\n\n[node name=\"Main\" type=\"Node2D\"]\nscript = ExtResource(\"1\")\n",
  "main.gd": "extends Node2D\nBROKEN\n", "main.gd.uid": "uid\n" }).map(([name, content]) => [path.posix.join(folder, name), content]))
const godotEnv = (fake) => ({ ...process.env, NURELCODE_GODOT: fake.executable })
const GODOT_FAILURE = /Godot check of src\/api(?:\/game)? failed: res:\/\/main\.gd:2: .*BROKEN/

test("a Godot check failing where the command passed authorizes a test repair whose input names the Godot errors", async (t) => {
  const fake = await fakeGodot(t)
  const setup = await fixture(t, { approved: true, godot: true, testCommand: "true", candidateFiles: GAME() })
  await setup.state("approved")
  await setup.state("testing")
  const check = await createReviewChecks({ store: setup.store, env: godotEnv(fake) }).execute(setup.review.id, "test")
  assert.deepEqual([check.status, check.result.passed], ["failed", true])
  const fix = await setup.fixes.prepare(setup.review.id, "test")
  assert.match(fix.payload.text, /Command: true\nThe command passed\. /)
  assert.match(fix.payload.text, GODOT_FAILURE)
  assert.equal((await setup.store.task(setup.task.id)).state, "fixing")
})

test("a measured slip into motion on release gives the original coder the tick, units and a focused repair", { timeout: 120000 }, async (t) => {
  const { findGodot } = await import("../src/plugins/godot/install.js")
  if (!await findGodot()) return t.skip("No Godot installed")
  const candidateFiles = { ...GAME(), "main.gd": "extends Node2D\nfunc _physics_process(delta: float):\n    position.x += 10 * delta\n",
    "test/replays.json": JSON.stringify([{ name: "hold still", track: ".", phases: [{ hold: "-", ticks: 3, expect: { peakSpeed: [0, 0.01] } }] }]) }
  const setup = await fixture(t, { approved: true, godot: true, testCommand: "true", candidateFiles })
  await setup.state("approved")
  await setup.state("testing")
  const check = await createReviewChecks({ store: setup.store }).execute(setup.review.id, "test")
  assert.equal(check.status, "failed", JSON.stringify(check.godot))
  const fix = await setup.fixes.prepare(setup.review.id, "test")
  assert.match(fix.payload.text, /hold still.*peakSpeed.*px\/s at tick/)
  assert.match(fix.payload.text, /--replay.*hold still/)
  assert.match(fix.payload.text, /original predictions and tolerances.*rerun the full test/)
  assert.equal((await setup.store.task(setup.task.id)).state, "fixing")
})

test("a Godot failure where a T0 plan ran no command authorizes a test repair", async (t) => {
  const fake = await fakeGodot(t)
  const testing = { version: 1, full: "true", affected: null, smoke: null, lint: null, typecheck: null, risky: DEFAULT_RISKY, docs: ["**/*.md"], tiers: DEFAULT_TIERS }
  const setup = await fixture(t, { approved: true, godot: true, testing, tier: "T0", baseFiles: GAME("src/api/game"), candidateText: "base\n", candidateFiles: { "game/README.md": "# Game\n" } })
  await setup.state("approved")
  await setup.state("testing")
  const check = await createReviewChecks({ store: setup.store, env: godotEnv(fake) }).execute(setup.review.id, "test")
  assert.deepEqual([check.status, check.plan.run, check.result], ["failed", "skip", undefined])
  const fix = await setup.fixes.prepare(setup.review.id, "test")
  assert.match(fix.payload.text, /Command: none \(nothing to run at this tier\)\n/)
  assert.match(fix.payload.text, GODOT_FAILURE)
})

test("a frozen asset over its ceiling authorizes a test repair whose input quotes its numbers, though no command ran", async (t) => {
  const target = { id: "crate", role: "prop", phase: "base", size_m: 1, tris: 150, prims: 1, decodedMB: 0.3, ceiling: { tris: 300, prims: 2, decodedMB: 0.7 }, movers: [], assumptions: [] }
  const setup = await fixture(t, { approved: true, testCommand: "true", assets: { manifestSha: "d".repeat(64), targets: { crate: target }, files: { crate: "src/api/crate.glb" } },
    candidateFiles: { "crate.glb": partsModel([{ name: "Crate", triangles: 1200, size: [1, 1, 1] }]) } })
  await setup.state("approved")
  await setup.state("testing")
  const check = await createReviewChecks({ store: setup.store }).execute(setup.review.id, "test")
  assert.deepEqual([check.status, check.failureKind, check.result], ["failed", "asset", undefined])
  const fix = await setup.fixes.prepare(setup.review.id, "test")
  assert.match(fix.payload.text, /The merge gate's asset check failed on the candidate \(the test command did not run\)\. Fix each failure below against the frozen target; the gate never asks for more detail:\nAsset crate \(src\/api\/crate\.glb\) failed: triangles 1,200 over the ceiling 300 \(target 150\)\n  triangles 1,200 of the 150 target \(800%\), ceiling 300;/)
  assert.doesNotMatch(fix.payload.text, /Command:/)
  assert.equal((await setup.store.task(setup.task.id)).state, "fixing")
})

test("a carried approval whose Godot check fails prepares its repair with the Godot errors", async (t) => {
  const fake = await fakeGodot(t)
  const setup = await rebaseTask(t, { reviewRounds: 1, rebaseReview: "changed", godot: true, testCommand: "true", checkEnv: godotEnv(fake),
    candidateFiles: { ...GAME(), "main.gd": "extends Node2D\n" } })
  assert.equal(setup.check.status, "passed", "the reviewed candidate passed Godot's check")
  // Main gains a script Godot cannot parse, so the identical patch carried onto it fails the check.
  await writeFile(path.join(setup.workspace, "src/api/other.gd"), "extends Node\nBROKEN\n")
  await writeFile(path.join(setup.workspace, "src/api/other.gd.uid"), "uid\n")
  await setup.git(["add", "src/api"])
  await setup.git(["commit", "-qm", "other coder merge"])
  await setup.run((await setup.prepare()).id)
  const publisher = createTaskRebases({ store: setup.store, broker: setup.broker, checks: createReviewChecks({ store: setup.store, env: godotEnv(fake) }) })
  const fixing = await publisher.finishApproval(setup.coordinator, setup.task.id)
  assert.equal(fixing.state, "fixing")
  const intent = await createTaskFixes({ store: setup.store }).inspect(fixing.id)
  assert.match(intent.payload.approvalID, /^approval-[a-f0-9]{32}$/, "the carried approval's own gate authorized it")
  assert.match(intent.payload.text, /Godot check of src\/api failed: res:\/\/other\.gd:2: .*BROKEN/)
})

test("model prose or unconfirmed command failure cannot authorize a test repair", async (t) => {
  const setup = await fixture(t, { approved: true })
  await setup.state("approved")
  await setup.state("testing")
  await assert.rejects(setup.fixes.prepare(setup.review.id, "test"), /verified failed command/)
  const records = setup.store.records(`review-checks/${setup.review.id}`)
  await records.write("test.json", { status: "failed", failureKind: "not-started", detail: "Model says tests failed", verifiedAfter: false })
  await assert.rejects(setup.fixes.prepare(setup.review.id, "test"), /verified failed command/)
  assert.equal((await setup.store.task(setup.task.id)).state, "testing")
})

test("old fix intents cannot reopen a newer editing epoch or survive changed source evidence", async (t) => {
  const setup = await fixture(t)
  const fix = await setup.fixes.prepare(setup.review.id, "rejection")
  const verdicts = setup.store.records("review-verdicts")
  const verdict = await verdicts.read(`${setup.review.id}.json`)
  await verdicts.write(`${setup.review.id}.json`, { ...verdict, findings: "Different findings" })
  await assert.rejects(setup.fixes.inspect(setup.task.id), /source evidence changed/)
  await verdicts.write(`${setup.review.id}.json`, verdict)
  let task = await setup.store.task(setup.task.id)
  task = await setup.store.transition(task.id, { revision: task.revision, state: "waiting-review" })
  task = await setup.store.transition(task.id, { revision: task.revision, state: "fixing" })
  assert.equal(task.writeEpoch, fix.payload.writeEpoch + 1)
  assert.equal(await setup.fixes.inspect(task.id), undefined)
  await assert.rejects(setup.fixes.prepare(setup.review.id, "rejection"), /pointer|candidate|epoch/)
})

test("a crash between intent publication and task transition adopts the same admission ID without reopening early", async (t) => {
  const setup = await fixture(t)
  const failure = { pending: true }
  const store = { ...setup.store, withStoreLock: (action) => setup.store.withStoreLock((transaction) => action({ ...transaction, transition: (id, change) => {
    if (failure.pending && change.state === "fixing") { failure.pending = false; throw new Error("Simulated crash after intent publication") }
    return transaction.transition(id, change)
  } })) }
  const { createTaskFixes } = await import("../src/team-fixes.js")
  const fixes = createTaskFixes({ store })
  await assert.rejects(fixes.prepare(setup.review.id, "rejection"), /Simulated crash/)
  const task = await setup.store.task(setup.task.id)
  assert.equal(task.state, "reviewing")
  assert.equal(task.reviewID, setup.review.id)
  assert.deepEqual(task.candidate, setup.review.candidate)
  assert.equal(await fixes.inspect(task.id), undefined)
  const prior = await setup.store.records("fix-intents").read(`${task.id}-${task.writeEpoch + 1}.json`)
  assert.equal(prior.status, "prepared")
  const recovered = await setup.fixes.prepare(setup.review.id, "rejection")
  assert.equal(recovered.payload.admissionID, prior.payload.admissionID)
  assert.equal((await setup.store.task(task.id)).writeEpoch, task.writeEpoch + 1)
})

test("only its exact prepared fix admission can acknowledge the intent, without resetting budgets", async (t) => {
  const setup = await fixture(t)
  const fix = await setup.fixes.prepare(setup.review.id, "rejection")
  await assert.rejects(setup.fixes.acknowledge(setup.task.id, `admission-${"c".repeat(32)}`), /differs/)
  const before = await setup.store.task(setup.task.id)
  const held = await setup.runner.acquire(setup.task.id)
  await setup.runner.admit(held.ticket, { id: fix.payload.admissionID, kind: "fix", text: fix.payload.text, system: fix.payload.system, planNotes: true })
  const acknowledged = await setup.fixes.acknowledge(setup.task.id, fix.payload.admissionID)
  assert.equal(acknowledged.status, "admitted")
  assert.deepEqual(await setup.fixes.acknowledge(setup.task.id, fix.payload.admissionID), acknowledged)
  const after = await setup.store.task(setup.task.id)
  for (const field of ["sessionID", "snapshotDigest", "deadlineAt", "counters", "writeEpoch"]) assert.deepEqual(after[field], before[field])
  await setup.runner.release(held.ticket, { interrupted: true })
  assert.equal((await setup.fixes.inspect(setup.task.id)).status, "admitted")
})

test("test repair recovers after the failed-state write without repeating its verified command", async (t) => {
  const setup = await fixture(t, { approved: true })
  await setup.state("approved")
  await setup.state("testing")
  const check = await createReviewChecks({ store: setup.store }).execute(setup.review.id, "test")
  const store = { ...setup.store, withStoreLock: (action) => setup.store.withStoreLock((transaction) => action({ ...transaction, transition: (id, change) => {
    if (change.state === "fixing") throw new Error("Simulated crash after tests-failed state")
    return transaction.transition(id, change)
  } })) }
  const { createTaskFixes } = await import("../src/team-fixes.js")
  await assert.rejects(createTaskFixes({ store }).prepare(setup.review.id, "test"), /Simulated crash/)
  const failed = await setup.store.task(setup.task.id)
  assert.equal(failed.state, "tests-failed")
  assert.equal(failed.reviewID, setup.review.id)
  const prior = await setup.store.records("fix-intents").read(`${failed.id}-${failed.writeEpoch + 1}.json`)
  const recovered = await setup.fixes.prepare(setup.review.id, "test")
  assert.equal(recovered.payload.admissionID, prior.payload.admissionID)
  assert.deepEqual(await setup.store.records(`review-checks/${setup.review.id}`).read("test.json"), check)
})

test("concurrent fix drains send one exact native input after the original coder has settled", async (t) => {
  const setup = await fixture(t)
  const fix = await setup.fixes.prepare(setup.review.id, "rejection")
  const { broker, controls } = await attachBroker(setup)
  const before = await setup.store.task(setup.task.id)
  const results = await Promise.all([broker.drainFix(setup.task.id), broker.drainFix(setup.task.id)])
  assert.equal(results.filter((result) => result.started).length, 1)
  assert.equal((await broker.wait(setup.task.id)).error, undefined)
  assert.equal(controls.calls.length, 1)
  assert.equal(controls.calls[0].body.system, undefined, "the fix turn carries no system: the coder's prompt is its original one")
  assert.equal(controls.calls[0].body.parts[0].text, fix.payload.text)
  assert.equal((await setup.fixes.inspect(setup.task.id)).status, "admitted")
  const after = await setup.store.task(setup.task.id)
  for (const field of ["sessionID", "snapshotDigest", "deadlineAt", "counters", "writeEpoch"]) assert.deepEqual(after[field], before[field])
  assert.equal((await broker.drainFix(setup.task.id)).started, false)
  assert.equal(controls.calls.length, 1)
})

test("starting a verified fix does not report queued mail as delivered", async (t) => {
  const setup = await fixture(t)
  const fix = await setup.fixes.prepare(setup.review.id, "rejection")
  const { broker, controls } = await attachBroker(setup)
  const actor = await setup.store.actor(setup.coordinator)
  await sendMail(setup.store, actor, { to: setup.task.id, body: "Check the updated requirement", urgent: true })
  const wake = await broker.wake(setup.task.id, { source: "mail" })
  await broker.wait(setup.task.id)
  assert.equal(wake.delivered, false)
  assert.equal(wake.queued, true)
  assert.match(wake.reason, /fix.*priority/i)
  assert.equal(controls.calls[0].body.parts[0].text.split("\n")[0], fix.payload.text.split("\n")[0])
  assert.equal((await mailStatus(setup.store, { role: "coder", taskID: setup.task.id })).unread, 1)
})

test("broker status surfaces a failed fix drain and clears it after successful admission", async (t) => {
  const setup = await fixture(t)
  const fix = await setup.fixes.prepare(setup.review.id, "rejection")
  const { broker } = await attachBroker(setup)
  await setup.store.records("fix-errors").write(`${setup.task.id}.json`, { taskID: setup.task.id, writeEpoch: fix.payload.writeEpoch,
    admissionID: fix.payload.admissionID, at: Date.now(), detail: "Verified fix could not be drained" })
  assert.equal((await broker.status(setup.coordinator, setup.task.id)).execution.fixError, "Verified fix could not be drained")
  assert.equal((await broker.drainFix(setup.task.id)).started, true)
  await broker.wait(setup.task.id)
  assert.equal((await broker.status(setup.coordinator, setup.task.id)).execution.fixError, undefined)
  assert.equal((await setup.store.records("fix-errors").read(`${setup.task.id}.json`)).detail, null)
})

test("starting a fix cannot clear its drain error before the durable input freezes", async (t) => {
  const setup = await fixture(t)
  await setup.fixes.prepare(setup.review.id, "rejection")
  const { broker } = await attachBroker(setup)
  let fail = true
  t.after(registerAdmissionHook(() => {
    if (fail) { fail = false; throw new Error("Fix note could not freeze") }
  }, { workspace: setup.workspace, key: "fix-error-proof" }))
  await setup.store.records("fix-errors").write(`${setup.task.id}.json`, { taskID: setup.task.id, at: Date.now(), detail: "Prior fix drain failed" })
  await broker.drainFix(setup.task.id)
  assert.match((await broker.wait(setup.task.id)).error, /Fix note could not freeze/)
  assert.equal((await broker.status(setup.coordinator, setup.task.id)).execution.fixError, "Fix note could not freeze")
  await broker.resume(setup.coordinator, setup.task.id)
  assert.equal((await broker.wait(setup.task.id)).error, undefined)
  assert.equal((await broker.status(setup.coordinator, setup.task.id)).execution.fixError, undefined)
})

test("ended tasks retain historical fix evidence without presenting it as an active fix error", async (t) => {
  for (const state of ["cancelled", "timed-out", "failed"]) {
    const setup = await fixture(t)
    await setup.fixes.prepare(setup.review.id, "rejection")
    const { broker } = await attachBroker(setup)
    const errors = setup.store.records("fix-errors")
    await errors.write(`${setup.task.id}.json`, { taskID: setup.task.id, at: Date.now(), detail: "Historical fix failure" })
    const task = await setup.store.task(setup.task.id)
    await setup.store.transition(task.id, { revision: task.revision, state, phase: "ended" })
    assert.equal((await broker.status(setup.coordinator, setup.task.id)).execution.fixError, undefined)
    assert.equal((await errors.read(`${setup.task.id}.json`)).detail, "Historical fix failure")
  }
})

test("legacy, older epoch and submitted fix errors remain historical rather than active", async (t) => {
  const setup = await fixture(t)
  const fix = await setup.fixes.prepare(setup.review.id, "rejection")
  const { broker } = await attachBroker(setup)
  const errors = setup.store.records("fix-errors")
  const legacy = { taskID: setup.task.id, at: Date.now(), detail: "Old cycle drain failure" }
  await errors.write(`${setup.task.id}.json`, legacy)
  assert.equal((await broker.status(setup.coordinator, setup.task.id)).execution.fixError, undefined)
  await errors.write(`${setup.task.id}.json`, { ...legacy, writeEpoch: 0, admissionID: fix.payload.admissionID })
  assert.equal((await broker.status(setup.coordinator, setup.task.id)).execution.fixError, undefined)
  await errors.write(`${setup.task.id}.json`, { ...legacy, writeEpoch: fix.payload.writeEpoch, admissionID: fix.payload.admissionID })
  assert.equal((await broker.status(setup.coordinator, setup.task.id)).execution.fixError, legacy.detail)
  const current = await setup.store.task(setup.task.id)
  await setup.store.transition(current.id, { revision: current.revision, state: "waiting-review", candidate: setup.review.candidate })
  assert.equal((await broker.status(setup.coordinator, setup.task.id)).execution.fixError, undefined)
  assert.equal((await errors.read(`${setup.task.id}.json`)).detail, legacy.detail)
})

test("fix error publication requires the exact current local owner and cannot overwrite a submitted cycle", async (t) => {
  const setup = await fixture(t)
  const fix = await setup.fixes.prepare(setup.review.id, "rejection")
  const owner = { kind: "review", ...setup.reviewTicket }
  assert.equal(await setup.fixes.failure(fix, { ...owner, token: "wrong-owner" }, "Wrong owner"), false)
  assert.equal(await setup.store.records("fix-errors").read(`${setup.task.id}.json`), undefined)
  assert.equal(await setup.fixes.failure(fix, owner, "Current drain failure"), true)
  const current = await setup.store.task(setup.task.id)
  const before = await setup.store.records("fix-errors").read(`${setup.task.id}.json`)
  assert.equal(before.admissionID, fix.payload.admissionID)
  assert.equal(before.writeEpoch, current.writeEpoch)
  await setup.store.transition(current.id, { revision: current.revision, state: "waiting-review", candidate: setup.review.candidate })
  assert.equal(await setup.fixes.failure(fix, owner, "Late old drain failure"), false)
  assert.deepEqual(await setup.store.records("fix-errors").read(`${setup.task.id}.json`), before)
})

test("a prepared fix waits for the old native input and never resumes unknown work automatically", async (t) => {
  const setup = await fixture(t)
  const held = await setup.runner.acquire(setup.task.id)
  const old = await setup.runner.admit(held.ticket, { kind: "finalize", text: "Original coder still finishing", system: setup.original.payload.system })
  const actor = await setup.store.actor({ sessionID: setup.task.sessionID, directory: setup.task.worktree })
  await setup.runner.bind(actor, { partID: old.payload.parts[0].id, messageID: "msg_old_turn" })
  await setup.fixes.prepare(setup.review.id, "rejection")
  const { broker, controls } = await attachBroker(setup)
  assert.equal((await broker.drainFix(setup.task.id)).started, false)
  await setup.runner.release(held.ticket, { interrupted: true })
  assert.equal((await broker.drainFix(setup.task.id)).started, false)
  assert.equal(controls.calls.length, 0)
  const recovered = await setup.runner.acquire(setup.task.id)
  await setup.runner.complete(recovered.ticket, old.id, { assistantID: "msg_old_final" })
  await setup.runner.release(recovered.ticket)
  controls.busy = true
  assert.equal((await broker.drainFix(setup.task.id)).started, false)
  assert.equal(controls.calls.length, 0)
  controls.busy = false
  assert.equal((await broker.drainFix(setup.task.id)).started, true)
  await broker.wait(setup.task.id)
  assert.equal(controls.calls.length, 1)
})

test("a lost fix response requires explicit resume with the same frozen admission", async (t) => {
  const setup = await fixture(t)
  const fix = await setup.fixes.prepare(setup.review.id, "rejection")
  const { broker, controls } = await attachBroker(setup)
  controls.failPrompt = true
  await broker.drainFix(setup.task.id)
  assert.match((await broker.wait(setup.task.id)).error, /lost fix response/)
  assert.match((await broker.status(setup.coordinator, setup.task.id)).execution.fixError, /lost fix response/)
  assert.equal((await broker.drainFix(setup.task.id)).started, false)
  assert.equal(controls.calls.length, 1)
  const input = (await broker.runner.inspect(setup.task.id)).admission
  assert.equal(input.id, fix.payload.admissionID)
  await broker.resume(setup.coordinator, setup.task.id)
  assert.equal((await broker.wait(setup.task.id)).error, undefined)
  assert.equal((await broker.status(setup.coordinator, setup.task.id)).execution.fixError, undefined)
  assert.equal(controls.calls.length, 2)
  assert.deepEqual(controls.calls[1].body.parts, controls.calls[0].body.parts)
  assert.equal(controls.calls[1].body.messageID, input.messageID)
})

test("explicit resume can finish the interrupted original input before its prepared fix starts", async (t) => {
  const setup = await fixture(t)
  const held = await setup.runner.acquire(setup.task.id)
  const old = await setup.runner.admit(held.ticket, { kind: "finalize", text: "Finish the original response", system: setup.original.payload.system })
  const actor = await setup.store.actor({ sessionID: setup.task.sessionID, directory: setup.task.worktree })
  await setup.runner.bind(actor, { partID: old.payload.parts[0].id, messageID: "msg_old_user" })
  await setup.runner.release(held.ticket, { interrupted: true })
  const fix = await setup.fixes.prepare(setup.review.id, "rejection")
  const { broker, controls } = await attachBroker(setup)
  assert.equal((await broker.resume(setup.coordinator, setup.task.id)).started, true)
  assert.equal((await broker.wait(setup.task.id)).error, undefined)
  assert.equal(controls.calls.length, 2)
  assert.equal(controls.calls[0].body.messageID, "msg_old_user")
  assert.equal(controls.calls[0].body.parts[0].id, old.payload.parts[0].id)
  assert.equal(controls.calls[1].body.parts[0].text, fix.payload.text)
  assert.equal((await setup.fixes.inspect(setup.task.id)).status, "admitted")
})

test("explicit resume adopts a dead original claim whose completed input pointer was already cleared", async (t) => {
  const setup = await fixture(t)
  await setup.fixes.prepare(setup.review.id, "rejection")
  const records = setup.store.records("runners")
  const prior = await records.read(`${setup.task.id}.json`)
  assert.equal(prior.activeAdmissionID, null)
  await records.write(`${setup.task.id}.json`, { ...prior, status: "active" })
  const { broker, controls } = await attachBroker(setup)
  assert.equal((await broker.resume(setup.coordinator, setup.task.id)).started, true)
  assert.equal((await broker.wait(setup.task.id)).error, undefined)
  assert.equal(controls.calls.length, 1, "only the new fix is prompted; the completed original is not replayed")
})
