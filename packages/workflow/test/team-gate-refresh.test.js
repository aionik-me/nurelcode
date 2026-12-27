import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { recordAssetUsed } from "../src/asset-find-gate.js"
import { createReviewRunner } from "../src/team-review-runner.js"
import { createReviewChecks } from "../src/team-review-checks.js"
import { readTaskApproval } from "../src/team-approval.js"
import { createTaskTests } from "../src/team-task-tests.js"
import { bindReviewInput, reviewToolEvidence } from "../src/team-review-input.js"
import { readGateEnvironment } from "../src/team-gate-environment.js"
import { readTeamLog } from "../src/team-log.js"
import { teamStore } from "../src/team-store.js"
import { testingTrust, trustTesting } from "../src/test-tiers.js"
import { runGit } from "../src/team-worktree.js"
import { commandResult } from "./fixtures/command-result.js"
import { partsModel, png } from "./fixtures/glb.js"
import { reviewTask } from "./fixtures/review-task.js"

async function scratchEnv(t) {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-gate-refresh-env-")))
  t.after(() => rm(home, { recursive: true, force: true }))
  return { ...process.env, HOME: home, XDG_STATE_HOME: path.join(home, "state"), XDG_CONFIG_HOME: path.join(home, "config") }
}

async function writeTesting(workspace, settings, env, { trust = true } = {}) {
  await mkdir(path.join(workspace, ".nurel"), { recursive: true })
  await writeFile(path.join(workspace, ".nurel", "testing.json"), `${JSON.stringify(settings, null, 2)}\n`)
  if (trust) await trustTesting(workspace, (await testingTrust(workspace, env)).hash, env)
}

async function directFixture(t, { setupCommand, testCommand = "node --version", reviewRounds = 1, env, assetPolicy = false, assets, candidateFiles = {} } = {}) {
  const setup = await reviewTask(t, { request: false, setupCommand, testCommand, reviewRounds, assetPolicy, assets, candidateFiles })
  setup.registry.specialists["code-review"].enabled = false
  const client = { session: { list: async () => ({ data: [] }), get: async () => ({ data: null }), status: async () => ({ data: {} }),
    abort: async () => ({ data: true }), create: async () => ({ data: null }), messages: async () => ({ data: [] }), prompt: async () => ({ data: null }) } }
  const runner = createReviewRunner({ store: setup.store, client, readRegistry: async () => setup.registry, env,
    discoveryFetch: async () => assert.fail("fixture must not contact a provider") })
  return { ...setup, runner, client }
}

async function reviewFixture(t, { setupCommand, testCommand = "node --version", reviewRounds = 1, env } = {}) {
  const setup = await reviewTask(t, { request: false, setupCommand, testCommand, reviewRounds })
  const native = { sessions: [], messages: [], prompts: 0 }
  const client = { session: {
    async list(request) { return { data: native.sessions.filter((session) => session.directory === request.query.directory) } },
    async get(request) { return { data: native.sessions.find((session) => session.id === request.path.id) } },
    async status() { return { data: {} } },
    async abort() { return { data: true } },
    async create(request) {
      const session = { id: `ses_rev_${native.sessions.length + 1}`, directory: request.query.directory, ...request.body }
      native.sessions.push(session)
      return { data: session }
    },
    async messages(request) {
      const messages = native.messages.filter((message) => message.info.sessionID === request.path.id)
      return { data: request.query?.limit ? messages.slice(-request.query.limit) : messages }
    },
    async prompt(request) {
      native.prompts++
      const output = { message: { id: request.body.messageID ?? `msg_u_${native.prompts}`, role: "user", sessionID: request.path.id,
        model: request.body.model, system: request.body.system }, parts: request.body.parts }
      await bindReviewInput({ store: setup.store, reviewRunner: runner.execution, directory: request.query.directory },
        { sessionID: request.path.id, agent: request.body.agent, model: request.body.model }, output)
      if (!native.messages.some((m) => m.info.id === output.message.id)) native.messages.push({ info: output.message, parts: output.parts })
      const callID = `call_verdict_${native.prompts}`
      const info = { id: `msg_a_${native.prompts}`, role: "assistant", sessionID: request.path.id, parentID: output.message.id,
        agent: request.body.agent, providerID: request.body.model.providerID, modelID: request.body.model.modelID, time: {} }
      native.messages.push({ info, parts: [{ type: "tool", tool: "workflow_review_verdict", callID, state: { status: "running" } }] })
      const actor = await setup.store.actor({ sessionID: request.path.id, directory: request.query.directory })
      const evidence = await reviewToolEvidence({ reviewRunner: runner.execution, client }, actor, { tool: "workflow_review_verdict", callID })
      await runner.execution.verdict(actor, evidence, { approved: true, findings: "Looks good" })
      const final = { info: { ...info, id: `msg_f_${native.prompts}`, time: { completed: Date.now() }, finish: "stop" }, parts: [{ type: "text", text: "Approved" }] }
      native.messages.push(final)
      return { data: final }
    },
  } }
  const runner = createReviewRunner({ store: setup.store, client, readRegistry: async () => setup.registry, env,
    discoveryFetch: async () => assert.fail("fixture must not contact a provider") })
  return { ...setup, runner, client, native }
}

test("L65 17(a): setup failure -> fix project setup -> refresh keeps task ID, approval, candidate, reopens tests-failed, re-materializes checkout, verifies at readTaskApproval, and keeps old receipts readable", { timeout: 60000 }, async (t) => {
  const env = await scratchEnv(t)
  // 1a. Setup fails and leaves a stale untracked file -> invalidated/interrupted -> untrusted testing.json refused ->
  // trusted testing.json refreshes, re-materializes checkout (wiping stale file), passes, verifies at readTaskApproval, keeps old receipt.
  const setup = await directFixture(t, { setupCommand: "node -e \"require('node:fs').writeFileSync('stale-setup.tmp','old'); process.exit(1)\"", reviewRounds: 1, env })
  const started = await setup.runner.direct(setup.coordinator, { taskID: setup.task.id })
  await setup.runner.wait(started.approvalID)
  const failed = await setup.store.task(setup.task.id)
  assert.equal(failed.phase, "interrupted", `expected interrupted after invalidated setup, got ${failed.state}/${failed.phase}: ${failed.lastError}`)

  // Untrusted .nurel/testing.json MUST be refused!
  await writeTesting(setup.workspace, { setup: "node --version" }, env, { trust: false })
  await assert.rejects(setup.runner.refreshEnvironment(setup.coordinator, { taskID: setup.task.id }), /not allowed|trust/i)

  // Trust the updated setup recipe: refresh keeps task ID, approval ID, and candidate!
  await trustTesting(setup.workspace, (await testingTrust(setup.workspace, env)).hash, env)
  const refreshed = await setup.runner.refreshEnvironment(setup.coordinator, { taskID: setup.task.id })
  assert.equal(refreshed.refreshed, true)
  assert.equal(refreshed.taskID, setup.task.id)
  assert.equal(refreshed.subjectID, started.approvalID)
  assert.equal(refreshed.environment.revision, 1)
  assert.equal(refreshed.environment.adopted.setup, "node --version")

  await setup.runner.wait(started.approvalID)
  const ready = await setup.store.task(setup.task.id)
  assert.equal(ready.state, "ready", ready.lastError)
  assert.equal(ready.id, setup.task.id)
  assert.equal(ready.approvalID, started.approvalID)
  assert.deepEqual(ready.candidate, setup.task.candidate)
  // Stale file from the old broken setup must be gone because checkout was re-materialized cleanly.
  const reviewDir = path.join(setup.workspace, ".nurel", "reviews", started.approvalID)
  await assert.rejects(readFile(path.join(reviewDir, "stale-setup.tmp"), "utf8"), { code: "ENOENT" })
  // Old failed/invalidated setup receipt stays readable in gate-environment-checks beside the new environment's receipt.
  const oldSetup = await setup.store.records(`gate-environment-checks/${started.approvalID}`).read("setup-env-0.json")
  assert.ok(["failed", "invalidated"].includes(oldSetup?.status), `expected archived old setup receipt, got ${oldSetup?.status}`)
  // Integration-grade approval verification passes with the refreshed environment digest bound into both setup and test identities.
  const verified = await readTaskApproval(setup.store, ready, { tests: true })
  assert.equal(verified.checks.setup.environmentDigest, refreshed.environment.digest)
  assert.equal(verified.checks.test.environmentDigest, refreshed.environment.digest)
  const notes = (await readTeamLog(setup.store.directory, { task: setup.task.id })).map((row) => row.detail).filter(Boolean)
  assert.ok(notes.some((line) => line.includes("node --version") && line.includes(setup.task.candidate.commit.slice(0, 12))), `expected refresh notice in log, got: ${notes.join(" | ")}`)

  // 1b. Task already in tests-failed on an intact direct approval reopens tests-failed -> approved -> ready on refresh!
  const reopen = await directFixture(t, { setupCommand: "node -e \"process.exit(1)\"", reviewRounds: 1, env })
  const rStart = await reopen.runner.direct(reopen.coordinator, { taskID: reopen.task.id })
  await reopen.runner.wait(rStart.approvalID)
  // Put task into tests-failed on the intact direct approval (as when gateFixes exhausted on setup failure).
  let rTask = await reopen.store.task(reopen.task.id)
  if (rTask.state === "fixing") {
    rTask = await reopen.store.transition(rTask.id, { revision: rTask.revision, state: "running" })
    rTask = await reopen.store.transition(rTask.id, { revision: rTask.revision, state: "waiting-review", candidate: reopen.task.candidate })
    rTask = await reopen.store.transition(rTask.id, { revision: rTask.revision, state: "approved", approvalID: rStart.approvalID, reviewID: null })
  }
  if (rTask.state === "approved") rTask = await reopen.store.transition(rTask.id, { revision: rTask.revision, state: "testing" })
  if (rTask.state === "testing") rTask = await reopen.store.transition(rTask.id, { revision: rTask.revision, state: "tests-failed", lastError: "Broker-run exact-candidate setup failed" })
  assert.equal(rTask.state, "tests-failed")
  await writeTesting(reopen.workspace, { setup: "node --version" }, env)
  const reopened = await reopen.runner.refreshEnvironment(reopen.coordinator, { taskID: reopen.task.id })
  assert.equal(reopened.refreshed, true)
  assert.equal(reopened.state, "approved")
  await reopen.runner.wait(rStart.approvalID)
  assert.equal((await reopen.store.task(reopen.task.id)).state, "ready")
})

test("L65 17(a): artifact allowance refresh lets generated output pass while nested .git, tracked overlap, and symlinks remain strictly refused", { timeout: 60000 }, async (t) => {
  const env = await scratchEnv(t)
  // Setup writes an untracked generated output file build/report.txt; frozen artifacts are empty -> setup invalidates!
  const setup = await directFixture(t, { setupCommand: "node -e \"const fs=require('node:fs'); fs.mkdirSync('build',{recursive:true}); fs.writeFileSync('build/report.txt','ok')\"", env })
  const started = await setup.runner.direct(setup.coordinator, { taskID: setup.task.id })
  await setup.runner.wait(started.approvalID)
  const interrupted = await setup.store.task(setup.task.id)
  assert.equal(interrupted.phase, "interrupted", `expected checkout artifact invalidation, got ${interrupted.state}/${interrupted.phase}: ${interrupted.lastError}`)

  // 1. Artifact pattern overlapping tracked source is refused BEFORE publishing or touching the checkout!
  await writeTesting(setup.workspace, { setup: setup.task.snapshot.team.setup, artifacts: ["src/**"] }, env)
  await assert.rejects(setup.runner.refreshEnvironment(setup.coordinator, { taskID: setup.task.id }), /overlaps tracked source/i)

  // 2. Named generated output path passes!
  await writeTesting(setup.workspace, { setup: setup.task.snapshot.team.setup, artifacts: ["build/**"] }, env)
  const refreshed = await setup.runner.refreshEnvironment(setup.coordinator, { taskID: setup.task.id })
  assert.equal(refreshed.refreshed, true)
  await setup.runner.wait(started.approvalID)
  assert.equal((await setup.store.task(setup.task.id)).state, "ready")

  // 3. Even with build/** allowed, a nested .git directory or escaping symlink under build/ remains strictly refused!
  const nested = await directFixture(t, { setupCommand: "node -e \"const fs=require('node:fs'); fs.mkdirSync('build/sub/.git',{recursive:true}); fs.writeFileSync('build/sub/.git/HEAD','ref: refs/heads/main'); fs.writeFileSync('build/sub/out.txt','nested')\"", env })
  const nestedStart = await nested.runner.direct(nested.coordinator, { taskID: nested.task.id })
  await nested.runner.wait(nestedStart.approvalID)
  await writeTesting(nested.workspace, { setup: nested.task.snapshot.team.setup, artifacts: ["build/**"] }, env)
  await nested.runner.refreshEnvironment(nested.coordinator, { taskID: nested.task.id })
  await nested.runner.wait(nestedStart.approvalID)
  assert.notEqual((await nested.store.task(nested.task.id)).state, "ready", "nested .git must stay refused even inside allowed artifact pattern")

  const linkCase = await directFixture(t, { setupCommand: "node -e \"const fs=require('node:fs'); fs.mkdirSync('build',{recursive:true}); fs.symlinkSync('/etc/hosts','build/leak')\"", env })
  const linkStart = await linkCase.runner.direct(linkCase.coordinator, { taskID: linkCase.task.id })
  await linkCase.runner.wait(linkStart.approvalID)
  await writeTesting(linkCase.workspace, { setup: linkCase.task.snapshot.team.setup, artifacts: ["build/**"] }, env)
  await linkCase.runner.refreshEnvironment(linkCase.coordinator, { taskID: linkCase.task.id })
  await linkCase.runner.wait(linkStart.approvalID)
  assert.notEqual((await linkCase.store.task(linkCase.task.id)).state, "ready", "escaping symlink must stay refused even inside allowed artifact pattern")
})

test("L65 17(a): general test failure and unchanged settings are refused; same-tree legacy coder test pass cannot satisfy a refreshed environment", { timeout: 60000 }, async (t) => {
  const env = await scratchEnv(t)
  // General test failure with clean setup: refresh must be refused even if testing.json setup changes!
  const general = await directFixture(t, { setupCommand: "node --version", testCommand: "node -e \"process.exit(1)\"", env })
  const genStart = await general.runner.direct(general.coordinator, { taskID: general.task.id })
  await general.runner.wait(genStart.approvalID)
  let genTask = await general.store.task(general.task.id)
  if (genTask.state === "fixing") {
    genTask = await general.store.transition(genTask.id, { revision: genTask.revision, state: "running" })
    genTask = await general.store.transition(genTask.id, { revision: genTask.revision, state: "waiting-review", candidate: general.task.candidate })
    genTask = await general.store.transition(genTask.id, { revision: genTask.revision, state: "approved", approvalID: genStart.approvalID, reviewID: null })
    genTask = await general.store.transition(genTask.id, { revision: genTask.revision, state: "testing" })
    genTask = await general.store.transition(genTask.id, { revision: genTask.revision, state: "tests-failed", lastError: "Broker-run exact-candidate checks failed" })
  }
  await writeTesting(general.workspace, { setup: "node -e \"0\"" }, env)
  await assert.rejects(general.runner.refreshEnvironment(general.coordinator, { taskID: general.task.id }), /general test failure|environment failure/i)

  // Same-tree legacy coder workflow_task_test pass cannot satisfy a refreshed environment!
  const coder = await directFixture(t, { setupCommand: null, testCommand: "node --version", env })
  const runTaskTest = createTaskTests({ store: coder.store, env })
  // Record a passing coder test run on the exact same tree under frozen setup=null, artifacts=[]:
  const coderTask = await coder.store.task(coder.task.id)
  const fixing = await coder.store.transition(coderTask.id, { revision: coderTask.revision, state: "fixing", candidate: null })
  const running = await coder.store.transition(fixing.id, { revision: fixing.revision, state: "running" })
  const coderActor = { ...await coder.store.actor({ sessionID: coder.task.sessionID, directory: coder.task.worktree }), writeEpoch: running.writeEpoch }
  const coderRun = await runTaskTest(coderActor)
  assert.equal(coderRun.status, "passed")
  const afterRun = await coder.store.task(coderTask.id)
  await coder.store.transition(afterRun.id, { revision: afterRun.revision, state: "waiting-review", candidate: coderTask.candidate })
  // Now trigger direct gate and simulate an invalidated test check so environment refresh is eligible:
  const direct = await coder.runner.direct(coder.coordinator, { taskID: coder.task.id })
  await coder.runner.wait(direct.approvalID)
  // First gate reused coderRun under the old frozen environment:
  const reusedBefore = await coder.store.records(`review-checks/${direct.approvalID}`).read("test.json")
  assert.ok(reusedBefore?.reused, "sanity: old frozen environment reused coder pass")
  // Now mark an invalidated environment check and refresh to a new setup recipe -> MUST run fresh (reused === undefined)!
  const readyBefore = await coder.store.task(coder.task.id)
  await coder.store.records(`review-checks/${direct.approvalID}`).write("test.json", { ...reusedBefore, status: "invalidated", verifiedAfter: false })
  await coder.store.records("tasks").write(`${readyBefore.id}.json`, { ...readyBefore, state: "testing", phase: "interrupted", lastError: "Review checkout changed" })
  await writeTesting(coder.workspace, { setup: "node --version" }, env)
  const refreshed = await coder.runner.refreshEnvironment(coder.coordinator, { taskID: coder.task.id })
  assert.equal(refreshed.refreshed, true)
  await coder.runner.wait(direct.approvalID)
  const doneTask = await coder.store.task(coder.task.id)
  assert.equal(doneTask.state, "ready", doneTask.lastError)
  const approval = await readTaskApproval(coder.store, doneTask, { tests: true })
  assert.equal(approval.checks.test.reused, undefined, "same-tree legacy coder pass from old environment must NOT satisfy refreshed environment")
  assert.equal(approval.checks.test.environmentDigest, refreshed.environment.digest)
})

test("L65 17(a) interleavings (two stores): active command blocks refresh, stale check cannot clear output or publish, and concurrent refreshes publish one revision", { timeout: 60000 }, async (t) => {
  const env = await scratchEnv(t)
  const setup = await reviewTask(t, { request: false, setupCommand: null, testCommand: "node -e \"require('node:fs').writeFileSync('gen.out','ok')\"" })
  setup.registry.specialists["code-review"].enabled = false
  const store1 = setup.store
  const store2 = await teamStore(setup.workspace)
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  t.after(() => release.resolve())
  const checks1 = createReviewChecks({ store: store1, env, run: async () => {
    entered.resolve()
    await release.promise
    return commandResult()
  } })
  const client = { session: { list: async () => ({ data: [] }), get: async () => ({ data: null }), status: async () => ({ data: {} }),
    abort: async () => ({ data: true }), create: async () => ({ data: null }), messages: async () => ({ data: [] }), prompt: async () => ({ data: null }) } }
  const runner1 = createReviewRunner({ store: store1, client, readRegistry: async () => setup.registry, env, isolated: true,
    discoveryFetch: async () => assert.fail("no provider") })
  const runner2 = createReviewRunner({ store: store2, client, readRegistry: async () => setup.registry, env, isolated: true,
    discoveryFetch: async () => assert.fail("no provider") })
  // Initial direct gate writes untracked gen.out -> test.json invalidated, task stays testing/interrupted.
  const started = await runner1.direct(setup.coordinator, { taskID: setup.task.id })
  await runner1.wait(started.approvalID)
  const afterFail = await store1.task(setup.task.id)
  assert.deepEqual([afterFail.state, afterFail.phase], ["testing", "interrupted"])

  // Interleaving 1A (S303): hold an active persistent running command on store 1 -> store 2's
  // refreshEnvironment MUST refuse to replace the shared checkout while that command is still running!
  const reviewDir = path.join(setup.workspace, ".nurel", "reviews", started.approvalID)
  await rm(path.join(reviewDir, "gen.out"), { force: true })
  const oldRun = checks1.execute(started.approvalID, "test")
  await Promise.race([entered.promise, oldRun.then(() => { throw new Error("oldRun finished before barrier") })])
  await writeTesting(setup.workspace, { setup: null, artifacts: ["gen.out"] }, env)
  await assert.rejects(
    runner2.refreshEnvironment(setup.coordinator, { taskID: setup.task.id }),
    /still running|still active/i,
    "refresh must refuse while a persistent command/test-gate claim on another store is still running",
  )

  // Interleaving 1B (S303): even if a stale old check survived past a reconciled/reset claim and
  // resumes AFTER rev 1 is published, its pre-clearTestOutput environment fence MUST reject BEFORE
  // touching ignored output or publishing passing evidence!
  await store1.records(`review-checks/${started.approvalID}`).remove("test.json")
  await store1.records("test-gates").write("active.json", { version: 1, claims: [] })
  // Interleaving 2: two concurrent refreshes across store 1 and store 2 publish ONE revision and run ONE attempt!
  const [r1, r2] = await Promise.all([
    runner1.refreshEnvironment(setup.coordinator, { taskID: setup.task.id }),
    runner2.refreshEnvironment(setup.coordinator, { taskID: setup.task.id }),
  ])
  assert.equal(r1.environment.digest, r2.environment.digest, "concurrent refreshes across two stores must converge on one environment revision")
  assert.equal(r1.environment.revision, 1)
  assert.equal(Number(r1.adopted === false) + Number(r2.adopted === false), 1, "exactly one caller creates the refresh and launches one attempt")
  await Promise.all([runner1.wait(started.approvalID), runner2.wait(started.approvalID)])
  // Now place an ignored file in the checkout and release oldRun: oldRun MUST reject BEFORE clearTestOutput!
  await writeFile(path.join(reviewDir, ".gitignore"), "keep.ign\n")
  await writeFile(path.join(reviewDir, "keep.ign"), "untouched\n")
  release.resolve()
  await assert.rejects(oldRun, /environment changed|changed before evidence publication|changed during command execution|active exact candidate/i)
  assert.equal(await readFile(path.join(reviewDir, "keep.ign"), "utf8"), "untouched\n", "stale check must NOT clear ignored output after environment changed")
  await rm(path.join(reviewDir, ".gitignore"), { force: true })
  await rm(path.join(reviewDir, "keep.ign"), { force: true })
  const settled = await store1.task(setup.task.id)
  assert.equal(settled.state, "ready", settled.lastError)
  const envRecord = await readGateEnvironment(store1, settled, (await readTaskApproval(store1, settled, { tests: true })).subject)
  assert.equal(envRecord.revision, 1)
})

test("S303: transient checkout recreation failure or process stop after publication is reclaimed on repeat refresh", { timeout: 60000 }, async (t) => {
  const env = await scratchEnv(t)
  const setup = await reviewTask(t, { request: false, setupCommand: "node -e \"process.exit(1)\"", testCommand: "node -e \"process.exit(0)\"" })
  setup.registry.specialists["code-review"].enabled = false
  const client = { session: { list: async () => ({ data: [] }), get: async () => ({ data: null }), status: async () => ({ data: {} }),
    abort: async () => ({ data: true }), create: async () => ({ data: null }), messages: async () => ({ data: [] }), prompt: async () => ({ data: null }) } }
  const runner = createReviewRunner({ store: setup.store, client, readRegistry: async () => setup.registry, env, isolated: true,
    discoveryFetch: async () => assert.fail("no provider") })
  const started = await runner.direct(setup.coordinator, { taskID: setup.task.id })
  await runner.wait(started.approvalID)
  let failed = await setup.store.task(setup.task.id)
  if (failed.state === "approved") failed = await setup.store.transition(failed.id, { revision: failed.revision, state: "testing" })
  if (failed.state === "testing") failed = await setup.store.transition(failed.id, { revision: failed.revision, state: "tests-failed", lastError: "Broker-run exact-candidate setup failed" })
  assert.equal(failed.state, "tests-failed")

  // Make checkout recreation fail transiently (create a branch on the review checkout so rematerializeReviewWorktree refuses it).
  const reviewDir = path.join(setup.workspace, ".nurel", "reviews", started.approvalID)
  const headCommit = (await runGit(reviewDir, ["rev-parse", "HEAD"])).toString("utf8").trim()
  await runGit(reviewDir, ["checkout", "-b", "temp-non-detached"])
  await writeTesting(setup.workspace, { setup: "node --version" }, env)
  await assert.rejects(
    runner.refreshEnvironment(setup.coordinator, { taskID: setup.task.id }),
    /not its registered detached worktree/i,
  )
  // Environment receipt revision 1 was published and old failed setup archived, but recreation failed.
  const publishedEnv = await setup.store.records("gate-environments").read(`${started.approvalID}.json`)
  assert.equal(publishedEnv.revision, 1)
  assert.equal(await setup.store.records(`review-checks/${started.approvalID}`).read("setup.json"), undefined)

  // Restore valid detached checkout, then issue the identical refresh again: MUST reclaim and reach ready!
  await runGit(reviewDir, ["checkout", "--detach", headCommit])
  await runGit(reviewDir, ["branch", "-D", "temp-non-detached"])
  const reclaimed = await runner.refreshEnvironment(setup.coordinator, { taskID: setup.task.id })
  assert.equal(reclaimed.refreshed, true)
  assert.equal(reclaimed.adopted, false, "reclaiming unfinished recreation must take ownership instead of returning adopted: true")
  assert.equal(reclaimed.environment.digest, publishedEnv.digest)
  await runner.wait(started.approvalID)
  const ready = await setup.store.task(setup.task.id)
  assert.equal(ready.state, "ready", ready.lastError)
  const approved = await readTaskApproval(setup.store, ready, { tests: true })
  assert.equal(approved.checks.setup.status, "passed")
  assert.equal(approved.checks.setup.environmentDigest, publishedEnv.digest)
  assert.equal(approved.checks.test.status, "passed")
  assert.equal(approved.checks.test.environmentDigest, publishedEnv.digest)
})

test("S304: repeat identical refresh while replacement gate is already running adopts without aborting it", { timeout: 60000 }, async (t) => {
  const env = await scratchEnv(t)
  const setup = await reviewTask(t, { request: false, setupCommand: "node -e \"process.exit(1)\"", testCommand: "node -e \"process.exit(0)\"" })
  setup.registry.specialists["code-review"].enabled = false
  let setupCount = 0
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  t.after(() => release.resolve())
  const client = { session: { list: async () => ({ data: [] }), get: async () => ({ data: null }), status: async () => ({ data: {} }),
    abort: async () => ({ data: true }), create: async () => ({ data: null }), messages: async () => ({ data: [] }), prompt: async () => ({ data: null }) } }
  const runner = createReviewRunner({
    store: setup.store, client, readRegistry: async () => setup.registry, env, isolated: true,
    discoveryFetch: async () => assert.fail("no provider"),
    run: async (input) => {
      if (input.command.includes("process.exit(1)")) return commandResult(1)
      if (input.command.includes("--version")) {
        setupCount++
        entered.resolve()
        await new Promise((resolve, reject) => {
          if (input.signal?.aborted) return reject(input.signal.reason)
          const onAbort = () => reject(input.signal.reason)
          input.signal?.addEventListener("abort", onAbort, { once: true })
          void release.promise.then(() => { input.signal?.removeEventListener("abort", onAbort); resolve() })
        })
        return commandResult()
      }
      return commandResult()
    },
  })
  const started = await runner.direct(setup.coordinator, { taskID: setup.task.id })
  await runner.wait(started.approvalID)
  let failed = await setup.store.task(setup.task.id)
  if (failed.state === "approved") failed = await setup.store.transition(failed.id, { revision: failed.revision, state: "testing" })
  if (failed.state === "testing") failed = await setup.store.transition(failed.id, { revision: failed.revision, state: "tests-failed", lastError: "Broker-run exact-candidate setup failed" })
  assert.equal(failed.state, "tests-failed")

  await writeTesting(setup.workspace, { setup: "node --version" }, env)
  const first = await runner.refreshEnvironment(setup.coordinator, { taskID: setup.task.id })
  assert.equal(first.refreshed, true)
  assert.equal(first.adopted, false)
  await entered.promise

  // Repeat identical refresh through the SAME runner while revision 1's setup is actively running!
  const duplicate = await runner.refreshEnvironment(setup.coordinator, { taskID: setup.task.id })
  assert.equal(duplicate.refreshed, true)
  assert.equal(duplicate.adopted, true)
  assert.equal(duplicate.environment.digest, first.environment.digest)

  release.resolve()
  await runner.wait(started.approvalID)
  assert.equal(setupCount, 1, "duplicate refresh must not abort or restart the running replacement setup")
  const ready = await setup.store.task(setup.task.id)
  assert.equal(ready.state, "ready", ready.lastError)
  const approved = await readTaskApproval(setup.store, ready, { tests: true })
  assert.equal(approved.checks.setup.environmentDigest, first.environment.digest)
  assert.equal(approved.checks.test.environmentDigest, first.environment.digest)
})

test("S311: ordinary resumeDirect and check admission respect a live preparing refresh claim before checkout recreation", { timeout: 60000 }, async (t) => {
  const { makeGateEnvironment, makeGateRefreshClaim, markRefreshTokenActive, releaseRefreshToken } = await import("../src/team-gate-environment.js")
  const env = await scratchEnv(t)
  const setup = await reviewTask(t, { request: false, setupCommand: null, testCommand: "node -e \"require('node:fs').writeFileSync('gen.out','ok')\"" })
  setup.registry.specialists["code-review"].enabled = false
  const store1 = setup.store
  const store2 = await teamStore(setup.workspace)
  let ranDuringPrepare = 0
  const client = { session: { list: async () => ({ data: [] }), get: async () => ({ data: null }), status: async () => ({ data: {} }),
    abort: async () => ({ data: true }), create: async () => ({ data: null }), messages: async () => ({ data: [] }), prompt: async () => ({ data: null }) } }
  const runner1 = createReviewRunner({ store: store1, client, readRegistry: async () => setup.registry, env, isolated: true,
    discoveryFetch: async () => assert.fail("no provider") })
  const runner2 = createReviewRunner({ store: store2, client, readRegistry: async () => setup.registry, env, isolated: true,
    discoveryFetch: async () => assert.fail("no provider"),
    run: async () => { ranDuringPrepare++; return commandResult() } })
  const checks2 = createReviewChecks({ store: store2, env, run: async () => { ranDuringPrepare++; return commandResult() } })

  // Initial direct gate writes untracked gen.out -> invalidated, testing/interrupted.
  const started = await runner1.direct(setup.coordinator, { taskID: setup.task.id })
  await runner1.wait(started.approvalID)
  const taskAfter = await store1.task(setup.task.id)
  const approvedBefore = await readTaskApproval(store1, taskAfter, { tests: false, states: ["approved", "testing"] })

  // Simulate store 1 having published rev 1 (archiving old test.json) + a live preparing claim BEFORE checkout recreation finishes.
  await writeTesting(setup.workspace, { setup: null, artifacts: ["gen.out"] }, env)
  await store1.records(`review-checks/${started.approvalID}`).remove("test.json")
  const envRecord = makeGateEnvironment({
    task: taskAfter, subject: approvedBefore.subject,
    previous: { setup: null, artifacts: [] }, adopted: { setup: null, artifacts: ["gen.out"] },
    source: { testingHash: null, registrySetup: null, registryArtifacts: [] }, revision: 1,
  })
  await store1.records("gate-environments").publish(`${started.approvalID}-1.json`, envRecord)
  await store1.records("gate-environments").write(`${started.approvalID}.json`, envRecord)
  const claim = makeGateRefreshClaim({ subjectID: started.approvalID, taskID: setup.task.id, environmentDigest: envRecord.digest })
  await store1.records("gate-refresh-claims").write(`${started.approvalID}.json`, claim)
  markRefreshTokenActive(claim.token)
  t.after(() => releaseRefreshToken(claim.token))

  // While preparing claim is live, store 2's ordinary resumeDirect AND direct checks.execute MUST refuse!
  const resumedWhilePreparing = await runner2.resumeDirect(setup.coordinator, started.approvalID)
  assert.equal(resumedWhilePreparing.started, false, "ordinary resumeDirect must not start while refresh is preparing")
  assert.match(resumedWhilePreparing.reason, /preparing/i)
  await assert.rejects(checks2.execute(started.approvalID, "test"), /preparing/i)
  assert.equal(ranDuringPrepare, 0, "no gate command may enter the stale checkout while refresh is preparing")

  // Even if the preparing owner stops/crashes (recreated: false), ordinary resumeDirect MUST still refuse
  // until refreshEnvironment reclaims and recreates the checkout!
  releaseRefreshToken(claim.token)
  const resumedUnrecreated = await runner2.resumeDirect(setup.coordinator, started.approvalID)
  assert.equal(resumedUnrecreated.started, false, "ordinary resumeDirect must not enter an unrecreated refreshed checkout")
  assert.match(resumedUnrecreated.reason, /did not finish|refresh_environment/i)
  assert.equal(ranDuringPrepare, 0)

  // S319: interrupted publication where the refresh receipt exists with NO recreation claim at all
  // (or a stale prior-revision claim) MUST also block ordinary resumeDirect and checks.execute!
  await store1.records("gate-refresh-claims").remove(`${started.approvalID}.json`)
  const resumedNoClaim = await runner2.resumeDirect(setup.coordinator, started.approvalID)
  assert.equal(resumedNoClaim.started, false, "published environment with missing recreation claim must block ordinary resumeDirect")
  assert.match(resumedNoClaim.reason, /did not finish|refresh_environment/i)
  await assert.rejects(checks2.execute(started.approvalID, "test"), /did not finish|refresh_environment/i)
  await store1.records("gate-refresh-claims").write(`${started.approvalID}.json`, { ...claim, environmentDigest: "0".repeat(64), status: "launched", recreated: true })
  const resumedStaleClaim = await runner2.resumeDirect(setup.coordinator, started.approvalID)
  assert.equal(resumedStaleClaim.started, false, "published environment with stale prior-revision claim must block ordinary resumeDirect")
  assert.match(resumedStaleClaim.reason, /did not finish|refresh_environment/i)
  assert.equal(ranDuringPrepare, 0)

  // S322: interrupted current-pointer write after immutable revision-1 receipt + preparing claim
  // published -> repeat refresh MUST reconcile the provisional revision-1 receipt (not collide with
  // EEXIST), finish writing the pointer, recreate the checkout, and reach ready!
  await store1.records("gate-environments").remove(`${started.approvalID}.json`)
  await store1.records("gate-refresh-claims").write(`${started.approvalID}.json`, claim)
  const resumedPointerMissing = await runner2.resumeDirect(setup.coordinator, started.approvalID)
  assert.equal(resumedPointerMissing.started, false, "interrupted pointer write with provisional receipt must still block ordinary resumeDirect")

  // Now refreshEnvironment reconciles the provisional rev-1 receipt, recreates the checkout, marks recreated: true, and runs to ready!
  const reclaimed = await runner1.refreshEnvironment(setup.coordinator, { taskID: setup.task.id })
  assert.equal(reclaimed.refreshed, true)
  assert.equal(reclaimed.adopted, false)
  assert.equal(reclaimed.environment.digest, envRecord.digest, "reconciles the existing provisional revision-1 receipt without colliding")
  await runner1.wait(started.approvalID)
  const ready = await store1.task(setup.task.id)
  assert.equal(ready.state, "ready", ready.lastError)
})

test("S316: refused no-change or ineligible refresh does not abort a healthy running original gate", { timeout: 60000 }, async (t) => {
  const env = await scratchEnv(t)
  const setup = await reviewTask(t, { request: false, setupCommand: "node --version", testCommand: "node -e \"process.exit(0)\"" })
  setup.registry.specialists["code-review"].enabled = false
  setup.registry.team = { ...setup.registry.team, worktreeSetup: "node --version" }
  let setupRuns = 0
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  t.after(() => release.resolve())
  const client = { session: { list: async () => ({ data: [] }), get: async () => ({ data: null }), status: async () => ({ data: {} }),
    abort: async () => ({ data: true }), create: async () => ({ data: null }), messages: async () => ({ data: [] }), prompt: async () => ({ data: null }) } }
  const runner = createReviewRunner({
    store: setup.store, client, readRegistry: async () => setup.registry, env, isolated: true,
    discoveryFetch: async () => assert.fail("no provider"),
    run: async (input) => {
      if (input.command.includes("--version")) {
        setupRuns++
        entered.resolve()
        await new Promise((resolve, reject) => {
          if (input.signal?.aborted) return reject(input.signal.reason)
          const onAbort = () => reject(input.signal.reason)
          input.signal?.addEventListener("abort", onAbort, { once: true })
          void release.promise.then(() => { input.signal?.removeEventListener("abort", onAbort); resolve() })
        })
        return commandResult()
      }
      return commandResult()
    },
  })
  const started = await runner.direct(setup.coordinator, { taskID: setup.task.id })
  await entered.promise

  // 1. Unchanged settings while original gate is running -> MUST refuse WITHOUT aborting it!
  await assert.rejects(
    runner.refreshEnvironment(setup.coordinator, { taskID: setup.task.id }),
    /match the task's current gate environment; nothing to refresh/i,
  )
  // 2. Changed settings with NO prior environment failure while original gate is running -> MUST refuse WITHOUT aborting it!
  await writeTesting(setup.workspace, { setup: "node -v" }, env)
  await assert.rejects(
    runner.refreshEnvironment(setup.coordinator, { taskID: setup.task.id }),
    /no verified setup or artifact environment failure/i,
  )

  release.resolve()
  await runner.wait(started.approvalID)
  assert.equal(setupRuns, 1, "healthy running original gate must not be aborted or restarted by refused refreshes")
  const ready = await setup.store.task(setup.task.id)
  assert.equal(ready.state, "ready", ready.lastError)
})

test("L65 17(a): pre-review setup failure refreshes environment and still requires a reviewer verdict", { timeout: 60000 }, async (t) => {
  const env = await scratchEnv(t)
  const setup = await reviewFixture(t, { setupCommand: "node -e \"process.exit(1)\"", env })
  const first = await setup.runner.request(setup.coordinator, { taskID: setup.task.id, reviewer: "code-review" })
  await setup.runner.wait(first.reviewID)
  const failed = await setup.store.task(setup.task.id)
  assert.equal(failed.reviewID, first.reviewID)
  assert.equal(failed.phase, "interrupted")
  assert.equal(setup.native.prompts, 0, "reviewer was not prompted while setup failed")

  await writeTesting(setup.workspace, { setup: "node -e \"require('node:fs').writeFileSync('generated.txt','ok')\"", artifacts: ["generated.txt"] }, env)
  const refreshed = await setup.runner.refreshEnvironment(setup.coordinator, { taskID: setup.task.id })
  assert.equal(refreshed.refreshed, true)
  assert.equal(refreshed.subjectID, first.reviewID)
  await setup.runner.wait(first.reviewID)
  assert.equal(setup.native.prompts, 1, "reviewer MUST still run and issue a verdict after pre-review setup refresh")
  const ready = await setup.store.task(setup.task.id)
  assert.equal(ready.state, "ready", ready.lastError)
  const verified = await readTaskApproval(setup.store, ready, { tests: true })
  assert.equal(verified.verdict.approved, true)
  assert.equal(verified.checks.setup.environmentDigest, refreshed.environment.digest)
  assert.equal(verified.checks.test.environmentDigest, refreshed.environment.digest)
})

test("refreshed gate environment preserves exact asset-policy enforcement for both approved and unplanned candidates", { timeout: 60000 }, async (t) => {
  const env = await scratchEnv(t)
  const carTarget = { id: "car", role: "hero", phase: "base", size_m: 4, distance_m: 8, ppm: 50, px: 200, feature_m: 0.06, tris: 4000, prims: 4, atlas: 512, maps: 1,
    decodedMB: 4, ceiling: { tris: 8000, prims: 8, decodedMB: 8 }, movers: [], assumptions: [] }
  const carBytes = partsModel([{ name: "Body", triangles: 200, size: [1.8, 1.4, 4.0] }], { images: [png(64, 64)] })
  const carSha = createHash("sha256").update(carBytes).digest("hex")
  const frozen = { manifestSha: "a".repeat(64), targets: { car: carTarget }, files: { car: "src/api/models/car.glb" } }

  // 1. Approved frozen model behind a failing setup passes both asset policy and tests after setup refresh.
  const passing = await directFixture(t, {
    setupCommand: "node -e \"process.exit(1)\"",
    env,
    assetPolicy: true,
    assets: frozen,
    candidateFiles: { "models/car.glb": carBytes },
  })
  await recordAssetUsed({ workspace: passing.workspace, target: carTarget, file: "src/api/models/car.glb", candidate: "kenney/car-sedan", modelSha256: carSha })
  const firstStart = await passing.runner.direct(passing.coordinator, { taskID: passing.task.id })
  await passing.runner.wait(firstStart.approvalID)
  await writeTesting(passing.workspace, { setup: "node --version" }, env)
  const refreshed = await passing.runner.refreshEnvironment(passing.coordinator, { taskID: passing.task.id })
  assert.equal(refreshed.refreshed, true)
  await passing.runner.wait(firstStart.approvalID)
  const ready = await passing.store.task(passing.task.id)
  assert.equal(ready.state, "ready", ready.lastError)
  const verified = await readTaskApproval(passing.store, ready, { tests: true })
  assert.equal(verified.checks.test.environmentDigest, refreshed.environment.digest)
  assert.equal(verified.checks.test.assetPolicy, true)
  assert.equal(verified.checks.test.assetGate, frozen.manifestSha)
  assert.equal(verified.checks.test.asset.verdict, "passed")
  assert.equal(verified.checks.test.asset.files[0].disposition, "used")

  // 2. Unplanned model behind a failing setup still fails closed on asset policy after setup refresh.
  const blocked = await directFixture(t, {
    setupCommand: "node -e \"process.exit(1)\"",
    env,
    assetPolicy: true,
    candidateFiles: { "models/car.glb": carBytes },
  })
  const blockedStart = await blocked.runner.direct(blocked.coordinator, { taskID: blocked.task.id })
  await blocked.runner.wait(blockedStart.approvalID)
  await writeTesting(blocked.workspace, { setup: "node --version" }, env)
  await blocked.runner.refreshEnvironment(blocked.coordinator, { taskID: blocked.task.id })
  await blocked.runner.wait(blockedStart.approvalID)
  const afterBlocked = await blocked.store.task(blocked.task.id)
  assert.notEqual(afterBlocked.state, "ready", "unplanned model must stay blocked after environment refresh")
  const checkRecord = await blocked.store.records(`review-checks/${blockedStart.approvalID}`).read("test.json")
  assert.deepEqual([checkRecord.status, checkRecord.failureKind, checkRecord.asset.files[0].disposition], ["failed", "asset", "unplanned"])
})
