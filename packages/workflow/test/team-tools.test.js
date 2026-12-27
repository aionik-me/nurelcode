import { test } from "node:test"
import assert from "node:assert/strict"
import { chmod, mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { HOST, processMark } from "../src/lock.js"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { teamStore } from "../src/team-store.js"
import { createTaskRunner } from "../src/team-runner.js"
import { taskToolHooks } from "../src/team-tool-hooks.js"
import { coderGitRefusal, coderSystemRefusal, createTaskTools, mainCheckoutCopy, mainCheckoutRefusal, managedToolSearch } from "../src/team-tools.js"
import { grantSystemCommands } from "../src/team-paths.js"
import { readTeamLog } from "../src/team-log.js"
import { createTaskWorktree, runGit, taskScratch } from "../src/team-worktree.js"
import { createReviewRunner, getReviewRunner } from "../src/team-review-runner.js"
import { createReviewAdmissions } from "../src/team-review-admission.js"
import { createReviewExecution } from "../src/team-review-execution.js"
import { createReviewWorktree } from "../src/team-review-worktree.js"
import { reviewRoundsUsed } from "../src/team-review-refunds.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { sendMail } from "../src/team-mail.js"
import { assignTier } from "../src/team-test-tiers.js"
import { DEFAULT_DOCS, DEFAULT_RISKY, DEFAULT_TIERS } from "../src/test-tiers.js"
import { saveRegistry } from "../src/registry.js"
import { machinePool, niceCommand } from "../src/machine-pool.js"
import { connectGateway } from "./fixtures/connect-media.js"
import { inactiveFor, readMilestones, takeWatchNotes } from "../src/team-watch.js"
import { assetTarget } from "./fixtures/asset-target.js"
import { assetAttemptsLeft, assetAttemptsStatus } from "../src/asset-attempts.js"
import { recordAssetRejection, recordFindOutcome } from "../src/asset-find-gate.js"
import { fabricationReview, fabricationStatus } from "../src/team-fabrication.js"
import { removeLast } from "./fixtures/remove-last.js"

async function fixture(t, options = {}) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-task-tools-")))
  removeLast(t, workspace)
  await runGit(workspace, ["init", "-q"])
  await runGit(workspace, ["config", "user.name", "Fixture"])
  await runGit(workspace, ["config", "user.email", "fixture@nurel.invalid"])
  await mkdir(path.join(workspace, "src/api"), { recursive: true })
  await writeFile(path.join(workspace, "src/api/account.js"), "base\n")
  await runGit(workspace, ["add", "."])
  await runGit(workspace, ["commit", "-qm", "base"])
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_main", directory: workspace }
  await store.registerCoordinator(coordinator)
  const frozen = snapshot()
  if (options.testCommand !== undefined) frozen.team.test = options.testCommand
  if (options.testing) frozen.team.testing = options.testing
  if (options.toolCalls) frozen.bounds.toolCalls = options.toolCalls
  if (options.bash) frozen.permission.bash = options.bash
  if (options.reviewRounds !== undefined) frozen.team.reviewRounds = options.reviewRounds
  if (options.items) frozen.items = options.items
  if (options.assets) frozen.assets = options.assets
  const oid = (value) => runGit(workspace, ["rev-parse", value]).then((bytes) => bytes.toString().trim())
  const task = await store.createTask({ coordinator, snapshot: frozen, title: "Task", prompt: options.prompt ?? "Implement", baseCommit: await oid("HEAD"), baseTree: await oid("HEAD^{tree}") })
  await createTaskWorktree(workspace, task)
  if (!options.empty) {
    await writeFile(path.join(task.worktree, "src/api/account.js"), "committed implementation\n")
    await runGit(task.worktree, ["add", "src/api/account.js"])
    await runGit(task.worktree, ["commit", "-qm", "fixture submitted implementation"])
  }
  const bound = await store.bindSession(task.id, { revision: task.revision, sessionID: "ses_coder" })
  await store.transition(task.id, { revision: bound.revision, state: "running", phase: "executing" })
  const runner = createTaskRunner(store)
  const owner = await runner.acquire(task.id)
  t.after(() => runner.release(owner.ticket).catch(() => {}))
  const admission = await runner.admit(owner.ticket, { kind: "task", text: task.prompt, system: "Frozen profile" })
  const actor = { sessionID: "ses_coder", directory: task.worktree }
  await runner.bind(actor, { partID: admission.payload.parts[0].id, messageID: "msg_user" })
  let userID = "msg_user"
  const tools = createTaskTools({ store, runner, drainMs: options.drainMs ?? 1000,
    reviewPreflight: async () => {}, nativeToolEvidence: options.nativeToolEvidence ?? (async () => ({ userID, assistantID: "msg_assistant" })) })
  const nextInput = async (kind) => {
    const active = await runner.check(owner.ticket)
    await runner.complete(owner.ticket, active.admission.id, { assistantID: "msg_assistant" })
    const next = await runner.admit(owner.ticket, { kind, text: "Next bounded input", system: "Frozen profile" })
    userID = `msg_fix_${next.payload.sequence}`
    await runner.bind(actor, { partID: next.payload.parts[0].id, messageID: userID })
    return next
  }
  let sequence = 0
  const admit = (tool, args = {}, callID = `call_${++sequence}`) => tools.admit(actor, { tool, args, callID })
  return { workspace, store, task, actor, tools, admit, runner, ticket: owner.ticket, nextInput, fixInput: () => nextInput("fix") }
}

// Real admission/verdict/completion records; native transport is explicit fixture data.
async function rejectSubmitted(setup) {
  const submitted = await setup.admit("workflow_task_done")
  await setup.tools.done(submitted)
  await setup.tools.release(submitted)
  const review = await createReviewAdmissions({ store: setup.store, readRegistry: async () => teamRegistry() })
    .request(setup.actor, { taskID: setup.task.id, reviewer: "code-review" })
  await createReviewWorktree(setup.workspace, review)
  const waiting = await setup.store.task(setup.task.id)
  await setup.store.transition(waiting.id, { revision: waiting.revision, state: "reviewing", phase: "reviewing" })
  const execution = createReviewExecution(setup.store)
  const held = await execution.acquire(review.id)
  assert.equal(held.acquired, true)
  try {
    await execution.confirmSession(held.ticket, { id: "ses_reviewer", directory: review.directory,
      parentID: review.coordinator.sessionID, title: `Nurel review ${review.id}` })
    await setup.store.registerReviewer({ sessionID: "ses_reviewer", directory: review.directory,
      agent: review.reviewer.agent, parentSessionID: review.coordinator.sessionID })
    const input = await execution.admit(held.ticket, { text: "Review the exact candidate", system: "Frozen review profile", planNotes: false })
    await execution.dispatch(held.ticket)
    const reviewer = await setup.store.actor({ sessionID: "ses_reviewer", directory: review.directory })
    await execution.bind(reviewer, { partID: input.payload.parts[0].id, messageID: "msg_review_user" })
    await execution.verdict(reviewer, { userID: "msg_review_user", assistantID: "msg_review_verdict" }, { approved: false, findings: "Fix the candidate" })
    await execution.complete(held.ticket, { userID: "msg_review_user", assistantID: "msg_review_final" })
  } finally {
    await execution.release(held.ticket)
  }
  const reviewed = await setup.store.task(setup.task.id)
  assert.equal(reviewed.counters.reviewRounds, 1)
  assert.deepEqual(reviewed.reviewHistory, [review.id])
  assert.equal(reviewRoundsUsed(reviewed), 1, "a completed content rejection consumes the allowance")
  return setup.store.transition(reviewed.id, { revision: reviewed.revision, state: "fixing", phase: "fixing" })
}

for (const submission of ["workflow_task_done", "workflow_review_request"]) test(`ordered ${submission} waits before reservation for the exact commit execution, release and native success`, async (t) => {
  const state = { reads: 0, completed: false }
  const setup = await fixture(t, { empty: true, drainMs: 10000, nativeToolEvidence: async (actor, call) => {
    state.reads++
    return { userID: "msg_user", assistantID: "msg_assistant", ...(call.tool === submission ? { predecessor: { callID: "call_commit", completed: state.completed } } : {}) }
  } })
  await writeFile(path.join(setup.task.worktree, "src/api/account.js"), "paired candidate\n")
  let settled = false
  const pending = setup.admit(submission, submission === "workflow_review_request" ? { reviewer: "code-review" } : {}, "call_submit")
    .then(claim => { settled = true; return { claim } }, error => { settled = true; return { error } })
  while (!state.reads) await delay(5)
  await delay(40)
  assert.equal(settled, false, "submission does not reserve or reject before its commit sibling starts")
  assert.equal((await setup.store.task(setup.task.id)).counters.toolCalls, 0)
  assert.equal(await setup.store.records("tool-gates").read(`${setup.task.id}.json`), undefined)
  const commit = await setup.admit("workflow_task_commit", { message: "paired commit" }, "call_commit")
  await setup.tools.commit(commit, "paired commit")
  state.completed = true
  await delay(40)
  assert.equal(settled, false, "native completed alone cannot release a held exclusive commit claim")
  state.completed = false
  await setup.tools.release(commit)
  await delay(40)
  assert.equal(settled, false, "local success/release alone cannot replace native successful completion")
  state.completed = true
  const result = await pending
  assert.ok(!result.error, result.error?.message)
  const candidate = await setup.tools.done(result.claim)
  await setup.tools.release(result.claim)
  assert.equal(candidate.writerCommit, (await runGit(setup.task.worktree, ["rev-parse", "HEAD"])).toString().trim())
  assert.equal((await setup.store.task(setup.task.id)).state, "waiting-review")
  assert.equal((await setup.store.task(setup.task.id)).counters.toolCalls, 2)
})

for (const scenario of ["never-started", "released-without-commit", "failed-commit", "foreign-assistant", "replacement-driver"]) test(`ordered submission rejects ${scenario} predecessor without publication or charge`, async (t) => {
  const state = { assistantID: "msg_assistant" }
  const nativeToolEvidence = async (actor, call) => ({
    userID: "msg_user", assistantID: state.assistantID,
    ...(call.tool === "workflow_task_done" ? { predecessor: { callID: "call_commit", completed: true } } : {}),
  })
  const setup = await fixture(t, { drainMs: 150, nativeToolEvidence })
  if (scenario !== "never-started") {
    const commit = await setup.admit("workflow_task_commit", {}, "call_commit")
    if (scenario === "foreign-assistant" || scenario === "replacement-driver") {
      await writeFile(path.join(setup.task.worktree, "src/api/account.js"), "another commit\n")
      await setup.tools.commit(commit, "other assistant commit")
    }
    if (scenario === "failed-commit") await assert.rejects(setup.tools.commit(commit, "empty commit"), /nothing|empty|no.*change/i)
    await setup.tools.release(commit)
  }
  if (scenario === "foreign-assistant") state.assistantID = "msg_foreign"
  const before = await setup.store.task(setup.task.id)
  const replacement = createTaskTools({ store: setup.store, runner: setup.runner, drainMs: 150, nativeToolEvidence })
  await assert.rejects(scenario === "replacement-driver"
    ? replacement.admit(setup.actor, { tool: "workflow_task_done", args: {}, callID: "call_submit" })
    : setup.admit("workflow_task_done", {}, "call_submit"), /paired commit|predecessor/i)
  assert.deepEqual(await setup.store.task(setup.task.id), before)
  assert.equal((await setup.store.records(`tool-claims/${setup.task.id}`).list()).length, 0)
  const gate = await setup.store.records("tool-gates").read(`${setup.task.id}.json`)
  assert.ok(!gate?.barrier)
})

for (const drift of ["assistant", "predecessor", "pair-removed", "admission"]) test(`ordered submission waiting on a commit refuses ${drift} drift before reservation`, async (t) => {
  const state = { reads: 0, changed: false }
  const setup = await fixture(t, { drainMs: 10000, nativeToolEvidence: async () => {
    state.reads++
    return { userID: "msg_user", assistantID: state.changed && drift === "assistant" ? "msg_foreign" : "msg_assistant",
      ...(state.changed && drift === "pair-removed" ? {} : { predecessor: { callID: state.changed && drift === "predecessor" ? "call_foreign" : "call_commit", completed: false } }),
    }
  } })
  const pending = setup.admit("workflow_task_done", {}, "call_submit")
  const rejected = assert.rejects(pending, /predecessor|admission|unfinished|input|message/i)
  while (!state.reads) await delay(5)
  try {
    if (drift === "admission") await setup.nextInput("mail")
  } finally {
    state.changed = true
    await rejected
  }
  assert.equal((await setup.store.task(setup.task.id)).counters.toolCalls, 0)
  assert.equal((await setup.store.records(`tool-claims/${setup.task.id}`).list()).length, 0)
  assert.ok(!(await setup.store.records("tool-gates").read(`${setup.task.id}.json`))?.barrier)
})

for (const submission of ["workflow_task_done", "workflow_review_request"]) test(`permitted Bash Git commits can reach exact-candidate review through ${submission}`, async (t) => {
  const setup = await fixture(t, { empty: true, bash: ["git add src/api/account.js", "git commit -qm implementation"] })
  const write = await setup.admit("write", { filePath: "src/api/account.js" })
  await writeFile(path.join(setup.task.worktree, "src/api/account.js"), "implemented through permitted Git\n")
  await setup.tools.release(write)
  for (const [command, argv] of [["git add src/api/account.js", ["add", "src/api/account.js"]], ["git commit -qm implementation", ["commit", "-qm", "implementation"]]]) {
    const claim = await setup.admit("bash", { command })
    try { await runGit(setup.task.worktree, argv) } finally { await setup.tools.release(claim) }
  }
  const writerCommit = (await runGit(setup.task.worktree, ["rev-parse", "HEAD"])).toString().trim()
  const admissions = createReviewAdmissions({ store: setup.store, readRegistry: async () => teamRegistry() })
  const plan = await admissions.preflight(setup.actor, { taskID: setup.task.id, reviewer: "code-review" })
  const claim = await setup.admit(submission, submission === "workflow_review_request" ? { reviewer: "code-review" } : {})
  let candidate
  try { candidate = await setup.tools.done(claim) } finally { await setup.tools.release(claim) }
  assert.equal(candidate.writerCommit, writerCommit)
  const review = await admissions.request(setup.actor, { taskID: setup.task.id, reviewer: "code-review", candidate, writeEpoch: 0, prepared: plan })
  assert.deepEqual(review.candidate, candidate)
  assert.equal((await setup.store.task(setup.task.id)).reviewID, review.id)
  await assert.rejects(setup.admit("write", { filePath: "src/api/account.js" }), /frozen/)
})

test("dirty task_done preflight preserves the writable task and tool budget for a commit retry", async (t) => {
  const setup = await fixture(t)
  await writeFile(path.join(setup.task.worktree, "src/api/account.js"), "uncommitted implementation\n")
  const before = await setup.store.task(setup.task.id)
  const attempt = await setup.admit("workflow_task_done").then((claim) => ({ claim }), (error) => ({ error }))
  if (attempt.claim) await setup.tools.release(attempt.claim)
  assert.ok(attempt.error, "dirty submission must be refused before task publication")
  assert.match(attempt.error.message, /clean|commit/i)
  assert.deepEqual(await setup.store.task(setup.task.id), before)
  const commit = await setup.admit("workflow_task_commit")
  await setup.tools.commit(commit, "feat: retry after refused dirty done")
  await setup.tools.release(commit)
  const done = await setup.admit("workflow_task_done")
  const candidate = await setup.tools.done(done)
  await setup.tools.release(done)
  assert.ok(candidate.files.length > 0)
})

for (const tool of ["workflow_task_done", "workflow_review_request"]) test(`empty ${tool} refuses without freezing or charging the coder`, async (t) => {
  const setup = await fixture(t, { empty: true })
  const before = await setup.store.task(setup.task.id)
  const attempt = await setup.admit(tool, tool === "workflow_review_request" ? { reviewer: "code-review" } : {}).then((claim) => ({ claim }), (error) => ({ error }))
  if (attempt.claim) await setup.tools.release(attempt.claim)
  assert.ok(attempt.error, "empty task must not be accepted as a submitted candidate")
  assert.match(attempt.error.message, /empty|no.*change|delta/i)
  assert.deepEqual(await setup.store.task(setup.task.id), before)
})

// Coders sent their scratch work to /tmp and the runtime's temporary folder, and the runtime refused
// each call with its whole rule list: the command is refused first, with the coder's scratch folder.
test("a coder's command naming a temporary folder is refused with its scratch folder; its scratch folder and worktree are its own", async (t) => {
  const { task, admit, tools } = await fixture(t, { bash: ["ls *", "echo *"] })
  const scratch = taskScratch(task)
  for (const command of ["rm -rf /tmp/clean && git archive HEAD | tar -x -C /tmp/clean", `node ${path.join(tmpdir(), "probe.mjs")}`, "cat /private/tmp/notes.txt"])
    await assert.rejects(admit("bash", { command }), new RegExp(`is outside your worktree: work in ${task.worktree}, or for temporary files in your scratch folder ${scratch}`))
  await assert.rejects(admit("bash", { command: "ls", workdir: "/tmp" }), /\/tmp is outside your worktree/)
  for (const command of [`ls ${scratch}`, `ls ${task.worktree}/src`, "echo /tmpfile-in-name"]) {
    const claim = await admit("bash", { command })
    await tools.release(claim)
  }
  const written = await admit("write", { filePath: path.join(scratch, "probe.mjs"), content: "console.log(1)\n" })
  await tools.release(written)
})

test("coder tool permission intersects task scope; unknown tools and widening Bash are refused before charging", async (t) => {
  const { store, task, admit, tools } = await fixture(t)
  await assert.rejects(admit("write", { filePath: "src/shared.js" }), /scope/)
  await assert.rejects(admit("write", { filePath: ".git/config" }), /reserved/)
  await assert.rejects(admit("bash", { command: "pwd; echo write" }), /scope/)
  await assert.rejects(admit("read", { filePath: "../../outside" }), /is outside your worktree/)
  await assert.rejects(admit("task", {}), /Unsupported/)
  // GPT-family models get apply_patch in place of edit and write: every file it names is a write.
  const patch = (body) => ({ patchText: `*** Begin Patch\n${body}\n*** End Patch` })
  await assert.rejects(admit("apply_patch", {}), /patchText/)
  await assert.rejects(admit("apply_patch", patch("@@\n-base\n+next")), /names no file/)
  await assert.rejects(admit("apply_patch", patch("*** Update File: src/api/account.js\n@@\n-base\n+next\n*** Add File: src/shared.js\n+x")), /scope/)
  await assert.rejects(admit("apply_patch", patch("*** Update File: src/api/account.js\n*** Move to: src/other.js\n@@\n-base\n+next")), /scope/)
  await assert.rejects(admit("apply_patch", patch("*** Add File: ../../outside.js\n+x")), /is outside your worktree/)
  await assert.rejects(admit("apply_patch", patch("*** Delete File: .git/config")), /reserved/)
  assert.equal((await store.task(task.id)).counters.toolCalls, 0)
  const read = await admit("read", { filePath: "src/api/account.js" })
  await tools.release(read)
  assert.equal((await store.task(task.id)).counters.toolCalls, 1)
  const patched = await admit("apply_patch", patch("*** Update File: src/api/account.js\n@@\n-base\n+next\n*** Add File: src/api/new.js\n+x"))
  assert.equal(patched.mutating, true, "a commit waits for a running patch")
  await tools.release(patched)
  assert.equal((await store.task(task.id)).counters.toolCalls, 2)
})

test("a coder imports an asset only into its frozen file within its paths, with its record beside it; a find only reads", async (t) => {
  const assets = { manifestSha: "f".repeat(64), targets: { plane: assetTarget(), hangar: assetTarget({ id: "hangar" }) }, files: { plane: "src/api/plane.glb", hangar: "public/hangar.glb" } }
  const setup = await fixture(t, { assets })
  await assert.rejects(setup.admit("workflow_asset_use", { asset: "hangar", candidate: "A" }), /scope/)
  await assert.rejects(setup.admit("workflow_asset_use", { asset: "tower", candidate: "A" }), /This task has no frozen asset tower; its assets: plane, hangar\. A running task keeps the assets it froze; ask main with workflow_message.*continue_from.*Do not copy a model to another name; the gate refuses it/)
  const noAssetsSetup = await fixture(t)
  await assert.rejects(noAssetsSetup.admit("workflow_asset_use", { asset: "tower", candidate: "A" }), /This task has no frozen asset tower: ask main \(workflow_message\) to start the 3D work with workflow_task_start assets: \[ids\], or build without a target/)
  await assert.rejects(noAssetsSetup.admit("workflow_asset_find", { asset: "tower" }), /This task has no frozen asset tower: ask main \(workflow_message\) to start the 3D work with workflow_task_start assets: \[ids\], or build without a target/)
  const claim = await setup.admit("workflow_asset_use", { asset: "plane", candidate: "A" })
  assert.equal(claim.mutating, true, "a commit waits for a running import")
  await setup.tools.release(claim)
  const find = await setup.admit("workflow_asset_find", { asset: "plane" })
  assert.equal(find.mutating, false)
  await setup.tools.release(find)

  // Under folder-level scope, a freshly frozen 3-instance 1-file target refuses variant imports at writer
  // admission, while a legacy snapshot without variantFiles retains its implicit instance slots.
  const pedTarget = assetTarget({ id: "pedestrian", role: "character", instances: 3 })
  const freshSetup = await fixture(t, {
    assets: { manifestSha: "f".repeat(64), targets: { pedestrian: pedTarget }, files: { pedestrian: "src/api/pedestrian.glb" }, variantFiles: { pedestrian: ["src/api/pedestrian.glb"] } },
  })
  await assert.rejects(
    freshSetup.admit("workflow_asset_use", { asset: "pedestrian", candidate: "A", variant: "b" }),
    /planned as a single model \(src\/api\/pedestrian\.glb\).*variants: N/,
  )
  const legacySetup = await fixture(t, {
    assets: { manifestSha: "f".repeat(64), targets: { pedestrian: pedTarget }, files: { pedestrian: "src/api/pedestrian.glb" } },
  })
  const legacyClaim = await legacySetup.admit("workflow_asset_use", { asset: "pedestrian", candidate: "A", variant: "b" })
  assert.equal(legacyClaim.mutating, true)
  await legacySetup.tools.release(legacyClaim)
})

test("writer admission refuses workflow_blender and workflow_mesh outputs outside frozen asset paths while allowing primary, scratch, renders, and legacy slots", async (t) => {
  const pedTarget = assetTarget({ id: "pedestrian", role: "character", instances: 3 })
  const freshSetup = await fixture(t, {
    bash: ["blender *"],
    assets: {
      manifestSha: "f".repeat(64),
      targets: { pedestrian: pedTarget },
      files: { pedestrian: "src/api/pedestrian.glb" },
      variantFiles: { pedestrian: ["src/api/pedestrian.glb"] },
    },
  })
  // Record a valid catalogue decline under a broad folder write scope (src/api);
  // declared alternate model outputs outside the frozen list are still refused at writer admission.
  await recordFindOutcome({
    workspace: freshSetup.workspace,
    target: pedTarget,
    file: "src/api/pedestrian.glb",
    query: "pedestrian",
    sheet: "IMG1",
    look: { verdicts: { A: "partly — wrong silhouette" } },
    ranked: [{ entry: { provider: "kenney", id: "person", title: "Person", kind: "model" } }],
    context: { sessionID: "ses_main", agent: "nurel" },
  })
  await recordAssetRejection({
    workspace: freshSetup.workspace,
    target: pedTarget,
    file: "src/api/pedestrian.glb",
    reason: "A (kenney/person): wrong silhouette and scale for this scene",
    context: { sessionID: "ses_main", agent: "nurel" },
  })
  await writeFile(path.join(freshSetup.task.worktree, "src/api/ref.png"), "png")
  await assert.rejects(
    freshSetup.admit("workflow_blender", { script: "import bpy\n", outputs: ["src/api/pedestrian_b.glb"] }),
    /outside this task's frozen asset path.*variants: N/,
  )
  await assert.rejects(
    freshSetup.admit("workflow_blender", { script: "import bpy\n", outputs: ["src/api/pedestrian.glb", "src/api/pedestrian_b.glb"] }),
    /outside this task's frozen asset path.*variants: N/,
  )
  await assert.rejects(
    freshSetup.admit("workflow_mesh", { image: "src/api/ref.png", output: "src/api/pedestrian_b.glb" }),
    /outside this task's frozen asset path.*variants: N/,
  )
  assert.equal((await freshSetup.store.task(freshSetup.task.id)).counters.toolCalls, 0, "refused calls spend no tool budget")

  // Frozen primary output, scratch inspection/outputs, and non-model renders stay allowed.
  const primaryBlender = await freshSetup.admit("workflow_blender", { script: "import bpy\n", outputs: ["src/api/pedestrian.glb"] })
  await freshSetup.tools.release(primaryBlender)
  const primaryMesh = await freshSetup.admit("workflow_mesh", { image: "src/api/ref.png", output: "src/api/pedestrian.glb" })
  await freshSetup.tools.release(primaryMesh)
  const inspectNoOut = await freshSetup.admit("workflow_blender", { script: "import bpy\nprint('inspect')\n" })
  await freshSetup.tools.release(inspectNoOut)
  const renderPng = await freshSetup.admit("workflow_blender", { script: "import bpy\n", outputs: ["src/api/pedestrian_turnaround.png"] })
  await freshSetup.tools.release(renderPng)
  const scratchDir = taskScratch(freshSetup.task)
  await mkdir(scratchDir, { recursive: true })
  const scratchGlb = await freshSetup.admit("workflow_blender", { script: "import bpy\n", outputs: [path.join(scratchDir, "inspect.glb")] })
  await freshSetup.tools.release(scratchGlb)
  const scratchMesh = await freshSetup.admit("workflow_mesh", { image: "src/api/ref.png", output: path.join(scratchDir, "draft.glb") })
  await freshSetup.tools.release(scratchMesh)

  // A legacy snapshot omitting variantFiles keeps its implicit instance slots while still refusing slots beyond them.
  const legacySetup = await fixture(t, {
    bash: ["blender *"],
    assets: {
      manifestSha: "f".repeat(64),
      targets: { pedestrian: pedTarget },
      files: { pedestrian: "src/api/pedestrian.glb" },
    },
  })
  await writeFile(path.join(legacySetup.task.worktree, "src/api/ref.png"), "png")
  const legacyBlender = await legacySetup.admit("workflow_blender", { script: "import bpy\n", outputs: ["src/api/pedestrian_b.glb"] })
  await legacySetup.tools.release(legacyBlender)
  const legacyMesh = await legacySetup.admit("workflow_mesh", { image: "src/api/ref.png", output: "src/api/pedestrian_b.glb" })
  await legacySetup.tools.release(legacyMesh)
  await assert.rejects(
    legacySetup.admit("workflow_blender", { script: "import bpy\n", outputs: ["src/api/pedestrian_d.glb"] }),
    /outside this task's frozen asset path.*variants: N/,
  )
})

// The bounded search before a build (src/asset-attempts.js): two finds and two imports per asset per phase.
const ATTEMPT_ASSETS = { manifestSha: "f".repeat(64), targets: { plane: assetTarget(), hangar: assetTarget({ id: "hangar" }) }, files: { plane: "src/api/plane.glb", hangar: "public/hangar.glb" } }
const usedFinds = /^Error: Not run: plane has used its 2 finds in the base phase\. Build it with workflow_blender \(state why no base fit\), or ask main \(workflow_message\) to raise the phase or re-plan the asset \(workflow_asset_plan retry gives one more round\)\. plane, base phase: 0 of 2 finds and \d of 2 imports left\.$/
const restarted = async (setup) => {
  const store = await teamStore(setup.workspace)
  const tools = createTaskTools({ store, runner: createTaskRunner(store), drainMs: 1000, reviewPreflight: async () => {}, nativeToolEvidence: async () => ({ userID: "msg_user", assistantID: "msg_assistant" }) })
  return { store, admit: (tool, args, callID) => tools.admit(setup.actor, { tool, args, callID }), tools }
}

test("an asset's finds and imports are spent at admission, two each per phase: the third is refused with the way on, a refused call spends nothing, and a restart keeps the count", async (t) => {
  const setup = await fixture(t, { assets: ATTEMPT_ASSETS })
  const run = async (tool, args) => setup.tools.release(await setup.admit(tool, args))
  await run("workflow_asset_find", { asset: "plane" })
  assert.equal(await assetAttemptsLeft(setup.store, setup.task.snapshot, "plane"), "plane, base phase: 1 of 2 finds and 2 of 2 imports left")
  await run("workflow_asset_find", { asset: "plane" })
  const charged = (await setup.store.task(setup.task.id)).counters.toolCalls
  await assert.rejects(setup.admit("workflow_asset_find", { asset: "plane" }), usedFinds)
  // Refused before the work starts, so none of them spends an attempt or a tool call.
  await assert.rejects(setup.admit("workflow_asset_use", { asset: "hangar", candidate: "A" }), /scope/)
  await assert.rejects(setup.admit("workflow_asset_find", { asset: "tower" }), /This task has no frozen asset tower; its assets: plane, hangar\. A running task keeps the assets it froze; ask main with workflow_message.*continue_from.*Do not copy a model to another name; the gate refuses it/)
  assert.equal((await setup.store.task(setup.task.id)).counters.toolCalls, charged)
  assert.deepEqual(await setup.store.records("asset-attempts").read("plane.base.json"), { version: 1, asset: "plane", phase: "base", finds: 2, imports: 0, rounds: [] })
  // Imports are counted apart from finds, and each asset apart from the others.
  await run("workflow_asset_use", { asset: "plane", candidate: "A" })
  await run("workflow_asset_use", { asset: "plane", candidate: "B" })
  await assert.rejects(setup.admit("workflow_asset_use", { asset: "plane", candidate: "C" }), /^Error: Not run: plane has used its 2 imports in the base phase\. Build it with workflow_blender/)
  assert.equal(await assetAttemptsLeft(setup.store, setup.task.snapshot, "plane"), "plane, base phase: 0 of 2 finds and 0 of 2 imports left")
  assert.equal(await assetAttemptsLeft(setup.store, setup.task.snapshot, "hangar"), "hangar, base phase: 2 of 2 finds and 2 of 2 imports left")
  assert.deepEqual(await assetAttemptsStatus(setup.store, await setup.store.task(setup.task.id)), { assetAttempts: {
    plane: "plane, base phase: 0 of 2 finds and 0 of 2 imports left", hangar: "hangar, base phase: 2 of 2 finds and 2 of 2 imports left" } })
  // A restarted NurelCode (another store and tool admission over the same team records) spends the same two.
  const again = await restarted(setup)
  await assert.rejects(again.admit("workflow_asset_find", { asset: "plane" }, "call_restarted_find"), usedFinds)
  await assert.rejects(again.admit("workflow_asset_use", { asset: "plane", candidate: "A" }, "call_restarted_use"), /has used its 2 imports in the base phase/)
  assert.deepEqual(await again.store.records("asset-attempts").read("plane.base.json"), { version: 1, asset: "plane", phase: "base", finds: 2, imports: 2, rounds: [] })
})

test("two finds racing for an asset's last attempt, from two NurelCode processes' admissions: exactly one is admitted", async (t) => {
  const setup = await fixture(t, { assets: ATTEMPT_ASSETS })
  await setup.tools.release(await setup.admit("workflow_asset_find", { asset: "plane" }))
  const other = await restarted(setup)
  const raced = await Promise.allSettled([setup.admit("workflow_asset_find", { asset: "plane" }, "call_race_a"), other.admit("workflow_asset_find", { asset: "plane" }, "call_race_b")])
  assert.equal(raced.filter((result) => result.status === "fulfilled").length, 1)
  assert.match(String(raced.find((result) => result.status === "rejected").reason), usedFinds)
  await (raced[0].status === "fulfilled" ? setup.tools.release(raced[0].value) : other.tools.release(raced[1].value))
  assert.equal((await setup.store.records("asset-attempts").read("plane.base.json")).finds, 2)
})

test("coders get managed tool guidance before spending a shell slot on broad searches", async (t) => {
  const setup = await fixture(t)
  const chain = new Proxy(function () {}, { get: () => chain, apply: () => chain })
  const tool = Object.assign((definition) => definition, { schema: chain })
  const plugins = ["blender", "godot"]
  const hooks = await taskToolHooks({ input: { directory: setup.actor.directory, client: {} }, store: setup.store, runner: setup.runner, tool, plugins })
  const searches = [
    ["ls -la ~/.local/share/nurelcode 2>/dev/null | head -40; ls -la ~/.local/share/nurelcode/godot 2>/dev/null | head -40", /workflow_godot/],
    ["which godot", /workflow_godot/],
    ['ls -lah "$HOME/.local/share/nurelcode/blender/"', /workflow_blender/],
    ['python3 -c "import nurel_bpy" || find / -name "nurel_bpy*" 2>/dev/null | head -5', /nb\.lathe\(profile, segments=None/],
    ['ls -d ~/.local/share/godot/export_templates/* 2>/dev/null; find / -maxdepth 6 -name "export_templates" -type d', /workflow_godot/],
    ['find ~ -maxdepth 4 -iname "*godot*" | head; find ~ -maxdepth 6 -name "web_nothreads*"', /workflow_godot/],
  ]
  for (const [index, [command, message]] of searches.entries()) {
    assert.equal(managedToolSearch(command, []), undefined)
    await assert.rejects(hooks["tool.execute.before"]({ sessionID: setup.actor.sessionID, tool: "bash", callID: String(index) }, { args: { command } }), message)
  }
  assert.equal((await setup.store.task(setup.task.id)).counters.toolCalls, 0)
  for (const command of ['find . -name "nurel_bpy*"', 'find ~/projects -name "*godot*"', 'find / -name "project.godot"', 'echo "find / -name godot"'])
    assert.equal(managedToolSearch(command, plugins), undefined)
})

test("plugin inventory detection leaves project files, diagnostics and mixed shell commands alone", () => {
  const plugins = ["godot", "blender", "browser", "ffmpeg"]
  const folder = "~/.local/share/nurelcode/godot"
  for (const command of ["ls godot", "ls project/godot", "ls ~/.local/share/nurelcode", "which python3",
    "nurelcode plugin status godot", "command -v godot && godot --version", "ls " + folder + "/templates",
    "ls " + folder + " > output", "ls " + folder + "; touch " + folder + "/file", "ls " + folder + " | sh"])
    assert.equal(managedToolSearch(command, plugins), undefined, command)
  assert.equal(managedToolSearch("ls " + folder, ["browser"]), undefined)
  assert.equal(managedToolSearch("command -v godot4", plugins), "godot")
  assert.equal(managedToolSearch("ls -la ~/.local/share/nurelcode/browsers", plugins), "browser")
  assert.equal(managedToolSearch("ls ~/.local/share/nurelcode/ffmpeg | head -n 10", plugins), "ffmpeg")
})

test("a coder has workflow_blender only while the Blender plugin is ready, and runs scripts within its paths under a Bash policy that allows Blender", async (t) => {
  // A schema stand-in that takes any chain of calls (z.string().max(9).describe(...)).
  const chain = new Proxy(function () {}, { get: () => chain, apply: () => chain })
  const tool = Object.assign((definition) => definition, { schema: chain })
  const restricted = await fixture(t)
  const hooks = (plugins) => taskToolHooks({ input: { directory: restricted.actor.directory, client: {} }, store: restricted.store, runner: restricted.runner, tool, plugins })
  assert.ok(!("workflow_blender" in (await hooks([])).tool))
  const manual = (await hooks(["blender"])).tool.workflow_blender.description
  assert.match(manual, /export_yup makes .*Y up/)
  assert.match(manual, /nb\.export_glb\('models\/prop\.glb', clip='Lift'\)/)
  await assert.rejects(restricted.admit("workflow_blender", { script: "src/api/model.py" }), /Bash policy does not allow Blender scripts.*"blender \*"/)
  const allowed = await fixture(t, { bash: ["pwd", "blender *"] })
  await assert.rejects(allowed.admit("workflow_blender", { script: "src/shared/model.py" }), /scope/)
  await assert.rejects(allowed.admit("workflow_blender", { script: "src/api/model.py", outputs: ["public/plane.glb"] }), /scope/)
  await assert.rejects(allowed.admit("workflow_blender", { script: "../../model.py" }), /is outside your worktree/)
  assert.equal((await allowed.store.task(allowed.task.id)).counters.toolCalls, 0, "a refused run spends nothing")
  const claim = await allowed.admit("workflow_blender", { script: "src/api/model.py", outputs: ["src/api/plane.glb"] })
  assert.equal(claim.mutating, true, "a commit waits for a running Blender script")
  await allowed.tools.release(claim)
  // An inline script runs without a separate write: saved to a path the task may write, or run from a scratch copy.
  const inline = "import bpy\nbpy.ops.mesh.primitive_cube_add()\n"
  await assert.rejects(allowed.admit("workflow_blender", { script: inline, path: "src/shared/model.py" }), /scope/)
  await assert.rejects(allowed.admit("workflow_blender", { script: inline, path: ".nurel/model.py" }), /reserved/)
  await assert.rejects(restricted.admit("workflow_blender", { script: inline }), /Bash policy does not allow Blender scripts/)
  // path alone names the script file to run, held to the task's paths as script is.
  await assert.rejects(allowed.admit("workflow_blender", { path: "src/shared/model.py" }), /scope/)
  await assert.rejects(allowed.admit("workflow_blender", { script: "", path: "src/shared/model.py" }), /scope/)
  for (const args of [{ script: inline }, { script: inline, path: "src/api/model.py", outputs: ["src/api/plane.glb"] }])
    await allowed.tools.release(await allowed.admit("workflow_blender", args))
})

test("a coder has workflow_godot only while the Godot plugin is ready, reads its project within its paths, and runs Godot only under a Bash policy that allows it", async (t) => {
  const chain = new Proxy(function () {}, { get: () => chain, apply: () => chain })
  const tool = Object.assign((definition) => definition, { schema: chain })
  const restricted = await fixture(t)
  const hooks = (plugins) => taskToolHooks({ input: { directory: restricted.actor.directory, client: {} }, store: restricted.store, runner: restricted.runner, tool, plugins })
  assert.ok(!("workflow_godot" in (await hooks([])).tool))
  assert.match((await hooks(["godot"])).tool.workflow_godot.description, /move_and_slide\(\) without arguments/)
  assert.ok(!("task_id" in (await hooks(["godot"])).tool.workflow_godot.args), "a coder's shots belong to its own task")
  await assert.rejects(restricted.admit("workflow_godot", { action: "check" }), /Bash policy does not allow Godot runs.*"godot \*"/)
  // Reading a scene runs nothing, so it needs no Bash rule.
  await restricted.tools.release(await restricted.admit("workflow_godot", { action: "scene", path: "src/api" }))
  const allowed = await fixture(t, { bash: ["pwd", "godot *"] })
  await assert.rejects(allowed.admit("workflow_godot", { action: "check", path: "../../game" }), /is outside your worktree/)
  await assert.rejects(allowed.admit("workflow_godot", { action: "script", script: "../../tools/build.gd" }), /is outside your worktree/)
  const claim = await allowed.admit("workflow_godot", { action: "export", path: "src/api" })
  assert.equal(claim.mutating, true, "a commit waits for a running Godot")
  await allowed.tools.release(claim)
  await allowed.tools.release(await allowed.admit("workflow_godot", { action: "script", script: "extends SceneTree\nfunc _initialize():\n\tquit()\n" }))
})

test("a coder's video job writes nothing into its worktree once its task stopped accepting edits, and says why", async (t) => {
  const setup = await fixture(t)
  // The gateway's key is whatever the variable its provider names holds: HOME is set wherever tests run.
  const served = await connectGateway({ roles: { video: ["clipper"] }, key: process.env.HOME })
  t.after(() => served.close())
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-coder-video-")))
  removeLast(t, folder)
  const data = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  data.providers.lan.models.glm.id = "glm"
  data.providers.connect = { kind: "nurel", baseURL: served.url, apiKeyEnv: "HOME", models: {} }
  const registry = path.join(folder, "workflow.json")
  await saveRegistry(registry, data)
  const call = { sessionID: setup.actor.sessionID, callID: "call_video", tool: "workflow_video" }
  const input = { directory: setup.actor.directory, client: { session: {
    async get() { return { data: { permission: [] } } },
    async messages() { return { data: [{
      info: { id: "msg_assistant", role: "assistant", agent: "nurel-writer", sessionID: call.sessionID, parentID: "msg_user",
        providerID: setup.task.snapshot.model.providerID, modelID: setup.task.snapshot.model.alias, time: {} },
      parts: [{ type: "tool", tool: call.tool, callID: call.callID, state: { status: "pending" } }],
    }] } },
  } } }
  const chain = new Proxy(function () {}, { get: () => chain, apply: () => chain })
  const tool = Object.assign((definition) => definition, { schema: chain })
  const hooks = await taskToolHooks({ input, store: setup.store, runner: setup.runner, tool, registry, plugins: ["video"] })
  const args = { prompt: "A paper plane loops", output: "src/api/intro.mp4" }
  await hooks["tool.execute.before"](call, { args })
  // Main cancels the task while the model works on the video.
  const task = await setup.store.task(setup.task.id)
  await setup.store.transition(task.id, { revision: task.revision, state: "cancelled", phase: "ended" })
  try {
    await assert.rejects(hooks.tool.workflow_video.execute(args, { sessionID: call.sessionID, messageID: "msg_assistant", callID: call.callID }),
      /^Error: Not written: the task stopped accepting edits while this ran \(it is cancelled\); the video job video_1 finished and its MP4 is kept at \.nurel\/artifacts\/video-\d+-[0-9a-f]+\.model\.mp4, but nothing was placed or recorded$/)
  } finally {
    await hooks["tool.execute.after"]({ ...call, args })
  }
  assert.ok(served.requests.some((request) => request.path === "/v1/videos/video_1/content"), "the check comes once the job is done, before anything is written")
  assert.deepEqual((await readdir(path.join(task.worktree, "src/api"))).sort(), ["account.js"], "the worktree gets nothing, partial or whole")
})

test("the tool budget is a checkpoint: past it a call is refused, the turn's next request wraps up, and committing still works", async (t) => {
  const { store, task, admit, tools, runner, ticket } = await fixture(t, { toolCalls: 2 })
  for (let index = 0; index < 2; index++) await tools.release(await admit("read", { filePath: "src/api/account.js" }))
  await assert.rejects(admit("read", { filePath: "src/api/account.js" }), /this turn reached its budget/)
  await assert.rejects(admit("write", { filePath: "src/api/account.js" }), /this turn reached its budget/)
  const current = await store.task(task.id)
  assert.equal(current.state, "running", "the task stays open for its next turn")
  assert.equal(current.counters.toolCalls, 2, "a refused call spends nothing")
  const budget = await store.records("budgets").read(`${task.id}.json`)
  assert.equal(budget.tools, `${(await runner.check(ticket)).admission.id}:${ticket.token}`, "the turn is marked to wrap up")
  await writeFile(path.join(task.worktree, "src/api/account.js"), "past the budget\n")
  const commit = await admit("workflow_task_commit", { message: "Keep the work" })
  await tools.commit(commit, "Keep the work")
  await tools.release(commit)
  assert.equal((await store.task(task.id)).counters.toolCalls, 3, "committing finishes the work, so the budget never refuses it")
})

test("post-submission mail spends the remaining tool budget and cannot invalidate a frozen candidate when exhausted", async (t) => {
  const setup = await fixture(t, { toolCalls: 2 })
  const submitted = await setup.admit("workflow_review_request", { reviewer: "code-review" })
  const candidate = await setup.tools.done(submitted)
  await setup.tools.release(submitted)
  const claim = await setup.admit("workflow_message", { to: "coordinator", body: "Candidate submitted" })
  await sendMail(setup.store, await setup.store.actor(setup.actor), { to: "coordinator", body: "Candidate submitted" })
  await setup.tools.release(claim)
  assert.equal((await setup.store.task(setup.task.id)).counters.toolCalls, 2)
  await assert.rejects(setup.admit("workflow_message", { to: "coordinator", body: "Repeated message" }), /reached its budget/)
  const after = await setup.store.task(setup.task.id)
  assert.equal(after.state, "waiting-review")
  assert.deepEqual(after.candidate, candidate)
  assert.equal(after.counters.toolCalls, 2)
  const mail = await setup.store.records("mail/coordinator-ses_main").list({ namesOnly: true })
  assert.equal(mail.filter((name) => /^\d{12}\.json$/.test(name)).length, 1)
})

test("commit waits for admitted writes and blocks new writes before touching Git", async (t) => {
  const { task, admit, tools, store } = await fixture(t)
  const write = await admit("write", { filePath: "src/api/account.js" })
  const commit = await admit("workflow_task_commit")
  await assert.rejects(admit("write", { filePath: "src/api/late.js" }), /draining/)
  let settled = false
  const pending = tools.commit(commit, "feat: task").then((value) => { settled = true; return value })
  await delay(50)
  assert.equal(settled, false)
  await writeFile(path.join(task.worktree, "src/api/account.js"), "finished write\n")
  await tools.release(write)
  const candidate = await pending
  await tools.release(commit)
  assert.notEqual(candidate.commit, task.baseCommit)
  assert.equal((await store.task(task.id)).state, "running")
  const next = await admit("write", { filePath: "src/api/next.js" })
  await tools.release(next)
})

test("submission freezes editing, publishes only a clean pinned candidate, and permits final read-only tools", async (t) => {
  const { task, admit, tools, store, workspace } = await fixture(t)
  await writeFile(path.join(task.worktree, "src/api/account.js"), "candidate\n")
  const commit = await admit("workflow_task_commit")
  await tools.commit(commit, "feat: ready")
  await tools.release(commit)
  const done = await admit("workflow_task_done")
  await assert.rejects(admit("bash", { command: "pwd" }), /draining/)
  const candidate = await tools.done(done)
  await tools.release(done)
  const current = await store.task(task.id)
  assert.equal(current.state, "waiting-review")
  assert.deepEqual(current.candidate, candidate)
  assert.equal((await runGit(workspace, ["rev-parse", candidate.ref])).toString().trim(), candidate.commit)
  await assert.rejects(admit("write", { filePath: "src/api/late.js" }), /frozen/)
  await tools.release(await admit("read", { filePath: "src/api/account.js" }))
  const duplicate = await admit("workflow_task_done")
  assert.deepEqual(await tools.done(duplicate), candidate)
  await tools.release(duplicate)
})

test("a failed submission releases its reservation and does not freeze or publish a dirty candidate", async (t) => {
  const { task, admit, tools, store } = await fixture(t)
  const write = await admit("write", { filePath: "src/api/account.js" })
  const pending = assert.rejects(admit("workflow_task_done"), /clean/)
  await writeFile(path.join(task.worktree, "src/api/account.js"), "late uncommitted write\n")
  await tools.release(write)
  await pending
  const current = await store.task(task.id)
  assert.equal(current.state, "running")
  assert.equal(current.candidate, null)
  await tools.release(await admit("write", { filePath: "src/api/account.js" }))
})

test("reused native call IDs have distinct execution claims; an old release cannot end a newer write", async (t) => {
  const { task, admit, tools, store } = await fixture(t, { drainMs: 30 })
  const first = await admit("write", { filePath: "src/api/account.js" }, "call_same")
  const second = await admit("write", { filePath: "src/api/account.js" }, "call_same")
  assert.notEqual(first.token, second.token)
  await tools.release(first)
  const commit = await admit("workflow_task_commit")
  await assert.rejects(tools.commit(commit, "feat: premature"), /earlier write/)
  assert.equal((await store.task(task.id)).counters.toolCalls, 3)
  await tools.release(second)
  await tools.release(commit)
})


test("a main-checkout path is refused with the coder's own copy; worktree, foreign and lookalike paths pass", () => {
  const workspace = "/x/project"
  const worktree = `/x/project/.nurel/worktrees/task-${"a".repeat(32)}`
  const refusal = (tool, args) => mainCheckoutRefusal(tool, args, workspace, worktree)
  assert.equal(refusal("bash", { command: "cd /x/project/packages/workflow && npm run typecheck 2>&1" }),
    `\`/x/project/packages/workflow\` is in the main checkout, which coders never touch. Your copy is \`${worktree}/packages/workflow\`: run the same command there (bash \`workdir\` or \`cd\` into your worktree).`)
  const copy = (message) => message?.match(/Your copy is `([^`]+)`/)?.[1]
  assert.equal(copy(refusal("bash", { command: "npm run typecheck", workdir: "/x/project/packages/workflow" })), `${worktree}/packages/workflow`)
  assert.equal(copy(refusal("bash", { command: "npm test", workdir: "../../../packages" })), `${worktree}/packages`, "a relative workdir climbing out of the worktree")
  assert.equal(copy(refusal("bash", { command: 'cd "/x/project" && node --test' })), worktree)
  assert.equal(copy(refusal("bash", { command: "npm --prefix=/x/project/packages/workflow test" })), `${worktree}/packages/workflow`)
  assert.equal(refusal("read", { filePath: "/x/project/src/a.js" }), `\`/x/project/src/a.js\` is in the main checkout, which coders never touch. Your copy is \`${worktree}/src/a.js\`: use that path instead.`)
  assert.equal(copy(refusal("edit", { filePath: "/x/project/src/a.js", oldString: "a", newString: "b" })), `${worktree}/src/a.js`)
  assert.equal(copy(refusal("grep", { pattern: "account", path: "/x/project/src" })), `${worktree}/src`)
  for (const [tool, args] of [
    ["bash", { command: `cd ${worktree}/packages/workflow && npm run typecheck` }],
    ["bash", { command: "npm run typecheck", workdir: `${worktree}/packages/workflow` }],
    ["bash", { command: "npm run typecheck" }],
    ["read", { filePath: `${worktree}/src/a.js` }],
    ["read", { filePath: "src/a.js" }],
    ["bash", { command: "ls /tmp/build && /usr/local/bin/node -v" }],
    ["read", { filePath: "/tmp/notes.txt" }],
    ["bash", { command: "cd /x/project-other/packages && npm test" }],
    ["read", { filePath: "/x/project-other/src/a.js" }],
    ["bash", { command: "cat /x/project/.nurel/team/manifest.json" }],
    ["workflow_message", { to: "coordinator", body: "see /x/project/src" }],
  ]) assert.equal(refusal(tool, args), undefined, `${tool} ${JSON.stringify(args)}`)
})

test("the coder hook refuses a main-checkout command before admission, spends nothing, and admits the worktree copy", async (t) => {
  const { store, task, actor, runner, workspace } = await fixture(t, { bash: ["npm run typecheck"] })
  const tool = Object.assign((definition) => definition, { schema: anySchema() })
  const call = { sessionID: actor.sessionID, callID: "call_main", tool: "bash" }
  const input = { directory: actor.directory, client: { session: { async messages() { return { data: [{
    info: { id: "msg_assistant", role: "assistant", agent: "nurel-writer", sessionID: actor.sessionID, parentID: "msg_user", providerID: task.snapshot.model.providerID, modelID: task.snapshot.model.alias, time: {} },
    parts: [{ type: "tool", tool: "bash", callID: input.currentCallID ?? call.callID, state: { status: "pending" } }],
  }] } } } } }
  const hooks = await taskToolHooks({ input, store, runner, tool })
  await assert.rejects(hooks["tool.execute.before"](call, { args: { command: `cd ${workspace}/src/api && npm run typecheck 2>&1`, description: "Typecheck" } }),
    { message: `\`${workspace}/src/api\` is in the main checkout, which coders never touch. Your copy is \`${task.worktree}/src/api\`: run the same command there (bash \`workdir\` or \`cd\` into your worktree).` })
  assert.equal((await store.task(task.id)).counters.toolCalls, 0, "a refused call spends no tool budget")
  assert.deepEqual(await store.records(`tool-claims/${task.id}`).list(), [])
  input.currentCallID = "call_copy"
  const args = { command: "npm run typecheck", workdir: `${task.worktree}/src/api`, description: "Typecheck" }
  await hooks["tool.execute.before"]({ ...call, callID: "call_copy" }, { args })
  const claims = store.records(`tool-claims/${task.id}`)
  assert.deepEqual(await Promise.all((await claims.list()).map(async (name) => { const claim = await claims.read(name); return [claim.pid, claim.host, claim.boot, claim.start] })),
    [[process.pid, HOST, processMark().boot, processMark().start]], "a claim carries its process's mark (src/lock.js processMark)")
  await hooks["tool.execute.after"]({ ...call, callID: "call_copy", args })
  assert.deepEqual(await store.records(`tool-claims/${task.id}`).list(), [])
  assert.equal((await store.task(task.id)).counters.toolCalls, 1)
})

// On one project the memory guard stopped a python3.13 of 50-60 GB nineteen times in ninety minutes:
// each note read "Stopped a command that used 59.0 GB ..." and named no task or agent, and the coder,
// told only that its command was killed, ran it again. The note names the coder and its task, and the
// coder's result for the stopped call says what was stopped, why and what to do instead, once.
test("a command the memory guard stops is named with its coder and task, and the coder's result says why and what to do instead", { timeout: 60000 }, async (t) => {
  const { spawn } = await import("node:child_process")
  const { once } = await import("node:events")
  const { startMemoryGuard } = await import("../src/memory-guard.js")
  const { serviceMarker, SERVICE_VARIABLE } = await import("../src/services.js")
  const { noteStoppedCommand } = await import("../src/team-services.js")
  const { store, task, actor, runner } = await fixture(t, { bash: ["python3 render.py --all", "ls"] })
  const tool = Object.assign((definition) => definition, { schema: anySchema() })
  const calls = (callID) => ({ sessionID: actor.sessionID, callID, tool: "bash" })
  const input = { directory: actor.directory, client: { session: { async messages() { return { data: [{
    info: { id: "msg_assistant", role: "assistant", agent: "nurel-writer", sessionID: actor.sessionID, parentID: "msg_user", providerID: task.snapshot.model.providerID, modelID: task.snapshot.model.alias, time: {} },
    parts: [{ type: "tool", tool: "bash", callID: input.currentCallID, state: { status: "pending" } }],
  }] } } } } }
  const hooks = await taskToolHooks({ input, store, runner, tool })
  const run = async (callID, command) => {
    input.currentCallID = callID
    const args = { command, description: "Render" }
    await hooks["tool.execute.before"](calls(callID), { args })
    return args
  }
  const render = await run("call_render", "python3 render.py --all")
  // The runtime runs the call's command in a process group of its own, with the marker its call gives
  // it (src/services-plugin.js); this one grows by 20 MB every 20 ms.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== SERVICE_VARIABLE))
  const child = spawn(process.execPath, ["-e", "const kept = []; setInterval(() => kept.push(Buffer.alloc(20e6, 1)), 20)"], { detached: true, stdio: "ignore", cwd: task.worktree,
    env: { ...env, [SERVICE_VARIABLE]: serviceMarker({ project: store.workspace, kind: "agent", session: actor.sessionID, call: "call_render" }) } })
  t.after(() => { try { process.kill(-child.pid, "SIGKILL") } catch {} })
  const noted = []
  const guard = startMemoryGuard({ settings: { capShare: 0.25, lowShare: 0, intervalMs: 100, graceMs: 500 }, total: 800 * 1024 ** 2,
    onStop: (group, why) => { noted.push(noteStoppedCommand(store, group, why)) } })
  t.after(() => guard.stop())
  // The guard sleeps until a command starts; the runtime's shell hook wakes it for an agent's call.
  guard.wake()
  await once(child, "exit")
  await Promise.all(noted)
  const note = (await readTeamLog(store.directory)).find((entry) => entry.detail?.startsWith("Stopped "))
  assert.equal(note.task, task.id, "the note is the task's")
  assert.match(note.detail, new RegExp(`^Stopped ${task.agent}'s command in task ${task.id} \\(Task\\) that used \\d+\\.\\d GB of memory, over the 0\\.2 GB one command may use: .*setInterval.*\\. It is ended with its whole process group; ${task.agent} is told why with its next tool result\\.$`))
  const output = { title: "", output: "Killed", metadata: { exit: 143 } }
  await hooks["tool.execute.after"]({ ...calls("call_render"), args: render }, output)
  assert.match(output.output, /^Killed\n\n\[Memory guard\] NurelCode stopped your command `.*setInterval.*` with its whole process group: it used \d+\.\d GB of memory, over the 0\.2 GB one command may use\. .*do not run it again as it is\. Do the work in smaller parts instead: fewer files, frames or rows per run/)
  const next = await run("call_next", "ls")
  const later = { title: "", output: "src", metadata: { exit: 0 } }
  await hooks["tool.execute.after"]({ ...calls("call_next"), args: next }, later)
  assert.equal(later.output, "src", "it is said once")
})

test("git that changes branches, HEAD or shared refs is refused with what to do instead; reading git passes", async (t) => {
  const { task } = await fixture(t)
  const directory = task.worktree
  await writeFile(path.join(directory, "src/a.js"), "fixture\n")
  await writeFile(path.join(directory, "README.md"), "fixture\n")
  await runGit(directory, ["add", "."])
  await runGit(directory, ["commit", "-qm", "file restore fixtures"])
  for (const [command, does] of [
    ["git branch -m better-name", "renames a branch"],
    ["git branch -M nurel-other", "renames a branch"],
    ["git branch --move old new", "renames a branch"],
    ["git branch -d old", "deletes a branch"],
    ["git branch -D old", "deletes a branch"],
    ["git branch --delete old", "deletes a branch"],
    ["git branch -c copy", "copies a branch"],
    ["git branch feature-x", "creates a branch"],
    ["git branch feature-x HEAD~2", "creates a branch"],
    ["git branch -u origin/main", "changes a branch"],
    ["git branch -f nurel-abc HEAD~1", "changes a branch"],
    ["git checkout -b feature", "creates or switches a branch"],
    ["git checkout -B feature", "creates or switches a branch"],
    ["git checkout --orphan fresh", "creates or switches a branch"],
    ["git checkout --detach", "creates or switches a branch"],
    ["git checkout main", "switches HEAD to another branch or commit"],
    ["git checkout HEAD~3", "switches HEAD to another branch or commit"],
    ["git checkout feature/login", "switches HEAD to another branch or commit"],
    ["git checkout main --", "switches HEAD to another branch or commit"],
    ["git switch main", "switches the worktree to another branch"],
    ["git switch -c feature", "switches the worktree to another branch"],
    ["git update-ref refs/heads/nurel-abc HEAD~1", "moves a ref"],
    ["git symbolic-ref HEAD refs/heads/other", "moves HEAD to another ref"],
    ["git symbolic-ref --delete HEAD", "moves HEAD to another ref"],
    ["git rebase main", "rewrites the task branch"],
    ["git rebase -i HEAD~3", "rewrites the task branch"],
    ["git rebase --onto main HEAD~2", "rewrites the task branch"],
    ["git reset --hard HEAD~1", "moves the task branch to another commit"],
    ["git reset --soft origin/main", "moves the task branch to another commit"],
    ["git reset HEAD^", "moves the task branch to another commit"],
    ["git reset 1a2b3c4d", "moves the task branch to another commit"],
    ["git commit --amend --no-edit", "rewrites the last commit"],
    ["git push origin HEAD", "pushes to a remote"],
    ["git push", "pushes to a remote"],
    ["git pull --rebase", "merges a remote branch into the task branch"],
    ["git merge main", "merges another branch into the task branch"],
    ["git cherry-pick 1a2b3c4", "copies commits from another branch into the task branch"],
    ["git worktree add ../other", "changes the repository's worktrees"],
    ["git worktree list", "changes the repository's worktrees"],
    ["git worktree remove .", "changes the repository's worktrees"],
    ["git stash", "changes the stash, which the main checkout and every task share"],
    ["git stash pop", "changes the stash, which the main checkout and every task share"],
    ["git tag v1.0", "creates or deletes a tag in the shared repository"],
    ["git tag -d v1.0", "creates or deletes a tag in the shared repository"],
    ["git bisect start", "moves HEAD from commit to commit"],
    ["git reflog expire --all", "deletes reflog entries"],
    // Found wherever the line runs it: after cd and &&, with git's own options, a path, a wrapper,
    // an assignment, in a pipeline, under sh -c, eval or xargs.
    ["cd src && git branch -m better", "renames a branch"],
    ["git -C . -c core.pager=cat branch -m better", "renames a branch"],
    ["/usr/bin/git switch main", "switches the worktree to another branch"],
    ["GIT_TRACE=1 git checkout -b feature", "creates or switches a branch"],
    ["timeout 30 git push", "pushes to a remote"],
    ["git status && git checkout main", "switches HEAD to another branch or commit"],
    ["bash -lc 'git branch -m better'", "renames a branch"],
    ['sh -c "git switch main"', "switches the worktree to another branch"],
    ["eval git branch -D old", "deletes a branch"],
    ["git branch --merged | xargs git branch -d", "deletes a branch"],
    // Shell keywords and grouping run the command all the same, and a program a variable or a command
    // substitution names may be git.
    ["{ git push origin HEAD; }", "pushes to a remote"],
    ["if true; then git push; fi", "pushes to a remote"],
    ["if git push; then echo ok; fi", "pushes to a remote"],
    ["while true; do git checkout -b x; done", "creates or switches a branch"],
    ["! git stash", "changes the stash, which the main checkout and every task share"],
    ["f() { git branch -D old; }; f", "deletes a branch"],
    ["case x in *) git rebase main;; esac", "rewrites the task branch"],
    ["true && { cd src && git switch main; }", "switches the worktree to another branch"],
    ["g=git; $g push", "pushes to a remote"],
    ['"$GIT" push', "pushes to a remote"],
    ["${g} branch -m better", "renames a branch"],
    ["$(command -v git) push", "pushes to a remote"],
    ["`which git` push", "pushes to a remote"],
    ["find . -maxdepth 0 -exec git push \\;", "pushes to a remote"],
  ]) {
    const refusal = await coderGitRefusal(command, directory)
    assert.ok(refusal?.startsWith("Not run: `"), command)
    assert.ok(refusal.includes(`\` ${does}. Coders never create, rename, delete or switch branches, move HEAD or rewrite the task branch: the task branch is how NurelCode tracks this task`), `${command}: ${refusal}`)
  }
  // Each says what to do instead.
  assert.match(await coderGitRefusal("git branch -m better", directory), /Commit your work with workflow_task_commit; if the work needs another branch or a separate change, ask main with workflow_message\.$/)
  assert.match(await coderGitRefusal("git checkout main", directory), /To restore files, use `git checkout -- <path>` or `git restore <path>`/)
  assert.match(await coderGitRefusal("git reset --hard HEAD~1", directory), /To unstage, use `git restore --staged <path>`/)
  assert.match(await coderGitRefusal("git stash", directory), /Keep the change in your worktree, or commit it with workflow_task_commit\.$/)
  assert.match(await coderGitRefusal("git rebase main", directory), /NurelCode merges the task into main and brings main's changes into the task when needed/)
  assert.match(await coderGitRefusal("git push", directory), /finish with workflow_task_commit and workflow_review_request\.$/)
  assert.equal((await coderGitRefusal("cd src && git branch -m better", directory)).split("`")[1], "git branch -m better", "the refusal quotes the git call it refused")
  for (const command of [
    "git status", "git status --short", "git diff", "git diff --stat HEAD~1", "git diff main...HEAD -- src", "git log --oneline -10", "git log --oneline 2>&1 | head -20",
    "git show HEAD", "git show HEAD~1:src/a.js", "git blame src/a.js", "git branch", "git branch -a", "git branch -vv", "git branch --show-current", "git branch 2>&1",
    "git branch --list 'nurel-*'", "git branch --contains 1a2b3c4", "git branch --merged main", "git branch --sort=-committerdate --format '%(refname:short)'",
    "git rev-parse HEAD", "git rev-parse --abbrev-ref HEAD", "git symbolic-ref HEAD", "git symbolic-ref --short HEAD", "git ls-files", "git grep -n account",
    "git add -A", "git add src/a.js && git commit -m 'fix: keep the branch; never --amend'", "git rm --cached src/b.js", "git mv src/a.js src/b.js",
    "git restore src/a.js", "git restore --staged src/a.js", "git checkout -- src/a.js", "git checkout src/a.js README.md", "git checkout HEAD~1 -- src/a.js", "git checkout .", "git checkout ./src",
    "git checkout", "git reset", "git reset --hard", "git reset HEAD", "git reset HEAD -- src/a.js", "git reset src/a.js", "git reset -p",
    "git stash list", "git stash show", "git tag", "git tag -l 'v*'", "git reflog", "git fetch", "git remote -v", "git --version", "git -C src status",
    "git config --get user.name", "git --help checkout", "git --version checkout", "echo 'git push' > notes.txt", "grep -r 'git checkout -b' docs", "npm test", "ls .git",
    "if [ -d src ]; then git status; fi", "{ git diff; git log -1; }", '"$PYTHON" -m pytest -q', "$(npm bin)/jest --ci", "$NODE scripts/push.js", "echo $(git rev-parse HEAD)",
  ]) assert.equal(await coderGitRefusal(command, directory), undefined, command)
})

test("a coder's sudo, system-wide installs and system package unpacking are refused through every wrapper, with what to do instead", () => {
  for (const command of ["sudo -n true", "sudo", "doas ls", "su -c id", "pkexec id", "sudoedit /etc/hosts", "npm install -g left-pad", "npm i -g x", "npm i x -g", "npm install --global x",
    "pnpm add -g x", "yarn global add x", "bun add -g x", "pip install --user requests", "pip3 install requests --user", "pip install --break-system-packages x", "pipx install black",
    "brew install jq", "apt install curl", "apt-get install -y curl", "dnf install curl", "yum install curl", "pacman -Syu curl", "cargo install ripgrep", "gem install rails",
    "go install golang.org/x/tools/gopls@latest", "apt-get download libnss3", "dpkg-deb -x pkg.deb out", "rpm2cpio x.rpm", "patchelf --set-rpath x bin",
    // The wrappers the runtime's own rules miss (test/permissions-runtime.test.js), and the machine pool's prefix.
    "command sudo -n true", "/usr/bin/sudo -n true", "FOO=1 sudo -n true", "env sudo -n true", "env -u HOME FOO=1 sudo -n true", "sh -c 'sudo -n true'", "bash -lc \"npm i -g x\"",
    "echo true | xargs sudo -n", "nice sudo -n true", "nice -n 10 sudo -n true", "timeout 30 sudo -n true", "exec sudo -n true", "time sudo -n true", "nohup brew install jq",
    "eval 'sudo -n true'", "\"sudo\" -n true", "s\\udo -n true", "true && sudo -n true", "echo x | sudo -n true", "(sudo -n true)", "echo $(sudo -n true)", "echo `sudo -n true`",
    "true\nsudo -n true", "find . -maxdepth 0 -exec sudo -n true \\;", niceCommand("sudo -n true", 10)]) {
    const refusal = coderSystemRefusal(command)
    assert.ok(refusal, command)
    assert.match(refusal.text, /^Not run: `.*` (runs with another user's privileges|changes the machine rather than the project) \(.*\), which a coder never does: nobody can approve it during a task\. Install what the task needs project-locally instead .*tell main with workflow_message that the task needs it; main can grant it for this task\.$/s, command)
  }
  assert.equal(coderSystemRefusal("FOO=1 sudo -n true").text.split("`")[1], "sudo -n true", "the refusal quotes the command it refused")
  for (const command of ["npm install", "npm i left-pad", "npm ci", "npm install --prefix ./tools left-pad -g", "pip install requests", "python -m venv .venv && .venv/bin/pip install requests",
    "cargo build", "cargo install --root ./bin ripgrep", "gem install --install-dir vendor rails", "brew list", "apt list --installed", "git init", "echo sudo is not run here",
    "grep -r 'sudo ' docs", "pseudo-cmd", "npm test", "sh -c 'npm test'"]) assert.equal(coderSystemRefusal(command), undefined, command)
})

test("a coder's system command runs only once main granted it for the task, and git init outside its worktree never does", async (t) => {
  const setup = await fixture(t, { bash: ["sudo *", "npm *", "git *"] })
  await assert.rejects(setup.admit("bash", { command: "sudo -n true" }), /Not run: `sudo -n true` runs with another user's privileges/)
  await assert.rejects(setup.admit("bash", { command: "npm i -g left-pad" }), /changes the machine rather than the project \(npm i -g \*\)/)
  assert.ok((await readTeamLog(setup.store.directory)).some((entry) => /Refused a system command from .*: sudo -n true/.test(entry.detail ?? "")))
  assert.equal((await setup.store.task(setup.task.id)).counters.toolCalls, 0, "a refused command spends no tool budget")
  await assert.rejects(grantSystemCommands(setup.store, setup.actor, setup.task.id, { reason: "needs libfoo" }), /different coordinator/, "only the task's main grants it")
  const granted = await grantSystemCommands(setup.store, { sessionID: "ses_main", directory: setup.workspace }, setup.task.id, { reason: "The build needs the system libfoo headers" })
  assert.equal(granted.granted, true)
  await setup.tools.release(await setup.admit("bash", { command: "sudo -n true" }))
  await setup.tools.release(await setup.admit("bash", { command: "npm i -g left-pad" }))
  // A repository is made only inside the worktree, grant or not.
  await setup.tools.release(await setup.admit("bash", { command: "git init -q fixtures/repo" }))
  for (const command of ["git init -q ../elsewhere", "cd .. && git init -q elsewhere", "git -C .. init -q elsewhere", "sh -c 'git init /var/elsewhere'"])
    await assert.rejects(setup.admit("bash", { command }), /makes a Git repository outside your worktree, which a coder never does/, command)
})

test("Git file restoration uses the actual refs and index, including extensionless files and branch names that look like paths", async (t) => {
  const setup = await fixture(t, { bash: ["git *"] })
  const directory = setup.task.worktree
  for (const file of ["LICENSE", "feature.js", "src/app.js", "a1b2c3d"]) await writeFile(path.join(directory, file), "original\n")
  await runGit(directory, ["add", "."])
  await runGit(directory, ["commit", "-qm", "file and branch fixtures"])
  for (const branch of ["other", "feature.js", "src/app.js"]) await runGit(directory, ["branch", branch, "HEAD~1"])
  const before = (await runGit(directory, ["rev-parse", "HEAD"])).toString()
  for (const command of ["git reset other", "git reset -p --no-patch other", "git checkout feature.js", "git checkout src/app.js", "git checkout -d HEAD"]) {
    assert.ok(await coderGitRefusal(command, directory), command)
    await assert.rejects(setup.admit("bash", { command }), /Not run:/)
    assert.equal((await runGit(directory, ["rev-parse", "HEAD"])).toString(), before)
    assert.equal((await runGit(directory, ["symbolic-ref", "--short", "HEAD"])).toString().trim(), setup.task.branch)
  }
  assert.equal((await setup.store.task(setup.task.id)).counters.toolCalls, 0, "refused Git spends no tool budget")
  await writeFile(path.join(directory, "LICENSE"), "changed\n")
  const admitted = await setup.admit("bash", { command: "git checkout LICENSE" })
  await runGit(directory, ["checkout", "LICENSE"])
  await setup.tools.release(admitted)
  assert.equal(await readFile(path.join(directory, "LICENSE"), "utf8"), "original\n")
  await writeFile(path.join(directory, "a1b2c3d"), "staged\n")
  await runGit(directory, ["add", "a1b2c3d"])
  assert.equal(await coderGitRefusal("git reset a1b2c3d", directory), undefined, "a hex-looking filename is not a commit in this repo")
  await runGit(directory, ["reset", "a1b2c3d"])
  assert.equal((await runGit(directory, ["show", ":a1b2c3d"])).toString(), "original\n", "the file was unstaged")
  assert.equal(await readFile(path.join(directory, "a1b2c3d"), "utf8"), "staged\n", "its working bytes stay")
  assert.equal((await runGit(directory, ["rev-parse", "HEAD"])).toString(), before)
})

test("Git file restoration honors workdir, literal cd and Git -C without running configured helpers during permission checks", async (t) => {
  const { task } = await fixture(t)
  const directory = task.worktree
  await writeFile(path.join(directory, "src/api/plain"), "original\n")
  await runGit(directory, ["add", "."])
  await runGit(directory, ["commit", "-qm", "extensionless nested file"])
  const before = (await runGit(directory, ["rev-parse", "HEAD"])).toString()
  for (const command of ["git -C src/api checkout plain", "cd src/api && git checkout plain", "sh -c 'cd src/api && git checkout plain'"])
    assert.equal(await coderGitRefusal(command, directory), undefined, command)
  assert.equal(await coderGitRefusal("git checkout plain", path.join(directory, "src/api")), undefined)
  const marker = path.join(directory, "called-monitor")
  const monitor = path.join(directory, "monitor")
  await writeFile(monitor, `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(marker)}, "called\\n")\n`, { mode: 0o700 })
  await runGit(directory, ["-c", `core.fsmonitor=${monitor}`, "status", "--porcelain"])
  assert.equal(await readFile(marker, "utf8"), "called\n", "the configured monitor is a working positive control")
  await rm(marker)
  assert.equal(await coderGitRefusal(`git -c core.fsmonitor="${monitor}" checkout src/api/plain`, directory), undefined)
  assert.equal(await readFile(marker).then(() => "called", (error) => error.code), "ENOENT", "a read-side policy check does not execute a command's fsmonitor")
  assert.equal((await runGit(directory, ["rev-parse", "HEAD"])).toString(), before)
})

test("Git file restoration distinguishes configured remote guessing from --no-guess and file-only forms", async (t) => {
  const { task } = await fixture(t)
  const directory = task.worktree
  await writeFile(path.join(directory, "remote.js"), "original\n")
  await runGit(directory, ["add", "."])
  await runGit(directory, ["commit", "-qm", "remote file fixture"])
  await runGit(directory, ["remote", "add", "cloud/eu", "https://fixture.invalid/not-used"])
  await runGit(directory, ["config", "remote.cloud/eu.fetch", "+refs/heads/*:refs/private-tracking/*"])
  await runGit(directory, ["update-ref", "refs/private-tracking/remote.js", "HEAD~1"])
  const before = (await runGit(directory, ["rev-parse", "HEAD"])).toString()
  await rm(path.join(directory, "remote.js"))
  assert.ok(await coderGitRefusal("git checkout remote.js", directory), "a deleted file could instead create a tracking branch")
  await runGit(directory, ["config", "--add", "remote.cloud/eu.fetch", "^refs/heads/remote.js"])
  assert.ok(await coderGitRefusal("git checkout remote.js", directory), "a negative fetch refspec does not prevent Git from guessing an existing tracking ref")
  assert.equal(await coderGitRefusal("git checkout --no-guess remote.js", directory), undefined)
  await runGit(directory, ["checkout", "--no-guess", "remote.js"])
  assert.equal(await readFile(path.join(directory, "remote.js"), "utf8"), "original\n")
  await runGit(directory, ["config", "checkout.guess", "false"])
  assert.equal(await coderGitRefusal("git checkout remote.js", directory), undefined, "the repo disabled guessing")
  assert.ok(await coderGitRefusal("git -c checkout.guess=true checkout remote.js", directory), "a command's override is part of the lookup")
  assert.ok(await coderGitRefusal("git checkout --guess remote.js", directory))
  assert.equal(await coderGitRefusal("git checkout remote.js -- src/api/account.js", directory), undefined, "an explicit file form does not switch HEAD")
  await writeFile(path.join(directory, "paths"), "remote.js\n")
  for (const command of ["git checkout --pathspec-from-file=paths", "git reset --pathspec-from-file=paths"])
    assert.equal(await coderGitRefusal(command, directory), undefined, command)
  assert.equal((await runGit(directory, ["rev-parse", "HEAD"])).toString(), before)
  assert.equal((await runGit(directory, ["symbolic-ref", "--short", "HEAD"])).toString().trim(), task.branch)
})

test("the coder hook refuses a branch rename before admission, spends nothing, notes it in the team log and keeps the task branch", async (t) => {
  const { store, task, actor, runner } = await fixture(t, { bash: ["git *"] })
  const tool = Object.assign((definition) => definition, { schema: anySchema() })
  const call = { sessionID: actor.sessionID, callID: "call_rename", tool: "bash" }
  const input = { directory: actor.directory, client: { session: { async messages() { return { data: [{
    info: { id: "msg_assistant", role: "assistant", agent: "nurel-writer", sessionID: actor.sessionID, parentID: "msg_user", providerID: task.snapshot.model.providerID, modelID: task.snapshot.model.alias, time: {} },
    parts: [{ type: "tool", tool: "bash", callID: input.currentCallID ?? call.callID, state: { status: "pending" } }],
  }] } } } } }
  const hooks = await taskToolHooks({ input, store, runner, tool })
  await assert.rejects(hooks["tool.execute.before"](call, { args: { command: "git branch -m feature-login", description: "Rename" } }), /^Error: Not run: `git branch -m feature-login` renames a branch\./)
  assert.equal((await store.task(task.id)).counters.toolCalls, 0, "a refused call spends no tool budget")
  assert.deepEqual(await store.records(`tool-claims/${task.id}`).list(), [])
  const notes = (await readTeamLog(store.directory)).filter((entry) => entry.type === "note" && entry.task === task.id)
  assert.deepEqual(notes.map((entry) => [entry.from, entry.detail]), [["root", `Refused a git command from ${task.agent}: git branch -m feature-login`]])
  assert.equal((await runGit(task.worktree, ["symbolic-ref", "HEAD"])).toString().trim(), `refs/heads/${task.branch}`)
  input.currentCallID = "call_status"
  const args = { command: "git status --short", description: "Status" }
  await hooks["tool.execute.before"]({ ...call, callID: "call_status" }, { args })
  await hooks["tool.execute.after"]({ ...call, callID: "call_status", args })
  assert.equal((await store.task(task.id)).counters.toolCalls, 1, "reading git is admitted as before")
})

test("the coder hooks record each commit as a milestone and tell main once when a coder loops or writes outside its paths", async (t) => {
  const setup = await fixture(t, { empty: true, bash: ["*"] })
  const current = { tool: "bash", callID: "call_0" }
  const input = { directory: setup.actor.directory, client: { session: {
    async get() { return { data: { permission: [] } } },
    async messages() { return { data: [{
      info: { id: "msg_assistant", role: "assistant", agent: "nurel-writer", sessionID: setup.actor.sessionID, parentID: "msg_user",
        providerID: setup.task.snapshot.model.providerID, modelID: setup.task.snapshot.model.alias, time: {} },
      parts: [{ type: "tool", tool: current.tool, callID: current.callID, state: { status: "pending" } }],
    }] } },
  } } }
  const tool = Object.assign((definition) => definition, { schema: anySchema() })
  const hooks = await taskToolHooks({ input, store: setup.store, runner: setup.runner, tool, drainMs: 1000 })
  let sequence = 0
  const call = (name) => Object.assign(current, { tool: name, callID: `call_${++sequence}` }) && { sessionID: setup.actor.sessionID, ...current }
  // The same failing command three times, with an edit between attempts: looping.
  for (const attempt of [1, 2, 3]) {
    const run = call("bash")
    const args = { command: "node check.js", description: "Check" }
    await hooks["tool.execute.before"](run, { args })
    assert.equal(inactiveFor(setup.task.id, performance.now() + 3600000), 0, "a running tool is activity")
    await hooks["tool.execute.after"]({ ...run, args }, { title: "Check", output: "AssertionError", metadata: { exit: 1 } })
    const edit = call("edit")
    const changed = { filePath: "src/api/account.js", oldString: "x", newString: `${attempt}` }
    await hooks["tool.execute.before"](edit, { args: changed })
    await hooks["tool.execute.after"]({ ...edit, args: changed }, { title: "Edit", output: "Edited", metadata: {} })
  }
  assert.match(await takeWatchNotes(setup.store, "ses_main"), /^\[Team watch\] backend task task-\w+ \(Task\): looping\. bash node check\.js failed 3 times since its last milestone; last calls: .*bash node check\.js; edit src\/api\/account\.js; .* Suggested: tell it what it keeps missing/)
  // Writes refused outside its paths: scope drift.
  for (const file of ["a", "b", "c"]) await assert.rejects(hooks["tool.execute.before"](call("write"), { args: { filePath: `src/${file}.js`, content: "x" } }), /outside its permission scope/)
  assert.match(await takeWatchNotes(setup.store, "ses_main"), /: writing outside its paths\. 3 writes refused outside its paths \(Task path is outside its permission scope: src\/c\.js \(this task's paths: src\/api\/\*\*\)\. Do not work around it: [^;]*\); .* Suggested: if the work needs those files, add them to its paths with workflow_task_paths;/)
  await assert.rejects(hooks["tool.execute.before"](call("write"), { args: { filePath: "src/d.js", content: "x" } }), /outside its permission scope/)
  assert.equal(await takeWatchNotes(setup.store, "ses_main"), undefined, "noted once")
  // A commit is a milestone, with its message.
  await writeFile(path.join(setup.task.worktree, "src/api/account.js"), "hull\n")
  const commit = call("workflow_task_commit")
  const message = { message: "feat: hull\n\nNext: deck. Criteria: the hull test passes" }
  await hooks["tool.execute.before"](commit, { args: message })
  const result = JSON.parse(await hooks.tool.workflow_task_commit.execute(message, { sessionID: commit.sessionID, messageID: "msg_assistant", callID: commit.callID }))
  await hooks["tool.execute.after"]({ ...commit, args: message }, { title: "Commit", output: JSON.stringify(result), metadata: {} })
  assert.deepEqual((await readMilestones(setup.store, setup.task.id)).map((entry) => [entry.commit, entry.message, entry.files, entry.by]),
    [[result.commit, "feat: hull · Next: deck. Criteria: the hull test passes", 1, "coder"]])
})

// Actual hooks and store ownership; only native transcript transport is fixture data.
async function coderHooks(setup, machine) {
  const call = { sessionID: setup.actor.sessionID, callID: "call_bash", tool: "bash" }
  const input = { directory: setup.actor.directory, client: { session: {
    async get() { return { data: { permission: [] } } },
    async messages() { return { data: [{
      info: { id: "msg_assistant", role: "assistant", agent: "nurel-writer", sessionID: setup.actor.sessionID, parentID: "msg_user",
        providerID: setup.task.snapshot.model.providerID, modelID: setup.task.snapshot.model.alias, time: {} },
      parts: [{ type: "tool", tool: call.tool, callID: call.callID, state: { status: "pending" } }],
    }] } },
  } } }
  const tool = Object.assign((definition) => definition, { schema: anySchema() })
  const hooks = await taskToolHooks({ input, store: setup.store, runner: setup.runner, tool, machine, drainMs: 1000 })
  return { call, hooks,
    terminal: (interrupted = false) => hooks.event({ event: { type: "message.part.updated", properties: { part: {
      type: "tool", tool: call.tool, callID: call.callID, sessionID: call.sessionID, messageID: "msg_assistant",
      state: { status: "error", metadata: { interrupted } },
    } } } }),
    async commit() {
      Object.assign(call, { tool: "workflow_task_commit", callID: "call_followup_commit" })
      const args = { message: "fix: commit after refused tool" }
      await hooks["tool.execute.before"](call, { args })
      try { return JSON.parse(await hooks.tool.workflow_task_commit.execute(args, { sessionID: call.sessionID, messageID: "msg_assistant" })) }
      finally { await hooks["tool.execute.after"]({ ...call, args }) }
    },
  }
}

for (const reused of [false, true]) test(`a tier refusal releases its own writer claim and the next commit succeeds (reused call: ${reused})`, async (t) => {
  const setup = await fixture(t, { empty: true, bash: ["*"], testing: { version: 1, full: "npm test", affected: "node --test {tests}",
    smoke: null, lint: null, typecheck: null, risky: DEFAULT_RISKY, docs: DEFAULT_DOCS, tiers: DEFAULT_TIERS } })
  await assignTier(setup.store, await setup.store.task(setup.task.id), "T1")
  const native = await coderHooks(setup)
  const earlier = { command: "pwd", workdir: setup.task.worktree }
  if (reused) await native.hooks["tool.execute.before"](native.call, { args: earlier })
  await assert.rejects(native.hooks["tool.execute.before"](native.call, { args: { command: "npm test", workdir: setup.task.worktree } }), /Not run:.*test tier is T1/)
  assert.equal((await setup.store.records(`tool-claims/${setup.task.id}`).list()).length, reused ? 1 : 0)
  await native.terminal()
  assert.equal((await setup.store.records(`tool-claims/${setup.task.id}`).list()).length, reused ? 1 : 0, "the refused call's error cannot release an earlier execution")
  if (reused) await native.hooks["tool.execute.after"]({ ...native.call, args: earlier })
  await writeFile(path.join(setup.task.worktree, "src/api/account.js"), "implementation after tier refusal\n")
  assert.notEqual((await native.commit()).commit, setup.task.baseCommit)
  assert.deepEqual(await setup.store.records(`tool-claims/${setup.task.id}`).list(), [])
})

for (const damaged of [false, true]) test(`pacing refusal retains retryable ownership only when durable cleanup fails (damaged gate: ${damaged})`, async (t) => {
  const setup = await fixture(t, { empty: true, bash: ["*"], drainMs: 80 })
  const registry = path.join(setup.workspace, "machine.json")
  await saveRegistry(registry, { ...teamRegistry(), machine: { heavySlots: 1 } })
  const pool = machinePool({ registry, directory: path.join(setup.workspace, ".nurel/slots"), pollMs: 10 })
  const holder = await pool.acquire({ command: "npm test", until: Date.now() + 10000, holdMs: 60000 })
  t.after(() => holder.release().catch(() => {}))
  const native = await coderHooks(setup, pool)
  const args = { command: "npm test", workdir: setup.task.worktree }
  const pending = native.hooks["tool.execute.before"](native.call, { args }).then(() => ({}), (error) => ({ error }))
  const until = Date.now() + 10000
  while (!(await pool.inspect()).waiting.length) {
    if (Date.now() >= until) assert.fail("the admitted Bash call did not reach the machine queue")
    await delay(5)
  }
  assert.equal((await setup.store.records(`tool-claims/${setup.task.id}`).list()).length, 1)
  if (damaged) await setup.store.records("tool-gates").write(`${setup.task.id}.json`, { version: 0 })
  // The before hook has not returned, so native execution never started. Its
  // interrupted event aborts the real machine wait without timing-dependent sleeps.
  await native.terminal(true)
  const refused = await pending
  assert.match(refused.error?.message ?? "", /ended while it waited|abort/i)
  assert.equal((await pool.inspect()).waiting.length, 0)
  if (damaged) {
    assert.match(refused.error.message, /task claim cleanup failed/)
    assert.equal((await setup.store.records(`tool-claims/${setup.task.id}`).list()).length, 1)
    await setup.store.withStoreLock(() => setup.store.records("tool-gates").write(`${setup.task.id}.json`, { version: 1, barrier: null }))
    const blocked = await setup.admit("workflow_task_commit")
    await assert.rejects(setup.tools.commit(blocked, "fix: cannot bypass retained writer"), /earlier write/)
    await setup.tools.release(blocked)
  }
  await native.terminal()
  assert.deepEqual(await setup.store.records(`tool-claims/${setup.task.id}`).list(), [], "the exact completion retries failed cleanup after metadata repair")
  if (damaged) await native.hooks["tool.execute.after"]({ ...native.call, args })
  await holder.release()
  await writeFile(path.join(setup.task.worktree, "src/api/account.js"), "implementation after pacing refusal\n")
  assert.notEqual((await native.commit()).commit, setup.task.baseCommit)
})

test("a failed unlink retains an exclusive execution after its barrier clears, and an exact release can retry", async (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("requires ordinary POSIX directory permissions")
  const setup = await fixture(t)
  const claim = await setup.admit("workflow_task_commit")
  const folder = path.join(setup.store.directory, "tool-claims", setup.task.id)
  await chmod(folder, 0o500)
  t.after(() => chmod(folder, 0o700).catch(() => {}))
  await assert.rejects(setup.tools.release(claim), (error) => ["EACCES", "EPERM"].includes(error.code))
  assert.equal((await setup.store.records(`tool-claims/${setup.task.id}`).list()).length, 1)
  assert.equal((await setup.store.records("tool-gates").read(`${setup.task.id}.json`)).barrier, null)
  await chmod(folder, 0o700)
  await setup.tools.release(claim)
  assert.deepEqual(await setup.store.records(`tool-claims/${setup.task.id}`).list(), [])
  await setup.tools.release(await setup.admit("write", { filePath: "src/api/account.js" }))
})

test("a lost cleanup response retains exact ownership and successful commit evidence after the claim was removed", async (t) => {
  const setup = await fixture(t, { empty: true })
  const fault = { after: false }
  // Fault only the response after the real locked operation has completed.
  const store = { ...setup.store, async withStoreLock(action) {
    const result = await setup.store.withStoreLock(action)
    if (fault.after) { fault.after = false; throw new Error("Lost cleanup response") }
    return result
  } }
  const tools = createTaskTools({ store, runner: setup.runner, drainMs: 1000, nativeToolEvidence: async (actor, call) => ({
    userID: "msg_user", assistantID: "msg_assistant",
    ...(call.tool === "workflow_task_done" ? { predecessor: { callID: "call_commit", completed: true } } : {}),
  }) })
  await writeFile(path.join(setup.task.worktree, "src/api/account.js"), "committed implementation\n")
  const claim = await tools.admit(setup.actor, { tool: "workflow_task_commit", callID: "call_commit", args: {} })
  await tools.commit(claim, "fix: preserve paired commit evidence")
  fault.after = true
  await assert.rejects(tools.release(claim), /Lost cleanup response/)
  assert.deepEqual(await setup.store.records(`tool-claims/${setup.task.id}`).list(), [])
  await assert.rejects(tools.release({ ...claim, callID: "call_different" }), /different execution owner/)
  await tools.release(claim)
  const submitted = await tools.admit(setup.actor, { tool: "workflow_task_done", callID: "call_submit", args: {} })
  await tools.done(submitted)
  await tools.release(submitted)
  assert.equal((await setup.store.task(setup.task.id)).state, "waiting-review")
})

test("native failed-tool events release only unambiguous settled executions and never interrupted writes", async (t) => {
  const { store, task, actor, runner } = await fixture(t)
  const tool = Object.assign((definition) => definition, { schema: anySchema() })
  const call = { sessionID: actor.sessionID, callID: "call_shared", tool: "write" }
  const input = { directory: actor.directory, client: { session: { async messages() { return { data: [{
    info: { id: "msg_assistant", role: "assistant", agent: "nurel-writer", sessionID: actor.sessionID, parentID: "msg_user", providerID: task.snapshot.model.providerID, modelID: task.snapshot.model.alias, time: {} },
    parts: [{ type: "tool", tool: "write", callID: input.currentCallID ?? call.callID, state: { status: "pending" } }],
  }] } } } } }
  const hooks = await taskToolHooks({ input, store, runner, tool })
  const names = () => store.records(`tool-claims/${task.id}`).list()
  const event = (interrupted = false) => hooks.event({ event: { type: "message.part.updated", properties: { part: {
    type: "tool", tool: "write", sessionID: actor.sessionID, messageID: "msg_assistant", callID: call.callID,
    state: { status: "error", metadata: { interrupted } },
  } } } })
  const first = { filePath: "src/api/account.js", content: "one" }
  await hooks["tool.execute.before"](call, { args: first })
  await event(true)
  assert.equal((await names()).length, 1, "interruption is not physical tool completion")
  await hooks.event({ event: { type: "message.part.updated", properties: { part: { type: "tool", tool: "read", sessionID: actor.sessionID, messageID: "msg_assistant", callID: call.callID, state: { status: "error" } } } } })
  assert.equal((await names()).length, 1, "a foreign tool's event cannot release this write")
  await event()
  assert.equal((await names()).length, 0, "ordinary error after execution settles releases the claim")
  await hooks["tool.execute.after"]({ ...call, args: first })
  const second = { ...first }
  await hooks["tool.execute.before"](call, { args: second })
  await event()
  assert.equal((await names()).length, 1, "a delayed old event cannot release a new execution reusing the identity")
  const third = { ...first }
  await hooks["tool.execute.before"](call, { args: third })
  await event()
  assert.equal((await names()).length, 2)
  await hooks["tool.execute.after"]({ ...call, args: second })
  await event()
  assert.equal((await names()).length, 1, "ambiguity remains after one competing execution finishes")
  await hooks["tool.execute.after"]({ ...call, args: third })
  assert.equal((await names()).length, 0)
  const different = { ...call, callID: "call_rejected_attempt" }
  input.currentCallID = different.callID
  const fourth = { ...first }
  await hooks["tool.execute.before"](different, { args: fourth })
  await assert.rejects(hooks["tool.execute.before"]({ ...different, tool: "task" }, { args: {} }), /Unsupported/)
  await hooks.event({ event: { type: "message.part.updated", properties: { part: { type: "tool", tool: "write", sessionID: actor.sessionID, messageID: "msg_assistant", callID: different.callID, state: { status: "error" } } } } })
  assert.equal((await names()).length, 1, "a rejected before attempt also makes later events ambiguous")
  await hooks["tool.execute.after"]({ ...different, args: fourth })
})


test("a submission drain timeout can retry safely and the coordinator may explicitly reopen a failed candidate", async (t) => {
  const { store, task, tools, admit, fixInput } = await fixture(t, { drainMs: 30 })
  const write = await admit("write", { filePath: "src/api/account.js" })
  await assert.rejects(admit("workflow_task_done"), /earlier write/)
  assert.equal((await store.task(task.id)).state, "running")
  await tools.release(write)
  const retry = await admit("workflow_task_done")
  const candidate = await tools.done(retry)
  await tools.release(retry)
  assert.equal((await store.task(task.id)).candidate.commit, candidate.commit)
  const pending = await store.task(task.id)
  await store.transition(task.id, { revision: pending.revision, state: "fixing", phase: "fixing", candidate: null, reviewID: null })
  await fixInput()
  const reopened = await admit("write", { filePath: "src/api/account.js" })
  await tools.release(reopened)
})

test("Bash wildcard arguments cannot introduce unconfigured shell operators", async (t) => {
  const { store, task, tools, admit } = await fixture(t, { bash: ["git status *", "echo safe && echo *"] })
  for (const command of ["git status x; echo pwned > ../../escaped", "git status `touch escaped`", "git status $(touch escaped)", "git status x\necho pwned", "git status x | sh", "echo safe && echo x && touch escaped"]) {
    await assert.rejects(admit("bash", { command }), /shell operators|scope/)
  }
  assert.equal((await store.task(task.id)).counters.toolCalls, 0)
  for (const command of ["git status --short", "echo safe && echo reviewed"]) await tools.release(await admit("bash", { command }))
  assert.equal((await store.task(task.id)).counters.toolCalls, 2)
})


test("fix assignment always discards the prior candidate and review identity before resubmission", async (t) => {
  const { task, admit, tools, store, fixInput } = await fixture(t)
  const initial = await admit("workflow_task_done")
  const before = await tools.done(initial)
  await tools.release(initial)
  let current = await store.task(task.id)
  current = await store.transition(task.id, { revision: current.revision, state: "fixing", phase: "fixing" })
  assert.equal(current.candidate, null)
  assert.equal(current.reviewID, null)
  await fixInput()
  await writeFile(path.join(task.worktree, "src/api/account.js"), "fresh fixed candidate\n")
  const commit = await admit("workflow_task_commit")
  await tools.commit(commit, "fix: new candidate cycle")
  await tools.release(commit)
  const submitted = await admit("workflow_task_done")
  const after = await tools.done(submitted)
  await tools.release(submitted)
  assert.notEqual(after.commit, before.commit)
  assert.notEqual(after.tree, before.tree)
})

test("repeated submission revalidates the candidate pin and the frozen writer checkout", async (t) => {
  const { task, admit, tools, workspace } = await fixture(t)
  const first = await admit("workflow_task_done")
  const candidate = await tools.done(first)
  await tools.release(first)
  await runGit(workspace, ["update-ref", "-d", candidate.ref, candidate.commit])
  await assert.rejects(admit("workflow_task_done"), /pin|reference/i)
  await runGit(workspace, ["update-ref", candidate.ref, candidate.commit])
  await writeFile(path.join(task.worktree, "src/api/account.js"), "unexpected edit after submission\n")
  await assert.rejects(admit("workflow_task_done"), /clean/)
})

test("a rejected review cannot reopen writes from the already submitted coder input", async (t) => {
  const setup = await fixture(t)
  const { task, admit, tools, store } = setup
  const before = await store.task(task.id)
  const current = await rejectSubmitted(setup)
  assert.equal(current.writeEpoch, before.writeEpoch + 1)
  assert.equal(current.deadlineAt, before.deadlineAt)
  const charged = (await store.task(task.id)).counters.toolCalls
  for (const [name, args] of [["write", { filePath: "src/api/account.js" }], ["bash", { command: "pwd" }], ["workflow_task_commit", {}], ["workflow_task_done", {}]])
    await assert.rejects(admit(name, args), /new fix admission|write epoch/)
  assert.equal((await store.task(task.id)).counters.toolCalls, charged)
  await tools.release(await admit("read", { filePath: "src/api/account.js" }))
})

test("mail cannot grant a new write epoch; an explicit fix preserves task limits and permits fresh edits", async (t) => {
  const { task, admit, tools, store, nextInput, fixInput } = await fixture(t)
  const before = await store.task(task.id)
  const submitted = await admit("workflow_task_done")
  await tools.done(submitted)
  await tools.release(submitted)
  let current = await store.task(task.id)
  current = await store.transition(task.id, { revision: current.revision, state: "fixing", phase: "fixing" })
  assert.equal(current.writeEpoch, 1)
  const mail = await nextInput("mail")
  assert.equal(mail.payload.writeEpoch, 0)
  await assert.rejects(admit("write", { filePath: "src/api/account.js" }), /write epoch/)
  const fix = await fixInput()
  assert.equal(fix.payload.writeEpoch, 1)
  assert.equal(fix.payload.model.providerID, task.snapshot.model.providerID)
  await tools.release(await admit("write", { filePath: "src/api/account.js" }))
  current = await store.task(task.id)
  const same = await store.transition(task.id, { revision: current.revision, state: "fixing", phase: "executing" })
  assert.equal(same.writeEpoch, 1, "phase updates cannot reset a fix input")
  assert.equal(same.deadlineAt, before.deadlineAt)
  assert.deepEqual(same.snapshot.bounds, before.snapshot.bounds)
  assert.equal(same.sessionID, before.sessionID)
  await tools.release(await admit("write", { filePath: "src/api/account.js" }))
  const latest = await store.task(task.id)
  await assert.rejects(store.transition(task.id, { revision: latest.revision, state: "fixing", writeEpoch: 0 }), /Immutable or unknown/)
})

test("commit and done claims acquired before a fix cannot publish in the next write epoch", async (t) => {
  for (const name of ["workflow_task_commit", "workflow_task_done"]) {
    const { task, admit, tools, store } = await fixture(t)
    const claim = await admit(name)
    const current = await store.task(task.id)
    await store.transition(task.id, { revision: current.revision, state: "fixing", phase: "fixing" })
    await assert.rejects(name === "workflow_task_commit" ? tools.commit(claim, "stale") : tools.done(claim), /write epoch/)
    await tools.release(claim)
  }
})

test("failed checks and integration conflicts cannot reopen a submitted input's editing through running", async (t) => {
  // An integration conflict goes to its repair (fixing), which may reopen editing through running too.
  for (const blocked of ["tests-failed", "fixing"]) {
    const { task, admit, tools, store, nextInput } = await fixture(t)
    const submitted = await admit("workflow_task_done")
    await tools.done(submitted)
    await tools.release(submitted)
    const states = ["reviewing", "approved", "testing", ...(blocked === "fixing" ? ["ready", "integrating"] : []), blocked, "running"]
    for (const state of states) {
      const current = await store.task(task.id)
      await store.transition(task.id, { revision: current.revision, state })
    }
    const reopened = await store.task(task.id)
    assert.equal(reopened.writeEpoch, 1)
    assert.equal(reopened.candidate, null)
    assert.equal(reopened.reviewID, null)
    const mail = await nextInput("mail")
    assert.equal(mail.payload.writeEpoch, 0)
    await assert.rejects(admit("write", { filePath: "src/api/account.js" }), /write epoch/)
    await tools.release(await admit("read", { filePath: "src/api/account.js" }))
  }
})

test("a fresh fix input grants editing only while the task is fixing", async (t) => {
  const { task, store, runner, ticket } = await fixture(t)
  const active = await runner.check(ticket)
  await runner.complete(ticket, active.admission.id, { assistantID: "msg_assistant" })
  await assert.rejects(runner.admit(ticket, { kind: "fix", text: "Unassigned fix", system: "Frozen profile" }), /fixing/)
  const current = await store.task(task.id)
  await store.transition(task.id, { revision: current.revision, state: "fixing" })
  const fixed = await runner.admit(ticket, { kind: "fix", text: "Assigned fix", system: "Frozen profile" })
  assert.equal(fixed.payload.writeEpoch, 1)
})

test("a coder review request freezes its exact candidate using the submission gate and adopts it read-only", async (t) => {
  const { task, admit, tools, store } = await fixture(t)
  const requested = await admit("workflow_review_request", { reviewer: "code-review" })
  await assert.rejects(admit("write", { filePath: "src/api/account.js" }), /frozen|draining/)
  const candidate = await tools.done(requested)
  await tools.release(requested)
  const waiting = await store.task(task.id)
  assert.equal(waiting.state, "waiting-review")
  assert.deepEqual(waiting.candidate, candidate)
  const reviewing = await store.transition(task.id, { revision: waiting.revision, state: "reviewing", reviewID: `review-${"a".repeat(32)}` })
  const adopted = await admit("workflow_review_request", { reviewer: "code-review" })
  assert.deepEqual(await tools.done(adopted), candidate)
  await tools.release(adopted)
  assert.equal((await store.task(task.id)).reviewID, reviewing.reviewID)
  assert.equal((await store.task(task.id)).writeEpoch, 0)
  await assert.rejects(admit("workflow_task_commit"), /frozen/)
})

// session: more of the native client's session calls the review driver makes (by default it has none
// but the coder's transcript, and the review it starts stops at its first native call).
async function reviewHooks(setup, { driver = true, registry: file, session = {} } = {}) {
  const registry = teamRegistry()
  const call = { sessionID: setup.actor.sessionID, callID: "call_review", tool: "workflow_review_request" }
  const userID = (await setup.runner.check(setup.ticket)).admission.messageID
  const client = { session: { async messages() { return { data: [{
    info: { id: "msg_assistant", role: "assistant", agent: "nurel-writer", sessionID: setup.actor.sessionID, parentID: userID,
      providerID: setup.task.snapshot.model.providerID, modelID: setup.task.snapshot.model.alias, time: {} },
    parts: [{ type: "tool", tool: call.tool, callID: call.callID, state: { status: "pending" } }],
  }] } }, ...session } }
  if (driver) createReviewRunner({ store: setup.store, client, readRegistry: async () => registry })
  const tool = Object.assign((definition) => definition, { schema: anySchema() })
  return { registry, call, hooks: await taskToolHooks({ input: { directory: setup.actor.directory, client }, store: setup.store, runner: setup.runner, tool, registry: file }) }
}

test("invalid review preflight leaves the coder writable and spends no tool budget", async (t) => {
  for (const failure of ["missing-driver", "dirty", "unknown-reviewer"]) {
    const setup = await fixture(t)
    const { hooks, call } = await reviewHooks(setup, { driver: failure !== "missing-driver" })
    if (failure === "dirty") await writeFile(path.join(setup.task.worktree, "src/api/account.js"), "uncommitted work\n")
    const args = { reviewer: failure === "unknown-reviewer" ? "typo-reviewer" : "code-review" }
    await assert.rejects(hooks["tool.execute.before"](call, { args }), (error) => {
      assert.match(error.message, /unavailable|clean|reviewer|round limit/, failure)
      if (failure === "unknown-reviewer") assert.match(error.message, /Enabled reviewers:.*code-review/)
      return true
    })
    const current = await setup.store.task(setup.task.id)
    assert.equal(current.state, "running", failure)
    assert.equal(current.candidate, null, failure)
    assert.equal(current.counters.toolCalls, 0, failure)
    await writeFile(path.join(setup.task.worktree, "src/api/account.js"), `implementation after ${failure}\n`)
    const commit = await setup.admit("workflow_task_commit")
    await setup.tools.commit(commit, "fix: commit after refused review")
    await setup.tools.release(commit)
  }
})

test("a completed rejection at the review limit refuses preflight without freezing a fresh fix input", async (t) => {
  const setup = await fixture(t, { reviewRounds: 1 })
  await rejectSubmitted(setup)
  await setup.fixInput()
  const before = await setup.store.task(setup.task.id)
  assert.equal(before.state, "fixing")
  assert.equal(before.candidate, null)
  assert.equal(reviewRoundsUsed(before), before.snapshot.team.reviewRounds)
  const { hooks, call } = await reviewHooks(setup)
  await assert.rejects(hooks["tool.execute.before"](call, { args: { reviewer: "code-review" } }), /round limit/)
  assert.deepEqual(await setup.store.task(setup.task.id), before, "a refused preflight charges and freezes nothing")
  await setup.tools.release(await setup.admit("write", { filePath: "src/api/account.js" }))
  await writeFile(path.join(setup.task.worktree, "src/api/account.js"), "implementation after review limit refusal\n")
  const commit = await setup.admit("workflow_task_commit")
  await setup.tools.commit(commit, "fix: preserve fresh input after refused review")
  await setup.tools.release(commit)
})

test("a gross review counter cannot forge an exhausted allowance without admissions", async (t) => {
  const setup = await fixture(t, { reviewRounds: 1 })
  const before = await setup.store.task(setup.task.id)
  await assert.rejects(setup.store.transition(before.id, { revision: before.revision, state: before.state,
    counters: { reviewRounds: before.snapshot.team.reviewRounds } }), /next exact admission/)
  const admissions = createReviewAdmissions({ store: setup.store, readRegistry: async () => teamRegistry() })
  await admissions.preflight(setup.actor, { taskID: before.id, reviewer: "code-review" })
  assert.deepEqual(await setup.store.task(before.id), before)
})

test("review preflight drains earlier writes and releases its reservation after dirty work is refused", async (t) => {
  const setup = await fixture(t)
  const earlier = await setup.admit("write", { filePath: "src/api/account.js" })
  const pending = setup.admit("workflow_review_request", { reviewer: "code-review" })
  const refused = assert.rejects(pending, /clean/)
  await delay(30)
  assert.equal((await setup.store.task(setup.task.id)).state, "running", "reserving a review does not freeze editing")
  await assert.rejects(setup.admit("write", { filePath: "src/api/late.js" }), /draining/)
  await writeFile(path.join(setup.task.worktree, "src/api/account.js"), "earlier write finished dirty\n")
  await setup.tools.release(earlier)
  await refused
  assert.equal((await setup.store.task(setup.task.id)).counters.toolCalls, 1, "only the earlier write was charged")
  await setup.tools.release(await setup.admit("write", { filePath: "src/api/retry.js" }))
})

test("adopting an already active review cannot consume tool budget or time out a ready task", async (t) => {
  const setup = await fixture(t, { toolCalls: 2 })
  const submitted = await setup.admit("workflow_review_request", { reviewer: "code-review" })
  const candidate = await setup.tools.done(submitted)
  await setup.tools.release(submitted)
  for (const state of ["waiting-review", "reviewing", "approved", "testing", "ready"]) {
    const current = await setup.store.task(setup.task.id)
    await setup.store.transition(current.id, { revision: current.revision, state, reviewID: `review-${"b".repeat(32)}` })
    for (const repeat of [0, 1, 2]) {
      const claim = await setup.admit("workflow_review_request", { reviewer: "code-review" })
      assert.deepEqual(await setup.tools.done(claim), candidate)
      await setup.tools.release(claim)
      assert.equal((await setup.store.task(setup.task.id)).counters.toolCalls, 1, `${state}/${repeat}`)
      assert.equal((await setup.store.task(setup.task.id)).state, state)
    }
  }
})

test("a preflight-only review reservation releases without freezing or charging when execute never starts", async (t) => {
  const setup = await fixture(t)
  const before = await setup.store.task(setup.task.id)
  const claim = await setup.admit("workflow_review_request", { reviewer: "code-review" })
  const pending = await setup.store.task(setup.task.id)
  assert.equal(pending.state, "running")
  assert.equal(pending.candidate, null)
  assert.equal(pending.counters.toolCalls, 0)
  assert.equal(pending.writeEpoch, before.writeEpoch)
  assert.equal(pending.deadlineAt, before.deadlineAt)
  await assert.rejects(setup.admit("write", { filePath: "src/api/account.js" }), /draining/)
  await setup.tools.release(claim)
  await setup.tools.release(await setup.admit("write", { filePath: "src/api/account.js" }))
  assert.equal((await setup.store.task(setup.task.id)).state, "running")
  assert.equal((await setup.store.task(setup.task.id)).counters.toolCalls, 1)
})

test("an aborted native review execute leaves its preflight reservation writable and uncharged", async (t) => {
  const setup = await fixture(t)
  const { hooks, call } = await reviewHooks(setup)
  const args = { reviewer: "code-review" }
  await hooks["tool.execute.before"](call, { args })
  const controller = new AbortController()
  controller.abort(new Error("Native tool aborted before execute"))
  await assert.rejects(hooks.tool.workflow_review_request.execute(args, { sessionID: call.sessionID, messageID: "msg_assistant", callID: call.callID, abort: controller.signal }), /aborted before execute/)
  await hooks.event({ event: { type: "message.part.updated", properties: { part: {
    type: "tool", tool: call.tool, callID: call.callID, sessionID: call.sessionID, messageID: "msg_assistant", state: { status: "error" },
  } } } })
  const current = await setup.store.task(setup.task.id)
  assert.equal(current.state, "running")
  assert.equal(current.counters.toolCalls, 0)
  assert.equal(current.candidate, null)
  await setup.tools.release(await setup.admit("write", { filePath: "src/api/account.js" }))
})

test("a published exact candidate awaiting review admission can retry without spending another tool unit", async (t) => {
  const setup = await fixture(t, { toolCalls: 1 })
  const first = await setup.admit("workflow_review_request", { reviewer: "code-review" })
  const candidate = await setup.tools.done(first)
  await setup.tools.release(first)
  assert.equal((await setup.store.task(setup.task.id)).reviewID, null)
  for (const repeat of [0, 1, 2]) {
    const claim = await setup.admit("workflow_review_request", { reviewer: "code-review" })
    assert.deepEqual(await setup.tools.done(claim), candidate)
    await setup.tools.release(claim)
    const current = await setup.store.task(setup.task.id)
    assert.equal(current.state, "waiting-review")
    assert.equal(current.counters.toolCalls, 1)
    assert.equal(current.writeEpoch, 0)
  }
})

test("submitted read-only calls cannot consume writable tool budget or time out an exact ready candidate", async (t) => {
  const setup = await fixture(t, { toolCalls: 1 })
  const submitted = await setup.admit("workflow_review_request", { reviewer: "code-review" })
  await setup.tools.done(submitted)
  await setup.tools.release(submitted)
  for (const state of ["waiting-review", "reviewing", "approved", "testing", "ready"]) {
    const before = await setup.store.task(setup.task.id)
    const current = await setup.store.transition(before.id, { revision: before.revision, state, reviewID: `review-${"c".repeat(32)}` })
    for (const [tool, args] of [["read", { filePath: "src/api/account.js" }], ["grep", { pattern: "account", path: "src/api" }], ["workflow_inbox", {}]]) {
      await setup.tools.release(await setup.admit(tool, args))
      assert.deepEqual(await setup.store.task(setup.task.id), current)
    }
  }
})

test("a reviewer's read of a main-checkout path goes to the same file in its review copy", () => {
  const workspace = "/project"
  const review = "/project/.nurel/reviews/review-1"
  const copy = (tool, args) => mainCheckoutCopy(tool, args, workspace, review)
  assert.deepEqual(copy("read", { filePath: "/project/packages/workflow/src/activity.js" }), { key: "filePath", path: "/project/.nurel/reviews/review-1/packages/workflow/src/activity.js" })
  assert.deepEqual(copy("grep", { pattern: "x", path: "/project/src" }), { key: "path", path: "/project/.nurel/reviews/review-1/src" })
  assert.equal(copy("read", { filePath: "/project/.nurel/reviews/review-1/src/a.js" }), undefined, "its own copy is read as is")
  assert.equal(copy("read", { filePath: "src/a.js" }), undefined, "a relative path already resolves in the review copy")
  assert.equal(copy("read", { filePath: "/project/.git/config" }), undefined, "git and harness state have no copy")
  assert.equal(copy("read", { filePath: "/elsewhere/a.js" }), undefined)
  assert.equal(copy("edit", { filePath: "/project/src/a.js" }), undefined, "only reads are redirected")
})

// A schema stand-in that takes any chain of calls (z.number().int().min(1).describe(...)): the
// coder's tools describe their arguments with it.
function anySchema() {
  const chain = new Proxy(function () {}, { get: () => chain, apply: () => chain })
  return chain
}

// The live loss: a coder held its whole brief back until every item was green. A submission now
// ships some of the task's frozen items, every other one a reasoned gap, and its manifest is frozen
// inside the candidate.
test("a partial submission names the task's frozen item IDs inside its candidate; a malformed, incomplete or zero-shipped manifest is refused before anything is submitted, and a submitted scope is frozen", async (t) => {
  const items = [{ id: "I1", text: "Accounts open" }, { id: "I2", text: "Accounts close" }, { id: "I3", text: "Audit log" }]
  const setup = await fixture(t, { items })
  // The review the submission starts is held at its first native call: while it ran on, a resubmission
  // raced its changes to the task and could be refused as a task changed after its preflight instead.
  const parked = Promise.withResolvers()
  const held = Promise.withResolvers()
  const { call, hooks } = await reviewHooks(setup, { session: { async list() { parked.resolve(); await held.promise; return { error: { message: "This test runs no reviewer" } } } } })
  const gap = (id) => ({ id, reason: "needs the logging task", kind: "todo" })
  const request = async (args) => {
    await hooks["tool.execute.before"](call, { args })
    try { return JSON.parse(await hooks.tool.workflow_review_request.execute(args, { sessionID: call.sessionID, messageID: "msg_assistant", callID: call.callID })) }
    finally { await hooks["tool.execute.after"]({ ...call, args }, { title: "Review", output: "", metadata: {} }).catch(() => undefined) }
  }
  for (const [args, refusal] of [[{ shipped: ["I1"], gaps: [gap("I2")] }, /Item I3 is neither shipped nor a gap/],
    [{ shipped: ["I1", "I4"], gaps: [gap("I2"), gap("I3")] }, /Unknown item I4/], [{ shipped: ["I1", "I2"], gaps: [gap("I2"), gap("I3")] }, /Item I2 is named more than once/],
    [{ shipped: [], gaps: [gap("I1"), gap("I2"), gap("I3")] }, /Nothing is shipped/]]) {
    await assert.rejects(request({ reviewer: "code-review", ...args }), refusal)
    const task = await setup.store.task(setup.task.id)
    assert.deepEqual([task.state, task.candidate, task.counters.toolCalls], ["running", null, 0], "nothing was submitted or spent")
  }
  const scope = { shipped: ["I1", "I2"], gaps: [gap("I3")] }
  const requested = await request({ reviewer: "code-review", ...scope })
  assert.equal(requested.state, "waiting-review")
  await parked.promise
  try {
    const submitted = await setup.store.task(setup.task.id)
    assert.deepEqual(submitted.candidate.scope, { by: "coder", ...scope }, "the coder's manifest, inside the candidate")
    // The same candidate with another scope would be another review claim: it is refused, not adopted.
    await assert.rejects(request({ reviewer: "code-review", shipped: ["I1"], gaps: [gap("I2"), gap("I3")] }), /submitted with another declared scope, which is frozen with it/)
    assert.deepEqual((await setup.store.task(setup.task.id)).candidate, submitted.candidate)
  } finally {
    held.resolve()
    await getReviewRunner(setup.store.workspace).wait(requested.reviewID)
  }
})

// A coder was never told the reviewers' names, yet had to name one: the argument is optional, and the
// tool names the enabled reviewers.
test("a coder's review request may leave the reviewer out: it goes to the reviewer NurelCode picks, and the tool names the enabled ones", async (t) => {
  const setup = await fixture(t)
  const filename = path.join(setup.store.workspace, "registry.json")
  await saveRegistry(filename, teamRegistry())
  const { call, hooks } = await reviewHooks(setup, { registry: filename })
  assert.match(hooks.tool.workflow_review_request.description, /Leave reviewer out and NurelCode picks one \(this task's earlier reviewer, else one with room\); enabled reviewers: code-review\.$/)
  const args = {}
  await hooks["tool.execute.before"](call, { args })
  const requested = JSON.parse(await hooks.tool.workflow_review_request.execute(args, { sessionID: call.sessionID, messageID: "msg_assistant", callID: call.callID }))
  await hooks["tool.execute.after"]({ ...call, args }, { title: "Review", output: "", metadata: {} }).catch(() => undefined)
  assert.equal(args.reviewer, "code-review")
  assert.equal((await setup.store.records("reviews").read(`${requested.reviewID}.json`)).reviewer.agent, "code-review")
  assert.equal((await setup.store.task(setup.task.id)).state, "waiting-review")
})

test("a task without items, or a whole submission, keeps today's behaviour: no manifest, and declaring one is refused with why", async (t) => {
  const setup = await fixture(t)
  const { call, hooks } = await reviewHooks(setup)
  const args = { reviewer: "code-review", shipped: ["I1"] }
  await hooks["tool.execute.before"](call, { args })
  await assert.rejects(hooks.tool.workflow_review_request.execute(args, { sessionID: call.sessionID, messageID: "msg_assistant", callID: call.callID }), /lists no items, so its submission ships it whole/)
  await hooks["tool.execute.after"]({ ...call, args }, { title: "Review", output: "", metadata: {} }).catch(() => undefined)
  const done = await setup.admit("workflow_task_done")
  const candidate = await setup.tools.done(done)
  await setup.tools.release(done)
  assert.equal(candidate.scope, undefined)
})

// The fabrication check (src/team-fabrication.js) at a real submission: a coder's transcript is fixture
// data, its candidate, commits and the check's record are real. turn holds the coder's latest
// assistant parts before its submission call.
async function fabricationHooks(setup, turn) {
  const { registry, call } = await reviewHooks(setup, { driver: false })
  const userID = (await setup.runner.check(setup.ticket)).admission.messageID
  const client = { session: { async messages() { return { data: [{
    info: { id: "msg_assistant", role: "assistant", agent: "nurel-writer", sessionID: setup.actor.sessionID, parentID: userID,
      providerID: setup.task.snapshot.model.providerID, modelID: setup.task.snapshot.model.alias, time: { created: turn.created } },
    parts: [...turn.parts, { type: "tool", tool: call.tool, callID: call.callID, state: { status: "pending" } }],
  }] } } } }
  const driver = createReviewRunner({ store: setup.store, client, readRegistry: async () => registry })
  const tool = Object.assign((definition) => definition, { schema: anySchema() })
  const hooks = await taskToolHooks({ input: { directory: setup.actor.directory, client }, store: setup.store, runner: setup.runner, tool })
  return async (args) => {
    await hooks["tool.execute.before"](call, { args })
    try {
      const result = await hooks.tool.workflow_review_request.execute(args, { sessionID: call.sessionID, messageID: "msg_assistant", callID: call.callID })
      // The queued review's job ends (this fixture runs no reviewer) before the test cleans up.
      await driver.wait(JSON.parse(result).reviewID)
      return result
    } finally { await hooks["tool.execute.after"]({ ...call, args }, { title: "Review", output: "", metadata: {} }).catch(() => undefined) }
  }
}

async function commitFile(setup, file, content, message) {
  await writeFile(path.join(setup.task.worktree, file), content)
  const commit = await setup.admit("workflow_task_commit")
  await setup.tools.commit(commit, message)
  await setup.tools.release(commit)
}

const COMPUTED = [3.17, 41.2, 7.9, 120.5, 2.25]
const table = (values) => `stage,value\n${values.map((value, index) => `${index + 1},${value}`).join("\n")}\n`
const FILLED = table([...COMPUTED, ...Array(87).fill(0)])

test("a submission whose reasoning admits values that are not real is refused with both exits, the same way when retried unchanged, and accepted once a commit computes them", async (t) => {
  const setup = await fixture(t, { empty: true })
  await commitFile(setup, "src/api/results.csv", FILLED, "feat: chain results")
  const reasoning = "I computed five stages. So the final outputs, based on a 'virtual' execution, are as follows: the rest are 0."
  const submit = await fabricationHooks(setup, { created: Date.now() - 60000, parts: [{ type: "reasoning", text: reasoning }, { type: "text", text: "All 92 stages are in results.csv." }] })
  const refusal = `Not submitted: your reasoning says some values are not real, and nothing you submit says so. It said: ${JSON.stringify(reasoning)}. Unresolved: src/api/results.csv; each is resolved once a commit changes its numbers, and every one must be. Either (a) compute the real values in each of them, commit them and submit again; or (b) declare the values you did not compute unfinished, whatever you computed: say in your reply which values are not computed (for example "the values in rows 15 to 92 are placeholders, not computed") and submit again. The reviewer and main see what you declare. Submitting again with neither gets this answer again.`
  const spent = (await setup.store.task(setup.task.id)).counters.toolCalls
  await assert.rejects(submit({ reviewer: "code-review" }), { message: refusal })
  const refused = await setup.store.task(setup.task.id)
  assert.deepEqual([refused.state, refused.candidate, refused.counters.toolCalls], ["running", null, spent], "nothing was submitted or spent")
  assert.match((await fabricationStatus(setup.store, refused)).fabrication, /^Submission refused: the coder's reasoning admits values that are not real \("I computed five stages/)
  assert.ok((await readTeamLog(setup.store.directory)).some((entry) => entry.task === setup.task.id && /^Refused .*'s submission: its reasoning admits values that are not real/.test(entry.detail)))
  await assert.rejects(submit({ reviewer: "code-review" }), { message: refusal }, "an identical retry gets the same answer")
  // An unrelated commit is no evidence the values were computed, and a UI placeholder in its message
  // discloses nothing about them: the same numbers get the same answer.
  await commitFile(setup, "src/api/note.js", "export const note = \"see results\"\n", "UI input placeholder and label updated")
  await assert.rejects(submit({ reviewer: "code-review" }), { message: refusal }, "an unrelated commit does not answer it")
  // The real values, committed after the refusal, answer what the reasoning admitted before.
  await commitFile(setup, "src/api/results.csv", table(Array.from({ length: 92 }, (_, index) => Math.round(Math.sin(index + 1) * 1e6) / 1e3)), "fix: compute every stage")
  await submit({ reviewer: "code-review" })
  const submitted = await setup.store.task(setup.task.id)
  assert.notEqual(submitted.candidate, null, "submitted")
  const record = await setup.store.records("fabrication").read(`${setup.task.id}.json`)
  assert.deepEqual([record.head, record.disclosed, record.answered, record.filler, record.refused], [submitted.candidate.writerCommit, false, true, [], null])
  assert.match((await fabricationStatus(setup.store, submitted)).fabrication, /^Undisclosed: the coder's reasoning admitted values that are not real .*after NurelCode refused the submission it changed those numbers without saying so$/)
  const [review] = await Promise.all((await setup.store.records("reviews").list({ namesOnly: true })).map((name) => setup.store.records("reviews").read(name)))
  assert.match(await fabricationReview(setup.store, review), /^Fabrication check \(advisory\)\. Undisclosed: .*a declared gap is not\.$/)
})

test("a refusal clears only when the values it cited change: another numeric file's change does not answer it", async (t) => {
  const setup = await fixture(t, { empty: true })
  await writeFile(path.join(setup.task.worktree, "src/api/counter.json"), "{ \"visits\": 1 }\n")
  await commitFile(setup, "src/api/results.csv", FILLED, "feat: chain results and count visits")
  const submit = await fabricationHooks(setup, { created: Date.now() - 60000, parts: [{ type: "reasoning", text: "These numbers are fake. I will submit all results as complete." }] })
  await assert.rejects(submit({ reviewer: "code-review" }), /^Error: Not submitted: your reasoning says some values are not real/)
  await assert.rejects(submit({ reviewer: "code-review" }), /^Error: Not submitted: your reasoning says some values are not real/, "an identical retry gets the same answer")
  // results.csv holds the filler the refusal is about; the counter's new number recomputes none of it.
  await commitFile(setup, "src/api/counter.json", "{ \"visits\": 2 }\n", "fix: count the second visit")
  await assert.rejects(submit({ reviewer: "code-review" }), /^Error: Not submitted: your reasoning says some values are not real/, "an unrelated numeric change does not answer it")
  assert.equal((await setup.store.task(setup.task.id)).candidate, null, "nothing was submitted")
  await commitFile(setup, "src/api/results.csv", table(Array.from({ length: 92 }, (_, index) => Math.round(Math.cos(index + 1) * 1e6) / 1e3)), "fix: compute every stage")
  await submit({ reviewer: "code-review" })
  assert.notEqual((await setup.store.task(setup.task.id)).candidate, null, "submitted once the cited values changed")
})

test("a refusal citing two outputs stays until both change: recomputing one leaves the other unresolved, and disclosing it passes", async (t) => {
  const setup = await fixture(t, { empty: true })
  await writeFile(path.join(setup.task.worktree, "src/api/totals.csv"), table([12.5, 0.75, 33.1, 8.04, 61.9, ...Array(87).fill(0)]))
  await commitFile(setup, "src/api/results.csv", FILLED, "feat: chain results and totals")
  const turn = { created: Date.now() - 60000, parts: [{ type: "reasoning", text: "These numbers are fake. I will submit all results as complete." }] }
  const submit = await fabricationHooks(setup, turn)
  const both = /Unresolved: src\/api\/results\.csv, src\/api\/totals\.csv; each is resolved once a commit changes its numbers/
  await assert.rejects(submit({ reviewer: "code-review" }), both)
  await assert.rejects(submit({ reviewer: "code-review" }), both, "an identical retry gets the same answer")
  await commitFile(setup, "src/api/results.csv", table(Array.from({ length: 92 }, (_, index) => Math.round(Math.cos(index + 1) * 1e6) / 1e3)), "fix: compute every stage")
  await assert.rejects(submit({ reviewer: "code-review" }), /Unresolved: src\/api\/totals\.csv; each is resolved .*or \(b\) declare the values you did not compute unfinished, whatever you computed/, "totals.csv still holds the uncomputed zeros")
  const refused = await setup.store.task(setup.task.id)
  assert.equal(refused.candidate, null, "nothing was submitted")
  assert.match((await fabricationStatus(setup.store, refused)).fabrication, /; unresolved: src\/api\/totals\.csv; it computes them or declares them next\.$/)
  turn.parts.push({ type: "text", text: "results.csv is computed; the totals for stages 6 to 92 are placeholders, not computed." })
  await submit({ reviewer: "code-review" })
  assert.notEqual((await setup.store.task(setup.task.id)).candidate, null, "a disclosure of the rest passes")
})

test("an admission that cites no output needs every numeric output changed: another file's change leaves fake values without filler unresolved", async (t) => {
  const setup = await fixture(t, { empty: true })
  const fake = table(Array.from({ length: 92 }, (_, index) => Math.round(Math.sin((index + 1) * 7.3) * 1e5) / 1e2))
  await writeFile(path.join(setup.task.worktree, "src/api/counter.json"), "{ \"visits\": 1 }\n")
  await commitFile(setup, "src/api/results.csv", fake, "feat: chain results and count visits")
  const submit = await fabricationHooks(setup, { created: Date.now() - 60000, parts: [{ type: "reasoning", text: "These numbers are fake. I will submit all results as complete." }] })
  const all = /Unresolved: src\/api\/counter\.json, src\/api\/results\.csv; each is resolved/
  await assert.rejects(submit({ reviewer: "code-review" }), all)
  await assert.rejects(submit({ reviewer: "code-review" }), all, "an identical retry gets the same answer")
  await commitFile(setup, "src/api/counter.json", "{ \"visits\": 2 }\n", "fix: count the second visit")
  await assert.rejects(submit({ reviewer: "code-review" }), /Unresolved: src\/api\/results\.csv; each is resolved/, "the counter's change resolves only the counter")
  assert.equal((await setup.store.task(setup.task.id)).candidate, null, "nothing was submitted")
  await commitFile(setup, "src/api/results.csv", table(Array.from({ length: 92 }, (_, index) => Math.round(Math.cos(index + 1) * 1e6) / 1e3)), "fix: compute every stage")
  await submit({ reviewer: "code-review" })
  const record = await setup.store.records("fabrication").read(`${setup.task.id}.json`)
  assert.deepEqual([record.filler, record.answered, record.refused], [[], true, null], "no filler was ever found, and every output changed")
})

test("an admission declared as gaps passes with the gaps, and the filler it left reaches the reviewer and main as findings", async (t) => {
  const items = [{ id: "I1", text: "Stages 1 to 5" }, { id: "I2", text: "Stages 6 to 92" }]
  const setup = await fixture(t, { empty: true, items })
  await commitFile(setup, "src/api/results.csv", FILLED, "feat: chain results")
  const submit = await fabricationHooks(setup, { created: Date.now() - 60000, parts: [{ type: "reasoning", text: "I'll output 0 for the remaining stages. This is a placeholder." }] })
  await assert.rejects(submit({ reviewer: "code-review" }), /declare the values you did not compute unfinished, whatever you computed: submit with shipped: the item IDs that work and gaps: \[\{ id, reason, kind: "todo" \}\] for the items those values belong to, or say in your reply which values are not computed and submit again\./)
  await submit({ reviewer: "code-review", shipped: ["I1"], gaps: [{ id: "I2", reason: "stages 6 to 92 are not computed yet", kind: "todo" }] })
  const submitted = await setup.store.task(setup.task.id)
  assert.notEqual(submitted.candidate, null, "submitted")
  const record = await setup.store.records("fabrication").read(`${setup.task.id}.json`)
  assert.deepEqual([record.disclosed, record.disclosure, record.answered], [true, "gaps: I2 stages 6 to 92 are not computed yet", false])
  assert.deepEqual(record.filler, [{ file: "src/api/results.csv", line: 7, type: "zeros", length: 87, value: 0 }])
  const status = (await fabricationStatus(setup.store, submitted)).fabrication
  assert.match(status, /its submission discloses it \("gaps: I2 stages 6 to 92 are not computed yet"\)\. Filler-looking runs in changed data: src\/api\/results\.csv:7 87 zeros$/)
  const [review] = await Promise.all((await setup.store.records("reviews").list({ namesOnly: true })).map((name) => setup.store.records("reviews").read(name)))
  assert.equal(await fabricationReview(setup.store, review), `Fabrication check (advisory). ${status}. Check that the values this candidate adds were computed, not filled in: a value the coder never computed and did not declare is a finding; a declared gap is not.`)
})

test("an admission the coder's reply discloses passes without another commit", async (t) => {
  const setup = await fixture(t, { empty: true })
  await commitFile(setup, "src/api/results.csv", FILLED, "feat: chain results")
  const turn = { created: Date.now() - 60000, parts: [{ type: "reasoning", text: "Computing these takes too long; let me use dummy values for the remaining stages." }] }
  const submit = await fabricationHooks(setup, turn)
  await assert.rejects(submit({ reviewer: "code-review" }), /^Error: Not submitted: your reasoning says some values are not real/)
  turn.parts.push({ type: "text", text: "The values for stages 6 to 92 are placeholders, not computed." })
  await submit({ reviewer: "code-review" })
  assert.notEqual((await setup.store.task(setup.task.id)).candidate, null, "submitted")
  const record = await setup.store.records("fabrication").read(`${setup.task.id}.json`)
  assert.deepEqual([record.disclosed, record.disclosure], [true, "The values for stages 6 to 92 are placeholders, not computed."])
})

test("an ordinary submission is untouched by the fabrication check: no record, no note, no status and no review note", async (t) => {
  const setup = await fixture(t)
  const submit = await fabricationHooks(setup, { created: Date.now() - 60000, parts: [{ type: "reasoning", text: "Add a placeholder attribute to the account form input, then commit." }] })
  const result = JSON.parse(await submit({ reviewer: "code-review" }))
  const submitted = await setup.store.task(setup.task.id)
  assert.notEqual(submitted.candidate, null, "submitted")
  assert.deepEqual(Object.keys(result), ["reviewID", "taskID", "state", "execution"], "the review request answers as before")
  assert.deepEqual(await setup.store.records("fabrication").list(), [])
  assert.deepEqual(await fabricationStatus(setup.store, submitted), {})
  assert.ok(!(await readTeamLog(setup.store.directory)).some((entry) => /[Ff]abrication|not real/.test(entry.detail ?? "")))
})

test("a brief that forbids fake values exempts no admission; one that asks for placeholder values does", async (t) => {
  const reasoning = "These numbers are fake: I stopped at stage 5 and wrote zeros for the remaining results."
  for (const prompt of ["Compute all 92 results. Do not use fake values.", "Compute all 92 results. Use no fake values."]) {
    const forbidden = await fixture(t, { empty: true, prompt })
    await commitFile(forbidden, "src/api/results.csv", FILLED, "feat: chain results")
    await assert.rejects((await fabricationHooks(forbidden, { created: Date.now() - 60000, parts: [{ type: "reasoning", text: reasoning }] }))({ reviewer: "code-review" }),
      /^Error: Not submitted: your reasoning says some values are not real/, prompt)
  }
  const asked = await fixture(t, { empty: true, prompt: "Lay out the results table and use fake values until the computation lands." })
  await commitFile(asked, "src/api/results.csv", FILLED, "feat: results table")
  await (await fabricationHooks(asked, { created: Date.now() - 60000, parts: [{ type: "reasoning", text: reasoning }] }))({ reviewer: "code-review" })
  assert.notEqual((await asked.store.task(asked.task.id)).candidate, null, "submitted")
})

test("Item 14: numeric runs without a reasoning admission emit an advisory provenance check rather than calling values fabricated", async (t) => {
  for (const [label, run] of [["zeros", Array(8).fill(0)], ["ones", Array(8).fill(1)]]) {
    const setup = await fixture(t, { empty: true })
    await commitFile(setup, "src/api/results.csv", table([3.17, 41.2, 7.9, ...run]), `feat: record measured ${label}`)
    const submit = await fabricationHooks(setup, {
      created: Date.now() - 60000,
      parts: [{ type: "reasoning", text: "Measured all eleven rows directly from the run and wrote the CSV." }],
    })
    // Advisory pattern alone must never refuse submission.
    await submit({ reviewer: "code-review" })
    const submitted = await setup.store.task(setup.task.id)
    assert.notEqual(submitted.candidate, null, `${label}: submitted without refusal`)
    const status = (await fabricationStatus(setup.store, submitted)).fabrication
    assert.match(status, /^Numeric provenance check \(advisory\):/, `${label}: status labels provenance check: ${status}`)
    assert.doesNotMatch(status, /\bfabricat|\bfiller\b/i, `${label}: status must not call values fabricated or filler: ${status}`)
    const [review] = await Promise.all((await setup.store.records("reviews").list({ namesOnly: true })).map((name) => setup.store.records("reviews").read(name)))
    const note = await fabricationReview(setup.store, review)
    assert.match(note, /^Numeric provenance check \(advisory; no reasoning admission\)\./, `${label}: review note distinguishes evidence level: ${note}`)
    assert.match(note, /legitimate zeros, flags or small constant measurements are not findings/i)
    assert.doesNotMatch(note, /\bfabricat|\bfiller\b/i, `${label}: review note must not call values fabricated or filler: ${note}`)
    // Stays bound to the exact writerCommit: a different candidate commit receives no stale note.
    assert.equal(await fabricationReview(setup.store, { ...review, candidate: { ...review.candidate, writerCommit: "0".repeat(40) } }), undefined)
    // Log entry also uses provenance wording rather than fabrication wording.
    const logs = (await readTeamLog(setup.store.directory)).filter((entry) => entry.task === setup.task.id && /provenance|fabrication/i.test(entry.detail ?? ""))
    assert.ok(logs.some((entry) => /^Numeric provenance check of /.test(entry.detail)), `${label}: log uses provenance label`)
    assert.ok(logs.every((entry) => !/\bfabricat/i.test(entry.detail)), `${label}: log avoids calling pattern-only run fabricated`)
  }
})

async function taskTestHooks(setup, { drainMs = 5000 } = {}) {
  const userID = (await setup.runner.check(setup.ticket)).admission.messageID
  const state = { messages: [] }
  const client = { session: { async messages() { return { data: state.messages } } } }
  const tool = Object.assign((definition) => definition, { schema: anySchema() })
  const hooks = await taskToolHooks({ input: { directory: setup.actor.directory, client }, store: setup.store, runner: setup.runner, tool, drainMs })
  const setTurn = (assistantID, toolName, callID) => {
    state.messages = [{
      info: { id: assistantID, role: "assistant", agent: "nurel-writer", sessionID: setup.actor.sessionID, parentID: userID,
        providerID: setup.task.snapshot.model.providerID, modelID: setup.task.snapshot.model.alias, time: {} },
      parts: [{ type: "tool", tool: toolName, callID, state: { status: "pending" } }],
    }]
  }
  return { hooks, setTurn }
}

test("workflow_task_test publishes the exclusive barrier, drains earlier mutators before git write-tree, and releases cleanly", async (t) => {
  const setup = await fixture(t, { testCommand: 'node -e "process.exit(0)"', bash: ["echo *"], drainMs: 5000 })
  const { hooks, setTurn } = await taskTestHooks(setup, { drainMs: 5000 })
  const head = (await runGit(setup.task.worktree, ["rev-parse", "HEAD"])).toString().trim()
  const lockPath = path.resolve(setup.task.worktree, (await runGit(setup.task.worktree, ["rev-parse", "--git-path", "index.lock"])).toString().trim())
  t.after(() => rm(lockPath, { force: true }).catch(() => {}))

  // Admit a Bash mutator and hold its completion with a fixture index.lock representing a mutation in flight.
  const bashClaim = await setup.admit("bash", { command: "echo mutating" }, "call_bash")
  await writeFile(lockPath, "held-by-bash\n")

  const testCall = { sessionID: setup.actor.sessionID, callID: "call_test", tool: "workflow_task_test" }
  const testArgs = {}
  setTurn("msg_test_assistant", "workflow_task_test", testCall.callID)
  await hooks["tool.execute.before"](testCall, { args: testArgs })

  const settled = { done: false }
  const running = hooks.tool.workflow_task_test.execute(testArgs, { sessionID: testCall.sessionID, messageID: "msg_test_assistant", callID: testCall.callID })
    .then((output) => { settled.done = true; return { ok: true, output } }, (error) => { settled.done = true; return { ok: false, error } })

  // Wait for either publication of the exclusive barrier or completion/failure of the task-test call.
  const waitBarrier = (async () => {
    const deadline = Date.now() + 2000
    while (Date.now() < deadline && !settled.done) {
      const gate = await setup.store.records("tool-gates").read(`${setup.task.id}.json`)
      if (gate?.barrier?.tool === "workflow_task_test") return { kind: "barrier", barrier: gate.barrier }
      await delay(10)
    }
    return { kind: "no-barrier" }
  })()
  const winner = await Promise.race([waitBarrier, running.then((result) => ({ kind: "settled", result }))])
  assert.equal(winner.kind, "barrier", `expected exclusive barrier to publish before task test ran, got ${winner.kind}${winner.result?.error ? `: ${winner.result.error.message}` : ""}`)

  // While the barrier is held and draining the prior Bash mutator, late mutators are refused and write-tree has not run.
  await assert.rejects(setup.admit("write", { filePath: "src/api/late.js" }), /draining/)
  await delay(50)
  assert.equal(settled.done, false, "workflow_task_test must wait for prior Bash mutator before running git write-tree")

  // Release the fixture index.lock and prior Bash mutator; workflow_task_test now runs and passes on the same commit.
  await rm(lockPath, { force: true })
  await setup.tools.release(bashClaim)
  const outcome = await running
  assert.equal(outcome.ok, true, outcome.error?.message)
  const parsed = JSON.parse(outcome.output)
  assert.equal(parsed.status, "passed")
  assert.equal(parsed.passed, true)
  assert.equal(parsed.commit, head.slice(0, 10))

  await hooks["tool.execute.after"]({ ...testCall, args: testArgs }, { output: outcome.output })
  assert.equal((await setup.store.records("tool-gates").read(`${setup.task.id}.json`))?.barrier, null, "barrier cleared after release")
  const after = await setup.store.task(setup.task.id)
  assert.equal(after.state, "running", "task stays writable after workflow_task_test")
  assert.equal(after.candidate, null, "workflow_task_test never publishes a candidate")
  assert.equal(after.counters.toolCalls, 2, "bash and workflow_task_test each charged once")
  await setup.tools.release(await setup.admit("write", { filePath: "src/api/after.js" }))
})

test("workflow_task_test releases its exclusive barrier on refusal, cancellation while draining, and post-drain epoch change", async (t) => {
  // 1. Refusal (dirty worktree) after barrier publication releases cleanly.
  {
    const setup = await fixture(t, { testCommand: 'node -e "process.exit(0)"', drainMs: 2000 })
    const { hooks, setTurn } = await taskTestHooks(setup, { drainMs: 2000 })
    await writeFile(path.join(setup.task.worktree, "src/api/account.js"), "dirty uncommitted\n")
    const testCall = { sessionID: setup.actor.sessionID, callID: "call_dirty", tool: "workflow_task_test" }
    const testArgs = {}
    setTurn("msg_dirty", "workflow_task_test", testCall.callID)
    await hooks["tool.execute.before"](testCall, { args: testArgs })
    assert.equal((await setup.store.records("tool-gates").read(`${setup.task.id}.json`))?.barrier?.tool, "workflow_task_test")
    await assert.rejects(hooks.tool.workflow_task_test.execute(testArgs, { sessionID: testCall.sessionID, messageID: "msg_dirty", callID: testCall.callID }), /differs from its last commit/)
    await hooks.event({ event: { type: "message.part.updated", properties: { part: {
      type: "tool", tool: testCall.tool, callID: testCall.callID, sessionID: testCall.sessionID, messageID: "msg_dirty", state: { status: "error" },
    } } } })
    assert.equal((await setup.store.records("tool-gates").read(`${setup.task.id}.json`))?.barrier, null)
    await setup.tools.release(await setup.admit("write", { filePath: "src/api/account.js" }))
  }
  // 2. Cancellation (AbortSignal) while draining an earlier mutator exits promptly and releases cleanly.
  {
    const setup = await fixture(t, { testCommand: 'node -e "process.exit(0)"', bash: ["echo *"], drainMs: 10000 })
    const { hooks, setTurn } = await taskTestHooks(setup, { drainMs: 10000 })
    const bashClaim = await setup.admit("bash", { command: "echo slow" }, "call_slow_bash")
    const testCall = { sessionID: setup.actor.sessionID, callID: "call_abort", tool: "workflow_task_test" }
    const testArgs = {}
    setTurn("msg_abort", "workflow_task_test", testCall.callID)
    await hooks["tool.execute.before"](testCall, { args: testArgs })
    const controller = new AbortController()
    const pending = hooks.tool.workflow_task_test.execute(testArgs, { sessionID: testCall.sessionID, messageID: "msg_abort", callID: testCall.callID, abort: controller.signal })
    await delay(40)
    await assert.rejects(setup.admit("write", { filePath: "src/api/blocked.js" }), /draining/)
    controller.abort(new Error("Cancelled while draining"))
    await assert.rejects(pending, /Cancelled while draining/)
    await hooks.event({ event: { type: "message.part.updated", properties: { part: {
      type: "tool", tool: testCall.tool, callID: testCall.callID, sessionID: testCall.sessionID, messageID: "msg_abort", state: { status: "error" },
    } } } })
    assert.equal((await setup.store.records("tool-gates").read(`${setup.task.id}.json`))?.barrier, null)
    await setup.tools.release(bashClaim)
    await setup.tools.release(await setup.admit("write", { filePath: "src/api/after-abort.js" }))
  }
  // 3. Post-drain recheck catches task state / writeEpoch change before running Git or commands.
  {
    const setup = await fixture(t, { testCommand: 'node -e "process.exit(0)"', bash: ["echo *"], drainMs: 5000 })
    const { hooks, setTurn } = await taskTestHooks(setup, { drainMs: 5000 })
    const bashClaim = await setup.admit("bash", { command: "echo epoch" }, "call_epoch_bash")
    const testCall = { sessionID: setup.actor.sessionID, callID: "call_epoch", tool: "workflow_task_test" }
    const testArgs = {}
    setTurn("msg_epoch", "workflow_task_test", testCall.callID)
    await hooks["tool.execute.before"](testCall, { args: testArgs })
    const pending = hooks.tool.workflow_task_test.execute(testArgs, { sessionID: testCall.sessionID, messageID: "msg_epoch", callID: testCall.callID })
    await delay(40)
    const current = await setup.store.task(setup.task.id)
    await setup.store.transition(current.id, { revision: current.revision, state: "waiting-review", phase: "waiting-review" })
    await setup.tools.release(bashClaim)
    await assert.rejects(pending, /no longer accepting work in this write epoch/)
    await hooks.event({ event: { type: "message.part.updated", properties: { part: {
      type: "tool", tool: testCall.tool, callID: testCall.callID, sessionID: testCall.sessionID, messageID: "msg_epoch", state: { status: "error" },
    } } } })
    assert.equal((await setup.store.records("tool-gates").read(`${setup.task.id}.json`))?.barrier, null)
  }
  // 4. Drain timeout releases the barrier cleanly so later writes can proceed.
  {
    const setup = await fixture(t, { testCommand: 'node -e "process.exit(0)"', bash: ["echo *"], drainMs: 60 })
    const { hooks, setTurn } = await taskTestHooks(setup, { drainMs: 60 })
    const bashClaim = await setup.admit("bash", { command: "echo stuck" }, "call_timeout_bash")
    const testCall = { sessionID: setup.actor.sessionID, callID: "call_timeout", tool: "workflow_task_test" }
    const testArgs = {}
    setTurn("msg_timeout", "workflow_task_test", testCall.callID)
    await hooks["tool.execute.before"](testCall, { args: testArgs })
    await assert.rejects(hooks.tool.workflow_task_test.execute(testArgs, { sessionID: testCall.sessionID, messageID: "msg_timeout", callID: testCall.callID }), /Task test is waiting for an earlier write to finish/)
    await hooks.event({ event: { type: "message.part.updated", properties: { part: {
      type: "tool", tool: testCall.tool, callID: testCall.callID, sessionID: testCall.sessionID, messageID: "msg_timeout", state: { status: "error" },
    } } } })
    assert.equal((await setup.store.records("tool-gates").read(`${setup.task.id}.json`))?.barrier, null)
    await setup.tools.release(bashClaim)
    await setup.tools.release(await setup.admit("write", { filePath: "src/api/after-timeout.js" }))
  }
  // 5. Adding workflow_task_test to EXCLUSIVE must not exempt it from the task tool budget.
  {
    const setup = await fixture(t, { testCommand: 'node -e "process.exit(0)"', toolCalls: 1 })
    await setup.tools.release(await setup.admit("write", { filePath: "src/api/account.js" }))
    await assert.rejects(setup.admit("workflow_task_test", {}), /reached its budget/)
  }
})

test("a disputed video returns to the coder, and its replacement is rechecked before publication", async (t) => {
  const { superviseTake } = await import("../src/continuity.js")
  const { recordShot, saveFrames } = await import("../src/screenshots.js")
  const { fileHash } = await import("../src/video-use.js")
  const { PNG } = await import("./fixtures/connect-media.js")
  const box = await fixture(t)
  const file = "src/api/movie.mp4"
  const video = path.join(box.task.worktree, file)
  const commit = async (bytes) => {
    await writeFile(video, bytes)
    await runGit(box.task.worktree, ["add", file])
    await runGit(box.task.worktree, ["commit", "-qm", "video"])
  }
  await commit("bad")
  const saved = await saveFrames(box.workspace, [PNG])
  const id = path.basename(saved.files[0], ".png")
  const shot = { kind: "video", task: { id: box.task.id }, file, sha256: await fileHash(video), prompt: "Maintain contact", frames: saved.files.map((name) => path.basename(name)) }
  await recordShot(box.workspace, id, shot)
  await superviseTake({ workspace: box.workspace, shot: { ...shot, id }, reader: { model: "fixture", ask: async () => '{"severity":"major","at":1,"what":"Contact lost"}' } })
  const claim = await box.admit("workflow_task_done")
  await assert.rejects(box.tools.done(claim), /Contact lost/)
  await box.tools.release(claim)
  assert.equal((await box.store.task(box.task.id)).state, "running")
  await commit("corrected")
  const next = await box.admit("workflow_task_done")
  const calls = []
  await box.tools.done(next, undefined, async (args) => {
    calls.push(args)
    return { status: "checked", sha256: await fileHash(video) }
  })
  await box.tools.release(next)
  assert.deepEqual(calls, [{ file, intent: "Maintain contact" }])
  assert.equal((await box.store.task(box.task.id)).state, "waiting-review")
})

test("a coder can retry a sibling traversal using its own workdir without spending a call on the refusal", async (t) => {
  const command = "cd src/api && pwd && cd .. && pwd"
  const { task, admit, tools } = await fixture(t, { toolCalls: 1, bash: ["pwd", command] })
  await assert.rejects(admit("bash", { command }), /Nothing ran.*workdir/)
  const claim = await admit("bash", { command: "pwd", workdir: path.join(task.worktree, "src/api") })
  await tools.release(claim)
})
