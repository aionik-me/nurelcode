import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile, chmod, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { spawn } from "node:child_process"
import path from "node:path"
import { createReviewRunner } from "../src/team-review-runner.js"
import { createReviewExecution } from "../src/team-review-execution.js"
import { bindReviewInput, reviewToolEvidence, reviewUserRoot, reviewFinalEvidence } from "../src/team-review-input.js"
import { reviewTask } from "./fixtures/review-task.js"
import { registerAdmissionHook } from "../src/team-admission-hooks.js"
import { createTaskRunner } from "../src/team-runner.js"
import { createTeamBroker } from "../src/team-broker.js"
import { scheduler } from "node:timers/promises"
import { createHash, randomUUID } from "node:crypto"
import { readTeamView, teamTaskLabel } from "../src/team-view.js"
import { readInbox } from "../src/team-mail.js"
import { completedNativeApproval, readReviewFailure, reviewRequestBudget } from "../src/team-review-recovery.js"
import { AUTO_FRESH_REVIEWS, notifyFailedReview } from "../src/team-reminders.js"
import { readReviewInfrastructure, readReviewRefund, reviewRoundsUsed } from "../src/team-review-refunds.js"
import { nativeRequestEvidence } from "../src/team-native.js"
import { createTeamScheduler } from "../src/team-transport.js"
import { buildConfig } from "../src/config.js"
import { teamEventPlugin } from "./fixtures/session-events.js"
import { CONTINUE_TEXT } from "../src/team-lineage.js"
import { readReviewTimeout } from "../src/team-review-record.js"
import { commandResult } from "./fixtures/command-result.js"
import { attachSession } from "../src/team-attach.js"
import { readTeamLog } from "../src/team-log.js"
import { extendNet, providerBounds } from "../src/reply-bounds.js"
import { requestLifetime } from "../src/reply-lifetime.js"
import { EXTEND_CONTRACT } from "./fixtures/nurel-lease-gateway.js"
import { structuredMessage } from "./fixtures/commit-messages.js"
import { assetReview } from "../src/asset-history.js"
import { forgetCoder, recordMilestone, turnActivity } from "../src/team-watch.js"
import { COMMIT_MESSAGE_LIMIT } from "../src/team-worktree.js"
import { resolveTesting, testingTrust, trustTesting } from "../src/test-tiers.js"
import { applyProjectChange } from "../src/goal.js"
import { WRITER } from "../src/team-writer.js"
import { effectiveTesting, validAdoption } from "../src/team-test-tiers.js"
import { settleGate } from "../src/team-gate-wait.js"
import { removeLast } from "./fixtures/remove-last.js"

async function setupRunner(t, { approved = true, noVerdict = false, crashCreate = false, crashPrompt = false, pendingPrompt = false, reviewTimeoutMs, hangFinal = false, nativeTimeoutMs, admissionDelayMs, chargeRequests = false, remainingRequests, loseReminder = false, reminderCheck, run, cutFirst = false, outageFirst, thinkMs, workMs, candidateFiles, candidateMessage, testing, tier, clock, session: reviewSession = "ses_review" } = {}) {
  const setup = await reviewTask(t, { reviewTimeoutMs, candidateFiles, candidateMessage, testing, tier })
  if (!approved) {
    const coder = createTaskRunner(setup.store)
    const held = await coder.acquire(setup.task.id)
    const original = await coder.admit(held.ticket, { kind: "task", text: setup.task.prompt, system: "Original frozen coder profile" })
    await coder.bind(await setup.store.actor({ sessionID: setup.task.sessionID, directory: setup.task.worktree }), { partID: original.payload.parts[0].id, messageID: "msg_original_coder" })
    await coder.complete(held.ticket, original.id, { assistantID: "msg_original_coder_final" })
    await coder.release(held.ticket)
  }
  const scheduler = chargeRequests ? await createTeamScheduler({ workspace: setup.workspace, configuredLanes: [{ main: true, reference: "lan/main", provider: { baseURL: "http://coordinator.invalid/v1" }, model: { slot: 0 } }] }) : undefined
  const calls = []
  const native = { sessions: [], messages: [], creates: 0, prompts: 0, failCreate: crashCreate, failPrompt: crashPrompt, finalLookup: Promise.withResolvers() }
  if (admissionDelayMs) t.after(registerAdmissionHook(async () => {
    await new Promise((resolve) => setTimeout(resolve, admissionDelayMs))
    return "Frozen slow admission note"
  }, { workspace: setup.workspace, key: "slow-admission-test" }))
  const client = { session: {
    async list(request) { calls.push(["list", request]); return { data: native.sessions } },
    async get(request) { calls.push(["get", request]); return { data: native.sessions.find((session) => session.id === request.path.id) } },
    async status(request) { calls.push(["status", request]); return { data: native.busy ? { [reviewSession]: { type: "busy" } } : {} } },
    async abort(request) { calls.push(["abort", request]); native.busy = false; return { data: true } },
    async create(request) {
      calls.push(["create", request]); native.creates++
      const session = { id: reviewSession, directory: request.query.directory, ...request.body }
      native.sessions.push(session)
      if (native.failCreate) { native.failCreate = false; throw new Error("Persisted create but response lost") }
      return { data: session }
    },
    async messages(request) { calls.push(["messages", request]); if (native.hangFinal) { native.finalLookup.resolve(); return new Promise(() => {}) }; return { data: request.query.limit ? native.messages.slice(-request.query.limit) : native.messages } },
    async prompt(request) {
      calls.push(["prompt", request]); native.prompts++
      const output = { message: { id: request.body.messageID ?? (native.prompts === 1 ? "msg_review" : `msg_review_${native.prompts}`), role: "user", sessionID: request.path.id, model: request.body.model, system: request.body.system }, parts: request.body.parts }
      await bindReviewInput({ store: setup.store, reviewRunner: runner.execution, directory: request.query.directory }, { sessionID: request.path.id, agent: request.body.agent, model: request.body.model }, output)
      // Continuing an existing message ID retains its original user message.
      if (!native.messages.some((message) => message.info.id === output.message.id)) native.messages.push({ info: output.message, parts: output.parts })
      if (pendingPrompt) { native.busy = true; return new Promise(() => {}) }
      if (thinkMs && native.prompts === 1) await thinkInExtend(request.path.id, thinkMs, clock)
      // The first turn works for workMs, one step and a new read every 100 ms, as a reviewer reading a candidate file by file.
      if (workMs && native.prompts === 1) for (let step = 0, end = Date.now() + workMs; Date.now() < end; step++) {
        native.messages.push({ info: { id: `msg_step_${step}`, role: "assistant", sessionID: request.path.id, parentID: output.message.id, agent: request.body.agent,
          providerID: request.body.model.providerID, modelID: request.body.model.modelID, time: { created: Date.now(), completed: Date.now() }, finish: "tool-calls" },
          parts: [{ type: "tool", tool: "read", callID: `call_read_${step}`, state: { status: "completed", input: { filePath: `src/api/part-${step}.js` } } }] })
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      const info = { id: "msg_reviewer", role: "assistant", sessionID: request.path.id, parentID: output.message.id, agent: request.body.agent,
        providerID: request.body.model.providerID, modelID: request.body.model.modelID, time: {} }
      // The first try ends on a model outage behind the gateway (src/model-outage.js).
      if (outageFirst && native.prompts === 1) {
        const failed = { info: { ...info, id: "msg_failed", time: { created: Date.now(), completed: Date.now() }, error: outageFirst }, parts: [] }
        native.messages.push(failed)
        return { data: failed }
      }
      const verdict = !noVerdict || noVerdict === "first" && native.prompts > 1
      native.messages.push({ info: { ...info, id: native.prompts === 1 ? info.id : `${info.id}_${native.prompts}` }, parts: verdict ? [{ type: "tool", tool: "workflow_review_verdict", callID: "call_verdict", state: { status: "running" } }] : [] })
      if (scheduler) {
        const actor = await setup.store.actor({ sessionID: request.path.id, directory: request.query.directory })
        const generation = { actor, modelReference: actor.snapshot.model.reference, messageID: output.message.id, signal: t.signal }
        generation.native = await nativeRequestEvidence({ store: setup.store, client }, generation)
        const permit = await scheduler.acquire(generation)
        await scheduler.dispatch(permit, generation.native)
        await scheduler.finish(permit, { outcome: "completed", finishReason: "stop" })
      }
      if (native.prompts > 1 && reminderCheck) await reminderCheck({ ...setup, runner, native, client, calls })
      if (verdict) {
        const actor = await setup.store.actor({ sessionID: request.path.id, directory: request.query.directory })
        const evidence = await reviewToolEvidence({ reviewRunner: runner.execution, client }, actor, { tool: "workflow_review_verdict", callID: "call_verdict" })
        await runner.execution.verdict(actor, evidence, { approved, findings: approved ? "No findings" : "Ownership check missing in src/api/app.js" })
        assert.equal((await setup.store.task(setup.task.id)).state, "reviewing")
      }
      const final = { info: { ...info, id: native.prompts === 1 ? "msg_final" : `msg_final_${native.prompts}`, time: { completed: Date.now() }, finish: cutFirst && native.prompts === 1 ? "length" : "stop" }, parts: [{ type: "text", text: "Review finished" }] }
      native.messages.push(final)
      if (remainingRequests !== undefined && native.prompts === 1) {
        const state = await runner.execution.inspect(setup.review.id)
        const job = await reviewRequestBudget(setup.store, state.review, state.input)
        const digest = (value) => createHash("sha256").update(value).digest("hex")
        await setup.store.records(`reviewer-jobs/${digest(job.sessionID)}`).write(`${digest(job.messageID)}.json`, { ...job, counters: { modelRequests: job.limit - (remainingRequests ?? 0) } })
      }
      if (loseReminder && native.prompts === 2) {
        native.messages.pop()
        throw new Error("Reminder delivery response lost before a verified final")
      }
      native.hangFinal = hangFinal
      if (native.failPrompt) { native.failPrompt = false; throw new Error("Native final persisted but response lost") }
      return { data: final }
    },
  } }
  const runner = createReviewRunner({ store: setup.store, client, nativeTimeoutMs, readRegistry: async () => setup.registry, run, now: clock?.now })
  assert.equal(createReviewRunner({ store: setup.store, client }), runner, "all Instances share the same review driver")
  return { ...setup, runner, native, calls, client, input: { taskID: setup.task.id, reviewer: "code-review" } }
}

test("graceful exit interrupts a reviewer without cancelling its task or replaying its input", { timeout: 60000 }, async (t) => {
  const setup = await setupRunner(t, { pendingPrompt: true, reviewTimeoutMs: 120000 })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  while (!setup.native.busy) await scheduler.yield()
  const before = await setup.runner.execution.inspect(requested.reviewID)
  await Promise.all([setup.runner.interrupt(), setup.runner.interrupt()])
  const after = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(after.task.state, before.task.state)
  assert.equal(after.task.phase, "interrupted")
  assert.equal(after.record.status, "interrupted")
  assert.equal(after.record.nativeStop.status, "confirmed")
  assert.deepEqual(after.input, before.input)
  assert.deepEqual(after.task.counters, before.task.counters)
  assert.equal(setup.native.prompts, 1)
  assert.equal(setup.calls.filter(([operation]) => operation === "abort").length, 1)
  assert.equal((await setup.runner.resume(setup.coordinator, requested.reviewID)).started, false)
})

test("graceful exit retains reviewer ownership when its native session still reports busy", { timeout: 60000 }, async (t) => {
  const setup = await setupRunner(t, { pendingPrompt: true, reviewTimeoutMs: 120000 })
  setup.client.session.abort = async () => ({ error: { message: "Stop not confirmed" } })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  while (!setup.native.busy) await scheduler.yield()
  await setup.runner.interrupt()
  const after = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(after.task.phase, "interrupted")
  assert.equal(after.record.status, "active")
  assert.equal(after.record.nativeStop.status, "unconfirmed")
  assert.equal(setup.native.prompts, 1)
})

// The reviewer's reply as connectFetch tracks one when its gateway runs it in extend mode (the inference
// team's contract, section 3.4): thinking for ms, a keepalive every 100 ms, then its [DONE]. Given a
// clock (a test's own, { at, now }), the reply reads it as the review does and moves it 100 ms a
// keepalive: its thinking is then the only time that passes.
async function thinkInExtend(session, ms, clock) {
  const headers = { "content-type": "text/event-stream", "x-nurel-thinking": "extend", "x-nurel-thinking-contract": EXTEND_CONTRACT }
  const feed = {}
  const body = new ReadableStream({ start(controller) { feed.push = (text) => controller.enqueue(new TextEncoder().encode(text)) } }, { highWaterMark: 0 })
  const now = clock?.now ?? (() => Date.now())
  const life = requestLifetime(undefined, undefined, { now })
  life.sent(session, providerBounds({ kind: "nurel" }))
  const reader = life.answer(new Response(body, { headers }), { net: extendNet(new Headers(headers)), gateway: true }).body.getReader()
  for (const until = now() + ms; now() < until; clock ? clock.at += 100 : await scheduler.wait(100)) {
    feed.push(": keepalive\n\n")
    await reader.read()
  }
  feed.push("data: [DONE]\n\n")
  await reader.read()
  // The request ends with its reply: left open, it went on earning credit for every later review of
  // this process whose session has the same id, which then never reached its deadline.
  life.end()
}

// The input's window is all the time its work outside the reply has: binding the input after its
// dispatch, and the verdict after the reply. On the real clock a loaded machine took longer than the
// window for that work; the review runs on a clock of the test's own, which only the reply's thinking
// moves, so the work around it takes no time however loaded the machine is.
test("a reviewer's one extend reply thinking past the input's frozen deadline is not stopped there: the runner's deadline follows the credit it earns, and the review reaches ready", async (t) => {
  const clock = { at: Date.now(), now: () => clock.at }
  const setup = await setupRunner(t, { reviewTimeoutMs: 1000, thinkMs: 3600, clock })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  const result = await setup.runner.wait(requested.reviewID)
  assert.equal(result.error, undefined)
  assert.equal(result.state, "ready")
  const report = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(report.input.status, "completed")
  assert.ok(report.input.completedAt > report.input.deadlineAt, "it finished after its frozen deadline")
  assert.equal(report.input.completedAt - report.input.dispatchedAt, 3600, "only the reply's thinking took time")
  assert.equal(setup.calls.some(([name]) => name === "abort"), false, "nothing was stopped")
})

test("one exact reviewer reaches ready only after a structured verdict, native final and real broker-run check", async (t) => {
  const setup = await setupRunner(t)
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  const result = await setup.runner.wait(requested.reviewID)
  assert.equal(result.error, undefined)
  assert.equal(result.state, "ready")
  const task = await setup.store.task(setup.task.id)
  assert.equal(task.state, "ready")
  const report = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(report.input.status, "completed")
  assert.equal(report.record.status, "idle")
  const checks = await setup.store.records(`review-checks/${requested.reviewID}`).read("test.json")
  assert.equal(checks.status, "passed")
  assert.equal(checks.verifiedAfter, true)
  assert.deepEqual(checks.candidate, task.candidate)
  assert.match(checks.result.stdout, /v\d+\./)
  assert.equal(await readFile(path.join(setup.workspace, "src/api/app.js"), "utf8"), "base\n")
  assert.ok(setup.calls.every(([, request]) => request.query.directory === setup.review.directory))
  const prompt = setup.calls.find(([name]) => name === "prompt")[1]
  assert.equal(Object.hasOwn(prompt.body, "tools"), false)
  // The candidate comes with the review's input, so every review by this reviewer has the same system,
  // its agent's prompt; the turn carries none of its own.
  assert.equal(prompt.body.system, undefined)
  assert.doesNotMatch((await setup.runner.execution.inspect(requested.reviewID)).input.payload.system, new RegExp(task.candidate.commit))
  assert.match(prompt.body.parts[0].text, new RegExp(`The candidate is commit ${task.candidate.commit} \\(tree ${task.candidate.tree}\\) on base [0-9a-f]{40}\\.`))
  assert.equal(setup.calls.find(([name]) => name === "create")[1].body.permission.find((item) => item.permission === "*").action, "deny")
})

for (const how of ["the setting path", "a hand edit", "a hand edit while the earlier review still cleans up"]) test(`a gate with no test command waits for one, and testing.full set through ${how} runs the same task's gate to a merge`, { timeout: 120000 }, async (t) => {
  const empty = await mkdtemp(path.join(tmpdir(), "nurel-no-tests-"))
  removeLast(t, empty)
  const testing = (await resolveTesting(empty)).settings
  assert.deepEqual([testing.full, testing.affected, testing.smoke, testing.lint, testing.typecheck], [null, null, null, null, null], "nothing is configured or detected")
  const setup = await setupRunner(t, { testing, tier: "T1" })
  // The coder's turn that submitted the candidate has settled, as a merge requires.
  const coder = createTaskRunner(setup.store)
  const held = await coder.acquire(setup.task.id)
  const original = await coder.admit(held.ticket, { kind: "task", text: setup.task.prompt, system: "Original frozen coder profile" })
  await coder.bind(await setup.store.actor({ sessionID: setup.task.sessionID, directory: setup.task.worktree }), { partID: original.payload.parts[0].id, messageID: "msg_original_coder" })
  await coder.complete(held.ticket, original.id, { assistantID: "msg_original_coder_final" })
  await coder.release(held.ticket)
  const [providerID, modelID] = setup.task.snapshot.model.reference.split("/")
  const coderFinal = { info: { id: "msg_original_coder_final", role: "assistant", agent: WRITER, sessionID: setup.task.sessionID, parentID: "msg_original_coder", providerID, modelID, finish: "stop", time: { created: Date.now(), completed: Date.now() } }, parts: [{ type: "text", text: "Submitted" }] }
  const messages = setup.client.session.messages
  setup.client.session.messages = async (request) => request.path.id === setup.task.sessionID ? { data: [coderFinal] } : messages(request)
  // The review that parked the gate holds its claim's release, so its job stays while it cleans up.
  const cleanup = { entered: Promise.withResolvers(), finish: Promise.withResolvers() }
  const release = setup.runner.execution.release
  if (how.endsWith("cleans up")) setup.runner.execution.release = async (...args) => {
    setup.runner.execution.release = release
    cleanup.entered.resolve()
    await cleanup.finish.promise
    return release(...args)
  }
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  if (how.endsWith("cleans up")) await cleanup.entered.promise
  const parked = how.endsWith("cleans up") ? { state: (await setup.store.task(setup.task.id)).state } : await setup.runner.wait(requested.reviewID)
  assert.equal(parked.error, undefined, parked.error)
  assert.equal(parked.state, "testing", "the task waits at the gate")
  const waiting = await setup.store.task(setup.task.id)
  const text = `Merge gate waiting: ${waiting.agent}'s approved candidate for task ${waiting.id} (API) has no test command to run; none is set for this project (.nurel/testing.json) and none could be detected. Set testing.full with workflow_team_propose (the command that runs this project's tests) and the gate runs.`
  assert.equal(waiting.lastError, text)
  assert.equal((await setup.store.records("gate-waits").read(`${waiting.id}.json`)).status, "waiting")
  assert.equal(await setup.store.records(`review-checks/${requested.reviewID}`).read("test.json"), undefined, "no command ran and no evidence was made")
  const box = setup.store.records(`mail/coordinator-${setup.coordinator.sessionID}`)
  const mail = async () => (await Promise.all((await box.list()).map((name) => box.read(name)))).filter((entry) => entry?.body)
  const options = buildConfig(setup.registry, "/tmp/unused-no-tests-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
  t.after(() => hooks.dispose?.())
  await attachSession(setup.store, setup.coordinator.sessionID)
  const idle = async () => {
    await attachSession(setup.store, setup.coordinator.sessionID)
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
  }
  // A pass under way when an event comes is joined, not run again (src/team-plugin.js quiet), and it
  // may have looked before the change this test just made: the passes go on until one that began
  // after it shows `done`, as the root's own sweep goes on.
  const passes = async (done) => {
    for (const until = Date.now() + 30000; !await done() && Date.now() < until; await scheduler.wait(20)) await idle()
  }
  const gate = () => setup.store.records("gate-waits").read(`${waiting.id}.json`)
  // While nothing changed, the root's passes leave the waiting gate alone: no retry, no second notice.
  await idle()
  await idle()
  assert.equal((await setup.store.task(setup.task.id)).state, "testing")
  assert.deepEqual((await mail()).filter((entry) => entry.body.includes("Merge gate waiting")).map((entry) => [entry.urgent, entry.body]), [[true, `Automatic team notice: ${text}`]], "main hears it once")
  assert.equal((await mail()).filter((entry) => /could not be resumed|stopped \d+ times without finishing/.test(entry.body)).length, 0, "no recovery attempts")
  // Main sets the command, as a project test setting or by writing the file; one root pass later the
  // same task's gate takes it up and runs.
  if (how === "the setting path") {
    await applyProjectChange(setup.workspace, { action: "setting", payload: { setting: "testing.full", value: "node --version" }, reason: "The merge gate had no test command", by: "nurel" })
    assert.equal((await setup.store.records("gate-waits").read(`${waiting.id}.json`)).status, "released")
  }
  if (how !== "the setting path") await writeFile(path.join(setup.workspace, ".nurel", "testing.json"), JSON.stringify({ full: "node --version" }))
  // A file written by hand runs nothing until the user allows it: the gate parks again and says how.
  if (how === "a hand edit") {
    await passes(async () => /are not allowed/.test((await setup.store.task(setup.task.id)).lastError ?? ""))
    await setup.runner.wait(requested.reviewID)
    const untrusted = await setup.store.task(setup.task.id)
    assert.equal(untrusted.state, "testing")
    assert.match(untrusted.lastError, /started without a test command, and the project's are not allowed: \.nurel\/testing\.json in \S+ has commands the user has not allowed in this version of the file \(full: node --version\), so NurelCode runs none of them\. The user allows them by running nurelcode testing trust .* Tell the user; the gate runs once they are\.$/)
    assert.equal((await setup.store.records("gate-waits").read(`${waiting.id}.json`)).status, "waiting")
    assert.equal(await setup.store.records(`review-checks/${requested.reviewID}`).read("test.json"), undefined, "the command did not run")
  }
  if (how !== "the setting path") await trustTesting(setup.workspace, (await testingTrust(setup.workspace)).hash)
  if (how.endsWith("cleans up")) {
    await passes(async () => (await gate())?.status === "released")
    const kept = await gate()
    assert.deepEqual([kept?.status, kept?.refusal], ["released", "busy"], "the refused start keeps the gate for the next pass")
    assert.equal((await setup.store.task(setup.task.id)).state, "testing")
    assert.ok((await readTeamLog(setup.store.directory, { task: waiting.id })).some((row) => row.detail === "A project test setting changed, but the waiting merge gate could not run again yet (busy); the next pass tries again"))
    cleanup.finish.resolve()
    await setup.runner.wait(requested.reviewID)
  }
  await passes(async () => !await gate())
  assert.equal(await gate(), undefined, "a pass after the change took up the waiting gate")
  await setup.runner.wait(requested.reviewID)
  assert.equal((await setup.store.task(setup.task.id)).state, "ready")
  await idle()
  await idle()
  await hooks.dispose?.()
  const merged = await setup.store.task(setup.task.id)
  assert.equal(merged.state, "merged", merged.lastError)
  assert.equal(merged.id, waiting.id, "the same task merged: no cancel, no new task")
  assert.equal(await readFile(path.join(setup.workspace, "src/api/app.js"), "utf8"), "candidate\n")
  assert.equal(setup.native.prompts, 1, "the reviewer ran once")
  const check = await setup.store.records(`review-checks/${requested.reviewID}`).read("test.json")
  assert.deepEqual([check.status, check.plan.command, check.adopted.settings.full, check.adopted.sources.full], ["passed", "node --version", "node --version", ".nurel/testing.json"], "the gate records the settings it took up and where they came from")
  assert.equal(merged.snapshot.team.testing.full, null, "the task's own frozen settings are unchanged")
})

// An old start's outcome settles only the park it was for: a gate parked again, by the same review
// (its next park) or by another review, keeps its marker even when it parked in the same millisecond.
test("settling a released gate leaves a newer park alone, whatever its timestamp", async (t) => {
  const setup = await reviewTask(t, { request: false })
  const records = setup.store.records("gate-waits")
  const at = Date.now()
  const old = { version: 1, taskID: setup.task.id, reviewID: `review-${"a".repeat(32)}`, status: "released", parks: 1, at, stamp: null, detail: "Merge gate waiting" }
  for (const fresh of [{ ...old, parks: 2 }, { ...old, reviewID: `review-${"b".repeat(32)}` }]) {
    await records.write(`${setup.task.id}.json`, fresh)
    assert.equal(await settleGate(setup.store, old, { started: true }), false)
    assert.deepEqual(await records.read(`${setup.task.id}.json`), fresh, "the newer park keeps its marker")
  }
  await records.write(`${setup.task.id}.json`, old)
  assert.equal(await settleGate(setup.store, old, { started: true }), true)
  assert.equal(await records.read(`${setup.task.id}.json`), undefined, "its own park is settled")
})

test("a task that started with a test command keeps it at the gate, whatever the project sets later", async (t) => {
  const empty = await mkdtemp(path.join(tmpdir(), "nurel-frozen-tests-"))
  removeLast(t, empty)
  const testing = { ...(await resolveTesting(empty)).settings, full: "node --version" }
  const setup = await reviewTask(t, { testing, tier: "T1" })
  await writeFile(path.join(setup.workspace, ".nurel", "testing.json"), JSON.stringify({ full: "node --test" }))
  const effective = await effectiveTesting(setup.store, setup.task)
  assert.equal(effective.settings.full, "node --version")
  assert.equal(effective.adopted, undefined)
})

test("a test command main changes after a task froze another runs at that task's next check, and the log and main hear it", { timeout: 120000 }, async (t) => {
  const empty = await mkdtemp(path.join(tmpdir(), "nurel-changed-tests-"))
  removeLast(t, empty)
  const frozen = "node -e \"process.exit(3)\""
  const testing = { ...(await resolveTesting(empty)).settings, full: frozen }
  const setup = await setupRunner(t, { testing, tier: "T1" })
  assert.deepEqual(await effectiveTesting(setup.store, setup.task), { settings: testing }, "nothing changed: the frozen command")
  await writeFile(path.join(setup.workspace, ".nurel", "testing.json"), JSON.stringify({ full: "node --test" }))
  assert.deepEqual(await effectiveTesting(setup.store, setup.task), { settings: testing }, "a hand edit is not taken up")
  await applyProjectChange(setup.workspace, { action: "setting", payload: { setting: "testing.full", value: "node --version" }, reason: "The frozen command fails on every branch", by: "nurel" })
  const effective = await effectiveTesting(setup.store, setup.task)
  assert.deepEqual(effective, { settings: { ...testing, full: "node --version" }, adopted: { settings: { ...testing, full: "node --version" }, changes: [{ key: "full", command: "node --version", was: frozen }] } })
  assert.equal(validAdoption(testing, effective.adopted), true)
  assert.equal(validAdoption(testing, { ...effective.adopted, settings: { ...effective.adopted.settings, smoke: "node --version" } }), false, "only the changed command is replaced")
  assert.equal(validAdoption(testing, { ...effective.adopted, changes: [{ ...effective.adopted.changes[0], was: "node --test" }] }), false, "a change names the command it replaced")
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  const result = await setup.runner.wait(requested.reviewID)
  assert.equal(result.state, "ready", result.error)
  const check = await setup.store.records(`review-checks/${requested.reviewID}`).read("test.json")
  assert.deepEqual([check.status, check.plan.command, check.adopted], ["passed", "node --version", effective.adopted])
  const note = `checks now use the project's updated full command \`node --version\` (was \`${frozen}\`)`
  assert.ok((await readTeamLog(setup.store.directory, { task: setup.task.id })).some((row) => row.detail?.startsWith("Merge gate for ") && row.detail.endsWith(note)), "the task's log says so")
  const told = (await readInbox(setup.store, await setup.store.actor(setup.coordinator))).messages.filter((message) => message.body.includes(note))
  assert.deepEqual(told.map((message) => [message.intent, message.urgent]), [["update", false]], "main hears it once, without a wake")
  assert.equal((await setup.store.task(setup.task.id)).snapshot.team.testing.full, frozen, "the task's frozen settings are unchanged")
  const later = await reviewTask(t, { shared: setup, agent: "coder-later", sessionID: "ses_coder_later", request: false, tier: "T1", testing: (await resolveTesting(setup.workspace)).settings })
  assert.equal(later.task.snapshot.team.testing.full, "node --version")
  assert.deepEqual(await effectiveTesting(setup.store, later.task), { settings: later.task.snapshot.team.testing }, "a task started after the change froze it already")
})

// A 3D review's note carries the coder's last commit message in full (src/asset-history.js), and a
// coder's message may run to the commit limit: in a real run that note was 21456 characters, and the
// review stopped at "Invalid bounded review admission note" before its reviewer ever ran.
test("a 3D review's asset note carrying a full 20000-character commit message passes both note bounds and is frozen whole", async (t) => {
  const message = structuredMessage(COMMIT_MESSAGE_LIMIT)
  const setup = await setupRunner(t, { candidateFiles: { "wheel.glb": "glTF" }, candidateMessage: message })
  await recordMilestone(setup.store, setup.task, { commit: setup.task.candidate.writerCommit, message, files: setup.task.candidate.files })
  t.after(registerAdmissionHook((actor, admission) => actor.role === "reviewer" && admission.kind === "review"
    ? setup.store.records("reviews").read(`${actor.reviewID}.json`).then((review) => assetReview(setup.store, review)) : undefined, { workspace: setup.workspace, key: "asset-review" }))
  const note = await assetReview(setup.store, setup.review)
  assert.ok(note.length > 16384 && note.endsWith(`Its last commit message in full:\n${message}`), "the real note, the whole message at its end")
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  const result = await setup.runner.wait(requested.reviewID)
  assert.equal(result.error, undefined)
  assert.equal(result.state, "ready")
  const frozen = (await setup.runner.execution.inspect(requested.reviewID)).input.payload.parts[0].text
  assert.ok(frozen.endsWith(`\n\n${note}`), "the reviewer's input carries the note as built")
  assert.equal(setup.calls.find(([name]) => name === "prompt")[1].body.parts[0].text, frozen)
})

test("a flaky broker gate reaches ready after one unchanged-candidate retry and tells the coordinator once", async (t) => {
  const calls = []
  const setup = await setupRunner(t, { run: async (input) => { calls.push(input); return commandResult(calls.length === 1 ? 1 : 0) } })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  const result = await setup.runner.wait(requested.reviewID)
  assert.equal(result.error, undefined)
  assert.equal(result.state, "ready")
  assert.equal(setup.native.prompts, 1, "test retry does not repeat the approved model review")
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0], calls[1])
  const task = await setup.store.task(setup.task.id)
  const checked = await setup.store.records(`review-checks/${requested.reviewID}`).read("test.json")
  assert.equal(checked.flaky, true)
  assert.equal(checked.previousAttempts[0].status, "failed")
  const view = await readTeamView(setup.store, { sessionID: setup.coordinator.sessionID })
  assert.equal(view.tasks[0].review.test.flaky, true)
  assert.equal(view.tasks[0].review.test.attempts, 2)
  const inbox = await readInbox(setup.store, await setup.store.actor(setup.coordinator))
  assert.equal(inbox.messages.filter((message) => /flaky test gate/.test(message.body)).length, 1)
  assert.equal(task.deadlineAt, setup.task.deadlineAt)
})

test("flaky report publication resumes completed native approval without replaying model or tests", async (t) => {
  const calls = []
  const setup = await setupRunner(t, { run: async (input) => { calls.push(input); return commandResult(calls.length === 1 ? 1 : 0) } })
  const availability = { publish: false }
  const records = setup.store.records
  setup.store.records = (folder) => {
    const current = records(folder)
    if (folder !== "flaky-test-notices") return current
    return { ...current, publish: (name, value) => {
      if (!availability.publish) throw new Error("fixture flaky report plan unavailable")
      return current.publish(name, value)
    } }
  }
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  assert.match((await setup.runner.wait(requested.reviewID)).error, /fixture flaky report plan unavailable/)
  const before = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(before.task.state, "testing")
  assert.equal(before.record.status, "interrupted")
  assert.equal(before.input.status, "completed")
  assert.notEqual(before.verdict.assistantID, before.input.assistantID, "the verdict tool and closing final have separate assistant identities")
  assert.equal(completedNativeApproval(before), true)
  assert.equal(completedNativeApproval({ ...before, verdict: { ...before.verdict, userID: "msg_unrelated_input" } }), false,
    "an approved verdict from a different native user cannot resume settlement")
  availability.publish = true
  assert.equal((await setup.runner.resume(setup.coordinator, requested.reviewID)).started, true)
  assert.equal((await setup.runner.wait(requested.reviewID)).state, "ready")
  const after = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(setup.native.prompts, 1)
  assert.equal(calls.length, 2)
  assert.equal(after.input.digest, before.input.digest)
  assert.equal(after.task.deadlineAt, before.task.deadlineAt)
  assert.deepEqual(after.task.counters, before.task.counters)
  const inbox = await readInbox(setup.store, await setup.store.actor(setup.coordinator))
  assert.equal(inbox.messages.filter((message) => /flaky test gate/.test(message.body)).length, 1)
})

for (const refused of [false, true]) test(`root recovers completed native test settlement: ${refused ? "durable refusal" : "cached pass"}`, async (t) => {
  const calls = []
  const setup = await setupRunner(t, { run: async (input) => { calls.push(input); return commandResult(calls.length === 1 ? 1 : 0) } })
  const availability = { publish: false }
  const records = setup.store.records
  setup.store.records = (folder) => {
    const current = records(folder)
    if (folder !== "flaky-test-notices") return current
    return { ...current, publish: (name, value) => {
      if (!availability.publish) throw new Error("fixture flaky report plan unavailable")
      return current.publish(name, value)
    } }
  }
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  assert.match((await setup.runner.wait(requested.reviewID)).error, /fixture flaky report plan unavailable/)
  const before = await setup.runner.execution.inspect(requested.reviewID)
  availability.publish = true
  const resume = setup.runner.resume
  if (refused) setup.runner.resume = async () => ({ started: false, reason: "fixture native settlement resume refused" })
  const options = buildConfig(setup.registry, "/tmp/unused-completed-review-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  await attachSession(setup.store, setup.coordinator.sessionID)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
  try {
    await attachSession(setup.store, setup.coordinator.sessionID)
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
    if (!refused) assert.equal((await setup.runner.wait(requested.reviewID))?.state, "ready")
    if (refused) {
      await attachSession(setup.store, setup.coordinator.sessionID)
      await hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
      const inbox = await readInbox(setup.store, await setup.store.actor(setup.coordinator))
      const notices = inbox.messages.filter((message) => /could not be resumed/.test(message.body))
      assert.equal(notices.length, 1)
      assert.match(notices[0].body, /fixture native settlement resume refused/)
      assert.equal((await setup.store.records(`review-resume-failures/${before.task.id}`).list()).length, 1)
    }
    const after = await setup.runner.execution.inspect(requested.reviewID)
    assert.equal(after.task.state, refused ? "testing" : "ready")
    assert.equal(after.input.digest, before.input.digest)
    assert.equal(after.task.deadlineAt, before.task.deadlineAt)
    assert.deepEqual(after.task.counters, before.task.counters)
    assert.equal(setup.native.prompts, 1)
    assert.equal(calls.length, 2)
    assert.equal((await setup.store.records("flaky-test-notices").list()).length, 1)
  } finally {
    setup.runner.resume = resume
    await hooks.dispose?.()
    await setup.runner.wait(requested.reviewID)
  }
})

test("review-triggered fix drain errors identify their exact current fix and review owner", async (t) => {
  const setup = await setupRunner(t, { approved: false })
  const status = setup.client.session.status
  setup.client.session.status = async (request) => {
    if (request.query.directory === setup.task.worktree) throw new Error("Coder engine unavailable during fix drain")
    return status(request)
  }
  const broker = await createTeamBroker({ workspace: setup.workspace, client: setup.client, readRegistry: async () => setup.registry })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  await setup.runner.wait(requested.reviewID)
  const task = await setup.store.task(setup.task.id)
  assert.equal(task.state, "fixing")
  const intent = await setup.store.records("fix-intents").read(`${task.id}-${task.writeEpoch}.json`)
  const error = await setup.store.records("fix-errors").read(`${task.id}.json`)
  assert.equal(error.writeEpoch, task.writeEpoch)
  assert.equal(error.admissionID, intent.payload.admissionID)
  assert.equal(error.owner.kind, "review")
  assert.equal(error.owner.reviewID, requested.reviewID)
  assert.equal(error.owner.pid, process.pid)
  assert.match((await broker.status(setup.coordinator, task.id)).execution.fixError, /Coder engine unavailable/)
})

// The review's clock is the test's own: it stands still while the reviewer works and passes the deadline
// once the final lookup hangs (on the real clock a loaded machine passed it before the verdict).
test("expiry explicitly voids an approved verdict when native final validation misses its deadline", async (t) => {
  // From there it runs: a bound taken on a clock standing still for good is never reached, and the
  // lookup still hung behind one kept this file's process running after its last test.
  const clock = { at: Date.now(), since: undefined, now: () => clock.at + (clock.since === undefined ? 0 : Date.now() - clock.since) }
  const setup = await setupRunner(t, { hangFinal: true, reviewTimeoutMs: 500, clock })
  void setup.native.finalLookup.promise.then(() => {
    // Past the deadline, and never behind the real time admission stamped the review with: on a
    // loaded machine the setup above outlasts the jump, and a failure dated before its review reads
    // as a damaged record.
    clock.at = Math.max(clock.at + 1000, Date.now())
    clock.since = Date.now()
  })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  assert.match((await setup.runner.wait(requested.reviewID)).error, /deadline/)
  const report = await setup.runner.execution.inspect(requested.reviewID)
  const outcome = await readReviewTimeout(setup.store, requested.reviewID)
  assert.equal(outcome.version, 2)
  assert.equal(report.task.state, "waiting-review")
  assert.equal(report.verdict.approved, true, "the original verdict stays immutable historical evidence")
  assert.equal(outcome.voidedVerdict?.status, "voided")
  assert.equal(outcome.voidedVerdict.approved, true)
  assert.equal(outcome.voidedVerdict.withinDeadline, true)
  assert.equal(outcome.voidedVerdict.digest, createHash("sha256").update(JSON.stringify(report.verdict)).digest("hex"))
  assert.match(report.task.lastError, /verdict.*voided/i)
  assert.equal(setup.native.prompts, 1)
  const { digest, ...tampered } = outcome
  const { voidedVerdict, ...missing } = tampered
  await setup.store.records("review-timeouts").write(`${requested.reviewID}.json`, { ...missing,
    digest: createHash("sha256").update(JSON.stringify(missing)).digest("hex") })
  await assert.rejects(readReviewTimeout(setup.store, requested.reviewID), /Damaged.*timeout|Damaged.*timed-out/)
  const legacy = { ...missing, version: 1 }
  await setup.store.records("review-timeouts").write(`${requested.reviewID}.json`, { ...legacy,
    digest: createHash("sha256").update(JSON.stringify(legacy)).digest("hex") })
  assert.equal((await readReviewTimeout(setup.store, requested.reviewID)).version, 1, "legacy immutable receipts remain readable")
  tampered.voidedVerdict = { ...outcome.voidedVerdict, approved: false }
  await setup.store.records("review-timeouts").write(`${requested.reviewID}.json`, { ...tampered,
    digest: createHash("sha256").update(JSON.stringify(tampered)).digest("hex") })
  await assert.rejects(readReviewTimeout(setup.store, requested.reviewID), /Damaged.*timeout|Damaged.*timed-out/)
})

// The review's clock is the test's own, which moves only past the deadline, during recovery's idle check
// (on the real clock a loaded machine passed the deadline before the first prompt).
test("a deadline crossed after recovery's idle check is settled with fresh stop evidence in the same run", async (t) => {
  const clock = { at: Date.now(), now: () => clock.at }
  // A session of its own: the time a session spent in extend replies is this process's, by its id, and
  // an earlier test's for the same id moved this review's due time past the deadline it crosses.
  const setup = await setupRunner(t, { crashPrompt: true, reviewTimeoutMs: 2000, clock, session: "ses_review_deadline" })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  assert.match((await setup.runner.wait(requested.reviewID)).error, /response lost/)
  const before = await setup.runner.execution.inspect(requested.reviewID)
  assert.ok(before.record.nativeStop.at < before.input.deadlineAt)
  const status = setup.client.session.status
  let delayed = false
  setup.client.session.status = async (request) => {
    if (!delayed) {
      delayed = true
      clock.at = before.input.deadlineAt + 25
    }
    return status(request)
  }
  assert.equal((await setup.runner.resume(setup.coordinator, requested.reviewID)).started, true)
  await setup.runner.wait(requested.reviewID)
  const after = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(after.task.state, "waiting-review")
  assert.ok(after.record.nativeStop.at >= before.input.deadlineAt)
  assert.equal(after.record.status, "interrupted")
  assert.equal(after.input.digest, before.input.digest)
  assert.equal(after.input.deadlineAt, before.input.deadlineAt)
  assert.equal(setup.native.prompts, 1)
  assert.equal(setup.calls.filter(([name]) => name === "abort").length, 0)
})

test("broker cancellation stops its detached review and retries unconfirmed cleanup without a new input", { timeout: 120000 }, async (t) => {
  const setup = await setupRunner(t, { pendingPrompt: true, reviewTimeoutMs: 20000 })
  const broker = await createTeamBroker({ workspace: setup.workspace, client: setup.client, readRegistry: async () => setup.registry })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  const until = Date.now() + 15000
  while (!setup.native.busy) {
    if (Date.now() >= until) assert.fail("Reviewer did not dispatch")
    await scheduler.wait(10)
  }
  const original = await setup.runner.execution.inspect(requested.reviewID)
  const finishing = setup.runner.wait(requested.reviewID)
  const stop = setup.client.session.abort
  setup.client.session.abort = async (request) => { setup.calls.push(["abort-unconfirmed", request]); return { data: false } }
  const cancelled = await broker.cancel(setup.coordinator, setup.task.id)
  assert.equal(cancelled.reviewStop.status, "unconfirmed")
  assert.match((await finishing).error, /cancelled/i)
  assert.equal((await setup.runner.execution.inspect(requested.reviewID)).record.status, "active")
  setup.client.session.abort = stop
  const retried = await broker.cancel(setup.coordinator, setup.task.id)
  assert.equal(retried.reviewStop.status, "confirmed")
  const after = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(after.task.state, "cancelled")
  assert.equal(after.record.status, "interrupted")
  assert.equal(after.input.digest, original.input.digest)
  assert.equal(after.input.deadlineAt, original.input.deadlineAt)
  assert.deepEqual(after.task.candidate, original.task.candidate)
  assert.deepEqual(after.task.counters, original.task.counters)
  assert.equal(setup.native.prompts, 1)
  assert.equal(setup.calls.filter(([name]) => name === "abort-unconfirmed").length, 1)
  assert.equal(setup.calls.filter(([name]) => name === "abort").length, 1)
  assert.equal((await broker.cancel(setup.coordinator, setup.task.id)).reviewStop.status, "confirmed")
  assert.equal(setup.calls.filter(([name]) => name === "abort").length, 1)
})

test("cancelling a dispatched review stops its original native session before deadline without replay", { timeout: 120000 }, async (t) => {
  const setup = await setupRunner(t, { pendingPrompt: true, reviewTimeoutMs: 3000 })
  assert.equal(typeof setup.runner.cancel, "function")
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  const until = Date.now() + 15000
  while (!setup.native.busy) {
    if (Date.now() >= until) assert.fail(`Reviewer did not dispatch: ${(await setup.store.task(setup.task.id)).lastError}`)
    await scheduler.wait(10)
  }
  const original = await setup.runner.execution.inspect(requested.reviewID)
  assert.ok(original.input.deadlineAt > Date.now())
  const task = await setup.store.task(setup.task.id)
  await setup.store.transition(task.id, { revision: task.revision, state: "cancelled", phase: "ended" })
  const finishing = setup.runner.wait(requested.reviewID)
  const cleanupStart = setup.calls.length
  const result = await setup.runner.cancel(setup.coordinator, requested.reviewID)
  assert.equal(result.status, "confirmed")
  assert.match((await finishing).error, /cancelled/i)
  const stopped = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(stopped.task.state, "cancelled")
  assert.deepEqual(stopped.task.candidate, original.task.candidate)
  assert.deepEqual(stopped.task.counters, original.task.counters)
  assert.equal(stopped.input.digest, original.input.digest)
  assert.equal(stopped.input.deadlineAt, original.input.deadlineAt)
  assert.equal(stopped.record.nativeStop.status, "confirmed")
  assert.equal(stopped.record.status, "interrupted")
  assert.equal(setup.calls.filter(([name]) => name === "abort").length, 1)
  assert.deepEqual(setup.calls.slice(cleanupStart).filter(([name]) => ["abort", "status"].includes(name)).map(([name]) => name), ["abort", "status"],
    "explicit cancellation owns cleanup; the interrupted job must not perform a competing idle observation")
  assert.equal((await setup.runner.cancel(setup.coordinator, requested.reviewID)).status, "confirmed")
  assert.equal((await setup.runner.resume(setup.coordinator, requested.reviewID)).started, false)
  assert.equal(setup.native.prompts, 1)
  assert.equal(setup.calls.filter(([name]) => name === "abort").length, 1)
})

// Budgets cover fixture setup on a loaded machine; the review deadline stays well past
// the cancellation, so cancellation, not the deadline, is what stops the reviewer.
test("coder cleanup failure cannot skip the independent reviewer stop or its durable cancellation report", { timeout: 180000 }, async (t) => {
  const setup = await setupRunner(t, { pendingPrompt: true, reviewTimeoutMs: 120000 })
  const broker = await createTeamBroker({ workspace: setup.workspace, client: setup.client, readRegistry: async () => setup.registry })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  const finishing = setup.runner.wait(requested.reviewID)
  const inspect = broker.runner.inspect
  try {
    const until = Date.now() + 90000
    while (!setup.native.busy) {
      if (Date.now() >= until) {
        const state = await setup.runner.execution.inspect(requested.reviewID)
        assert.fail(`Reviewer did not dispatch: execution ${state.record?.status ?? "none"}, input ${state.input?.status ?? "none"}, calls ${JSON.stringify(setup.calls.map(([name]) => name))}`)
      }
      await scheduler.wait(10)
    }
    const before = await setup.runner.execution.inspect(requested.reviewID)
    assert.ok(Date.now() < before.input.deadlineAt, "the review deadline has not passed before cancellation")
    let once = true
    broker.runner.inspect = async (id) => {
      if (once) { once = false; throw new Error("EIO coder cleanup") }
      return inspect(id)
    }
    const result = await broker.cancel(setup.coordinator, setup.task.id).catch((error) => ({ error: error.message }))
    assert.equal(setup.native.busy, false)
    assert.equal(result.coderStop.status, "unconfirmed")
    assert.match(result.coderStop.detail, /EIO coder cleanup/)
    assert.equal(result.reviewStop.status, "confirmed")
    assert.deepEqual(await setup.store.records("cancellations").read(`${setup.task.id}.json`), result)
    assert.match((await finishing).error, /cancelled/i)
    const after = await setup.runner.execution.inspect(requested.reviewID)
    assert.equal(after.task.state, "cancelled")
    assert.equal(after.record.nativeStop.status, "confirmed")
    assert.equal(after.input.digest, before.input.digest)
    assert.deepEqual(after.task.counters, before.task.counters)
    assert.equal(setup.native.prompts, 1)
    assert.equal(setup.calls.filter(([name]) => name === "abort").length, 1)
  } finally {
    broker.runner.inspect = inspect
    // A failure before the cancellation above still cancels the task, so the review stop
    // runs now instead of waiting out the review deadline.
    if ((await setup.store.task(setup.task.id)).state !== "cancelled")
      await broker.cancel(setup.coordinator, setup.task.id).catch((error) => t.diagnostic(`cleanup task cancel: ${error.message}`))
    await setup.runner.cancel(setup.coordinator, requested.reviewID).catch((error) => t.diagnostic(`cleanup review cancel: ${error.message}`))
    await finishing
  }
})

test("review cancellation requires its owning coordinator and an already-cancelled task", async (t) => {
  const setup = await setupRunner(t)
  assert.equal(typeof setup.runner.cancel, "function")
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  await setup.runner.wait(requested.reviewID)
  const foreign = { sessionID: "ses_other", directory: setup.workspace }
  await setup.store.registerCoordinator(foreign)
  await assert.rejects(setup.runner.cancel(foreign, requested.reviewID), /owning coordinator/)
  await assert.rejects(setup.runner.cancel(setup.coordinator, requested.reviewID), /cancelled task/)
  assert.equal((await setup.store.task(setup.task.id)).state, "ready")
  assert.equal(setup.calls.filter(([name]) => name === "abort").length, 0)
})

test("an unconfirmed review cancellation retains the original claim until explicit cleanup proves idle", { timeout: 120000 }, async (t) => {
  const setup = await setupRunner(t, { pendingPrompt: true, reviewTimeoutMs: 3000 })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  const until = Date.now() + 15000
  while (!setup.native.busy) {
    if (Date.now() >= until) assert.fail("Reviewer did not dispatch")
    await scheduler.wait(10)
  }
  const abort = setup.client.session.abort
  setup.client.session.abort = async (request) => { setup.calls.push(["abort-unconfirmed", request]); return { data: false } }
  const task = await setup.store.task(setup.task.id)
  await setup.store.transition(task.id, { revision: task.revision, state: "cancelled", phase: "ended" })
  try {
    assert.equal((await setup.runner.cancel(setup.coordinator, requested.reviewID)).status, "unconfirmed")
    const held = await setup.runner.execution.inspect(requested.reviewID)
    assert.equal(held.record.status, "active")
    assert.equal(held.record.nativeStop.status, "unconfirmed")
    assert.equal((await setup.runner.resume(setup.coordinator, requested.reviewID)).started, false)
    setup.client.session.abort = abort
    assert.equal((await setup.runner.cancel(setup.coordinator, requested.reviewID)).status, "confirmed")
    const stopped = await setup.runner.execution.inspect(requested.reviewID)
    assert.equal(stopped.record.status, "interrupted")
    assert.equal(stopped.input.digest, held.input.digest)
    assert.equal(stopped.input.deadlineAt, held.input.deadlineAt)
    assert.equal(setup.native.prompts, 1)
  } finally {
    setup.client.session.abort = abort
    await setup.runner.cancel(setup.coordinator, requested.reviewID).catch(() => {})
  }
})

test("a late cancelled session is reconciled from its exact intent without ever prompting", { timeout: 120000 }, async (t) => {
  const setup = await setupRunner(t, { nativeTimeoutMs: 1000 })
  const create = setup.client.session.create
  const response = Promise.withResolvers()
  const created = Promise.withResolvers()
  setup.client.session.create = async (request) => {
    setup.native.creating = true
    await response.promise
    const result = await create(request)
    created.resolve(result)
    return result
  }
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  const until = Date.now() + 15000
  while (!setup.native.creating) {
    if (Date.now() >= until) assert.fail("Reviewer did not begin creation")
    await scheduler.wait(10)
  }
  const task = await setup.store.task(setup.task.id)
  await setup.store.transition(task.id, { revision: task.revision, state: "cancelled", phase: "ended" })
  assert.equal((await setup.runner.cancel(setup.coordinator, requested.reviewID)).status, "unconfirmed")
  response.resolve()
  await created.promise
  assert.equal((await setup.runner.cancel(setup.coordinator, requested.reviewID)).status, "confirmed")
  const stopped = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(stopped.task.state, "cancelled")
  assert.equal(stopped.record.status, "interrupted")
  assert.equal(stopped.record.creation.status, "confirmed")
  assert.equal(stopped.review.sessionID, "ses_review")
  assert.equal(stopped.input, undefined)
  assert.equal(setup.native.creates, 1)
  assert.equal(setup.native.prompts, 0)
  assert.equal((await setup.runner.resume(setup.coordinator, requested.reviewID)).started, false)
})

test("rejection returns actionable findings to fixing, invalidates the pointer and never launches tests", async (t) => {
  const setup = await setupRunner(t, { approved: false })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  const result = await setup.runner.wait(requested.reviewID)
  assert.equal(result.error, undefined)
  const task = await setup.store.task(setup.task.id)
  assert.equal(task.state, "fixing")
  assert.match(task.lastError, /Ownership check missing/)
  assert.equal(task.reviewID, null)
  assert.equal(task.candidate, null)
  assert.equal(await setup.store.records(`review-checks/${requested.reviewID}`).read("test.json"), undefined)
  assert.equal((await setup.runner.execution.inspect(requested.reviewID)).verdict.approved, false)
})

test("an answer without a structured verdict cannot approve the candidate and gets a fresh uncharged review", async (t) => {
  const setup = await setupRunner(t, { noVerdict: true })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  const result = await setup.runner.wait(requested.reviewID)
  assert.equal(result.blocked, true, result.error)
  const task = await setup.store.task(setup.task.id)
  assert.equal(task.state, "waiting-review")
  assert.equal(task.reviewID, null)
  assert.equal(task.reviewFailureID, requested.reviewID)
  assert.equal(setup.native.prompts, 2)
  assert.deepEqual(task.candidate, setup.review.candidate)
  assert.equal((await setup.runner.execution.inspect(requested.reviewID)).record.status, "interrupted")
  const source = await readReviewFailure(setup.store, requested.reviewID)
  assert.equal(source.failure.reason, "missing-verdict-after-reminder")
  assert.equal(source.failure.nativeUserID, "msg_review_2")
  assert.equal(source.input.messageID, "msg_review")
  assert.equal(await setup.store.records(`review-checks/${requested.reviewID}`).read("test.json"), undefined)
  const view = await readTeamView(setup.store, { sessionID: setup.coordinator.sessionID })
  assert.match(teamTaskLabel(view.tasks[0]), /blocked/)
  await notifyFailedReview(setup.store, task)
  await notifyFailedReview(setup.store, await setup.store.task(task.id))
  const box = setup.store.records(`mail/coordinator-${task.coordinator.sessionID}`)
  const mail = (await Promise.all((await box.list()).map((name) => box.read(name)))).filter((entry) => entry.urgent && entry.intent === "finding")
  assert.equal(mail.length, 1, "failed round has one durable urgent notice")
  let wakes = 0
  setup.client.session.promptAsync = async () => { wakes++; return { data: true } }
  const options = buildConfig(setup.registry, "/tmp/unused-failed-review-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  await attachSession(setup.store, setup.coordinator.sessionID)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
  t.after(() => hooks.dispose?.())
  for (let attempt = 0; attempt < 2; attempt++) await hooks.event({ event: { type: "session.idle", properties: { sessionID: task.coordinator.sessionID } } })
  await hooks.dispose?.()
  await attachSession(setup.store, setup.coordinator.sessionID)
  const reloaded = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
  t.after(() => reloaded.dispose?.())
  await reloaded.event({ event: { type: "session.idle", properties: { sessionID: task.coordinator.sessionID } } })
  await reloaded.dispose?.()
  assert.equal(wakes, 1, "the root wakes its coordinator once across reload")
  // The root starts a fresh review of the same candidate by the same reviewer instead of waiting
  // for main; a verdict-less round never counts as a content rejection.
  const after = await setup.store.task(task.id)
  assert.ok(after.counters.reviewRounds >= 2 && after.counters.reviewRounds <= 1 + AUTO_FRESH_REVIEWS, `fresh reviews: ${after.counters.reviewRounds - 1}`)
  assert.equal(reviewRoundsUsed(after), 0)
  const fresh = await setup.store.records("reviews").read(`${after.reviewHistory[1]}.json`)
  assert.notEqual(fresh.id, requested.reviewID)
  assert.equal(fresh.round, source.review.round + 1)
  assert.deepEqual(fresh.candidate, source.review.candidate)
  assert.equal(fresh.reviewer.agent, source.review.reviewer.agent)
  assert.ok(await readReviewFailure(setup.store, requested.reviewID), "historical failure survives the fresh review")
  await Promise.all(after.reviewHistory.map((id) => setup.runner.wait(id)))
})

// The live failure: an update killed NurelCode while it admitted a review. Its claim stayed active
// under the dead process, the main session that owned the task was no longer on screen, and the
// root skipped the review because it acted only for an attached, idle coordinator.
test("the root resumes a review whose NurelCode process died, for an unattached main session, and tells main once", async (t) => {
  const setup = await setupRunner(t)
  const execution = createReviewExecution(setup.store)
  const acquired = await execution.acquire(setup.review.id)
  await setup.state("reviewing")
  const creation = await execution.beginCreation(acquired.ticket)
  setup.native.sessions.push({ ...creation.intent, id: "ses_review" })
  await execution.confirmSession(acquired.ticket, { ...creation.intent, id: "ses_review" })
  await setup.store.registerReviewer({ sessionID: "ses_review", directory: setup.review.directory, agent: setup.review.reviewer.agent, parentSessionID: setup.coordinator.sessionID })
  await execution.admit(acquired.ticket, { text: "Review this exact candidate", system: "Frozen review system" })
  const child = spawn(process.execPath, ["-e", ""])
  await new Promise((resolve) => child.on("exit", resolve))
  await setup.store.withStoreLock(async () => {
    const record = await setup.store.records("review-runners").read(`${setup.review.id}.json`)
    await setup.store.records("review-runners").write(`${setup.review.id}.json`, { ...record, pid: child.pid, token: randomUUID() })
  })
  const before = await setup.runner.execution.inspect(setup.review.id)
  assert.equal(before.input.stage, "planning")
  assert.equal(before.task.state, "reviewing")
  const options = buildConfig(setup.registry, "/tmp/unused-orphan-review-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
  t.after(() => hooks.dispose?.())
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
  const result = await setup.runner.wait(setup.review.id)
  assert.equal(result.error, undefined, result.error)
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
  await hooks.dispose?.()
  const after = await setup.runner.execution.inspect(setup.review.id)
  assert.equal(after.task.state, "ready")
  assert.equal(after.input.id, before.input.id, "the original input resumed; no fresh review was needed")
  assert.equal(after.input.status, "completed")
  assert.equal(after.task.counters.reviewRounds, 1)
  assert.equal(setup.native.prompts, 1)
  const notes = (await readTeamLog(setup.store.directory, { task: setup.task.id })).filter((row) => row.type === "note" && /^Review restarted after restart/.test(row.detail))
  assert.equal(notes.length, 1)
  const box = setup.store.records(`mail/coordinator-${setup.coordinator.sessionID}`)
  const mail = (await Promise.all((await box.list()).map((name) => box.read(name)))).filter((entry) => /Review restarted after restart/.test(entry.body ?? ""))
  assert.equal(mail.length, 1, "main hears of the restart once")
  assert.equal(mail[0].urgent, false, "a recovered restart wakes nobody")
})

// The live state of task 8cee9ef0: the review interrupted with "Native review final is not a
// completed frozen reviewer turn" after the reviewer's last turn ended without a normal stop. On
// resume, the stored final gets the reviewer's one verdict nudge instead of failing every attempt.
test("an interrupted review whose stored final was cut off is nudged for its verdict on resume", async (t) => {
  const setup = await setupRunner(t, { noVerdict: "first", cutFirst: true, crashPrompt: true })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  const first = await setup.runner.wait(requested.reviewID)
  assert.match(first.error, /response lost/)
  const interrupted = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(interrupted.task.state, "reviewing")
  assert.equal(interrupted.task.phase, "interrupted")
  assert.equal(interrupted.record.status, "interrupted")
  assert.equal(interrupted.input.status, "bound")
  assert.equal(setup.native.messages.at(-1).info.finish, "length")
  assert.equal((await setup.runner.resume(setup.coordinator, requested.reviewID)).started, true)
  const result = await setup.runner.wait(requested.reviewID)
  assert.equal(result.error, undefined, result.error)
  const after = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(after.task.state, "ready")
  assert.equal(after.task.lastError, null)
  assert.equal(after.reminder.status, "bound")
  assert.equal(after.reminder.payload.sourceAssistantID, "msg_final")
  assert.equal(after.input.status, "completed")
  assert.equal(after.verdict.approved, true)
  assert.equal(setup.native.prompts, 2, "one nudge, no repeated original input")
  assert.equal(after.task.counters.reviewRounds, 1)
  assert.equal(reviewRoundsUsed(after.task), 0)
})

test("one verdict reminder preserves the original input, budget and native model", async (t) => {
  const setup = await setupRunner(t, { noVerdict: "first", chargeRequests: true, reminderCheck: async ({ store, runner, review, native, client }) => {
    const state = await runner.execution.inspect(review.id)
    const actor = await store.actor({ sessionID: review.sessionID ?? "ses_review", directory: review.directory })
    assert.equal((await reviewRequestBudget(store, state.review, state.input)).counters.modelRequests, 2)
    assert.deepEqual([...await store.reviewerJobs(actor.sessionID)], ["msg_review"])
    await assert.rejects(reviewUserRoot({ reviewRunner: runner.execution, client }, actor, "msg_review"), /does not belong/)
    await assert.rejects(reviewUserRoot({ reviewRunner: runner.execution, client }, actor, "msg_foreign"), /does not belong/)
    const first = native.messages.find((entry) => entry.info.id === "msg_final")
    await assert.rejects(reviewFinalEvidence({ reviewRunner: runner.execution, client }, actor, first.info), /does not belong/)
    const original = [...native.messages]
    try {
      native.messages.push({ info: { id: "msg_reminder_compaction", role: "user", sessionID: actor.sessionID }, parts: [{ type: "compaction", auto: true }] })
      const summary = { info: { ...original.at(-1).info, id: "msg_reminder_summary", parentID: "msg_reminder_compaction", agent: "compaction", mode: "compaction", summary: true }, parts: [] }
      native.messages.push(summary)
      const request = { actor, messageID: "msg_reminder_compaction", modelReference: actor.snapshot.model.reference }
      assert.deepEqual(await nativeRequestEvidence({ store, client }, request), { userID: request.messageID, assistantID: summary.info.id, jobMessageID: "msg_review", purpose: "compaction" })
      summary.info.time = { completed: Date.now() }
      summary.info.finish = "stop"
      summary.parts = [{ type: "text", text: "Review already performed; only record verdict." }]
      native.messages.push({ info: { id: "msg_reminder_continue", role: "user", sessionID: actor.sessionID }, parts: [{ type: "text", text: CONTINUE_TEXT, synthetic: true }] })
      native.messages.push({ info: { ...original.at(-1).info, id: "msg_reminder_continued", parentID: "msg_reminder_continue" }, parts: [] })
      assert.equal((await nativeRequestEvidence({ store, client }, { ...request, messageID: "msg_reminder_continue" })).jobMessageID, "msg_review")
    } finally { native.messages = original }
  } })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  const result = await setup.runner.wait(requested.reviewID)
  assert.equal(result.error, undefined)
  assert.equal(result.state, "ready")
  const state = await setup.runner.execution.inspect(requested.reviewID)
  const prompts = setup.calls.filter(([name]) => name === "prompt").map(([, request]) => request)
  assert.equal(prompts.length, 2)
  assert.equal(prompts[0].path.id, prompts[1].path.id)
  assert.deepEqual(prompts[0].body.model, prompts[1].body.model)
  assert.deepEqual([prompts[0].body.system, prompts[1].body.system], [undefined, undefined], "neither turn carries a system of its own")
  assert.notEqual(prompts[0].body.parts[0].id, prompts[1].body.parts[0].id)
  assert.deepEqual(state.input.payload.parts, prompts[0].body.parts)
  assert.equal(state.input.messageID, "msg_review")
  assert.equal(state.input.deadlineAt, state.reminder.payload.deadlineAt)
  assert.equal(state.verdict.userID, "msg_review")
  assert.equal(state.task.counters.reviewRounds, 1)
  assert.equal(state.failure, undefined)
})

for (const remainingRequests of [0, 1]) test(`a reviewer with ${remainingRequests} remaining model requests blocks without another generation`, async (t) => {
  const setup = await setupRunner(t, { noVerdict: "first", chargeRequests: true, remainingRequests })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  const result = await setup.runner.wait(requested.reviewID)
  assert.equal(result.blocked, true, result.error)
  const state = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(setup.native.prompts, 1)
  assert.equal(state.failure.reason, "missing-verdict-request-budget-exhausted")
  assert.equal(state.reminder.status, "prepared")
  assert.equal(state.task.state, "waiting-review")
  assert.deepEqual(state.task.candidate, setup.review.candidate)
  assert.equal(state.reminder.dispatchedAt, null)
  assert.equal(state.verdict, undefined)
  const job = await reviewRequestBudget(setup.store, state.review, state.input)
  assert.equal(job.limit - job.counters.modelRequests, remainingRequests)
  assert.equal(job.deadlineAt, state.input.deadlineAt)
  const digest = (value) => createHash("sha256").update(value).digest("hex")
  await setup.store.records(`reviewer-jobs/${digest(job.sessionID)}`).write(`${digest(job.messageID)}.json`, { ...job, counters: { modelRequests: job.limit - 2 } })
  await assert.rejects(readReviewFailure(setup.store, requested.reviewID), /Damaged immutable failed-review/)
})

test("two remaining model requests admit the single verdict reminder without resetting its job", async (t) => {
  const setup = await setupRunner(t, { noVerdict: "first", chargeRequests: true, remainingRequests: 2 })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  const result = await setup.runner.wait(requested.reviewID)
  assert.equal(result.error, undefined)
  assert.equal(result.state, "ready")
  assert.equal(setup.native.prompts, 2)
  const state = await setup.runner.execution.inspect(requested.reviewID)
  const job = await reviewRequestBudget(setup.store, state.review, state.input)
  assert.equal(job.limit - job.counters.modelRequests, 1)
  assert.equal(job.messageID, state.input.messageID)
  assert.equal(job.deadlineAt, state.input.deadlineAt)
  assert.equal(state.reminder.status, "bound")
  assert.equal(state.failure, undefined)
})

test("unknown verdict reminder delivery is never replayed on explicit resume", async (t) => {
  const setup = await setupRunner(t, { noVerdict: true, loseReminder: true })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  assert.match((await setup.runner.wait(requested.reviewID)).error, /response lost/)
  const before = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(before.reminder.status, "bound")
  for (let attempt = 0; attempt < 2; attempt++) {
    await setup.runner.resume(setup.coordinator, requested.reviewID)
    assert.match((await setup.runner.wait(requested.reviewID)).error, /no verified final/)
  }
  assert.equal(setup.native.prompts, 2)
  assert.equal((await setup.runner.execution.inspect(requested.reviewID)).reminder.digest, before.reminder.digest)
})

test("a prepared reminder resumes once after its original setup allowance elapsed", async (t) => {
  const setup = await setupRunner(t, { noVerdict: "first" })
  const dispatch = setup.runner.execution.dispatchVerdictReminder
  let crashed = false
  setup.runner.execution.dispatchVerdictReminder = async (ticket) => {
    if (!crashed) { crashed = true; throw new Error("Crash after reminder preparation") }
    return dispatch(ticket)
  }
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  assert.match((await setup.runner.wait(requested.reviewID)).error, /after reminder preparation/)
  const before = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(before.reminder.status, "prepared")
  assert.equal(setup.native.prompts, 1)
  await setup.store.records("review-runners").write(`${requested.reviewID}.json`, { ...before.record, setupDeadlineAt: Date.now() - 1 })
  await setup.runner.resume(setup.coordinator, requested.reviewID)
  const result = await setup.runner.wait(requested.reviewID)
  assert.equal(result.error, undefined)
  assert.equal(result.state, "ready")
  const after = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(after.reminder.digest, before.reminder.digest)
  assert.equal(after.input.digest, before.input.digest)
  assert.equal(after.input.deadlineAt, before.input.deadlineAt)
  assert.equal(setup.native.prompts, 2)
})

test("published failed-review evidence recovers its task pointer after a real metadata write failure and deadline", async (t) => {
  const setup = await setupRunner(t, { noVerdict: true, reviewTimeoutMs: 120000, reminderCheck: async ({ store }) => {
    await chmod(path.join(store.directory, "tasks"), 0o500)
  } })
  const folder = path.join(setup.store.directory, "tasks")
  t.after(() => chmod(folder, 0o700).catch(() => {}))
  const fail = setup.runner.execution.fail
  setup.runner.execution.fail = async (...args) => {
    try { return await fail(...args) } catch (error) {
      const published = await setup.runner.execution.inspect(setup.review.id)
      if (published.failure) t.mock.timers.enable({ apis: ["Date"], now: published.input.deadlineAt + 10 })
      throw error
    }
  }
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  const result = await setup.runner.wait(requested.reviewID)
  await chmod(folder, 0o700)
  assert.match(result.error, /EACCES|EPERM/)
  const before = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(before.task.state, "reviewing")
  assert.equal(before.task.reviewID, requested.reviewID)
  assert.equal(before.failure.status, "failed", "outcome publication preceded the failed pointer write")
  assert.equal(await readReviewTimeout(setup.store, requested.reviewID), null, "a published failure must not also publish a competing timeout")
  assert.ok(before.task.deadlineAt > before.input.deadlineAt + 100)
  setup.runner.execution.fail = fail
  await setup.runner.resume(setup.coordinator, requested.reviewID)
  const recovered = await setup.runner.wait(requested.reviewID)
  assert.equal(recovered.error, undefined)
  assert.equal(recovered.blocked, true)
  const after = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(after.task.state, "waiting-review")
  assert.equal(after.task.reviewID, null)
  assert.equal(after.failure.digest, before.failure.digest)
  assert.deepEqual(after.task.counters, before.task.counters)
  assert.deepEqual(after.task.candidate, before.task.candidate)
  assert.equal(after.input.deadlineAt, before.input.deadlineAt)
  assert.equal(setup.native.prompts, 2, "metadata recovery sends no model request")
})

test("review lineage rejects a reminder bound during an initially empty reminder lookup", async (t) => {
  const setup = await setupRunner(t, { noVerdict: true })
  setup.runner.execution.prepareVerdictReminder = async () => { throw new Error("Legacy review stopped before reminder preparation") }
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  await setup.runner.wait(requested.reviewID)
  const execution = createReviewExecution(setup.store)
  const acquired = await execution.acquire(requested.reviewID)
  assert.equal(acquired.acquired, true)
  t.after(() => execution.release(acquired.ticket, { interrupted: true }).catch(() => {}))
  await execution.markStop(acquired.ticket, { status: "confirmed", detail: "Fixture verified native idle" })
  const actor = await setup.store.actor({ sessionID: "ses_review", directory: setup.review.directory })
  const current = execution.current
  execution.current = async (...args) => {
    const input = await current(...args)
    const reminder = await execution.prepareVerdictReminder(acquired.ticket, { userID: input.messageID, assistantID: "msg_final" })
    await execution.dispatchVerdictReminder(acquired.ticket)
    await execution.bindVerdictReminder(actor, { partID: reminder.payload.parts[0].id, messageID: "msg_concurrent_reminder" })
    return input
  }
  await assert.rejects(reviewUserRoot({ reviewRunner: execution, client: setup.client }, actor, "msg_review"), /changed during lineage/)
})

test("root automatically resumes a legacy interrupted no-verdict review once", async (t) => {
  const setup = await setupRunner(t, { noVerdict: "first", run: async () => commandResult() })
  const prepare = setup.runner.execution.prepareVerdictReminder
  setup.runner.execution.prepareVerdictReminder = async () => { throw new Error("Review finished without a structured verdict") }
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  assert.match((await setup.runner.wait(requested.reviewID)).error, /without a structured verdict/)
  setup.runner.execution.prepareVerdictReminder = prepare
  const before = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(before.reminder, undefined)
  await setup.store.records("review-runners").write(`${requested.reviewID}.json`, { ...before.record, setupDeadlineAt: Date.now() - 1 })
  const options = buildConfig(setup.registry, "/tmp/unused-legacy-review-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  await attachSession(setup.store, setup.coordinator.sessionID)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
  t.after(() => hooks.dispose?.())
  await attachSession(setup.store, setup.coordinator.sessionID)
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
  const recovered = await setup.runner.wait(requested.reviewID)
  assert.equal(recovered.error, undefined)
  assert.equal(recovered.state, "ready")
  assert.equal(setup.native.prompts, 2)
  await hooks.dispose?.()
})

test("root resumes a review whose nurelcode process ended while it was active", async (t) => {
  const setup = await setupRunner(t, { crashPrompt: true })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  assert.match((await setup.runner.wait(requested.reviewID)).error, /response lost/)
  const crashed = await setup.runner.execution.inspect(requested.reviewID)
  // A process that dies holding the claim never releases it: the record stays active under
  // that process, which has since exited.
  const ended = spawn(process.execPath, ["-e", ""])
  await new Promise((resolve) => ended.once("exit", resolve))
  await setup.store.records("review-runners").write(`${requested.reviewID}.json`, { ...crashed.record, status: "active", pid: ended.pid, token: randomUUID() })
  const options = buildConfig(setup.registry, "/tmp/unused-orphan-review-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  await attachSession(setup.store, setup.coordinator.sessionID)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
  t.after(() => hooks.dispose?.())
  await attachSession(setup.store, setup.coordinator.sessionID)
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
  const recovered = await setup.runner.wait(requested.reviewID)
  assert.equal(recovered.error, undefined)
  assert.equal(recovered.state, "ready")
  assert.equal(setup.native.prompts, 1, "the stored final is adopted, never prompted again")
  await hooks.dispose?.()
})

test("root resumes an approved review left active by this process when its release failed", async (t) => {
  const setup = await setupRunner(t, { crashPrompt: true })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  assert.match((await setup.runner.wait(requested.reviewID)).error, /response lost/)
  const crashed = await setup.runner.execution.inspect(requested.reviewID)
  // A release that timed out on the store lock left the record active under this living process,
  // with no claim in memory: before, recovery read it as busy until NurelCode restarted.
  await setup.store.records("review-runners").write(`${requested.reviewID}.json`, { ...crashed.record, status: "active", pid: process.pid, token: randomUUID() })
  const options = buildConfig(setup.registry, "/tmp/unused-unreleased-review-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  await attachSession(setup.store, setup.coordinator.sessionID)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
  t.after(() => hooks.dispose?.())
  await attachSession(setup.store, setup.coordinator.sessionID)
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
  const recovered = await setup.runner.wait(requested.reviewID)
  assert.equal(recovered.error, undefined)
  assert.equal(recovered.state, "ready")
  assert.equal(setup.native.prompts, 1, "the stored final is adopted, never prompted again")
  await hooks.dispose?.()
})

test("root resumes a review that NurelCode released as interrupted when it stopped", async (t) => {
  const setup = await setupRunner(t, { crashPrompt: true, run: async () => commandResult() })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  assert.match((await setup.runner.wait(requested.reviewID)).error, /response lost/)
  const crashed = await setup.runner.execution.inspect(requested.reviewID)
  // A process that stops cleanly releases its claim as interrupted, its input still bound, with no
  // failure or reminder recorded: nothing else would ever resume it.
  await setup.store.records("review-runners").write(`${requested.reviewID}.json`, { ...crashed.record, status: "interrupted", releasedAt: Date.now() })
  assert.equal(crashed.failure, undefined)
  assert.equal(crashed.reminder, undefined)
  assert.equal(crashed.input.status, "bound")
  const task = await setup.store.task(crashed.task.id)
  assert.equal(task.state, "reviewing")
  const options = buildConfig(setup.registry, "/tmp/unused-released-review-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  await attachSession(setup.store, setup.coordinator.sessionID)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
  t.after(() => hooks.dispose?.())
  await attachSession(setup.store, setup.coordinator.sessionID)
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
  const recovered = await setup.runner.wait(requested.reviewID)
  assert.equal(recovered.error, undefined)
  assert.equal(recovered.state, "ready")
  const settled = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(settled.input.digest, crashed.input.digest)
  assert.equal(settled.task.deadlineAt, crashed.task.deadlineAt)
  assert.deepEqual(settled.task.counters, crashed.task.counters)
  assert.equal(setup.native.prompts, 1, "the original persisted final settles without a new native prompt")
  await hooks.dispose?.()
})

test("a review whose process ended and cannot resume tells the coordinator once", async (t) => {
  const setup = await setupRunner(t, { crashPrompt: true })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  assert.match((await setup.runner.wait(requested.reviewID)).error, /response lost/)
  const crashed = await setup.runner.execution.inspect(requested.reviewID)
  const ended = spawn(process.execPath, ["-e", ""])
  await new Promise((resolve) => ended.once("exit", resolve))
  await setup.store.records("review-runners").write(`${requested.reviewID}.json`, { ...crashed.record, status: "active", pid: ended.pid, token: randomUUID() })
  // The resume itself refuses (as an expired input would).
  const resume = setup.runner.resume
  setup.runner.resume = async () => ({ started: false, reason: "Review input expired and was stopped; this review cannot resume or reset its allowance" })
  t.after(() => { setup.runner.resume = resume })
  const options = buildConfig(setup.registry, "/tmp/unused-orphan-refusal-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  await attachSession(setup.store, setup.coordinator.sessionID)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
  t.after(() => hooks.dispose?.())
  const idle = async () => { await attachSession(setup.store, setup.coordinator.sessionID); return hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } }) }
  await idle()
  await idle()
  const inbox = await readInbox(setup.store, await setup.store.actor(setup.coordinator))
  const notices = inbox.messages.filter((message) => /could not be resumed/.test(message.body))
  assert.equal(notices.length, 1, "told once")
  assert.match(notices[0].body, /Review input expired and was stopped/)
  assert.equal((await setup.store.task(crashed.task.id)).state, "reviewing", "the notice changes nothing by itself")
  await hooks.dispose?.()
})

test("lost create response is adopted on explicit resume without creating another session", async (t) => {
  const setup = await setupRunner(t, { crashCreate: true })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  assert.match((await setup.runner.wait(requested.reviewID)).error, /response lost/)
  await setup.runner.request(setup.coordinator, setup.input)
  assert.equal(setup.native.creates, 1, "ordinary re-request does not resume unknown work")
  await setup.runner.resume(setup.coordinator, requested.reviewID)
  const result = await setup.runner.wait(requested.reviewID)
  assert.equal(result.error, undefined)
  assert.equal(result.state, "ready")
  assert.equal(setup.native.creates, 1)
  assert.equal(setup.native.prompts, 1)
})

test("lost final response reconciles its existing verdict/final without a second prompt", async (t) => {
  const setup = await setupRunner(t, { crashPrompt: true })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  assert.match((await setup.runner.wait(requested.reviewID)).error, /response lost/)
  const interrupted = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(interrupted.input.status, "bound")
  await setup.runner.resume(setup.coordinator, requested.reviewID)
  const result = await setup.runner.wait(requested.reviewID)
  assert.equal(result.error, undefined)
  assert.equal(result.recovered, true)
  assert.equal(result.state, "ready")
  const completed = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(completed.input.deadlineAt, interrupted.input.deadlineAt)
  assert.equal(completed.input.messageID, interrupted.input.messageID)
  assert.equal(setup.native.prompts, 1)
})

test("completed input recovery confirms a carried stop before settlement and release", async (t) => {
  const setup = await setupRunner(t)
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  assert.equal((await setup.runner.wait(requested.reviewID)).state, "ready")
  const records = setup.store.records("review-runners")
  const prior = await records.read(`${requested.reviewID}.json`)
  await records.write(`${requested.reviewID}.json`, { ...prior, nativeStop: { status: "unconfirmed", at: Date.now(), detail: "Carried stop proof" } })
  const before = setup.calls.length
  await setup.runner.resume(setup.coordinator, requested.reviewID)
  const result = await setup.runner.wait(requested.reviewID)
  assert.equal(result.error, undefined)
  assert.equal(result.state, "ready")
  assert.ok(setup.calls.slice(before).some(([name]) => name === "status"))
  const after = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(after.record.nativeStop.status, "confirmed")
  assert.equal(after.record.status, "idle")
  assert.equal(setup.native.prompts, 1)
})

test("completed-input recovery retains an unconfirmed busy owner and cannot approve before idle", async (t) => {
  const setup = await setupRunner(t)
  const check = setup.runner.execution.check
  let crashed = false
  setup.runner.execution.check = async (ticket) => {
    const result = await check(ticket)
    if (!crashed && result.input?.status === "completed") { crashed = true; throw new Error("Crash after final persistence, before settlement") }
    return result
  }
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  assert.match((await setup.runner.wait(requested.reviewID)).error, /before settlement/)
  assert.equal((await setup.store.task(setup.task.id)).state, "reviewing")
  const records = setup.store.records("review-runners")
  const prior = await records.read(`${requested.reviewID}.json`)
  await records.write(`${requested.reviewID}.json`, { ...prior, nativeStop: { status: "confirmed", at: Date.now(), detail: "Previously idle native loop" } })
  setup.native.busy = true
  await setup.runner.resume(setup.coordinator, requested.reviewID)
  assert.match((await setup.runner.wait(requested.reviewID)).error, /still busy/)
  const busy = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(busy.task.state, "reviewing")
  assert.equal(busy.record.status, "active")
  assert.equal(busy.record.nativeStop.status, "unconfirmed")
  assert.equal(await setup.store.records(`review-checks/${requested.reviewID}`).read("test.json"), undefined)
  setup.native.busy = false
  await setup.runner.resume(setup.coordinator, requested.reviewID)
  assert.equal((await setup.runner.wait(requested.reviewID)).state, "ready")
  assert.equal(setup.native.prompts, 1)
  assert.equal(setup.calls.filter(([name]) => name === "abort").length, 0)
})

test("the frozen review deadline aborts its native session and cannot approve or reset the allowance", async (t) => {
  const setup = await setupRunner(t, { pendingPrompt: true, reviewTimeoutMs: 1000 })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  const result = await setup.runner.wait(requested.reviewID)
  assert.match(result.error, /deadline exceeded/)
  assert.equal(setup.calls.filter(([name]) => name === "abort").length, 1)
  const report = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(report.record.nativeStop.status, "confirmed")
  assert.equal(report.input.status, "bound")
  assert.equal(report.task.state, "waiting-review")
  assert.equal(report.verdict, undefined)
  const resumed = await setup.runner.resume(setup.coordinator, requested.reviewID)
  assert.equal(resumed.started, false)
  assert.match(resumed.reason, /refunded.*fresh review/)
  assert.deepEqual(report.task.reviewRefunds, [requested.reviewID])
  assert.equal(setup.native.prompts, 1)
  assert.equal(setup.calls.filter(([name]) => name === "abort").length, 1)
  assert.equal((await setup.runner.execution.inspect(requested.reviewID)).input.deadlineAt, report.input.deadlineAt)
})

test("a hanging post-prompt final lookup settles and resumes from the stored final without another prompt", { timeout: 120000 }, async (t) => {
  const setup = await setupRunner(t, { hangFinal: true, nativeTimeoutMs: 500 })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  assert.equal(await Promise.race([setup.native.finalLookup.promise.then(() => true), setup.runner.wait(requested.reviewID).then(() => false)]), true, "the final lookup must actually start")
  const result = await Promise.race([setup.runner.wait(requested.reviewID), new Promise((resolve) => setTimeout(() => resolve({ error: "STILL PENDING" }), 3000))])
  assert.match(result.error, /deadline exceeded/)
  const report = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(report.record.status, "interrupted")
  assert.equal(report.record.nativeStop.status, "confirmed")
  assert.equal(report.input.status, "bound")
  assert.equal(report.task.state, "reviewing")
  setup.native.hangFinal = false
  await setup.runner.resume(setup.coordinator, requested.reviewID)
  const recovered = await setup.runner.wait(requested.reviewID)
  assert.equal(recovered.recovered, true)
  assert.equal(recovered.state, "ready")
  assert.equal(setup.native.prompts, 1)
  assert.equal((await setup.runner.execution.inspect(requested.reviewID)).input.deadlineAt, report.input.deadlineAt)
  assert.ok(setup.calls.some(([name, request]) => name === "messages" && request.signal?.aborted))
})

test("slow preparation does not consume the review execution allowance before first dispatch", { timeout: 120000 }, async (t) => {
  const setup = await setupRunner(t, { reviewTimeoutMs: 2000, admissionDelayMs: 2100 })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  const result = await setup.runner.wait(requested.reviewID)
  assert.equal(result.error, undefined)
  assert.equal(result.state, "ready")
  const report = await setup.runner.execution.inspect(requested.reviewID)
  assert.ok(report.input.dispatchedAt - report.input.createdAt >= 2100)
  assert.equal(report.input.deadlineAt, Math.min(report.task.deadlineAt, report.input.dispatchedAt + 2000))
  assert.match(report.input.payload.parts[0].text, /Frozen slow admission note/)
  assert.equal(setup.native.prompts, 1)
})

test("a workspace reuses its root-owned review driver explicitly and refuses differing initialization options", async (t) => {
  const setup = await setupRunner(t)
  assert.equal(createReviewRunner({ store: setup.store, client: setup.client }), setup.runner)
  for (const options of [{ client: { session: {} } }, { nativeTimeoutMs: 5 }, { registry: "/different/registry.json" }, { readRegistry: async () => setup.registry }])
    assert.throws(() => createReviewRunner({ store: setup.store, client: setup.client, ...options }), /already initialized with different/)
  const { getReviewRunner } = await import("../src/team-review-runner.js")
  assert.equal(getReviewRunner(setup.workspace), setup.runner)
  assert.equal(getReviewRunner(path.join(setup.workspace, "uninitialized")), undefined)
  assert.equal(setup.native.prompts, 0)
})

test("a dead-driver aborted no-verdict review retires its exact bound input without replay", async (t) => {
  const lifecycle = {}
  t.after(async () => { await lifecycle.root?.dispose?.(); if (lifecycle.setup) await lifecycle.setup.runner.wait(lifecycle.setup.reviewID) })
  const setup = lifecycle.setup = await setupRunner(t, { noVerdict: "first", crashPrompt: true })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  setup.reviewID = requested.reviewID
  assert.match((await setup.runner.wait(requested.reviewID)).error, /response lost/)
  const original = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(original.input.status, "bound")
  assert.equal(original.verdict, undefined)
  const oldFinal = setup.native.messages.at(-1)
  oldFinal.info.error = { name: "MessageAbortedError", data: { message: "Fixture original native turn aborted" } }
  delete oldFinal.info.finish
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
  await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve) })
  const record = { ...original.record, status: "active", pid: child.pid, token: randomUUID() }
  delete record.nativeStop
  await setup.store.records("review-runners").write(`${requested.reviewID}.json`, record)
  const task = await setup.store.task(setup.task.id)
  await setup.store.transition(task.id, { revision: task.revision, state: "reviewing", phase: "bound", lastError: null })
  const before = await setup.runner.execution.inspect(requested.reviewID)
  const options = buildConfig(setup.registry, "/tmp/unused-aborted-positive-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  await attachSession(setup.store, setup.coordinator.sessionID)
  lifecycle.root = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
  await attachSession(setup.store, setup.coordinator.sessionID)
  await lifecycle.root.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
  const result = await setup.runner.wait(requested.reviewID)
  assert.equal(result.refunded, true)
  assert.equal(result.state, "waiting-review")
  const after = await setup.runner.execution.inspect(requested.reviewID)
  const prompts = setup.calls.filter(([method]) => method === "prompt").map(([, input]) => input)
  assert.equal(prompts.length, 1, "the original aborted input is never replayed")
  assert.equal(setup.native.creates, 1)
  assert.equal(after.input.id, before.input.id)
  assert.equal(after.input.messageID, before.input.messageID)
  assert.equal(after.input.digest, before.input.digest)
  assert.deepEqual(after.input.payload, before.input.payload)
  assert.equal(after.input.deadlineAt, before.input.deadlineAt)
  assert.equal(after.input.status, "bound")
  assert.deepEqual(after.task.reviewRefunds, [requested.reviewID])
  assert.equal(after.task.reviewID, null)
  assert.equal(after.task.snapshotDigest, before.task.snapshotDigest)
  assert.equal(after.task.deadlineAt, before.task.deadlineAt)
  assert.equal(after.task.counters.reviewRounds, before.task.counters.reviewRounds)
  assert.equal(after.review.sessionID, before.review.sessionID)
  assert.equal(after.record.status, "interrupted")
  assert.equal(after.verdict, undefined)
})

// A reviewer's --timeout-ms is a time window as a coder's is: one that keeps making progress past it,
// here reading a new file every 100 ms for over two of its 3 s windows, gets a fresh window each time
// (src/team-budget.js reviewerWindow, the decision a coder's window takes) and finishes its review. One
// that makes none still times out at its window's end, as the expiry tests show.
test("a reviewer making progress past its time window gets a fresh one and finishes; its approval stands", { timeout: 60000 }, async (t) => {
  const setup = await setupRunner(t, { reviewTimeoutMs: 3000, workMs: 7000 })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  const result = await setup.runner.wait(requested.reviewID)
  assert.equal(result.error, undefined)
  assert.equal(result.state, "ready")
  const state = await setup.runner.execution.inspect(requested.reviewID)
  assert.ok(state.window.ms >= 2 * 3000 && state.window.ms % 3000 === 0, `fresh windows: ${state.window.ms} ms`)
  assert.ok(!await readReviewTimeout(setup.store, requested.reviewID), "it never timed out")
  const notes = (await readTeamLog(setup.store.directory, { task: setup.task.id })).filter((row) => /code-review's time window ended while it was making progress; NurelCode gave it a fresh one, to /.test(row.detail ?? ""))
  assert.equal(notes.length, state.window.ms / 3000)
})

// Past its first window a reviewer's records are judged by its due time, not its frozen deadline: one
// that worked into a fresh window and ended without a verdict gets its verdict reminder there, and the
// reminder is no damaged record.
test("a reviewer past its first time window gets its verdict reminder there and settles", { timeout: 60000 }, async (t) => {
  const setup = await setupRunner(t, { reviewTimeoutMs: 4000, workMs: 6000, noVerdict: "first" })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  const result = await setup.runner.wait(requested.reviewID)
  assert.equal(result.error, undefined)
  assert.equal(result.state, "ready")
  const state = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(state.reminder.status, "bound")
  assert.ok(state.reminder.createdAt >= state.input.deadlineAt, "the reminder came after the frozen deadline, within a fresh window")
})

test("a reviewer turn a model outage ended waits for the model and goes on with its own input, then settles as ever", { timeout: 60000 }, async (t) => {
  const outage = { name: "APIError", data: { message: "NurelCode: the request reached a model behind the nurel gateway and failed there (upstream_error); no reply came back, so no tool of it ran.", statusCode: 400 } }
  const setup = await setupRunner(t, { outageFirst: outage })
  const started = Date.now()
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  t.after(() => forgetCoder(requested.reviewID))
  // Without a time limit the root's watchdog judges the waiting turn: its quiet is no stall, as a
  // waiting coder's is not (src/team-watch.js).
  const waiting = async () => turnActivity(requested.reviewID).busy && Boolean(await setup.store.records("outages").read(`${requested.reviewID}.json`))
  // The wait lasts the model's 5 s; reaching it is setup work that a loaded machine took over the 4 s
  // once given here, so the look goes on until the wait is seen or the review has ended.
  const ended = { done: false }
  void setup.runner.wait(requested.reviewID).finally(() => { ended.done = true })
  while (!await waiting() && !ended.done) await scheduler.wait(20)
  assert.equal(await waiting(), true, "the wait for the model is the turn's activity")
  const result = await setup.runner.wait(requested.reviewID)
  assert.equal(result.error, undefined)
  assert.equal(result.state, "ready")
  assert.equal(turnActivity(requested.reviewID).busy, false, "until the model serves again")
  const prompts = setup.calls.filter(([name]) => name === "prompt").map(([, request]) => request)
  assert.equal(prompts.length, 2, "one automatic continue")
  assert.equal(prompts[1].body.messageID, "msg_review", "the continue is the review's own input, prompted again")
  assert.ok(Date.now() - started >= 4900, "it waited for the model")
  assert.equal((await setup.store.task(setup.task.id)).reviewRefunds?.length ?? 0, 0, "no attempt was retired")
})

test("infrastructure review failure dated before admission still reads, refunds and returns the candidate to waiting-review", async (t) => {
  const clock = { at: Date.now() - 10_000, since: undefined, now: () => clock.at + (clock.since === undefined ? 0 : Date.now() - clock.since) }
  const setup = await setupRunner(t, { hangFinal: true, reviewTimeoutMs: 500, nativeTimeoutMs: 1500, clock })
  void setup.native.finalLookup.promise.then(() => {
    clock.at += 1000
    clock.since = Date.now()
  })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  assert.match((await setup.runner.wait(requested.reviewID)).error, /deadline/)
  const failure = await readReviewInfrastructure(setup.store, requested.reviewID)
  const refund = await readReviewRefund(setup.store, requested.reviewID)
  const report = await setup.runner.execution.inspect(requested.reviewID)
  assert.ok(failure && failure.createdAt < report.review.createdAt, "pre-L92 ordering puts the observation before admission's wall clock")
  assert.equal(refund?.reviewID, requested.reviewID)
  assert.equal(report.task.state, "waiting-review")
  assert.equal(report.task.reviewID, null)
  assert.deepEqual(report.task.candidate, setup.task.candidate)
  assert.deepEqual(report.task.reviewRefunds, [requested.reviewID])
  const { digest, ...payload } = failure
  const bad = { ...payload, createdAt: 1.5 }
  await setup.store.records("review-infrastructure").write(`${requested.reviewID}.json`, { ...bad,
    digest: createHash("sha256").update(JSON.stringify(bad)).digest("hex") })
  await assert.rejects(readReviewInfrastructure(setup.store, requested.reviewID), /Damaged immutable infrastructure review failure/)
})

test("resume after setup expiry does not retire an unconfirmed session creation into an unrefundable infrastructure record", async (t) => {
  const clock = { at: Date.now(), now: () => clock.at }
  const setup = await setupRunner(t, { crashCreate: true, clock })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  assert.match((await setup.runner.wait(requested.reviewID)).error, /response lost/)
  const before = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(before.record.creation?.status, "unconfirmed")
  assert.equal(before.review.sessionID, null)
  clock.at = before.record.setupDeadlineAt + 1000
  assert.ok(clock.at < before.task.deadlineAt, "task deadline remains open after setup expiry")
  await setup.runner.resume(setup.coordinator, requested.reviewID)
  const resumed = await setup.runner.wait(requested.reviewID)
  assert.match(resumed.error, /setup deadline exceeded/i)
  assert.equal(await readReviewInfrastructure(setup.store, requested.reviewID), undefined)
  assert.equal(await readReviewRefund(setup.store, requested.reviewID), undefined)
  assert.equal(setup.native.creates, 1)
  assert.equal(setup.native.prompts, 0)
  const task = await setup.store.task(setup.task.id)
  await setup.store.transition(task.id, { revision: task.revision, state: "cancelled", phase: "ended" })
  setup.native.busy = true
  const cancelled = await setup.runner.cancel(setup.coordinator, requested.reviewID)
  assert.equal(cancelled.status, "confirmed")
  const after = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(after.review.sessionID, "ses_review")
  assert.equal(after.record.creation?.status, "confirmed")
  assert.equal(after.record.nativeStop?.status, "confirmed")
  assert.equal(setup.native.creates, 1)
  assert.equal(setup.calls.filter(([name]) => name === "abort").length, 1)
})

test("checkout verification failure on resume does not publish an unrefundable infrastructure record while creation is unconfirmed", async (t) => {
  const setup = await setupRunner(t, { crashCreate: true })
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  assert.match((await setup.runner.wait(requested.reviewID)).error, /response lost/)
  const before = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(before.record.creation?.status, "unconfirmed")
  assert.equal(before.review.sessionID, null)
  // Direct store precondition refuses infrastructure observation while creation is unconfirmed.
  const held = await setup.runner.execution.acquireForRun(requested.reviewID)
  assert.equal(held.acquired, true)
  await assert.rejects(setup.runner.execution.infrastructure(held.ticket, { reason: "checkout", source: "before-dispatch", userID: null, assistantID: null, errorName: null, status: null }),
    /unconfirmed.*reconcile creation/i)
  await setup.runner.execution.release(held.ticket, { interrupted: true })
  // Corrupt the review worktree so resume's checkout check fails before native creation reconciliation.
  await writeFile(path.join(before.review.directory, "unexpected.txt"), "dirty\n")
  await setup.runner.resume(setup.coordinator, requested.reviewID)
  const resumed = await setup.runner.wait(requested.reviewID)
  assert.match(resumed.error, /Review checkout changed/i)
  assert.match(resumed.error, /unconfirmed.*reconcile creation/i)
  assert.equal(await readReviewInfrastructure(setup.store, requested.reviewID), undefined)
  assert.equal(await readReviewRefund(setup.store, requested.reviewID), undefined)
  assert.equal(setup.native.creates, 1)
  assert.equal(setup.native.prompts, 0)
  // Cancellation still adopts and stops the original persisted session cleanly.
  const task = await setup.store.task(setup.task.id)
  await setup.store.transition(task.id, { revision: task.revision, state: "cancelled", phase: "ended" })
  setup.native.busy = true
  const cancelled = await setup.runner.cancel(setup.coordinator, requested.reviewID)
  assert.equal(cancelled.status, "confirmed")
  const after = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(after.review.sessionID, "ses_review")
  assert.equal(after.record.creation?.status, "confirmed")
  assert.equal(after.record.nativeStop?.status, "confirmed")
  assert.equal(setup.native.creates, 1)
  assert.equal(setup.calls.filter(([name]) => name === "abort").length, 1)
})
