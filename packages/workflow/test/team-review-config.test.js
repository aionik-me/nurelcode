import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, realpath, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { configureReviewInstance, reviewerAssignment, reviewerConfig, reviewerSystem, reviewForDirectory, verdictFindings } from "../src/team-review-config.js"
import { WRAP_UPS } from "../src/team-budget.js"
import { freezeReviewer } from "../src/team-config.js"
import { teamStore } from "../src/team-store.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { removeLast } from "./fixtures/remove-last.js"

async function admitted(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-review-config-")))
  removeLast(t, directory)
  const store = await teamStore(directory)
  const snapshot = freezeReviewer(teamRegistry(), "code-review")
  const id = `review-${"b".repeat(32)}`
  const folder = path.join(directory, ".nurel", "reviews", id)
  await mkdir(folder, { recursive: true })
  const commit = "c".repeat(40)
  const review = { version: 1, id, taskID: `task-${"a".repeat(32)}`, coordinator: { sessionID: "ses_main", directory }, directory: folder,
    candidate: { commit, tree: "d".repeat(40), ref: `refs/nurel/candidates/x/${commit}`, writerCommit: "e".repeat(40) }, base: { commit: "f".repeat(40), tree: "1".repeat(40) },
    reviewer: { agent: "code-review", snapshotDigest: createHash("sha256").update(JSON.stringify(snapshot)).digest("hex"), snapshot }, sessionID: null }
  await store.withStoreLock(() => store.records("reviews").write(`${id}.json`, review))
  return { directory, store, review, folder, snapshot }
}

test("a detached review Instance is rebuilt from its frozen admission alone: one model, its frozen system as its prompt, read-only tools, no auxiliary inference", async (t) => {
  const { directory, review, snapshot } = await admitted(t)
  const config = reviewerConfig(review, directory, {}, "Frozen review system")
  assert.equal(config.model, snapshot.model.reference)
  assert.deepEqual(Object.keys(config.provider), [snapshot.model.providerID])
  assert.deepEqual(Object.keys(config.provider[snapshot.model.providerID].models), [snapshot.model.alias])
  const agent = config.agent["code-review"]
  // The runtime's step limit backs up the review's budget of its steps (src/team-budget.js).
  assert.deepEqual([agent.model, agent.steps, agent.prompt], [snapshot.model.reference, snapshot.steps + WRAP_UPS, "Frozen review system"])
  assert.deepEqual(agent.permission, { "*": "deny", read: "allow", glob: "allow", grep: "allow", list: "allow", external_directory: "deny", workflow_review_verdict: "allow", workflow_message: "allow", workflow_inbox: "allow", workflow_review_diff: "allow", workflow_review_view: "allow", workflow_image_view: "allow", workflow_image_find: "allow", workflow_image_check: "allow", workflow_lessons: "allow" })
  assert.deepEqual([config.agent.title, config.agent.summary], [{ disable: true }, { disable: true }])
  assert.equal(config.default_agent, "code-review")
  assert.equal(config.generation.reviewID, review.id)
  assert.equal(config.generation.roles["code-review"], "reviewer", "the frozen reviewer asks for a reviewer's output budget")
  assert.ok(config.generation.models[snapshot.model.reference].budgets.reviewer.maxTokens > 0)
  await assert.rejects(stat(path.join(review.directory, ".nurel")), /ENOENT/, "conversion writes nothing into the review worktree")
})

test("the reviewer's per-call system is stable bytes from the admission: profile and prompt", async (t) => {
  const { review, snapshot } = await admitted(t)
  const system = reviewerSystem(review)
  assert.equal(reviewerSystem(structuredClone(review)), system)
  assert.match(system, /read a file before saying it has \(or lacks\) a test/)
  for (const expected of [snapshot.prompt, "workflow_review_verdict", "workflow_message"]) assert.ok(system.includes(expected), expected)
  assert.match(system, /changes what users see in a web app, look at it rendered with workflow_review_view .*Cite each screenshot a finding rests on as screens: <id>.*cannot be served, say so instead of guessing.*A problem a shot's description reports stays open until another angle or the probe settles it/,
    "a reviewer is told to screenshot UI candidates, cite the shots, and report a missing serve command")
  // A reviewer handed the coder's verify step messaged main that it had no shell (live, 2026-10-25).
  assert.ok(system.includes("the build, verify, render and test steps the task tells the coder to run are the coder's and the merge gate's. Judge them from the diff and the coder's recorded test runs, gate results, screenshots and artifacts the review shows, and state in your findings what you could not confirm instead of asking main to run them."),
    "a reviewer judges the coder's steps from the review's evidence and reports what it could not confirm")
  assert.doesNotMatch(system, /Date|\d{4}-\d{2}-\d{2}T/)
})

// The candidate's ids differ for every review, so they come with the review's input: in the system
// prompt they started a new cached prefix on the reviewer's server for each review.
test("reviews of different candidates share the reviewer's system bytes, and each review's input names its own candidate", async (t) => {
  const { review } = await admitted(t)
  const other = { ...review, candidate: { ...review.candidate, commit: "9".repeat(40), tree: "8".repeat(40) }, base: { ...review.base, commit: "7".repeat(40) } }
  assert.equal(reviewerSystem(other), reviewerSystem(review), "reviewers on one server reuse the cached system prefix")
  assert.doesNotMatch(reviewerSystem(review), /\b[a-f0-9]{40}\b/, "no Git id in the system prompt")
  const task = { id: review.taskID, title: "API", prompt: "Build it" }
  for (const item of [review, other]) {
    const assignment = reviewerAssignment(task, item)
    assert.ok(assignment.includes(`commit ${item.candidate.commit} (tree ${item.candidate.tree}) on base ${item.base.commit}`), "the review's input names its exact candidate")
    assert.match(assignment, /The checkout is that candidate; review what changed from the base\./)
    assert.match(assignment, new RegExp(`^Review task ${task.id}: API\n\nRequirements:\nBuild it\n`))
  }
})

test("game review guidance follows visible shipped items without turning a plain requirement into a gate", () => {
  const task = { id: "task", title: "Browser game", prompt: "Acceptance:\n- A fully drawn rifle and detailed cover.\n- View(play): A pilot skims the ocean.\n- Reloading takes two seconds." }
  const assignment = (files, shipped, change = {}) => reviewerAssignment({ ...task, ...change }, { candidate: { files, scope: { shipped }, commit: "commit", tree: "tree" }, base: { commit: "base" } })
  const plain = assignment(["index.html"], ["I1"])
  assert.match(plain, /In gameplay, inspect weapon silhouette and connected parts, environment depth and surfaces/)
  assert.doesNotMatch(plain, /water surface|Required visual checks/)
  const explicit = assignment(["game.js"], ["I2"])
  assert.match(explicit, /V2 needs one gameplay capture/)
  assert.match(explicit, /character proportions and pose, water surface/)
  assert.doesNotMatch(explicit, /weapon silhouette/)
  assert.doesNotMatch(assignment(["test/game.spec.js"], ["I1"]), /In gameplay, inspect/)
  assert.doesNotMatch(assignment(["index.html"], ["I3"]), /In gameplay, inspect/)
  assert.doesNotMatch(assignment(["index.html"], ["I1"], { title: "Static product gallery", prompt: "Acceptance:\n- Detailed weapon photo." }), /In gameplay, inspect/)
})

test("configuration applies only in a published review directory", async (t) => {
  const { directory, store, review, folder } = await admitted(t)
  assert.equal((await reviewForDirectory(store, folder)).id, review.id)
  assert.equal(await reviewForDirectory(store, directory), undefined)
  assert.equal(await reviewForDirectory(store, path.join(directory, ".nurel", "reviews", `review-${"9".repeat(32)}`)), undefined, "a missing directory")
  const forged = path.join(directory, ".nurel", "reviews", `review-${"8".repeat(32)}`)
  await mkdir(forged, { recursive: true })
  await assert.rejects(reviewForDirectory(store, forged), /No published review admission/)
  const config = { provider: { other: {} }, agent: { nurel: {} } }
  configureReviewInstance(config, review, directory, {})
  assert.deepEqual([config.model, config.default_agent, Object.keys(config.agent).sort()], [review.reviewer.snapshot.model.reference, "code-review", ["code-review", "nurel", "summary", "title"]])
  assert.deepEqual(config.enabled_providers, [review.reviewer.snapshot.model.providerID])
})

test("a detached reviewer keeps automatic compaction off across profile defaults and historical admissions", async (t) => {
  const { directory, review } = await admitted(t)
  const registry = teamRegistry()
  delete registry.compaction
  const fresh = freezeReviewer(registry, "code-review")
  assert.equal(fresh.compaction.auto, true, "a new admission records the effective default")
  const rebuilt = (compaction) => reviewerConfig({ ...review, reviewer: { ...review.reviewer, snapshot: { ...review.reviewer.snapshot, compaction } } }, directory, {}).compaction.auto
  assert.equal(rebuilt(fresh.compaction), false, "exact-candidate review keeps its original evidence even when the profile allows compaction")
  for (const historical of [null, { prune: false }]) assert.equal(rebuilt(historical), false, "a review frozen while the default was off keeps it off after an upgrade")
})

test("a detached exact-candidate reviewer never automatically compacts its frozen evidence", async (t) => {
  const { directory, review } = await admitted(t)
  const legacy = structuredClone(review)
  legacy.reviewer.snapshot.compaction = { ...legacy.reviewer.snapshot.compaction, auto: true, prune: false }
  legacy.reviewer.snapshotDigest = createHash("sha256").update(JSON.stringify(legacy.reviewer.snapshot)).digest("hex")
  const before = JSON.stringify(legacy)
  const config = { provider: {}, agent: {}, compaction: { auto: true } }
  configureReviewInstance(config, legacy, directory, {})
  assert.equal(config.compaction.auto, false, "the reviewer must preserve the candidate evidence instead of accepting a summary")
  assert.equal(config.compaction.prune, false)
  assert.equal(reviewerConfig(legacy, directory, {}).compaction.auto, false)
  assert.equal(JSON.stringify(legacy), before, "historical frozen admissions are not rewritten")
})

test("a frozen reviewer instance gets its keyed provider's real key, which the runtime would not expand", async (t) => {
  const { directory, review } = await admitted(t)
  const keyed = structuredClone(review)
  keyed.reviewer.snapshot.model.provider = { ...keyed.reviewer.snapshot.model.provider, apiKeyEnv: "REVIEW_KEY" }
  const config = { provider: {}, agent: {} }
  configureReviewInstance(config, keyed, directory, { REVIEW_KEY: "review-secret" })
  assert.equal(config.provider[keyed.reviewer.snapshot.model.providerID].options.apiKey, "review-secret")
  assert.doesNotMatch(JSON.stringify(config.provider), /\{env:/)
})

// A reviewer's findings were up to 30k characters of free text; issues give each problem its severity.
test("a verdict's issues join its free-text findings, blocking first, and an approval with a blocking issue is refused", () => {
  const issues = [{ severity: "nit", file: "src/a.js", line: 3, problem: "Unused import." },
    { severity: "blocking", file: "src/login.js", line: 12, problem: "The query interpolates the user name.", fix: "Pass it as a parameter." }]
  assert.equal(verdictFindings({ approved: false, findings: "Two problems.", issues }),
    "Two problems.\n\n- [blocking] src/login.js:12: The query interpolates the user name. Fix: Pass it as a parameter.\n- [nit] src/a.js:3: Unused import.")
  assert.equal(verdictFindings({ approved: true, findings: "No problems: test/a.test.js covers the change." }), "No problems: test/a.test.js covers the change.", "the free-text form alone still works")
  assert.equal(verdictFindings({ approved: true, issues: [issues[0]] }), "- [nit] src/a.js:3: Unused import.")
  assert.throws(() => verdictFindings({ approved: true, issues }), /An approval has no blocking issue/)
})

test("incomplete structured findings cannot silently approve a candidate", () => {
  const issue = { file: "scripts/main.gd", line: 69, problem: "Pause cannot be released." }
  assert.equal(verdictFindings({ approved: false, issues: [issue] }), "- [unrated] scripts/main.gd:69: Pause cannot be released.")
  for (const severity of [undefined, "", "critical", null])
    assert.throws(() => verdictFindings({ approved: true, issues: [{ ...issue, severity }] }), /needs a severity/)
  assert.throws(() => verdictFindings({ approved: true, issues: [{ ...issue, severity: " Blocking " }] }), /blocking issue/)
  assert.throws(() => verdictFindings({ approved: true, issues: [{ severity: "nit" }] }), /needs a file/)
})
