import { appendFile, mkdir, readFile, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { setTimeout } from "node:timers/promises"
import { pluginTool } from "../../src/plugin-api.js"
import { teamStore } from "../../src/team-store.js"
import { freezeTask } from "../../src/team-config.js"
import { createTaskWorktree, commitTask, prepareTaskCandidate, runGit } from "../../src/team-worktree.js"
import { createReviewRunner } from "../../src/team-review-runner.js"
import { createReviewExecution } from "../../src/team-review-execution.js"
import { createReviewAdmissions } from "../../src/team-review-admission.js"
import { reviewIdentity } from "../../src/team-review-record.js"
import { createTeamBroker } from "../../src/team-broker.js"
import { createTaskRunner } from "../../src/team-runner.js"
import { createTaskRebases } from "../../src/team-rebase.js"
import { createIntegrationWorker, enqueueIntegration } from "../../src/team-integration-queue.js"
import { readTaskApproval } from "../../src/team-approval.js"
import { alive } from "../../src/lock.js"
import { createTaskSetup } from "../../src/team-setup.js"
import { taskToolHooks } from "../../src/team-tool-hooks.js"
import { writerPermissions, writerSystem } from "../../src/team-writer.js"
import { taskForDirectory, bindTaskInput, configureTaskInstance } from "../../src/team-native.js"
import { coderRequestEvidence } from "../../src/team-coder-lineage.js"
import { reviewDiffTool } from "../../src/team-review-diff.js"
import { bindReviewInput, reviewToolEvidence } from "../../src/team-review-input.js"
import { reviewForDirectory, configureReviewInstance, frozenReviewerSystem } from "../../src/team-review-config.js"
import { nativeRequestEvidence } from "../../src/team-native.js"
import { createTeamScheduler, teamFetch } from "../../src/team-transport.js"
import generationPlugin from "../../src/generation-plugin.js"
import { sendMail, readInbox } from "../../src/team-mail.js"
import { registerAdmissionHook } from "../../src/team-admission-hooks.js"
import { reviewRecovery } from "../../src/team-review-recovery.js"
import { startFreshReview } from "../../src/team-reminders.js"

export default async function reviewProvider(input, options) {
  const tool = await pluginTool(input)
  const store = await teamStore(options.workspace)
  const registry = JSON.parse(await readFile(options.registry, "utf8"))
  const review = await reviewForDirectory(store, input.directory)
  const task = await taskForDirectory(store, input.directory)
  const execution = createReviewExecution(store)
  const nativeAborts = []
  const admissions = []
  const probes = []
  const rootClient = options.expireReview || options.cancelReview || options.retryInterruptedReview ? { session: Object.fromEntries(["list", "get", "create", "prompt", "status", "messages", "abort"].map((name) => [name, async (args) => {
    if (name === "abort") nativeAborts.push(args.path.id)
    return input.client.session[name](args)
  }])) } : input.client
  const runner = !review && !task && createReviewRunner({ store, registry: options.registry, client: rootClient, bootstrap: async (review) => {
    await mkdir(path.join(review.directory, "node_modules"), { recursive: true })
    await symlink("../src", path.join(review.directory, "node_modules/workspace")).catch((error) => { if (error.code !== "EEXIST") throw error })
  } })
  const broker = !review && !task && options.coder && await createTeamBroker({ workspace: store.workspace, registry: options.registry, client: input.client,
    permissionFor: (task) => writerPermissions(task), prepare: createTaskSetup({ store }) })
  const coderRunner = task && createTaskRunner(store)
  const coderHooks = task && await taskToolHooks({ input, store, runner: coderRunner, tool })
  const generationOptions = review ? configureReviewInstance({ provider: {}, agent: {} }, review, store.workspace)
    : task && configureTaskInstance({ provider: {}, agent: {} }, task, store.workspace)
  const generation = generationOptions && await generationPlugin(input, { ...generationOptions, workspace: store.workspace })
  const scheduler = await createTeamScheduler({ workspace: store.workspace, configuredLanes: [{ main: true, reference: registry.main, provider: registry.providers.lan, model: registry.providers.lan.models.glm }],
    reconciliationEvidence: options.expireReview || options.cancelReview || options.retryInterruptedReview ? async ({ lease }) => {
      const stopped = await readFile(path.join(options.evidence, `${lease.sessionID}-provider-stop.json`), "utf8").then(JSON.parse, () => null)
      const status = await input.client.session.status({ query: { directory: lease.directory } })
      const messages = await input.client.session.messages({ path: { id: lease.sessionID }, query: { directory: lease.directory } })
      const final = messages.data.find((message) => message.info.id === lease.nativeAssistantID)
      const evidence = { nativeSettled: !status.error && !messages.error && (!status.data[lease.sessionID] || status.data[lease.sessionID].type === "idle")
        && final?.info.role === "assistant" && final.info.sessionID === lease.sessionID && !!final.info.time.completed && final.info.parentID === lease.nativeUserID
        && (options.retryInterruptedReview || final.info.error?.name === "MessageAbortedError"),
        serverIdle: stopped?.sessionID === lease.sessionID && (stopped.aborted === true || options.retryInterruptedReview && stopped.ended === true) }
      if (options.retryInterruptedReview) {
        probes.push({ ...evidence, status: status.data[lease.sessionID]?.type ?? "idle", assistantID: lease.nativeAssistantID })
        await writeFile(path.join(options.evidence, `${lease.job.reviewID ?? review?.id ?? "root"}-settlement-probes.json`), JSON.stringify(probes))
      }
      return evidence
    } : undefined })
  const requests = []
  const turns = { main: 0, review: 0, coder: 0, cut: false }
  let restartOperation
  const call = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${name}_${turns.review}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
  const answer = (delta, finish = delta.tool_calls ? "tool_calls" : "stop") => new Response(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: finish }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  // Root-authored receipt around actual private Git. This verifies native
  // consumers and repair continuity, not the unfinished publisher/journal.
  const rebaseFixture = async (task, prior) => {
    const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
    const git = async (args) => (await runGit(store.workspace, args)).toString().trim()
    const before = await store.task(task.id)
    const candidate = before.candidate
    const writerBefore = { commit: candidate.writerCommit, tree: candidate.tree }
    await writeFile(path.join(store.workspace, "parallel.txt"), "Other coder merged this file\n")
    await git(["add", "parallel.txt"])
    await git(["commit", "-qm", "fixture other coder merge"])
    if (options.publisherRebase) {
      const publisher = createTaskRebases({ store, broker })
      const prepared = await publisher.prepare(task.coordinator, task.id)
      const operation = await publisher.run(task.coordinator, prepared.id)
      if (operation.phase !== "done") throw new Error(`Root publisher did not finish: ${operation.phase}`)
      return { before, prior, operation, receipt: await store.records("rebases").read(`${operation.receiptID}.json`) }
    }
    const target = { branch: await git(["symbolic-ref", "--short", "HEAD"]), commit: await git(["rev-parse", "HEAD"]), tree: await git(["rev-parse", "HEAD^{tree}"]) }
    await runGit(task.worktree, ["-c", "core.editor=true", "rebase", "--onto", target.commit, task.baseCommit])
    const writerAfter = { commit: (await runGit(task.worktree, ["rev-parse", "HEAD"])).toString().trim(), tree: (await runGit(task.worktree, ["rev-parse", "HEAD^{tree}"])).toString().trim() }
    const payload = { version: 1, id: `${task.id}-1`, phase: "rebased", operationID: `rebase-${randomUUID().replaceAll("-", "")}`,
      taskID: task.id, snapshotDigest: task.snapshotDigest, sequence: 1, target,
      fromBase: { commit: task.baseCommit, tree: task.baseTree, receiptID: null }, toBase: { commit: target.commit, tree: target.tree },
      priorCandidate: candidate, priorReviewID: prior.id,
      verdictDigest: hash(await store.records("review-verdicts").read(`${prior.id}.json`) ?? { fixture: "opaque prior verdict" }),
      checkDigest: hash(await store.records(`review-checks/${prior.id}`).read("test.json") ?? { fixture: "opaque prior check" }),
      writerBefore, writerAfter, writeEpoch: task.writeEpoch, publishedAt: Date.now() }
    const receipt = { ...payload, digest: hash(payload) }
    await store.withStoreLock(() => store.records("rebases").publish(`${receipt.id}.json`, receipt))
    const current = await store.task(task.id)
    const fresh = await prepareTaskCandidate(store.workspace, current)
    await store.transition(task.id, { revision: current.revision, state: "waiting-review", candidate: fresh })
    return { before, receipt, prior }
  }
  return {
    "chat.message": async (hook, output) => {
      if (task) return bindTaskInput({ store, runner: coderRunner, directory: input.directory }, hook, output)
      if (!review) {
        if (hook.agent === "nurel") await store.registerCoordinator({ sessionID: hook.sessionID, directory: input.directory })
        return
      }
      await bindReviewInput({ store, reviewRunner: execution, directory: input.directory }, hook, output)
      if (options.retryInterruptedReview) {
        const lane = review.reviewer.snapshot.model.lane
        const before = await scheduler.inspect(lane)
        const status = await input.client.session.status({ query: { directory: input.directory } })
        if (options.reconcileAtAdmission) await scheduler.reconcileActor({ actor: { sessionID: hook.sessionID, directory: input.directory },
          modelReference: review.reviewer.snapshot.model.reference, messageID: output.message.id })
        admissions.push({ before, status, after: await scheduler.inspect(lane) })
        await writeFile(path.join(options.evidence, `${review.id}-admission-probes.json`), JSON.stringify(admissions))
      }
    },
    "chat.headers": async (hook, output) => {
      await generation?.["chat.headers"](hook, output)
      if ((options.streamedRestart || options.streamResume) && !review && !task) turns.sessionID = hook.sessionID
      output.headers["x-nurel-team-session"] = hook.sessionID
      output.headers["x-nurel-team-model"] = `${hook.model.providerID}/${hook.model.id}`
      output.headers["x-nurel-team-user"] = hook.message.id
    },
    "chat.params": async (hook, output) => { await generation?.["chat.params"](hook, output) },
    "experimental.chat.messages.transform": async (hook, output) => { await generation?.["experimental.chat.messages.transform"](hook, output) },
    "tool.execute.before": async (call, output) => { await coderHooks?.["tool.execute.before"](call, output) },
    event: async (event) => {
      await coderHooks?.event(event)
      if (options.streamedRestart && event.event.type === "message.part.delta" && event.event.properties.sessionID === turns.sessionID
        && event.event.properties.field === "text" && event.event.properties.delta.includes("STREAM-RESTART-PARTIAL")) turns.partial = event.event
    },
    "tool.execute.after": async (call) => {
      await coderHooks?.["tool.execute.after"](call)
      if (!review || options.mail === false || call.tool !== "read") return
      await sendMail(store, await store.actor(review.coordinator), { to: review.id, body: "Please also verify the exported account value" })
    },
    tool: {
      ...coderHooks?.tool,
      workflow_review_diff: reviewDiffTool({ tool, directory: input.directory, store, reviewRunner: execution, client: input.client }),
      workflow_review_verdict: tool({ description: "Publish the verdict for this frozen exact candidate", args: { approved: tool.schema.boolean(), findings: tool.schema.string() }, async execute(args, context) {
        const actor = await store.actor({ sessionID: context.sessionID, directory: input.directory })
        const evidence = await reviewToolEvidence({ reviewRunner: execution, client: input.client }, actor, { callID: context.callID, tool: "workflow_review_verdict" })
        return JSON.stringify(await execution.verdict(actor, evidence, args))
      } }),
      [options.streamResume ? "probe_resume" : "probe_review"]: tool({ description: "Installed-runtime exact-review driver probe", args: {}, async execute(_, context) {
        if (review || coderRunner) throw new Error("Only the root fixture owns this probe")
        const coordinator = { sessionID: context.sessionID, directory: input.directory }
        const git = async (args) => (await runGit(store.workspace, args)).toString().trim()
        if (options.orphanReview === "resume" || options.orphanReview === "retire") {
          const marker = JSON.parse(await readFile(path.join(options.evidence, "orphan-review-marker.json"), "utf8"))
          if (options.orphanReview === "retire") await store.withStoreLock(async () => {
            // The restart came after the setup window, as the live one came ten hours later.
            const record = await store.records("review-runners").read(`${marker.reviewID}.json`)
            await store.records("review-runners").write(`${marker.reviewID}.json`, { ...record, setupDeadlineAt: Date.now() - 1000 })
          })
          const before = await runner.execution.inspect(marker.reviewID)
          const recovery = reviewRecovery(before, runner.execution.live)
          const owner = { sessionID: before.task.coordinator.sessionID, directory: input.directory }
          const resumed = await runner.resume(owner, marker.reviewID)
          const first = await runner.wait(marker.reviewID)
          const fresh = options.orphanReview === "retire" ? await startFreshReview({ store, reviews: runner, directory: input.directory }, await store.task(before.task.id)) : null
          const result = fresh?.reviewID ? await runner.wait(fresh.reviewID) : first
          const report = await runner.execution.inspect(fresh?.reviewID ?? marker.reviewID)
          await writeFile(path.join(options.evidence, "orphan-review-report.json"), JSON.stringify({ marker, before, recovery, resumed, first, fresh, result, report,
            original: await runner.execution.inspect(marker.reviewID), ownerAlive: alive(marker.pid), pid: process.pid }))
          return "Orphaned review recovered by the new root"
        }
        if (options.settledRestart) {
          const before = await store.task(options.settledRestart.taskID)
          const owner = await store.records("runners").read(`${before.id}.json`)
          if (owner.pid === process.pid || alive(owner.pid)) throw new Error("Restart fixture still has a live original coder owner")
          const proof = await broker.verifySettled(coordinator, before.id)
          await enqueueIntegration(store, coordinator, before.id)
          // Execute after the native tool and its main-tree claim have ended.
          restartOperation = async () => {
            const reviewProof = options.verdictReminder ? await broker.verifyReviewSettled(coordinator, before.id) : null
            if (options.settledRestart.rebase) {
              await writeFile(path.join(store.workspace, "parallel.txt"), "Concurrent main change survives the restart rebase\n")
              await git(["add", "parallel.txt"])
              await git(["commit", "-qm", "fixture main moved after coder exit"])
            }
            const worker = createIntegrationWorker(store, { settled: broker.verifySettled, rebases: createTaskRebases({ store, broker }) })
            const [initial] = await worker.drain()
            if (options.settledRestart.rebase && initial.status !== "queued")
              throw new Error(`Restart fixture did not carry approval and requeue after checks: ${initial.status}: ${initial.detail}`)
            const carried = options.settledRestart.rebase ? await readTaskApproval(store, await store.task(before.id)) : null
            if (carried && (!carried.approval || carried.subject.kind !== "carry" || carried.checks.test.status !== "passed"))
              throw new Error("Restart clean rebase lacks carried approval and fresh exact-candidate checks")
            const originalReview = carried ? await runner.execution.inspect(carried.review.id) : null
            const integrated = carried ? (await worker.drain())[0] : initial
            if (integrated.status !== "merged") throw new Error(`Restart integration failed: ${integrated.status}: ${integrated.detail}`)
            const cleanup = options.verdictReminder || carried ? await broker.cleanup(coordinator, before.id) : null
            await writeFile(path.join(options.evidence, "settled-restart-report.json"), JSON.stringify({ before, owner, proof, reviewProof, carried, originalReview, integrated, cleanup,
              reviewIDs: await store.records("reviews").list({ namesOnly: true }),
              after: await store.task(before.id), ownerAfter: await store.records("runners").read(`${before.id}.json`), pid: process.pid }))
          }
          return "Original completed coder observed after process restart; integration queued"
        }
        let task
        let requested
        let coder = null
        let repair = null
        let rebased = null
        let blockedSettlement = null
        let conflict = null
        if (options.coder) {
          task = await broker.start(coordinator, { agent: "glm-coder", title: "Native coder requests review", prompt: `Set account to ${options.repair ? 3 : 2}, commit, and request code-review with workflow_review_request. Finish the turn after submission.`, paths: ["src/api/**"] })
          if (options.stallCoderFinal) {
            const deadline = Date.now() + 60000
            for (;;) {
              const before = await broker.runner.inspect(task.id)
              const withheld = await readFile(path.join(options.evidence, "coder-final-withheld.json"), "utf8").then(JSON.parse, () => null)
              if (before.task.state === "ready" && withheld?.taskID === task.id) {
                const detail = await broker.verifySettled(coordinator, task.id).then(() => null, (error) => error.message)
                blockedSettlement = { before, detail }
                await writeFile(path.join(options.evidence, "release-coder-final.json"), JSON.stringify({ taskID: task.id }))
                if (!detail) throw new Error("Ready task incorrectly passed settlement before its coder final")
                break
              }
              if (Date.now() >= deadline) throw new Error("Review did not reach ready while the original coder final was withheld")
              await setTimeout(10)
            }
          }
          const result = await broker.wait(task.id)
          task = await store.task(task.id)
          // Rejection may already have cleared the active review pointer to
          // prepare a fix while the original coder was finishing. The immutable
          // round-one admission proves submission independently of that race.
          const initialReviews = (await Promise.all((await store.records("reviews").list()).map((name) => store.records("reviews").read(name))))
            .filter((review) => review.taskID === task.id && review.round === 1)
          if (result?.error || initialReviews.length !== 1) throw new Error(`Native coder did not request one initial review: ${result?.error ?? task.state}`)
          requested = { reviewID: initialReviews[0].id }
          if (options.rebasedRepair) {
            await runner.wait(requested.reviewID)
            const review = await runner.execution.inspect(requested.reviewID)
            const coder = await broker.runner.inspect(task.id)
            if (review.task.state !== "ready" || review.input?.status !== "completed" || !review.verdict?.approved
              || coder.record?.status !== "idle" || coder.record.activeAdmissionID !== null)
              throw new Error("Initial native coder/reviewer did not settle before the fixture rebase")
            rebased = { ...await rebaseFixture(task, review.review), settled: { review, coder } }
            requested = await runner.request(coordinator, { taskID: task.id, reviewer: "code-review" })
          }
          if (options.conflictRepair) {
            await runner.wait(requested.reviewID)
            const first = await runner.execution.inspect(requested.reviewID)
            if (first.task.state !== "ready" || first.input.status !== "completed") throw new Error("Initial conflict source did not settle ready")
            const before = await store.task(task.id)
            await writeFile(path.join(store.workspace, "src/api/account.js"), "// Concurrent change must survive\nexport const account = 4\n")
            await git(["add", "src/api/account.js"])
            await git(["commit", "-qm", "fixture concurrent account change"])
            const publisher = createTaskRebases({ store, broker })
            const prepared = await publisher.prepare(coordinator, task.id)
            const conflicted = await publisher.run(coordinator, prepared.id)
            if (conflicted.phase !== "conflict") throw new Error("Native conflict fixture did not produce actual Git conflict")
            const steps = []
            let operation = conflicted
            for (let step = 0; step < (options.repeatedConflict ? 2 : 1); step++) {
              if (operation.phase !== "conflict") throw new Error(`Native conflict stop ${step + 1} is missing`)
              const intent = await publisher.prepareRepair(coordinator, prepared.id)
              const started = await broker.startConflict(coordinator, prepared.id)
              if (!started.started) throw new Error(`Native conflict repair did not start: ${started.reason}`)
              const repaired = await broker.wait(task.id)
              if (repaired?.error) throw new Error(repaired.error)
              const settlement = await broker.verifyConflictSettled(coordinator, prepared.id)
              steps.push({ intent, started, repaired, settlement })
              operation = await publisher.finishRepair(coordinator, prepared.id)
            }
            if (operation.phase !== "done") throw new Error(`Native conflict continuation did not finish: ${operation.phase}`)
            conflict = { before, first, conflicted, ...steps.at(-1), steps, operation,
              receipt: await store.records("rebases").read(`${operation.receiptID}.json`) }
            requested = await runner.request(coordinator, { taskID: task.id, reviewer: "code-review" })
          }
          if (options.repair) {
            const reviews = store.records("reviews")
            const all = (await Promise.all((await reviews.list()).map((name) => reviews.read(name)))).filter((review) => review.taskID === task.id)
            const first = all.find((review) => review.round === (options.rebasedRepair ? 2 : 1))
            if (!first) throw new Error("Initial rejected review was not recorded")
            await runner.wait(first.id)
            const fixed = await broker.wait(task.id)
            task = await store.task(task.id)
            if (fixed?.error || !task.reviewID || task.reviewID === first.id) throw new Error(`Fix did not request a fresh review: ${fixed?.error ?? task.state}`)
            requested = { reviewID: task.reviewID }
            repair = { first: await runner.execution.inspect(first.id), fix: await store.records("fix-intents").read(`${task.id}-${task.writeEpoch}.json`),
              check: await store.records(`review-checks/${first.id}`).read("test.json") }
          }
          const admissions = store.records(`admissions/${task.id}`)
          coder = { result, runner: await broker.runner.inspect(task.id), admissions: await Promise.all((await admissions.list()).map((name) => admissions.read(name))),
            messages: (await input.client.session.messages({ path: { id: task.sessionID }, query: { directory: task.worktree } })).data }
          if (options.stallCoderFinal) Object.assign(coder, { blockedSettlement, settlement: await broker.verifySettled(coordinator, task.id) })
        } else {
          task = await store.createTask({ coordinator, snapshot: freezeTask(registry, "glm-coder", { paths: ["src/api/**"] }), title: "Native exact review", prompt: "Verify the account value is 2", baseCommit: await git(["rev-parse", "HEAD"]), baseTree: await git(["rev-parse", "HEAD^{tree}"]) })
          await createTaskWorktree(store.workspace, task)
          await writeFile(path.join(task.worktree, "src/api/account.js"), "export const account = 2\n")
          await commitTask(store.workspace, task, "feat: native review candidate")
          const candidate = await prepareTaskCandidate(store.workspace, task)
          task = await store.bindSession(task.id, { revision: task.revision, sessionID: "ses_fixture_writer" })
          task = await store.transition(task.id, { revision: task.revision, state: "running" })
          task = await store.transition(task.id, { revision: task.revision, state: "waiting-review", candidate })
          if (options.legacyReview) {
            const admitted = await createReviewAdmissions({ store, readRegistry: async () => registry }).request(coordinator, { taskID: task.id, reviewer: "code-review" })
            const { baseReceiptID, ...legacy } = admitted
            legacy.version = 1
            await store.records("reviews").write(`${legacy.id}.json`, { ...legacy, identityHash: reviewIdentity(legacy) })
          }
          if (options.rebasedReview) {
            const prior = await createReviewAdmissions({ store, readRegistry: async () => registry }).request(coordinator, { taskID: task.id, reviewer: "code-review" })
            rebased = await rebaseFixture(task, prior)
            task = await store.task(task.id)
          }
          if (options.orphanReview === "kill") registerAdmissionHook(async (actor, admission) => {
            if (admission?.kind !== "review") return
            await writeFile(path.join(options.evidence, "orphan-review-marker.json"), JSON.stringify({ taskID: task.id, reviewID: actor.reviewID, pid: process.pid }))
            process.kill(process.pid, "SIGKILL")
            await setTimeout(60000)
          }, { workspace: store.workspace, key: "orphan-review-kill" })
          requested = await runner.request(coordinator, { taskID: task.id, reviewer: "code-review" })
        }
        if (options.cancelReview) {
          const finishing = runner.wait(requested.reviewID)
          const deadline = Date.now() + 30000
          let before
          for (;;) {
            before = await runner.execution.inspect(requested.reviewID)
            const sent = await readFile(path.join(options.evidence, `${requested.reviewID}-requests.json`), "utf8").then(JSON.parse, () => [])
            if (before.input?.dispatchedAt && sent.length === 1) break
            if (Date.now() >= deadline) throw new Error("Native reviewer did not dispatch before cancellation")
            await setTimeout(10)
          }
          const cancelledAt = Date.now()
          if (cancelledAt >= before.input.deadlineAt) throw new Error("Cancellation fixture missed the original review deadline")
          if (options.cancelCoderFailure) {
            const inspect = broker.runner.inspect
            let once = true
            broker.runner.inspect = async (id) => {
              if (once) { once = false; throw new Error("EIO coder cancellation fixture") }
              return inspect(id)
            }
          }
          const cancelled = await broker.cancel(coordinator, task.id)
          const result = await finishing
          const repeated = await broker.cancel(coordinator, task.id)
          const report = await runner.execution.inspect(requested.reviewID)
          const resume = await runner.resume(coordinator, requested.reviewID)
          const nativeStatus = await input.client.session.status({ query: { directory: report.review.directory } })
          const messages = (await input.client.session.messages({ path: { id: report.review.sessionID }, query: { directory: report.review.directory } })).data
          const laneBefore = await scheduler.inspect("fixture.invalid:80#1")
          const held = laneBefore.leases.find((entry) => entry.sessionID === report.review.sessionID)
          if (!held || held.state !== "unknown") throw new Error("Aborted provider generation must remain quarantined until independent reconciliation")
          await scheduler.reconcile({ lane: "fixture.invalid:80#1", token: held.token })
          await writeFile(path.join(options.evidence, "review-driver-report.json"), JSON.stringify({ result, report, messages, nativeAborts,
            cancelled: { before, cancelledAt, result: cancelled, repeated, resume, nativeStatus, laneBefore },
            lane: await scheduler.inspect("fixture.invalid:80#1"), root: await readFile(path.join(store.workspace, "src/api/account.js"), "utf8") }))
          return "Native cancelled review probe finished"
        }
        const firstResult = await runner.wait(requested.reviewID)
        const firstReport = await runner.execution.inspect(requested.reviewID)
        const interrupted = options.retryInterruptedReview ? { result: firstResult, report: firstReport,
          lane: await scheduler.inspect("fixture.invalid:80#1"), resumed: await runner.resume(coordinator, requested.reviewID) } : null
        const expired = options.expireReview ? { result: firstResult, report: firstReport,
          timeout: await store.records("review-timeouts").read(`${requested.reviewID}.json`),
          resumes: await Promise.all(Array.from({ length: 3 }, () => runner.resume(coordinator, requested.reviewID))) } : null
        if (options.retryExpiredReview) {
          // Only an explicit new review discovers this longer allowance. The
          // original round/input remains frozen at its expired eight seconds.
          const updated = JSON.parse(await readFile(options.registry, "utf8"))
          updated.specialists["code-review"].timeoutMs = 60000
          await writeFile(options.registry, JSON.stringify(updated))
        }
        const retried = options.retryExpiredReview ? await runner.request(coordinator, { taskID: task.id, reviewer: "code-review" }) : null
        const result = retried || interrupted ? await runner.wait(retried?.reviewID ?? requested.reviewID) : firstResult
        const report = retried || interrupted ? await runner.execution.inspect(retried?.reviewID ?? requested.reviewID) : firstReport
        const messages = report.review.sessionID ? (await input.client.session.messages({ path: { id: report.review.sessionID }, query: { directory: report.review.directory } })).data : []
        const check = await store.records(`review-checks/${report.review.id}`).read("test.json")
        const inbox = options.mail === false ? null : await readInbox(store, await store.actor(coordinator))
        await writeFile(path.join(options.evidence, "review-driver-report.json"), JSON.stringify({ result, report, messages, check, inbox, coder, repair, nativeAborts, expired, rebased, interrupted, conflict,
          lane: await scheduler.inspect("fixture.invalid:80#1"), root: await readFile(path.join(store.workspace, "src/api/account.js"), "utf8") }))
        return "Native exact review probe finished"
      } }),
    },
    config: async (config) => {
      // As the team plugin configures them: each agent's prompt is its frozen system.
      if (review) configureReviewInstance(config, review, store.workspace, process.env, await frozenReviewerSystem(execution, review))
      if (task) configureTaskInstance(config, task, store.workspace, process.env, { system: (await coderRunner.originalAdmission(task.id))?.payload.system ?? writerSystem(task) })
      for (const provider of Object.values(config.provider)) provider.options.fetch = teamFetch(async (url, init) => {
        if (String(url) !== "http://fixture.invalid/v1/chat/completions") throw new Error(`Unexpected fixture destination ${url}`)
        const body = JSON.parse(init.body)
        if (task) {
          requests.push(body)
          await writeFile(path.join(options.evidence, "review-driver-coder-requests.json"), JSON.stringify(requests))
          const turn = turns.coder++
          if (options.parallelSubmission) {
            const edit = options.parallelSubmission === "edit-commit"
            const pairs = edit ? [call("write", { filePath: "src/api/account.js", content: "export const account = 5\n" }), call("workflow_task_commit", { message: "refuse parallel edit and commit" })]
              : [call("workflow_task_done", {}), call("workflow_task_commit", { message: "refuse submission before its commit" })]
            const pair = { tool_calls: pairs.flatMap((item, index) => item.tool_calls.map((entry) => ({ ...entry, index }))) }
            const first = [call("read", { filePath: "src/api/account.js" }),
              ...(edit ? [] : [call("write", { filePath: "src/api/account.js", content: "export const account = 5\n" })]), pair]
            if (turn === first.length) {
              const current = await store.task(task.id)
              if (current.state !== "running" || current.candidate !== null) throw new Error("Parallel exclusive calls froze the task before a sequential committed candidate")
              await writeFile(path.join(options.evidence, "parallel-submission-checkpoint.json"), JSON.stringify(current))
            }
            const retry = [call("write", { filePath: "src/api/account.js", content: "export const account = 2\n" }),
              call("workflow_task_commit", { message: "feat: sequential recovered candidate" }), call("workflow_review_request", { reviewer: "code-review" }),
              { content: "Submitted the sequential committed candidate after the parallel tools were refused." }]
            return answer([...first, ...retry][turn] ?? { content: "Finished" })
          }
          if (options.stallCoderFinal && turn === 4) {
            await writeFile(path.join(options.evidence, "coder-final-withheld.json"), JSON.stringify({ taskID: task.id }))
            const deadline = Date.now() + 60000
            for (;;) {
              const release = await readFile(path.join(options.evidence, "release-coder-final.json"), "utf8").then(JSON.parse, () => null)
              if (release?.taskID === task.id) break
              if (Date.now() >= deadline) throw new Error("Native coder settlement fixture was not released")
              await setTimeout(10, undefined, { signal: init.signal })
            }
          }
          if (options.repair && !options.testRepair && !options.rebasedRepair && turn === 4) {
            // Force rejection to settle while the original coder generation is
            // still in flight. The fix must wait for this response's final.
            // Synchronize the ordering race, not a performance threshold. A
            // real native tool sequence may exceed 15s under shared test load.
            const currentTask = await store.task(task.id)
            const deadline = Math.min(currentTask.deadlineAt, Date.now() + 60000)
            for (;;) {
              const current = await coderRunner.inspect(task.id)
              const fix = await store.records("fix-intents").read(`${task.id}-${current.task.writeEpoch}.json`)
              if (current.task.state === "fixing" && fix?.status === "prepared") {
                await writeFile(path.join(options.evidence, "fix-before-original-final.json"), JSON.stringify({ task: current.task, runner: current.record, admission: current.admission, fix }))
                break
              }
              if (Date.now() >= deadline) throw new Error("Reviewer did not prepare a fix before the original coder final")
              await setTimeout(10, undefined, { signal: init.signal })
            }
          }
          const script = [call("read", { filePath: "src/api/account.js" }), call("write", { filePath: "src/api/account.js", content: `export const account = ${options.repeatedConflict ? 0 : 2}\n` }),
            ...(options.preflightRetry ? [call("workflow_review_request", { reviewer: "missing-reviewer" })] : []),
            call("workflow_task_commit", { message: "feat: native coder review candidate" }),
            ...(options.repeatedConflict ? [call("write", { filePath: "src/api/account.js", content: "export const account = 2\n" }), call("workflow_task_commit", { message: "fix: final account requirement" })] : []),
            call("workflow_review_request", { reviewer: "code-review" })]
          const repairStart = options.repeatedConflict ? 7 : 5
          if (options.conflictRepair && turn >= repairStart) {
            const offset = turn - repairStart
            const account = options.repeatedConflict && offset < 3 ? 5 : 2
            const resolve = [call("read", { filePath: "src/api/account.js" }), options.conflictRemove ? call("workflow_conflict_remove", { filePath: "src/api/account.js" }) : call("write", { filePath: "src/api/account.js", content: `// Concurrent change must survive\nexport const account = ${account}\n` })]
            return answer(resolve[options.repeatedConflict ? offset % 3 : offset] ?? { content: "Conflict resolved, preserving the concurrent comment and original account requirement. Root may stage and continue." })
          }
          if (options.repair && turn >= 5) {
            const fix = [call("read", { filePath: "src/api/account.js" }), call("write", { filePath: "src/api/account.js", content: "export const account = 3\n" }),
              call("workflow_task_commit", { message: "fix: satisfy confirmed reviewer finding" }), call("workflow_review_request", { reviewer: "code-review" })]
            return answer(fix[turn - 5] ?? { content: "Fix submitted for fresh review." })
          }
          return answer(script[turn] ?? { content: "Candidate submitted; review is running." })
        }
        if (!review) {
          if (options.streamedRestart || options.streamResume) {
            const headers = new Headers(init.headers)
            if (!turns.sessionID) throw new Error("The streamed restart fixture has no Native chat-hook session identity")
            await appendFile(path.join(options.evidence, "root-provider-requests.jsonl"), `${JSON.stringify({ pid: process.pid, sessionID: turns.sessionID, phase: options.streamedRestart ? "before-kill" : "after-restart", body,
              inferenceHeaders: { thinking: headers.get("x-nurel-thinking"), tokens: headers.get("x-nurel-tokens") } })}\n`)
            if (options.streamResume && body.tools?.length && turns.main === 0) {
              const marker = JSON.parse(await readFile(path.join(options.evidence, "stream-restart-marker.json"), "utf8"))
              const prior = body.messages.find((message) => message.role === "tool" && message.tool_call_id === marker.completedTool.callID)
              if (!prior || !JSON.stringify(prior.content).includes("Native exact review probe finished")) throw new Error("The resumed provider lost its already completed root tool result")
              if (turns.sessionID !== marker.sessionID) throw new Error("The resumed provider received another Native session")
              await writeFile(path.join(options.evidence, "stream-resume-provider.json"), JSON.stringify({ sessionID: turns.sessionID, prior }))
            }
            if (options.streamedRestart && body.tools?.length && turns.main > 0) {
              // teamFetch consumes its private session header before this transport runs.
              const sessionID = turns.sessionID
              const state = { sent: false }
              return new Response(new ReadableStream({ async pull(controller) {
                if (!state.sent) {
                  state.sent = true
                  controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "STREAM-RESTART-PARTIAL: completed work is retained." }, finish_reason: null }] })}\n\n`))
                  return
                }
                for (const attempt of Array.from({ length: 100 }, (_, index) => index)) {
                  const messages = await input.client.session.messages({ path: { id: sessionID }, query: { directory: input.directory }, signal: AbortSignal.timeout(1000) })
                  // Native broadcasts deltas now but persists their text at text-end.
                  const partial = messages.data?.find((message) => message.info.role === "assistant" && message.info.id === turns.partial?.properties.messageID
                    && message.parts.some((part) => part.type === "text" && part.id === turns.partial.properties.partID))
                  const completedTool = messages.data?.flatMap((message) => message.parts).find((part) => part.type === "tool" && part.tool === "probe_review" && part.state.status === "completed")
                  if (partial && completedTool && !partial.info.time?.completed) {
                    const user = messages.data.find((message) => message.info.id === partial.info.parentID)
                    await writeFile(path.join(options.evidence, "stream-restart-marker.json"), JSON.stringify({ pid: process.pid, sessionID, partial, delta: turns.partial, completedTool, user, attempt }))
                    process.kill(process.pid, "SIGKILL")
                    return
                  }
                  await setTimeout(25)
                }
                throw new Error("The actual Native streamed delta and unfinished reply were not observed before the fixture interruption")
              } }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } })
            }
          }
          const operation = restartOperation
          restartOperation = undefined
          await operation?.()
          return answer(body.tools?.length && turns.main++ === 0 ? call(options.streamResume ? "probe_resume" : "probe_review", {}) : { content: "Root fixture finished" })
        }
        requests.push(body)
        await writeFile(path.join(options.evidence, "review-driver-requests.json"), JSON.stringify(requests))
        await writeFile(path.join(options.evidence, `${review.id}-requests.json`), JSON.stringify(requests))
        if (options.retryInterruptedReview && !turns.cut) {
          turns.cut = true
          const bound = await store.records("reviews").read(`${review.id}.json`)
          const stream = new ReadableStream({ async start(controller) {
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "Fixture original provider work started." }, finish_reason: null }] })}\n\n`))
            await setTimeout(250)
            await writeFile(path.join(options.evidence, `${bound.sessionID}-provider-stop.json`), JSON.stringify({ sessionID: bound.sessionID, ended: true, at: Date.now() }))
            controller.error(new Error("Fixture provider stream cut after first output"))
          } })
          return new Response(stream, { headers: { "content-type": "text/event-stream" } })
        }
        if ((options.expireReview || options.cancelReview) && review.round === 1 && (!options.expireAfterVerdict || turns.review >= 4)) {
          // Instance config ran before root session confirmation; reread the
          // bound admission instead of using that initial null session ID.
          const bound = await store.records("reviews").read(`${review.id}.json`)
          if (!bound.sessionID) throw new Error("Stalled fixture provider lacks its bound native review session")
          try { await setTimeout(30000, undefined, { signal: init.signal }) } finally {
            await writeFile(path.join(options.evidence, `${bound.sessionID}-provider-stop.json`), JSON.stringify({ sessionID: bound.sessionID, aborted: init.signal.aborted, at: Date.now() }))
          }
          return answer({ content: "This response should have been aborted" })
        }
        const turn = turns.review++
        const script = [...(options.conflictRemove && review.round > 1 ? [] : [call("read", { filePath: "node_modules/workspace/api/account.js" })]),
          call("workflow_review_diff", {}), call("workflow_review_diff", { path: "src/api/account.js" }),
          ...(options.mail === false ? [] : [call("workflow_inbox", {}), call("workflow_message", { to: "coordinator", body: "Account value checked; no findings" })]),
          ...(options.verdictReminder ? [{ content: "Verdict: approved. No actionable defects found." }] : []),
          call("workflow_review_verdict", { approved: !(options.repair && review.round === (options.rebasedRepair ? 2 : 1) && !options.testRepair),
            findings: options.repair && review.round === (options.rebasedRepair ? 2 : 1) && !options.testRepair ? "The original requirement says account must be 3. Fix src/api/account.js; the current candidate exports 2."
              : "No reviewer findings; broker checks must verify requirements." })]
        return answer(options.verdictReminder === "twice" && turn >= script.length - 1 ? { content: "Verdict: approved. No defects." } : script[turn] ?? { content: "Review complete" },
          options.verdictReminder === "cut" && turn === script.length - 2 ? "length" : undefined)
      }, scheduler, { directory: input.directory, requireNativeIdentity: true, nativeRequest: (request) => (task ? coderRequestEvidence : nativeRequestEvidence)({ store, runner: coderRunner, client: input.client }, request) })
      await generation?.config(config)
    },
  }
}
