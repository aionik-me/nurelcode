import { test } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { teamStore } from "../src/team-store.js"
import { commitTask, createTaskWorktree, prepareTaskCandidate, runGit } from "../src/team-worktree.js"
import { createReviewWorktree } from "../src/team-review-worktree.js"
import { createReviewChecks, reviewCheckIdentity, validateReviewCheck } from "../src/team-review-checks.js"
import { createTaskTests, verifyReusedTest } from "../src/team-task-tests.js"
import { runBoundedCommand } from "../src/team-command.js"
import { readInbox } from "../src/team-mail.js"
import { teamStats, formatTeamStats } from "../src/team-stats.js"
import { readTeamView, formatTeamTask } from "../src/team-view.js"
import { taskDetailView } from "../src/ui/detail-model.js"
import { assignTier, noteSubmission, readTier, requestTier, setTier, tierNote, tierStatus } from "../src/team-test-tiers.js"
import { CODER_TIER_GUIDE, DEFAULT_DOCS, DEFAULT_RISKY, DEFAULT_TIERS, NEVER_EXTRA_TESTS, REVIEWER_DIFF_ONLY, REVIEWER_TIER_GUIDE } from "../src/test-tiers.js"
import { writerSystem } from "../src/team-writer.js"
import { reviewerSystem } from "../src/team-review-config.js"
import { teamGuide } from "../src/team-guide.js"
import { buildConfig } from "../src/config.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { assetTarget } from "./fixtures/asset-target.js"
import { partsModel } from "./fixtures/glb.js"
import { removeLast } from "./fixtures/remove-last.js"

const TESTING = { version: 1, full: "echo full suite", affected: "echo affected {tests}", smoke: null, lint: null, typecheck: null,
  risky: DEFAULT_RISKY, docs: DEFAULT_DOCS, tiers: DEFAULT_TIERS }

// A project with real Git, a team store and tasks whose snapshots froze TESTING. A task's edit()
// commits files in its worktree, approve() takes its candidate to the merge gate, and the gate's
// runner records every command it starts.
// files: more of the base commit's files by path.
async function tieredProject(t, { files = {} } = {}) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-tiers-")))
  removeLast(t, workspace)
  const git = async (args) => (await runGit(workspace, args)).toString().trim()
  await git(["init", "-q"])
  await git(["config", "user.name", "Fixture"])
  await git(["config", "user.email", "fixture@nurel.invalid"])
  const base = { "src/api/app.js": "export const app = 1\n", "src/auth/login.js": "export const login = 1\n", "test/app.test.js": "import { app } from '../src/api/app.js'\n",
    "test/login.test.js": "import { login } from '../src/auth/login.js'\n", "docs/guide.md": "# Guide\n", ".gitignore": "node_modules/\n", ...files }
  for (const [name, content] of Object.entries(base)) {
    await mkdir(path.dirname(path.join(workspace, name)), { recursive: true })
    await writeFile(path.join(workspace, name), content)
  }
  await git(["add", "."])
  await git(["commit", "-qm", "base"])
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_main", directory: workspace }
  await store.registerCoordinator(coordinator)
  const gate = { commands: [], checks: createReviewChecks({ store, run: (input) => { gate.commands.push(input.command); return runBoundedCommand(input) } }) }
  // assets: the task's frozen 3D assets (snapshot.assets).
  const task = async ({ tier, testing = TESTING, paths = null, prompt = "Work", assets } = {}) => {
    const frozen = snapshot(`coder-${randomUUID().slice(0, 8)}`)
    if (assets) frozen.assets = assets
    frozen.permission = { maximumPaths: null, taskPaths: paths, bash: ["pwd"] }
    Object.assign(frozen.team, { test: testing.full, testing })
    const created = await store.createTask({ coordinator, snapshot: frozen, title: "Tiered", prompt, baseCommit: await git(["rev-parse", "HEAD"]), baseTree: await git(["rev-parse", "HEAD^{tree}"]) })
    await assignTier(store, created, tier)
    await createTaskWorktree(workspace, created)
    const bound = await store.bindSession(created.id, { revision: created.revision, sessionID: `ses_coder_${created.id}` })
    const running = await store.transition(created.id, { revision: bound.revision, state: "running" })
    const edit = async (files) => {
      for (const [name, content] of Object.entries(files)) await writeFile(path.join(running.worktree, name), content)
      return commitTask(workspace, await store.task(running.id), "feat: candidate")
    }
    const approve = async () => {
      const current = await store.task(running.id)
      const candidate = await prepareTaskCandidate(workspace, current)
      const id = `review-${randomUUID().replaceAll("-", "")}`
      const review = { version: 1, id, taskID: running.id, coordinator, directory: path.join(workspace, ".nurel/reviews", id), candidate,
        base: { commit: current.baseCommit, tree: current.baseTree }, artifacts: [], createdAt: Date.now() }
      await createReviewWorktree(workspace, review)
      await store.records("reviews").publish(`${id}.json`, review)
      let next = current
      for (const state of ["waiting-review", "reviewing", "approved"]) next = await store.transition(running.id, { revision: next.revision, state, candidate, reviewID: id })
      return { review, task: next, folder: store.records(`review-checks/${id}`) }
    }
    const coder = () => store.actor({ sessionID: `ses_coder_${running.id}`, directory: running.worktree })
    return { id: running.id, worktree: running.worktree, edit, approve, coder, claim: { taskID: running.id, writeEpoch: 0 }, read: () => store.task(running.id) }
  }
  const inbox = async (actor) => (await readInbox(store, actor ?? await store.actor(coordinator))).messages
  return { workspace, store, coordinator, gate, task, inbox }
}

test("main assigns the tier or NurelCode suggests one; coders push back, and main's decision is recorded and answers them", async (t) => {
  const project = await tieredProject(t)
  const suggested = await project.task()
  assert.deepEqual(await tierStatus(project.store, await suggested.read()), { tier: "T2", meaning: "normal change", by: "suggested", reason: "no declared paths, so the scope is open", waiver: null,
    changes: 0, diff: null, mismatch: false, pending: [], answered: [] })
  const narrow = await project.task({ paths: ["src/api/app.js"] })
  assert.equal((await readTier(project.store, await narrow.read())).tier, "T1", "two narrow paths and a short brief")

  // The coder asks for a higher tier with the facts of its committed diff.
  await suggested.edit({ "src/auth/login.js": "export const login = 2\n" })
  const coder = await suggested.coder()
  const asked = await requestTier(project.store, coder, { tier: "T3", reason: "this touches the login flow" })
  assert.deepEqual([asked.requested, asked.current, asked.note], [true, "T2", "Main decides. Keep working at T2; main tells you by mail if it changes."])
  const [request] = await project.inbox()
  assert.equal(request.urgent, true)
  assert.equal(request.intent, "request")
  assert.match(request.body, /asks to raise it from T2 to T3, large or risky change\. Reason: this touches the login flow\. The diff so far \(1 file, 2 lines; risky paths: src\/auth\/login\.js\) looks T3.*Set it with workflow_task_tier/)
  assert.match((await requestTier(project.store, coder, { tier: "T3", reason: "again" })).note, /already asked for T3; main has not answered/)
  assert.match((await requestTier(project.store, coder, { tier: "T2", reason: "same" })).note, /already T2/)

  // Only the task's own coordinator decides; the decision answers the request and tells the coder.
  await project.store.registerCoordinator({ sessionID: "ses_other", directory: project.workspace })
  await assert.rejects(setTier(project.store, { sessionID: "ses_other", directory: project.workspace }, suggested.id, { tier: "T3", reason: "x" }), /different coordinator/)
  await assert.rejects(setTier(project.store, project.coordinator, suggested.id, { tier: "T3", reason: " " }), /Say why/)
  const decided = await setTier(project.store, project.coordinator, suggested.id, { tier: "T3", reason: "auth change" })
  assert.deepEqual([decided.tier, decided.previous, decided.answeredRequests], ["T3", "T2", 1])
  const record = await readTier(project.store, await suggested.read())
  assert.deepEqual(record.history.map((entry) => [entry.tier, entry.by, entry.reason]), [["T2", "suggested", "no declared paths, so the scope is open"], ["T3", "main", "auth change"]])
  assert.deepEqual(record.requests.map((entry) => [entry.from.agent, entry.tier, entry.status, entry.diff.tier]), [[coder.agent, "T3", "accepted", "T3"]])
  const [told] = await project.inbox(coder)
  assert.match(told.body, /^Test tier for this task is now T3, large or risky change \(main: auth change\)\. Add tests for new behaviour; finish with workflow_task_test\. The merge gate runs the full suite\.$/)

  // The assignment names the tier; the note is fixed per admission, as admission hooks must be.
  const note = await tierNote(project.store, coder, { id: "adm_first", kind: "task" })
  assert.equal(note, `Test tier: T3, large or risky change (set by main: auth change). ${CODER_TIER_GUIDE.T3} The merge gate runs the full suite.`)
  await setTier(project.store, project.coordinator, suggested.id, { tier: "T1", reason: "only a rename after all" })
  assert.equal(await tierNote(project.store, coder, { id: "adm_first", kind: "task" }), note)
  assert.match(await tierNote(project.store, coder, { id: "adm_fix", kind: "fix" }), /^Test tier: T1, small change \(set by main: only a rename after all\)\. Do not add new tests unless the task asks/)
  assert.equal(await tierNote(project.store, coder, { id: "adm_mail", kind: "mail" }), undefined)

  // One open request per agent and three per task, so pushback never floods main.
  assert.equal((await requestTier(project.store, coder, { tier: "T3", reason: "the login flow again" })).requested, true)
  await setTier(project.store, project.coordinator, suggested.id, { tier: "T1", reason: "still a rename" })
  assert.equal((await requestTier(project.store, coder, { tier: "T2", reason: "two modules" })).requested, true)
  assert.match((await requestTier(project.store, coder, { tier: "T3", reason: "please" })).note, /already asked for T2; main has not answered/)
  await setTier(project.store, project.coordinator, suggested.id, { tier: "T1", reason: "no" })
  assert.match((await requestTier(project.store, coder, { tier: "T3", reason: "really" })).note, /You have asked 3 times on this task; main decides/)
})

test("a T0 or T1 review reads the diff alone, while a T2 or T3 review reads around it as it needs", async (t) => {
  const project = await tieredProject(t)
  for (const [tier, diffOnly] of [["T0", true], ["T1", true], ["T2", false], ["T3", false]]) {
    const task = await project.task({ tier })
    await task.edit({ "src/api/app.js": `export const app = "${tier}"\n` })
    const approved = await task.approve()
    const note = await tierNote(project.store, { role: "reviewer", reviewID: approved.review.id }, { id: `adm_review_${tier}`, kind: "review" })
    assert.match(note, new RegExp(`^Test tier: ${tier}, `))
    assert.equal(note.endsWith(` ${REVIEWER_DIFF_ONLY}`), diffOnly, note)
  }
  // A T1 task whose submitted diff looks larger than T1 gets a full review.
  const grown = await project.task({ tier: "T1" })
  await grown.edit(Object.fromEntries(Array.from({ length: 5 }, (_, index) => [`src/api/part${index}.js`, `export const part${index} = 1\n`])))
  const approved = await grown.approve()
  await noteSubmission(project.store, grown.id, approved.review.candidate)
  const note = await tierNote(project.store, { role: "reviewer", reviewID: approved.review.id }, { id: "adm_review_grown", kind: "review" })
  assert.match(note, /^Test tier: T1, /)
  assert.equal(note.includes(REVIEWER_DIFF_ONLY), false, note)
})

test("end to end: a T1 change runs only the affected tests at the gate and a T3 change runs the full suite", async (t) => {
  const project = await tieredProject(t)
  const small = await project.task({ tier: "T1" })
  await small.edit({ "src/api/app.js": "export const app = 2\n" })
  const first = await small.approve()
  const checked = await project.gate.checks.execute(first.review.id, "test")
  assert.deepEqual(project.gate.commands, ["echo affected './test/app.test.js'"])
  assert.deepEqual([checked.status, checked.plan.tier, checked.plan.level, checked.plan.run, checked.plan.inputs.tests, checked.result.stdout],
    ["passed", "T1", "T1", "affected", ["test/app.test.js"], "affected ./test/app.test.js\n"])
  assert.deepEqual(await project.gate.checks.execute(first.review.id, "test"), checked, "the plan and its pass stand for this candidate")
  // A plan whose command does not follow from the frozen settings is not evidence.
  await first.folder.write("test.json", { ...checked, plan: { ...checked.plan, command: "true" } })
  assert.throws(() => validateReviewCheck({ ...checked, plan: { ...checked.plan, command: "true" } }, reviewCheckIdentity(first.task, first.review, "test")), /Damaged/)
  await first.folder.write("test.json", checked)

  const large = await project.task({ tier: "T3" })
  await large.edit({ "src/api/app.js": "export const app = 3\n" })
  const second = await large.approve()
  assert.equal((await project.gate.checks.execute(second.review.id, "test")).plan.run, "full")
  assert.deepEqual(project.gate.commands, ["echo affected './test/app.test.js'", "echo full suite"])

  const view = await readTeamView(project.store, { sessionID: project.coordinator.sessionID })
  const row = view.tasks.find((task) => task.id === small.id)
  assert.deepEqual([row.tier.tier, row.tier.by, row.tier.diff.tier, row.tier.diff.source], ["T1", "main", "T1", "gate"])
  assert.match(formatTeamTask(row), /\nTest tier: T1, small change · set by main · set by main when starting the task\nDiff tier: T1 at gate · 1 file, 2 lines\n/)
  const details = taskDetailView({ task: row }).sections[0].rows.filter((item) => item.kind === "pair" && /tier/.test(item.label)).map((item) => [item.label, item.value])
  assert.deepEqual(details, [["test tier", "T1 · small change · set by main"], ["diff tier", "T1 · 1 file, 2 lines"]], "Mission control details show the tier")
})

test("a T0 docs change passes with no command; a diff that needs more runs more than its tier, unless main waives a T3 diff", async (t) => {
  const project = await tieredProject(t)
  const docs = await project.task({ tier: "T0" })
  await docs.edit({ "docs/guide.md": "# Guide\n\nMore.\n" })
  const reviewed = await docs.approve()
  const skipped = await project.gate.checks.execute(reviewed.review.id, "test")
  assert.deepEqual(project.gate.commands, [])
  assert.deepEqual([skipped.status, skipped.plan.run, skipped.plan.reason, skipped.result, skipped.verifiedAfter], ["passed", "skip", "T0: skipped: docs-only", undefined, true])
  assert.deepEqual(validateReviewCheck(await reviewed.folder.read("test.json"), reviewCheckIdentity(reviewed.task, reviewed.review, "test")), skipped)
  assert.deepEqual(await project.inbox(), [], "a docs change at T0 is no mismatch")

  // T0 on a small code change runs the affected tests, and main hears why.
  const code = await project.task({ tier: "T0" })
  await noteSubmission(project.store, code.id, await code.edit({ "src/api/app.js": "export const app = 8\n" }))
  assert.match((await project.inbox())[0].body, /The task is T0 \(set by you\)\. T0 holds only for a docs-only diff, so the gate runs T1: the tests the change affects\. Raise the tier/)
  assert.deepEqual([(await project.gate.checks.execute((await code.approve()).review.id, "test")).plan.run, project.gate.commands], ["affected", ["echo affected './test/app.test.js'"]])

  // T0 or T1 on a large or risky diff runs the full suite.
  const risky = await project.task({ tier: "T0" })
  const candidate = await risky.edit({ "src/auth/login.js": "export const login = 3\n" })
  await noteSubmission(project.store, risky.id, candidate)
  const notices = await project.inbox()
  assert.equal(notices.length, 1)
  assert.match(notices[0].body, /^Automatic team notice: test tier check for .* At submission its diff \(1 file, 2 lines; risky paths: src\/auth\/login\.js\) looks T3, large or risky change \(risky paths: src\/auth\/login\.js\)\. The task is T0 \(set by you\)\. The gate runs T3: the full suite\. If the full suite is not needed, waive it before the review finishes with workflow_task_tier, waive: true and your reason/)
  const gated = await project.gate.checks.execute((await risky.approve()).review.id, "test")
  assert.deepEqual([gated.plan.level, gated.plan.run, project.gate.commands.at(-1)], ["T3", "full", "echo full suite"])
  assert.deepEqual(await project.inbox(), [], "the same tier pair is reported once")
  assert.equal((await tierStatus(project.store, await risky.read())).mismatch, true)
  const large = await project.task({ tier: "T1" })
  await large.edit({ "src/api/app.js": Array.from({ length: 700 }, (_, index) => `export const line${index} = ${index}`).join("\n") })
  assert.deepEqual([(await project.gate.checks.execute((await large.approve()).review.id, "test")).plan.run, project.gate.commands.at(-1)], ["full", "echo full suite"], "T1 on 700 lines")

  // Main may waive the full suite for a diff that only looks T3; the waiver is recorded and shown.
  const waived = await project.task({ tier: "T1" })
  const renamed = await waived.edit({ "src/api/app.js": Array.from({ length: 700 }, (_, index) => `export const renamed${index} = ${index}`).join("\n") })
  await assert.rejects(setTier(project.store, project.coordinator, waived.id, { tier: "T1", reason: "a mechanical rename", waive: true }), /Nothing to waive yet/,
    "a waiver covers a measured diff")
  await noteSubmission(project.store, waived.id, renamed)
  assert.match((await project.inbox()).at(-1).body, /The gate runs T3: the full suite\. If the full suite is not needed, waive it/)
  const decided = await setTier(project.store, project.coordinator, waived.id, { tier: "T1", reason: "a mechanical rename", waive: true })
  const waiver = (await tierStatus(project.store, await waived.read())).waiver
  assert.deepEqual([decided.waived, waiver.reason, waiver.files, waiver.lines], [true, "a mechanical rename", 1, 701])
  assert.match(decided.note, /up to the 1 files and 701 lines measured; a larger diff needs a new waiver/)
  const lowered = await project.gate.checks.execute((await waived.approve()).review.id, "test")
  assert.deepEqual([lowered.plan.level, lowered.plan.run, lowered.plan.waived], ["T1", "affected", { by: "main", reason: "a mechanical rename", files: 1, lines: 701 }])
  assert.match(lowered.plan.reason, /^T1: main waived the T3 diff \(a mechanical rename\): the tests the change affects/)
  const row = (await readTeamView(project.store, { sessionID: project.coordinator.sessionID })).tasks.find((task) => task.id === waived.id)
  assert.match(formatTeamTask(row), /\nWaiver: the gate may run T1 below a T3 diff of up to 1 file and 701 lines · a mechanical rename\n/)
})

test("a T0 docs change on a task with frozen assets runs no command but still measures its models: within their ceilings it passes, over one it fails", async (t) => {
  const crate = assetTarget({ id: "crate", role: "prop", size_m: 1, tris: 150, prims: 1, decodedMB: 0.3, ceiling: { tris: 300, prims: 2, decodedMB: 0.7 }, movers: [] })
  const assets = { manifestSha: "c".repeat(64), targets: { crate }, files: { crate: "src/api/models/crate.glb" } }
  for (const [triangles, status] of [[100, "passed"], [400, "failed"]]) {
    const project = await tieredProject(t, { files: { "src/api/models/crate.glb": partsModel([{ name: "Crate", triangles, size: [1, 1, 1] }]) } })
    const docs = await project.task({ tier: "T0", assets })
    await docs.edit({ "docs/guide.md": "# Guide\n\nMore.\n" })
    const checked = await project.gate.checks.execute((await docs.approve()).review.id, "test")
    assert.deepEqual([checked.status, checked.plan.run, checked.failureKind, checked.result, checked.asset.verdict, checked.asset.files[0].stats.triangles, project.gate.commands],
      status === "passed" ? ["passed", "skip", undefined, undefined, "passed", 100, []] : ["failed", "skip", "asset", undefined, "failed", 400, []])
  }
})

test("the gate reuses a coder's pass at the task's tier, but not after main changes the tier; a T0 docs diff has nothing to run", async (t) => {
  const project = await tieredProject(t)
  const run = createTaskTests({ store: project.store })
  const reused = await project.task({ tier: "T1" })
  await reused.edit({ "src/api/app.js": "export const app = 4\n" })
  const coder = await run(reused.claim)
  assert.deepEqual([coder.status, coder.tier, coder.ran, coder.command], ["passed", "T1", "affected", "echo affected './test/app.test.js'"])
  const first = await reused.approve()
  const checked = await project.gate.checks.execute(first.review.id, "test")
  assert.deepEqual([project.gate.commands, checked.plan.command, typeof checked.reused.runID], [[], "echo affected './test/app.test.js'", "string"])
  await verifyReusedTest(project.store, first.task, checked)

  const raised = await project.task({ tier: "T1" })
  await raised.edit({ "src/api/app.js": "export const app = 5\n" })
  assert.equal((await run(raised.claim)).ran, "affected")
  await setTier(project.store, project.coordinator, raised.id, { tier: "T3", reason: "the app module is shared" })
  const second = await project.gate.checks.execute((await raised.approve()).review.id, "test")
  assert.deepEqual([second.reused, project.gate.commands], [undefined, ["echo full suite"]])

  const docs = await project.task({ tier: "T0" })
  await docs.edit({ "docs/guide.md": "# Guide v2\n" })
  const nothing = await run(docs.claim)
  assert.deepEqual([nothing.status, nothing.ran, nothing.passed], ["skipped", "skip", true])
  assert.match(nothing.note, /^Nothing to run for T0 on this diff \(T0: skipped: docs-only\); the merge gate runs nothing either/)
  const hinted = await project.task({ tier: "T1" })
  await hinted.edit({ "src/auth/login.js": "export const login = 9\n" })
  const raisedRun = await run(hinted.claim)
  assert.deepEqual([raisedRun.level, raisedRun.ran], ["T3", "full"], "the coder's run follows the gate's floor too")
  assert.match(raisedRun.tierHint, /looks T3 .* but the task is T1, so the gate runs T3\. If the tier is wrong, ask main with workflow_task_tier_request; main decides\./)
})

test("team stats break gate checks and test minutes down by tier", async (t) => {
  const project = await tieredProject(t)
  for (const [tier, file, content] of [["T0", "docs/guide.md", "# Docs\n"], ["T1", "src/api/app.js", "export const app = 6\n"], ["T3", "src/api/app.js", "export const app = 7\n"]]) {
    const task = await project.task({ tier })
    await task.edit({ [file]: content })
    await project.gate.checks.execute((await task.approve()).review.id, "test")
  }
  const stats = await teamStats(project.store, { days: 1 })
  assert.deepEqual(stats.byTier.rows.map((row) => [row.tier, row.checks, row.ran.skip, row.ran.affected, row.ran.full, row.gateRuns]),
    [["T0", 1, 1, 0, 0, 0], ["T1", 1, 0, 1, 0, 1], ["T3", 1, 0, 0, 1, 1]])
  assert.deepEqual([stats.byTier.checks, stats.byTier.skipped, stats.byTier.affected, stats.byTier.full], [3, 33, 33, 33])
  assert.equal(stats.totals.testRuns.gate, 2, "a skipped check ran no test")
  const text = formatTeamStats(stats)
  assert.match(text, /By test tier \(gate checks and what they ran; coders' runs; test minutes\):\n  T0 +1 check: 1 skip +coder 0  0 min\n  T1 +1 check: 1 affected +coder 0 /)
  assert.match(text, /Gate checks: 33% skipped, 33% affected tests only, 33% full suite \(3 checks\)/)
})

test("prompts state each tier's testing rule for coders, reviewers and main", () => {
  const frozen = snapshot()
  frozen.team = { ...frozen.team, test: "npm test", testing: TESTING }
  const coder = writerSystem({ agent: "backend", snapshot: frozen })
  for (const line of [CODER_TIER_GUIDE.T1, CODER_TIER_GUIDE.T2, CODER_TIER_GUIDE.T3, NEVER_EXTRA_TESTS]) assert.ok(coder.includes(line), line)
  assert.match(coder, /T0 and T1: Do not add new tests unless the task asks; run only the existing tests that cover what you changed, if any\. T2: Add or adjust tests only for behaviour you changed; no tests that duplicate existing coverage\. T3: Add tests for new behaviour; finish with workflow_task_test\. Never write tests just to have tests\./)
  assert.match(coder, /calls? workflow_task_test once.*T3 the full suite `npm test`.*ask main with workflow_task_tier_request; never decide it yourself\./)
  const reviewer = reviewerSystem({ reviewer: { agent: "code-review", snapshot: { profile: "", prompt: null } }, candidate: { commit: "a", tree: "b" }, base: { commit: "c" } })
  assert.match(reviewer, new RegExp(`T0 and T1: ${REVIEWER_TIER_GUIDE.T1} T2 and T3: ${REVIEWER_TIER_GUIDE.T3} Never ask for tests just to have tests\\. .*tier and tier_reason with workflow_review_verdict`))
  // Main reads its tier rule on demand: its prompt names the tiers section of workflow_team_guide, which serves it.
  const main = buildConfig(teamRegistry(), "/tmp/registry.json", "/tmp/project").agent.nurel.prompt
  assert.match(main, /Read one with workflow_team_guide when its situation comes up: .*tiers \(before you choose a task's profile or test tier, or answer a tier request\)/)
  assert.match(teamGuide({}).sections.tiers, /Give each task a test tier in workflow_task_start when you know it: T0 docs or config, T1 small fix, T2 normal feature, T3 cross-cutting or risky.*decide with workflow_task_tier, or leave it\. Small fixes need no new tests\./)
  assert.match(main, /Keep work that shares files in one task/)
})

test("a coder's full-suite Bash run is refused below T3 and allowed at T3", async (t) => {
  const { fullSuiteRefusal } = await import("../src/team-test-tiers.js")
  const project = await tieredProject(t)
  const created = await project.task({ tier: "T1", paths: ["src/a.js"], testing: { ...TESTING, full: "cd packages/workflow && node --test test/*.test.js", affected: "node --test {tests}" } })
  const task = await created.read()
  assert.match(await fullSuiteRefusal(project.store, task, "cd packages/workflow && node --test test/*.test.js"), /Not run: this task's test tier is T1.*node --test …/)
  assert.match(await fullSuiteRefusal(project.store, task, "node --test test/*.test.js 2>&1 | tail -20"), /tier is T1/, "the suite inside a pipeline is the suite")
  assert.equal(await fullSuiteRefusal(project.store, task, "node --test test/a.test.js"), undefined, "a single test file runs")
  assert.equal(await fullSuiteRefusal(project.store, task, "npm run typecheck"), undefined)
  await setTier(project.store, project.coordinator, task.id, { tier: "T3", reason: "Cross-cutting" })
  assert.equal(await fullSuiteRefusal(project.store, task, "node --test test/*.test.js"), undefined, "a T3 task may run the suite")
  assert.equal(await fullSuiteRefusal(project.store, { ...task, snapshot: { ...task.snapshot, team: {} } }, "node --test test/*.test.js"), undefined, "tasks from before test tiers are unchanged")
})

// The gate and workflow_task_test take up a test command main changed after a task froze another
// (effectiveTesting); the full-suite guard read the frozen one and refused the old suite while the
// new one ran unguarded. It follows the same decision: the command the task's checks run now.
test("the full-suite guard follows main's changed full command, as the task's checks do", async (t) => {
  const { fullSuiteRefusal } = await import("../src/team-test-tiers.js")
  const { applyProjectChange } = await import("../src/goal.js")
  const project = await tieredProject(t)
  const task = await project.task({ tier: "T1" })
  assert.match(await fullSuiteRefusal(project.store, await task.read(), "echo full suite"), /Not run: this task's test tier is T1.*not the whole suite \(echo full suite\)/)
  await applyProjectChange(project.workspace, { action: "setting", payload: { setting: "testing.full", value: "echo whole new suite" }, reason: "The old suite command runs nothing", by: "nurel" })
  const current = await task.read()
  assert.equal(current.snapshot.team.testing.full, "echo full suite", "the task's frozen settings are unchanged")
  assert.match(await fullSuiteRefusal(project.store, current, "echo whole new suite 2>&1"), /Not run: this task's test tier is T1.*not the whole suite \(echo whole new suite\)/)
  assert.equal(await fullSuiteRefusal(project.store, current, "echo full suite"), undefined, "the replaced command is no longer the task's suite")
})

test("changing testing.full atomically refreshes derived Python companions for in-flight tasks without partial reads", async (t) => {
  const { effectiveTesting, fullSuiteRefusal, validAdoption } = await import("../src/team-test-tiers.js")
  const { resolveTesting } = await import("../src/test-tiers.js")
  const { applyProjectChange, undoProjectChange } = await import("../src/goal.js")
  const project = await tieredProject(t, { files: {
    "pyproject.toml": "[tool.pytest.ini_options]\n[tool.ruff]\n[tool.mypy]\n",
    ".venv/bin/pytest": "", ".venv/bin/ruff": "",
  } })
  const initial = (await resolveTesting(project.workspace)).settings
  assert.deepEqual([initial.full, initial.affected, initial.lint, initial.typecheck],
    ["python3 -m pytest -q", "python3 -m pytest -q {tests}", "ruff check .", "mypy ."])
  const task = await project.task({ tier: "T2", testing: initial })
  const frozen = (await task.read()).snapshot.team.testing

  // Pinning testing.full to a venv updates full and derived companions atomically in one record.
  const pinned = await applyProjectChange(project.workspace, { action: "setting", payload: { setting: "testing.full", value: ".venv/bin/pytest -q" }, reason: "use project venv", by: "nurel" })
  const files = await project.store.records("testing-changes").list({ namesOnly: true })
  assert.deepEqual(files, ["full.json"], "derived companions travel atomically inside full.json")
  const effective = await effectiveTesting(project.store, await task.read())
  assert.deepEqual([effective.settings.full, effective.settings.affected, effective.settings.lint, effective.settings.typecheck],
    [".venv/bin/pytest -q", ".venv/bin/pytest -q {tests}", ".venv/bin/ruff check .", null])
  assert.equal(validAdoption(frozen, effective.adopted), true)
  assert.match(await fullSuiteRefusal(project.store, await task.read(), ".venv/bin/pytest -q"), /the gate runs \.venv\/bin\/pytest -q …/)

  // If a sibling venv tool disappears after full.json was written, the whole group refuses to adopt
  // rather than pairing the new pinned full runner with the frozen bare system lint command.
  await rm(path.join(project.workspace, ".venv/bin/ruff"))
  assert.deepEqual(await effectiveTesting(project.store, await task.read()), { settings: frozen }, "drifted venv lint blocks adopting a mixed group")
  await writeFile(path.join(project.workspace, ".venv/bin/ruff"), "")
  assert.equal((await effectiveTesting(project.store, await task.read())).settings.lint, ".venv/bin/ruff check .")

  // Concurrent reads during repeated full-command updates never observe a mismatched full/affected pair.
  const validPairs = new Set([
    "python3 -m pytest -q||python3 -m pytest -q {tests}",
    ".venv/bin/pytest -q||.venv/bin/pytest -q {tests}",
    "uv run pytest -q||uv run pytest -q {tests}",
    "./scripts/run-tests.sh||null",
  ])
  let writing = true
  const reader = (async () => {
    let reads = 0
    while (writing || reads < 15) {
      const seen = (await effectiveTesting(project.store, await task.read())).settings
      assert.ok(validPairs.has(`${seen.full}||${seen.affected}`), `incoherent pair observed: full=${seen.full} affected=${seen.affected}`)
      reads++
    }
  })()
  const uvChange = await applyProjectChange(project.workspace, { action: "setting", payload: { setting: "testing.full", value: "uv run pytest -q" }, reason: "try uv", by: "nurel" })
  const customChange = await applyProjectChange(project.workspace, { action: "setting", payload: { setting: "testing.full", value: "./scripts/run-tests.sh" }, reason: "custom script", by: "nurel" })
  writing = false
  await reader
  const afterCustom = await effectiveTesting(project.store, await task.read())
  assert.deepEqual([afterCustom.settings.full, afterCustom.settings.affected, afterCustom.settings.lint, afterCustom.settings.typecheck],
    ["./scripts/run-tests.sh", null, null, null])
  assert.equal(validAdoption(frozen, afterCustom.adopted), true)

  // Explicit testing.affected override wins alongside full adoption; undoing full restores detected companions.
  const explicitAffected = await applyProjectChange(project.workspace, { action: "setting", payload: { setting: "testing.affected", value: ".venv/bin/pytest -q -x {tests}" }, reason: "stop on first failure", by: "nurel" })
  const withExplicit = await effectiveTesting(project.store, await task.read())
  assert.deepEqual([withExplicit.settings.full, withExplicit.settings.affected], ["./scripts/run-tests.sh", ".venv/bin/pytest -q -x {tests}"])
  await undoProjectChange(project.workspace, explicitAffected.id, { by: "user" })
  await undoProjectChange(project.workspace, customChange.id, { by: "user" })
  await undoProjectChange(project.workspace, uvChange.id, { by: "user" })
  await undoProjectChange(project.workspace, pinned.id, { by: "user" })
  assert.deepEqual(await effectiveTesting(project.store, await task.read()), { settings: frozen }, "undoing back to detected defaults matches frozen settings")
})
