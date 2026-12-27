import { test } from "node:test"
import assert from "node:assert/strict"
import { lstat, mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { teamEventPlugin } from "./fixtures/session-events.js"
import { reviewTask } from "./fixtures/review-task.js"
import { removeLast } from "./fixtures/remove-last.js"
import { createTeamBroker } from "../src/team-broker.js"
import { getReviewRunner } from "../src/team-review-runner.js"
import { taskToolHooks } from "../src/team-tool-hooks.js"
import { buildConfig } from "../src/config.js"
import { attachSession } from "../src/team-attach.js"
import { readTeamLog } from "../src/team-log.js"
import { readInbox } from "../src/team-mail.js"
import { commitTask, prepareTaskCandidate, runGit } from "../src/team-worktree.js"
import { formatTeamTask, readTeamView } from "../src/team-view.js"
import { enqueueIntegration } from "../src/team-integration-queue.js"
import { inspectTestGates } from "../src/team-test-gates.js"
import { planAssets, taskAssets } from "../src/assets.js"
import { DEFAULT_TIERS } from "../src/test-tiers.js"
import { partsModel, png } from "./fixtures/glb.js"

// A submitted task whose coder has a settled original native admission, with no reviewer enabled
// (unless reviewer: true) and a registry file on disk as the launcher writes it.
async function setupNoReviewer(t, { reviewer = false, merge = "auto", testCommand = "node -e \"process.exit(0)\"", testing, tier, assets, candidateFiles = {}, candidateText = "candidate\n", reviewRounds = 2, submitted = true } = {}) {
  const setup = await reviewTask(t, { request: false, merge, testCommand, testing, tier, assets, candidateFiles, candidateText, reviewRounds })
  if (!reviewer) setup.registry.specialists["code-review"].enabled = false
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-no-reviewer-"))
  removeLast(t, folder)
  const filename = path.join(folder, "registry.json")
  await writeFile(filename, JSON.stringify(setup.registry))
  const prompts = []
  const coderFinal = { userID: "msg_coder_user", assistantID: "msg_coder_final", completedAt: Date.now() }
  let broker
  const client = { session: {
    get: async (args) => ({ data: { id: args.path.id, directory: args.query?.directory ?? setup.task.worktree, parentID: setup.coordinator.sessionID } }),
    status: async (args) => ({ data: args?.query?.directory === setup.workspace ? { [setup.coordinator.sessionID]: { type: "idle" } } : {} }),
    messages: async (args) => {
      if (args.path.id === setup.task.sessionID) {
        return { data: [{ info: { id: coderFinal.assistantID, parentID: coderFinal.userID, role: "assistant", agent: "nurel-writer", sessionID: setup.task.sessionID,
          providerID: setup.task.snapshot.model.providerID, modelID: setup.task.snapshot.model.alias, finish: "stop", time: { completed: coderFinal.completedAt } }, parts: [{ type: "text", text: "Done" }] }] }
      }
      return { data: [] }
    },
    promptAsync: async (input) => { prompts.push(input); return { data: true } },
    prompt: async (args) => {
      const partID = args?.body?.parts?.[0]?.id
      const userID = `msg_fix_user_${prompts.length + 1}`
      const assistantID = `msg_fix_final_${prompts.length + 1}`
      const completedAt = Date.now()
      if (partID && broker) {
        await broker.runner.bind({ sessionID: setup.task.sessionID, directory: setup.task.worktree }, { partID, messageID: userID })
        coderFinal.userID = userID
        coderFinal.assistantID = assistantID
        coderFinal.completedAt = completedAt
      }
      return { data: { info: { id: assistantID, parentID: userID, role: "assistant", agent: "nurel-writer", sessionID: setup.task.sessionID,
        providerID: setup.task.snapshot.model.providerID, modelID: setup.task.snapshot.model.alias, finish: "stop", time: { completed: completedAt } }, parts: [{ type: "text", text: "Done" }] } }
    },
  } }
  broker = await createTeamBroker({ workspace: setup.workspace, client, readRegistry: async () => setup.registry })
  const held = await broker.runner.acquire(setup.task.id)
  t.after(() => broker.runner.release(held.ticket, { interrupted: true }).catch(() => {}))
  const input = await broker.runner.admit(held.ticket, { kind: "task", text: setup.task.prompt, system: "Original system" })
  await broker.runner.bind({ sessionID: setup.task.sessionID, directory: setup.task.worktree }, { partID: input.payload.parts[0].id, messageID: "msg_coder_user" })
  await broker.runner.complete(held.ticket, input.id, { assistantID: "msg_coder_final" })
  await broker.runner.release(held.ticket)
  if (!submitted) {
    // Rewind to running without candidate for coder tool-hook submission tests.
    const current = await setup.store.task(setup.task.id)
    await setup.store.transition(current.id, { revision: current.revision, state: "fixing", phase: "fixing" })
  }
  const options = buildConfig(setup.registry, filename, setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  await attachSession(setup.store, setup.coordinator.sessionID)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, options)
  const idle = async () => {
    await attachSession(setup.store, setup.coordinator.sessionID)
    return hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
  }
  const waitDirect = async () => {
    const task = await setup.store.task(setup.task.id).catch(() => undefined)
    const id = task?.approvalID ?? task?.reviewID
    if (id) await getReviewRunner(setup.workspace)?.wait(id).catch(() => {})
    for (let attempt = 0; attempt < 50; attempt++) {
      const runner = await setup.store.records("runners").read(`${setup.task.id}.json`).catch(() => undefined)
      if (!runner || runner.status === "idle") break
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  const settleResubmission = async () => {
    // A periodic sweep may have taken its snapshot before resubmission. An idle event
    // joins that sweep, so let the next pass see the new candidate before waiting for its gate.
    await idle()
    if ((await setup.store.task(setup.task.id)).state === "waiting-review") await idle()
    await waitDirect()
    await idle()
  }
  const cleanup = async () => {
    await waitDirect()
    await hooks.dispose?.()
  }
  t.after(cleanup)
  return { ...setup, broker, client, prompts, coderFinal, filename, options, hooks, idle, waitDirect, settleResubmission, cleanup }
}

test("with no reviewer enabled and auto-merge, a submitted task goes straight to the exact-candidate test gate and merges, saying so once", { timeout: 120000 }, async (t) => {
  const setup = await setupNoReviewer(t)
  const submittedCommit = setup.task.candidate.commit
  await setup.idle()
  await setup.waitDirect()
  await setup.idle()
  await setup.idle()

  const task = await setup.store.task(setup.task.id)
  assert.equal(task.state, "merged", `expected merged, got ${task.state} (${task.lastError})`)
  assert.ok(task.approvalID, "merged through a direct approval gate")
  assert.equal(task.reviewID, null, "no review was created")
  assert.equal(await setup.git(["rev-parse", "HEAD"]), submittedCommit, "target branch moved to the tested candidate")
  assert.equal((await setup.store.records("reviews").list()).length, 0)

  const check = await setup.store.records(`review-checks/${task.approvalID}`).read("test.json")
  assert.equal(check?.status, "passed", "exact-candidate test gate actually ran and passed")

  const notes = (await readTeamLog(setup.store.directory)).filter((entry) => entry.type === "note")
  assert.equal(notes.filter((entry) => /root could not start one/.test(entry.detail)).length, 0, "never logs review-start failure")
  const directNotes = notes.filter((entry) => /no reviewer is enabled/i.test(entry.detail) && /test gate/i.test(entry.detail))
  assert.equal(directNotes.length, 1, "says once that no reviewer is enabled and it goes straight to the test gate")

  const inbox = await readInbox(setup.store, await setup.store.actor(setup.coordinator))
  assert.equal(inbox.messages.filter((message) => /could not start/.test(message.body)).length, 0, "no review-start failure mail")
  assert.equal(inbox.messages.filter((message) => /merged into/.test(message.body)).length, 1, "coordinator receives the normal merge notice")
  assert.equal(await lstat(path.join(setup.workspace, ".nurel/reviews", task.approvalID)).then(() => true, () => false), false, "direct gate checkout cleaned up after merge")
})

test("with no reviewer enabled and manual merge, workflow_review_request without a reviewer goes straight to the test gate and stops at ready", { timeout: 120000 }, async (t) => {
  const setup = await setupNoReviewer(t, { merge: "manual", submitted: false })
  await writeFile(path.join(setup.task.worktree, "src/api/app.js"), "manual candidate\n")
  const committed = await commitTask(setup.workspace, await setup.store.task(setup.task.id), "feat: manual candidate")
  const coderClient = { session: {
    status: async () => ({ data: {} }),
    messages: async () => ({ data: [{ info: { id: "msg_assistant", parentID: "msg_coder_user", role: "assistant", agent: "nurel-writer", sessionID: setup.task.sessionID,
      providerID: setup.task.snapshot.model.providerID, modelID: setup.task.snapshot.model.alias },
      parts: [{ type: "tool", callID: "call_submit", tool: "workflow_review_request", state: { status: "running", input: {} } }] }] }),
  } }
  // Bind a fresh active admission so coder tool admission accepts workflow_review_request.
  const held = await setup.broker.runner.acquire(setup.task.id)
  const fixInput = await setup.broker.runner.admit(held.ticket, { kind: "fix", text: "Submit cleanly", system: "Original system", writeEpoch: (await setup.store.task(setup.task.id)).writeEpoch })
  await setup.broker.runner.bind({ sessionID: setup.task.sessionID, directory: setup.task.worktree }, { partID: fixInput.payload.parts[0].id, messageID: "msg_fix_user" })
  coderClient.session.messages = async () => ({ data: [{ info: { id: "msg_assistant", parentID: "msg_fix_user", role: "assistant", agent: "nurel-writer", sessionID: setup.task.sessionID,
    providerID: setup.task.snapshot.model.providerID, modelID: setup.task.snapshot.model.alias },
    parts: [{ type: "tool", callID: "call_submit", tool: "workflow_review_request", state: { status: "running", input: {} } }] }] })
  const chain = new Proxy(function () {}, { get: () => chain, apply: () => chain })
  const tool = Object.assign((spec) => spec, { schema: chain })
  const coderHooks = await taskToolHooks({ input: { directory: setup.task.worktree, client: coderClient }, store: setup.store, runner: setup.broker.runner, tool, registry: setup.filename, plugins: [] })
  const args = {}
  const call = { sessionID: setup.task.sessionID, callID: "call_submit", tool: "workflow_review_request" }
  await coderHooks["tool.execute.before"](call, { args })
  let reply
  try {
    reply = JSON.parse(await coderHooks.tool.workflow_review_request.execute(args, { sessionID: call.sessionID, messageID: "msg_assistant", callID: call.callID }))
  } finally {
    await coderHooks["tool.execute.after"]({ ...call, args }, { title: "Review", output: "", metadata: {} })
  }
  await setup.broker.runner.complete(held.ticket, fixInput.id, { assistantID: "msg_coder_final" })
  await setup.broker.runner.release(held.ticket)
  setup.coderFinal.userID = "msg_fix_user"
  setup.coderFinal.assistantID = "msg_coder_final"

  assert.equal(reply.skippedReview, true)
  assert.match(reply.approvalID, /^approval-[a-f0-9]{32}$/)
  await setup.waitDirect()
  const ready = await setup.store.task(setup.task.id)
  assert.equal(ready.state, "ready", "manual-merge direct gate reaches ready")
  assert.equal(ready.approvalID, reply.approvalID)

  // View and text summary render the direct merge gate cleanly without crashing.
  const view = await readTeamView(setup.store, { sessionID: setup.coordinator.sessionID })
  const row = view.tasks.find((item) => item.id === ready.id)
  assert.equal(row.review.direct, true)
  assert.match(formatTeamTask(row), /Merge gate: approval-[a-f0-9]{32} \(no reviewer enabled\)/)

  // Manual merge still waits for explicit integration.
  await setup.idle()
  assert.equal((await setup.store.task(setup.task.id)).state, "ready", "manual merge does not auto-merge")
  await enqueueIntegration(setup.store, setup.coordinator, ready.id)
  await setup.idle()
  const merged = await setup.store.task(setup.task.id)
  assert.equal(merged.state, "merged")
  assert.equal(await setup.git(["rev-parse", "HEAD"]), merged.candidate.commit)
  assert.ok(committed.commit)
})

test("with no reviewer enabled, a failed exact-candidate test gate sends the coder to fixing and merges after resubmission", { timeout: 120000 }, async (t) => {
  const testCommand = "node -e \"const fs=require('node:fs'); process.exit(fs.readFileSync('src/api/app.js','utf8').includes('fixed') ? 0 : 1)\""
  const setup = await setupNoReviewer(t, { testCommand, candidateText: "broken\n", reviewRounds: 2 })
  await setup.idle()
  await setup.waitDirect()

  const fixing = await setup.store.task(setup.task.id)
  assert.equal(fixing.state, "fixing", `expected fixing after test failure, got ${fixing.state} (${fixing.lastError})`)
  const intent = await setup.store.records("fix-intents").read(`${fixing.id}-${fixing.writeEpoch}.json`)
  assert.ok(intent, "durable fix intent was published for the direct gate failure")
  assert.match(intent.payload.text, /workflow_task_done/, "fix instructions tell the coder to resubmit with workflow_task_done")
  assert.equal(intent.payload.reviewID, null)

  // Wait for any background sweep kicked off by the failed direct gate before resubmitting.
  await setup.idle()
  // Coder applies the fix, commits, and resubmits.
  const latest = await setup.store.task(fixing.id)
  await writeFile(path.join(latest.worktree, "src/api/app.js"), "fixed\n")
  await commitTask(setup.workspace, latest, "fix: make test pass")
  const nextCandidate = await prepareTaskCandidate(setup.workspace, latest)
  await setup.store.transition(latest.id, { revision: (await setup.store.task(latest.id)).revision, state: "waiting-review", candidate: nextCandidate })

  await setup.settleResubmission()

  const merged = await setup.store.task(setup.task.id)
  assert.equal(merged.state, "merged", `expected merged after fix, got ${merged.state} (${merged.lastError})`)
  assert.equal(await setup.git(["rev-parse", "HEAD"]), nextCandidate.commit)
})

test("with no reviewer enabled, a moved target rebases cleanly, re-runs the direct exact-candidate test gate and merges", { timeout: 120000 }, async (t) => {
  const setup = await setupNoReviewer(t, { merge: "manual" })
  await setup.idle()
  await setup.waitDirect()
  // Let any post-gate quiet() pass settle before advancing main and enqueueing integration.
  await setup.idle()
  const ready = await setup.store.task(setup.task.id)
  assert.equal(ready.state, "ready")

  // Target branch advances on a disjoint file before integration.
  await writeFile(path.join(setup.workspace, "parallel.txt"), "other coder change\n")
  await setup.git(["add", "parallel.txt"])
  await setup.git(["commit", "-qm", "other coder merge"])

  await enqueueIntegration(setup.store, setup.coordinator, ready.id)
  await setup.idle()
  await setup.waitDirect()
  await setup.idle()
  const rebased = await setup.store.task(setup.task.id)
  assert.equal(rebased.state, "ready", `expected ready after rebased direct gate, got ${rebased.state} (${rebased.lastError})`)
  assert.notEqual(rebased.approvalID, ready.approvalID, "rebased candidate ran a fresh exact-candidate test gate")
  assert.notEqual(rebased.candidate.commit, ready.candidate.commit, "candidate was rebased onto the moved target")

  await enqueueIntegration(setup.store, setup.coordinator, rebased.id)
  await setup.idle()
  const merged = await setup.store.task(setup.task.id)
  assert.equal(merged.state, "merged")
  assert.equal(await setup.git(["rev-parse", "HEAD"]), rebased.candidate.commit)
})

test("when a reviewer is enabled, direct no-reviewer approval is refused and the root starts a review", { timeout: 120000 }, async (t) => {
  const setup = await setupNoReviewer(t, { reviewer: true })
  try {
    const driver = getReviewRunner(setup.workspace)
    await assert.rejects(() => driver.direct(setup.coordinator, { taskID: setup.task.id }), /reviewer.*enabled/i)
    await setup.idle()
    const task = await setup.store.task(setup.task.id)
    assert.ok(task.reviewID, "started a normal review when a reviewer is enabled")
    assert.equal(task.approvalID, null, "never bypassed review when a reviewer is enabled")
  } finally {
    await setup.cleanup()
  }
})

// S135: owner path with no reviewer enabled and only an asset gate (T0 skip / empty test command).
test("with no reviewer enabled and only an asset gate, an over-budget model fails with failureKind asset and a fitting resubmission merges", { timeout: 120000 }, async (t) => {
  const testing = { docs: ["src/api/**"], risky: [], tiers: DEFAULT_TIERS, full: "", affected: null, smoke: null, lint: null, typecheck: null }
  const planDir = await mkdtemp(path.join(tmpdir(), "nurel-asset-plan-"))
  removeLast(t, planDir)
  await runGit(planDir, ["init", "-q"])
  await runGit(planDir, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "base"])
  await planAssets(planDir, { assets: [{ id: "ped", file: "src/api/ped.glb", role: "prop", distance_m: 12, size_m: 1.7 }] })
  const head = (await runGit(planDir, ["rev-parse", "HEAD"])).toString("utf8").trim()
  const assets = (await taskAssets(planDir, ["ped"], head)).assets
  const oversized = partsModel([{ name: "Body", triangles: 600, size: [0.6, 1.7, 0.4] }], { images: [png(512, 512)] })
  const fitting = partsModel([{ name: "Body", triangles: 600, size: [0.6, 1.7, 0.4] }], { images: [png(256, 256)] })
  const setup = await setupNoReviewer(t, { testing, tier: "T0", assets, candidateFiles: { "ped.glb": oversized }, reviewRounds: 2 })
  try {
    const baseHead = await setup.git(["rev-parse", "HEAD"])
    await setup.idle()
    await setup.waitDirect()

    const fixing = await setup.store.task(setup.task.id)
    assert.equal(fixing.state, "fixing", `expected fixing after asset failure, got ${fixing.state} (${fixing.lastError})`)
    assert.equal(await setup.git(["rev-parse", "HEAD"]), baseHead, "target branch stayed at its original commit")
    const failedIntent = await setup.store.records("fix-intents").read(`${fixing.id}-${fixing.writeEpoch}.json`)
    const failedCheck = await setup.store.records(`review-checks/${failedIntent.payload.approvalID}`).read("test.json")
    assert.equal(failedCheck.status, "failed")
    assert.equal(failedCheck.failureKind, "asset")
    assert.equal(failedCheck.asset.verdict, "failed")

    // Wait for any background sweep kicked off by the failed direct gate before resubmitting.
    await setup.idle()
    // Resubmit a fitting 256px model and verify it passes the direct asset gate and merges.
    const latest = await setup.store.task(fixing.id)
    await mkdir(path.join(latest.worktree, "src/api"), { recursive: true })
    await writeFile(path.join(latest.worktree, "src/api/ped.glb"), fitting)
    await commitTask(setup.workspace, latest, "fix: resize pedestrian atlas to 256px")
    const nextCandidate = await prepareTaskCandidate(setup.workspace, latest)
    await setup.store.transition(latest.id, { revision: (await setup.store.task(latest.id)).revision, state: "waiting-review", candidate: nextCandidate })

    await setup.settleResubmission()

    const merged = await setup.store.task(setup.task.id)
    const queue = await setup.store.records("integration-queue").read(`${setup.task.id}.json`)
    assert.equal(merged.state, "merged", `expected merged after fitting model, got ${merged.state} (${merged.lastError}; queue: ${JSON.stringify(queue)})`)
    assert.equal(await setup.git(["rev-parse", "HEAD"]), nextCandidate.commit)
    const passedCheck = await setup.store.records(`review-checks/${merged.approvalID}`).read("test.json")
    assert.equal(passedCheck.status, "passed")
    assert.equal(passedCheck.asset.verdict, "passed")
  } finally {
    await setup.cleanup()
  }
})

// S150: cancelling a task while its direct merge-gate command is running aborts the command,
// releases its gate slot, confirms reviewStop and never writes the completion marker.
test("cancelling a task during an active direct merge gate aborts its command, releases the gate slot and confirms reviewStop", { timeout: 120000 }, async (t) => {
  const scratch = await mkdtemp(path.join(tmpdir(), "nurel-direct-cancel-"))
  removeLast(t, scratch)
  const started = path.join(scratch, "started")
  const release = path.join(scratch, "release")
  const completed = path.join(scratch, "completed")
  const script = `const fs=require('node:fs'); fs.writeFileSync(${JSON.stringify(started)},'1'); const wait=()=>{ if(fs.existsSync(${JSON.stringify(release)})){ fs.writeFileSync(${JSON.stringify(completed)},'1'); process.exit(0); } setTimeout(wait,25); }; wait();`
  const testCommand = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`
  const setup = await setupNoReviewer(t, { testCommand })
  try {
    const baseHead = await setup.git(["rev-parse", "HEAD"])
    await setup.idle()
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await lstat(started).then(() => true, () => false)) break
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.equal(await lstat(started).then(() => true, () => false), true, "direct gate command actually started")
    const running = await setup.store.task(setup.task.id)
    assert.match(running.approvalID ?? "", /^approval-[a-f0-9]{32}$/)
    assert.equal((await inspectTestGates(setup.store)).length, 1, "direct gate holds an active test-gate slot")

    const cancelled = await setup.broker.cancel(setup.coordinator, setup.task.id, { reason: "owner cancelled" })
    assert.equal(cancelled.cancelled, true)
    assert.equal(cancelled.state, "cancelled")
    assert.equal(cancelled.reviewStop.status, "confirmed", `expected confirmed direct gate stop, got ${JSON.stringify(cancelled.reviewStop)}`)
    assert.equal(cancelled.reviewStop.reviewID, running.approvalID)
    assert.deepEqual(await inspectTestGates(setup.store), [], "gate slot was released on cancel")

    // Release the scratch wait file and verify the aborted process never ran to completion.
    await writeFile(release, "1")
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.equal(await lstat(completed).then(() => true, () => false), false, "aborted direct gate command never wrote its completion marker")
    assert.equal(await setup.git(["rev-parse", "HEAD"]), baseHead, "target branch stayed unchanged")
  } finally {
    await setup.cleanup()
  }
})
