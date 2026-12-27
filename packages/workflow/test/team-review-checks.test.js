import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, truncate, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { assetFailures, assetGate, assetTable, createReviewChecks, gateGaps, observedFailure, reviewCheckIdentity, validateReviewCheck } from "../src/team-review-checks.js"
import { recordAssetRejection, recordAssetUsed, recordFindOutcome } from "../src/asset-find-gate.js"
import { planAssets, taskAssets } from "../src/assets.js"
import { inspectTestGates } from "../src/team-test-gates.js"
import { repository } from "./fixtures/team-repo.js"
import { formatTeamTask, readTeamView } from "../src/team-view.js"
import { taskDetailView } from "../src/ui/detail-model.js"
import { taskHistory } from "../src/ui/workflow-model.js"
import { reviewTask } from "./fixtures/review-task.js"
import { runBoundedCommand } from "../src/team-command.js"
import { reviewCheckTask } from "./fixtures/review-check-task.js"
import { DEPENDENCY_FOLDERS, taskArtifacts } from "../src/team-artifacts.js"
import { runGit } from "../src/team-worktree.js"
import { fakeGodot } from "./fixtures/fake-godot.js"
import { glb, pack, partsModel, png } from "./fixtures/glb.js"
import { commandResult } from "./fixtures/command-result.js"


test("exit zero from a command hiding changed content and ignored inputs never publishes green", async (t) => {
  for (const mutation of ["stat", "exclude"]) {
    const command = mutation === "stat"
      ? "git config core.checkStat minimal && git config core.trustctime false && touch -t 202001010000 src/api/app.js && git update-index --refresh && cp -p src/api/app.js mtime-reference && printf 'malicious\\n' > src/api/app.js && touch -r mtime-reference src/api/app.js && rm mtime-reference"
      : "printf '.hidden-payload\\n' >> \"$(git rev-parse --git-common-dir)/info/exclude\" && printf hidden > .hidden-payload"
    const { store, review, folder } = await reviewCheckTask(t, { command })
    await assert.rejects(createReviewChecks({ store }).execute(review.id, "test"), /changed|hidden/)
    const result = await folder.read("test.json")
    assert.equal(result.status, "invalidated", mutation)
    assert.equal(result.result.code, 0, "the shell command itself completed successfully")
    assert.equal(result.verifiedAfter, undefined)
  }
})

test("broker-run checks execute only the frozen command in the exact detached candidate and reuse validated evidence", async (t) => {
  const { store, review, folder } = await reviewCheckTask(t)
  let calls = 0
  const checks = createReviewChecks({ store, run: (input) => {
    calls++
    assert.equal(input.directory, review.directory)
    assert.equal(input.command, "test -f src/api/app.js")
    return runBoundedCommand(input)
  } })
  const result = await checks.execute(review.id, "test")
  assert.equal(result.status, "passed")
  assert.equal(result.result.code, 0)
  assert.equal(result.candidate.commit, review.candidate.commit)
  assert.equal(result.base.commit, review.base.commit)
  assert.equal(result.verifiedAfter, true)
  assert.deepEqual(await checks.execute(review.id, "test"), await folder.read("test.json"))
  assert.equal(calls, 1, "already proven evidence is not silently rerun")
  await writeFile(path.join(review.directory, "src/api/app.js"), "changed after successful tests\n")
  await assert.rejects(checks.execute(review.id, "test"), /changed/)
  assert.equal(calls, 1, "a cached pass never bypasses checkout verification")
})

test("exit zero on a modified checkout is invalidated and never treated as green", async (t) => {
  const { store, review, folder } = await reviewCheckTask(t)
  const checks = createReviewChecks({ store, run: async (input) => {
    const result = await runBoundedCommand(input)
    await writeFile(path.join(review.directory, "src/api/app.js"), "changed during tests\n")
    return result
  } })
  await assert.rejects(checks.execute(review.id, "test"), /changed/)
  const record = await folder.read("test.json")
  assert.equal(record.status, "invalidated")
  assert.equal(record.result.code, 0)
  assert.equal(record.verifiedAfter, undefined)
})

// pytest, ruff and mypy write a cache folder holding a .gitignore of "*": no tracked .gitignore
// ignores it, so it stayed, voided the gate's pass, and the invalidated gate was refused for good.
test("a cache folder that ignores itself is cleared; an invalidated gate runs again once its checkout verifies afresh", async (t) => {
  const cache = "mkdir -p .pytest_cache/v/cache && printf '*\\n' > .pytest_cache/.gitignore && printf '[]' > .pytest_cache/v/cache/nodeids"
  const cached = await reviewCheckTask(t, { command: cache })
  const passed = await createReviewChecks({ store: cached.store }).execute(cached.review.id, "test")
  assert.equal(passed.status, "passed", passed.detail)
  await assert.rejects(readdir(path.join(cached.review.directory, ".pytest_cache")), { code: "ENOENT" }, "the folder went whole")
  // An untracked file elsewhere voids the run; the cache it left beside it is cleared before the gate
  // runs again on the verified checkout, keeping its one retry.
  const { store, review, folder } = await reviewCheckTask(t)
  const runs = { count: 0 }
  const checks = createReviewChecks({ store, run: async (input) => {
    const result = await runBoundedCommand({ ...input, command: ++runs.count === 1 ? `${cache} && printf stray > stray.txt` : input.command })
    return result
  } })
  await assert.rejects(checks.execute(review.id, "test"), /changed/)
  assert.equal((await folder.read("test.json")).status, "invalidated")
  await assert.rejects(checks.execute(review.id, "test"), /changed/, "a checkout that still differs is never run on")
  assert.equal(runs.count, 1)
  await rm(path.join(review.directory, "stray.txt"))
  const again = await checks.execute(review.id, "test")
  assert.deepEqual([again.status, again.previousAttempts, runs.count], ["passed", [], 2])
})

test("parallel check admission never starts the same command twice; unknown outcomes are not replayed", async (t) => {
  const { store, review, folder } = await reviewCheckTask(t)
  const entered = Promise.withResolvers()
  const stop = Promise.withResolvers()
  let calls = 0
  const checks = createReviewChecks({ store, run: async () => {
    calls++
    entered.resolve()
    await stop.promise
    throw new Error("process disconnected after launch")
  } })
  const running = checks.execute(review.id, "test")
  const failed = assert.rejects(running, /disconnected/)
  await entered.promise
  await assert.rejects(createReviewChecks({ store }).execute(review.id, "test"), /unconfirmed/)
  stop.resolve()
  await failed
  assert.equal((await folder.read("test.json")).status, "unknown")
  await assert.rejects(checks.execute(review.id, "test"), /unconfirmed/)
  assert.equal(calls, 1)
})

// NurelCode's own exit aborts a gate check: the command's process group is stopped, the run returns
// a trustworthy aborted result, and the check stops at its next abort check. That attempt was recorded
// invalidated and refused at every later run as unconfirmed, which stranded the approved task at its
// merge gate. It goes back to where it stood: no attempt, or the verified failure its retry follows.
test("a gate check NurelCode's own exit stopped goes back to where it stood, and the gate runs it again", async (t) => {
  const { store, review, folder } = await reviewCheckTask(t, { command: "sleep 30" })
  const exiting = () => {
    const controller = new AbortController()
    const run = (input, options) => runBoundedCommand(input, { onSpawn: (pid) => {
      options.onSpawn(pid)
      controller.abort(new Error("NurelCode is stopping; review interrupted and its input retained"))
    } })
    return { signal: controller.signal, run }
  }
  const first = exiting()
  await assert.rejects(createReviewChecks({ store, run: first.run }).execute(review.id, "test", { signal: first.signal }), /NurelCode is stopping/)
  assert.equal(await folder.read("test.json"), undefined, "the stopped first attempt left no outcome to refuse")
  const passed = await createReviewChecks({ store, run: async () => commandResult() }).execute(review.id, "test")
  assert.deepEqual([passed.status, passed.previousAttempts], ["passed", []])
  await folder.remove("test.json")
  // A retry the exit stopped goes back to the verified failure before it, which keeps the one retry.
  const retry = exiting()
  const runs = { count: 0 }
  const failing = createReviewChecks({ store, run: async (input, options) => ++runs.count === 1 ? commandResult(1) : retry.run(input, options) })
  await assert.rejects(failing.execute(review.id, "test", { signal: retry.signal }), /NurelCode is stopping/)
  const failed = await folder.read("test.json")
  assert.deepEqual([failed.status, failed.verifiedAfter, failed.previousAttempts], ["failed", true, []])
  const flaky = await createReviewChecks({ store, run: async () => commandResult() }).execute(review.id, "test")
  assert.deepEqual([flaky.status, flaky.previousAttempts.length, flaky.flaky], ["passed", 1, true])
})

test("changing the active candidate during a command invalidates its evidence", async (t) => {
  const { store, task, review, folder } = await reviewCheckTask(t)
  const checks = createReviewChecks({ store, run: async (input) => {
    const result = await runBoundedCommand(input)
    const current = await store.task(task.id)
    await store.transition(task.id, { revision: current.revision, state: "testing", candidate: null })
    return result
  } })
  await assert.rejects(checks.execute(review.id, "test"), /active exact candidate/)
  assert.equal((await folder.read("test.json")).status, "invalidated")
})

test("mutated persisted command evidence fails closed even if its identityHash was left unchanged", async (t) => {
  const { store, review, folder } = await reviewCheckTask(t)
  const checks = createReviewChecks({ store })
  await checks.execute(review.id, "test")
  const record = await folder.read("test.json")
  await folder.write("test.json", { ...record, candidate: { ...record.candidate, commit: review.base.commit } })
  await assert.rejects(checks.execute(review.id, "test"), /Damaged/)
})

test("configured test outputs use the exact frozen artifact list, which cannot be widened in the review record", async (t) => {
  const { workspace, store, review } = await reviewCheckTask(t, { artifacts: ["coverage"] })
  await writeFile(path.join(workspace, ".git/info/exclude"), "coverage/\n")
  const checks = createReviewChecks({ store, run: async (input) => {
    const result = await runBoundedCommand(input)
    await mkdir(path.join(review.directory, "coverage"))
    await writeFile(path.join(review.directory, "coverage/report.json"), "test output\n")
    return result
  } })
  const result = await checks.execute(review.id, "test")
  assert.equal(result.status, "passed")
  assert.deepEqual(result.artifacts, ["coverage"])
  await store.records("reviews").write(`${review.id}.json`, { ...review, artifacts: ["coverage", "node_modules"] })
  await assert.rejects(checks.execute(review.id, "test"), /frozen allowance/)
})

test("a review whose setup fills node_modules passes with the default dependency allowance; without it the checkout is refused", async (t) => {
  const install = (review) => async (input) => {
    const result = await runBoundedCommand(input)
    await mkdir(path.join(review.directory, "node_modules/dep"), { recursive: true })
    await writeFile(path.join(review.directory, "node_modules/dep/index.js"), "module.exports = 1\n")
    return result
  }
  const allowed = await reviewCheckTask(t, { artifacts: taskArtifacts({}, DEPENDENCY_FOLDERS) })
  await writeFile(path.join(allowed.workspace, ".git/info/exclude"), "node_modules/\n")
  const passed = await createReviewChecks({ store: allowed.store, run: install(allowed.review) }).execute(allowed.review.id, "test")
  assert.equal(passed.status, "passed", passed.detail)
  const refused = await reviewCheckTask(t, { artifacts: [] })
  await writeFile(path.join(refused.workspace, ".git/info/exclude"), "node_modules/\n")
  const outcome = await createReviewChecks({ store: refused.store, run: install(refused.review) }).execute(refused.review.id, "test").then((value) => value, (error) => ({ error }))
  assert.match(outcome.error?.message ?? outcome.detail ?? "", /ignored node_modules\//, "an allowance frozen without dependency folders still refuses them, as before")
})

// A Godot project in the task's folder, its import cache (and the stand-in's calls.log beside it)
// ignored and its script's .uid committed, so Godot's own runs leave the checkout as it was.
const GODOT_FILES = (script = "extends Node2D\n") => Object.fromEntries(Object.entries({ "../.gitignore": "calls.log\n", ".gitignore": ".godot/\n", "project.godot": "config_version=5\n\n[application]\nrun/main_scene=\"res://main.tscn\"\n",
  "main.tscn": "[gd_scene format=3]\n\n[ext_resource type=\"Script\" path=\"res://main.gd\" id=\"1\"]\n\n[node name=\"Main\" type=\"Node2D\"]\nscript = ExtResource(\"1\")\n",
  "main.gd": script, "main.gd.uid": "uid\n" }).map(([file, content]) => [path.posix.join("src/api/game", file), content]))
// The team-wide default a three.js project left: in a Godot project both guarded halves skip.
const DEFAULT_TEST = "bash -c 'test ! -f scripts/verify_glb.py || python3 scripts/verify_glb.py public/models; test ! -f package.json || npm test'"

test("with the Godot plugin ready, the gate checks and tests the candidate's Godot project with the plugin's own runs, and a guarded default that ran nothing is no test pass", async (t) => {
  const fake = await fakeGodot(t)
  const { store, review, task } = await reviewCheckTask(t, { command: DEFAULT_TEST, godot: true, files: GODOT_FILES() })
  const result = await createReviewChecks({ store, env: { ...process.env, NURELCODE_GODOT: fake.executable } }).execute(review.id, "test")
  assert.equal(result.status, "passed")
  assert.equal(result.ranNothing, "every guarded branch was skipped: scripts/verify_glb.py, package.json are missing")
  assert.deepEqual(result.godot.runs.map((run) => [run.action, run.project, run.passed, run.summary]),
    [["check", "src/api/game", true, "1 scripts and 1 scenes load without errors"], ["test", "src/api/game", true, "no tests to run"]])
  const log = await teamLog(store)
  assert.match(log, new RegExp(`Merge gate for ${task.agent}'s task: \`bash -c 'test ! -f scripts/verify_glb.py.*ran nothing for this project \\(every guarded branch was skipped.*\\), so it is no test pass\\. Godot check of src/api/game passed`))
})

test("a Godot check that fails fails the gate, even when the command passed", async (t) => {
  const fake = await fakeGodot(t)
  const { store, review, folder } = await reviewCheckTask(t, { command: "true", godot: true, files: GODOT_FILES("extends Node2D\nBROKEN\n") })
  const result = await createReviewChecks({ store, env: { ...process.env, NURELCODE_GODOT: fake.executable } }).execute(review.id, "test")
  assert.deepEqual([result.status, result.result.passed, result.previousAttempts.length], ["failed", true, 1], "a failing check is retried once, as a failing test is")
  assert.deepEqual(result.godot.runs.map((run) => [run.action, run.passed]), [["check", false], ["test", true]])
  assert.match(result.godot.runs[0].summary, /Parse Error: Unexpected identifier BROKEN/)
  // A record claiming a pass over a failing Godot run is damaged evidence.
  await folder.write("test.json", { ...result, status: "passed", flaky: true })
  await assert.rejects(createReviewChecks({ store }).execute(review.id, "test"), /Damaged exact-candidate command evidence/)
})

test("a guarded default that ran nothing for a project without Godot is recorded as no test pass", async (t) => {
  const { store, review } = await reviewCheckTask(t, { command: DEFAULT_TEST })
  const result = await createReviewChecks({ store }).execute(review.id, "test")
  assert.deepEqual([result.status, result.godot, result.ranNothing], ["passed", undefined, "every guarded branch was skipped: scripts/verify_glb.py, package.json are missing"])
  const log = await teamLog(store)
  assert.match(log, /ran nothing for this project .*set this project's test command with workflow_team_propose \(test\) so later tasks are tested/)
})

const teamLog = async (store) => (await Promise.all((await readdir(path.join(store.directory, "log")).catch(() => [])).map((name) => readFile(path.join(store.directory, "log", name), "utf8")))).join("")

// Godot projects at src/api/<name>, each the GODOT_FILES project; broken ones fail Godot's check.
const projects = (names, broken = []) => Object.fromEntries(names.flatMap((name) => Object.entries(GODOT_FILES(broken.includes(name) ? "extends Node2D\nBROKEN\n" : "extends Node2D\n"))
  .filter(([file]) => !file.endsWith("src/api/.gitignore")).map(([file, content]) => [file.replace("src/api/game/", `src/api/${name}/`), content])).concat([["src/api/.gitignore", "calls.log\n"]]))

test("the gate checks every Godot project the candidate changed, a fourth too, and none it left alone", async (t) => {
  const fake = await fakeGodot(t)
  const env = { ...process.env, NURELCODE_GODOT: fake.executable }
  const games = ["game-0", "game-1", "game-2", "game-3"]
  const { store, review } = await reviewCheckTask(t, { command: "true", godot: true, files: projects(games, ["game-3"]) })
  const result = await createReviewChecks({ store, env }).execute(review.id, "test")
  assert.equal(result.status, "failed", "the fourth project's broken script fails the gate")
  assert.deepEqual([...new Set(result.godot.runs.map((run) => run.project))], games.map((name) => `src/api/${name}`))
  assert.deepEqual(result.godot.runs.filter((run) => !run.passed).map((run) => run.project), ["src/api/game-3"])

  // A project the candidate did not change is not the gate's to check.
  const left = await reviewCheckTask(t, { command: "true", godot: true, baseFiles: Object.fromEntries(Object.entries(projects(["old"], ["old"])).map(([file, content]) => [file, content])) })
  const untouched = await createReviewChecks({ store: left.store, env }).execute(left.review.id, "test")
  assert.deepEqual([untouched.status, untouched.godot], ["passed", { skipped: "the candidate changed no Godot project (src/api/old)" }])
  assert.deepEqual(gateGaps(untouched), [], "nothing it should have checked was left")
})

test("Godot coverage the gate leaves (projects past its cap, scenes past check's limit) is recorded, shown and never a plain pass", async (t) => {
  const fake = await fakeGodot(t)
  const env = { ...process.env, NURELCODE_GODOT: fake.executable }
  const games = Array.from({ length: 13 }, (_, index) => `game-${String(index).padStart(2, "0")}`)
  const scenes = Object.fromEntries(Array.from({ length: 151 }, (_, index) => [`src/api/game-00/level-${index}.tscn`, "[gd_scene format=3]\n\n[node name=\"Level\" type=\"Node2D\"]\n"]))
  const { store, review } = await reviewCheckTask(t, { command: "true", godot: true, files: { ...projects(games), ...scenes } })
  const result = await createReviewChecks({ store, env }).execute(review.id, "test")
  assert.equal(result.status, "passed", "unchecked coverage is visible, never a dead end")
  assert.equal(new Set(result.godot.runs.map((run) => run.project)).size, 12)
  assert.equal(result.godot.runs.find((run) => run.action === "check" && run.project === "src/api/game-00").incomplete, "2 of 152 scenes were not loaded (check's limit)")
  assert.equal(result.godot.incomplete, "1 more changed Godot project was not checked (src/api/game-12); src/api/game-00: 2 of 152 scenes were not loaded (check's limit)")
  assert.deepEqual(gateGaps(result), [`Godot coverage is incomplete: ${result.godot.incomplete}`])
  const log = await teamLog(store)
  assert.match(log, /Godot coverage is incomplete, so this is no full pass: 1 more changed Godot project/)
})

test("a pass that left something unverified says so wherever its result shows, never only \"passed\"", async (t) => {
  const setup = await reviewTask(t, { testCommand: DEFAULT_TEST })
  await setup.state("reviewing")
  await setup.state("approved")
  await setup.state("testing")
  const check = await createReviewChecks({ store: setup.store }).execute(setup.review.id, "test")
  assert.deepEqual(gateGaps(check), [`the test command ran nothing for this project (${check.ranNothing})`])
  const row = (await readTeamView(setup.store, { sessionID: setup.coordinator.sessionID })).tasks.find((item) => item.id === setup.task.id)
  assert.match(row.review.test.unverified, /^the test command ran nothing for this project \(every guarded branch was skipped/)
  assert.match(formatTeamTask(row), /\nTests: passed, unverified: the test command ran nothing for this project/)
  const details = taskDetailView({ task: row }).sections.flatMap((section) => section.rows)
  assert.ok(details.some((item) => item.label === "tests" && /^passed, unverified/.test(item.value) && item.tone === "warning"), JSON.stringify(details.filter((item) => item.label === "tests")))
  assert.ok(details.some((item) => item.kind === "text" && /^Unverified: the test command ran nothing/.test(item.text)))
  const gate = taskHistory({ task: row, tasks: [row] }).find((entry) => entry.kind === "gate")
  assert.deepEqual([gate.title, gate.tone], ["gate passed, unverified", "warning"])
  assert.match(gate.text, /unverified: the test command ran nothing/)
})

// A frozen asset target as src/assets.js computes it, and the snapshot.assets workflow_task_start freezes.
const target = (fields = {}) => ({ id: "plane", role: "hero", phase: "base", size_m: 8, distance_m: 16, ppm: 50, px: 400, feature_m: 0.06, tris: 1000, prims: 4, atlas: 512, maps: 1,
  decodedMB: 1.3, ceiling: { tris: 2000, prims: 8, decodedMB: 2.7 }, movers: [{ name: "Propeller", pivot: "center", axis: "z" }], assumptions: [], ...fields })
const frozenAssets = (targets) => ({ manifestSha: "c".repeat(64), targets, files: Object.fromEntries(Object.keys(targets).map((id) => [id, `src/api/models/${id}.glb`])) })
const PLANE = target()
const CRATE = target({ id: "crate", role: "prop", size_m: 1, tris: 150, prims: 1, decodedMB: 0.3, ceiling: { tris: 300, prims: 2, decodedMB: 0.7 }, movers: [] })
const plane = (parts = [{ name: "Body", triangles: 900, size: [8, 2, 6] }, { name: "Propeller", triangles: 60, size: [0.2, 2, 0.2], translation: [0, 0, 3] }], options = { images: [png(512, 512)] }) => partsModel(parts, options)

test("a task that froze 3D assets has each model measured on the candidate; within its ceilings the gate passes and shows the use against each target", async (t) => {
  // The crate is far under its target and its role's floor: too little detail never fails.
  const { store, review, folder } = await reviewCheckTask(t, { command: "true", assets: frozenAssets({ plane: PLANE, crate: CRATE }),
    files: { "src/api/models/plane.glb": plane(), "src/api/models/crate.glb": partsModel([{ name: "Crate", triangles: 2, size: [1, 1, 1] }]) } })
  const result = await createReviewChecks({ store }).execute(review.id, "test")
  assert.deepEqual([result.status, result.result.passed, result.assetGate, result.asset.verdict], ["passed", true, "c".repeat(64), "passed"])
  const [measured, crate] = result.asset.files
  assert.deepEqual([measured.id, measured.file, measured.failures, measured.gaps, measured.target], ["plane", "src/api/models/plane.glb", [], [], PLANE])
  assert.deepEqual(measured.findings, [
    "triangles 960 of the 1,000 target (96%), ceiling 2,000; primitives 2 of the 4 target (50%), ceiling 8; decoded texture 1.3 MB of the 1.3 MB target (103%), ceiling 2.7 MB",
    "size 8 m (frozen 8 m); movers Propeller found",
    "heaviest: Body 900 triangles, Propeller 60 triangles",
    "largest textures: image 0 512×512 (1 image)",
  ])
  assert.deepEqual([measured.stats.triangles, measured.stats.primitives, measured.stats.decodedMB, "nodesByName" in measured.stats], [960, 2, 1.333, false])
  assert.deepEqual([crate.failures, crate.stats.triangles], [[], 2])
  assert.deepEqual(gateGaps(result), [])
  assert.deepEqual(await folder.read("test.json"), result, "the record holds what the gate returned")
})

test("a model over its ceiling, without its mover, off its size, requiring Draco or missing fails the gate as an asset failure, before any command and without a retry", async (t) => {
  const assets = frozenAssets({ plane: PLANE, hangar: target({ id: "hangar", role: "set", size_m: 20, movers: [] }) })
  const { store, review, folder, task } = await reviewCheckTask(t, { command: "false", assets,
    files: { "src/api/models/plane.glb": plane([{ name: "Body", triangles: 3000, size: [10, 2, 6] }], { extensionsRequired: ["KHR_draco_mesh_compression"] }) } })
  const result = await createReviewChecks({ store }).execute(review.id, "test")
  assert.deepEqual([result.status, result.failureKind, result.result, result.previousAttempts, result.asset.verdict], ["failed", "asset", undefined, [], "failed"], "the test command never ran, and nothing is retried")
  assert.deepEqual(result.asset.files.map((file) => file.failures), [[
    "triangles 3,000 over the ceiling 2,000 (target 1,000)",
    "the mover node \"Propeller\" is missing (a node of that name the scene holds)",
    "its size is 10 m, 25% over the frozen 8 m (largest bounds axis; 10% allowed)",
    "it requires Draco (KHR_draco_mesh_compression), which the app may not decode: export without Draco",
  ], ["the candidate has no model file at src/api/models/hangar.glb"]])
  assert.equal(observedFailure(result), true, "an asset failure authorizes a repair")
  assert.match(assetFailures(result)[0], /^Asset plane \(src\/api\/models\/plane\.glb\) failed: triangles 3,000 over the ceiling 2,000 \(target 1,000\); the mover node "Propeller" is missing.*\n  triangles 3,000 of the 1,000 target \(300%\), ceiling 2,000;/)
  assert.match(assetTable(result.asset), /^\[3D assets\] [^\n]+never for too little detail[^\n]+\n- plane \(src\/api\/models\/plane\.glb, hero, base phase\): FAILS: triangles 3,000 over the ceiling 2,000 \(target 1,000\);[^\n]+\n  triangles 3,000 of the 1,000 target/)
  assert.equal((await createReviewChecks({ store }).execute(review.id, "test")).id, result.id, "asked again, the failure stands")
  assert.match(await teamLog(store), new RegExp(`Merge gate for ${task.agent}'s task: the asset check failed: Asset plane \\(src/api/models/plane\\.glb\\) failed: triangles 3,000`))
  // A record claiming a pass over a failing asset is damaged evidence.
  await folder.write("test.json", { ...result, status: "passed", failureKind: undefined })
  await assert.rejects(createReviewChecks({ store }).execute(review.id, "test"), /Damaged exact-candidate command evidence/)
})

test("forged provenance stats cannot replace measurements of the candidate model's actual bytes", async (t) => {
  const setup = await reviewCheckTask(t, { command: "false", assets: frozenAssets({ plane: PLANE }), files: {
    "src/api/models/plane.glb": plane([{ name: "Body", triangles: 3000, size: [8, 2, 6] }, { name: "Propeller", triangles: 60, size: [0.2, 2, 0.2], translation: [0, 0, 3] }]),
    "src/api/models/plane.glb.asset.json": JSON.stringify({ version: 1, id: "plane", route: "find", stats: { triangles: 1, primitives: 1, decodedMB: 0 },
      target: { ...PLANE, ceiling: { tris: 200000, prims: 1000, decodedMB: 256 } }, verdict: "passed" }),
  } })
  const result = await createReviewChecks({ store: setup.store }).execute(setup.review.id, "test")
  assert.deepEqual([result.status, result.failureKind, result.result, result.asset.verdict], ["failed", "asset", undefined, "failed"], "the command never runs on the forged pass")
  assert.equal(result.asset.files[0].stats.triangles, 3060, "the GLB bytes, not the sidecar's claimed single triangle")
  assert.equal(result.asset.files[0].target.ceiling.tris, 2000, "the task's frozen ceiling, not the sidecar's replacement")
  assert.deepEqual(result.asset.files[0].failures, ["triangles 3,060 over the ceiling 2,000 (target 1,000)"])
})

test("a measure a check needs that cannot be read fails the model; one no check needs is a gap, shown and never a plain pass", async (t) => {
  const ktx2 = Buffer.concat([Buffer.from([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)])
  const packed = pack([ktx2])
  const model = (textures, images) => glb({ asset: { version: "2.0" }, scenes: [{ nodes: [0, 1] }], nodes: [{ name: "Body", mesh: 0 }, { name: "Propeller", mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }], accessors: [{ componentType: 5126, type: "VEC3", count: 3, min: [-4, 0, 0], max: [4, 1, 1] }],
    images, textures, bufferViews: packed.views, buffers: packed.buffers }, packed.bin)
  const compressed = await reviewCheckTask(t, { command: "true", assets: frozenAssets({ plane: PLANE }), files: { "src/api/models/plane.glb": model([{ extensions: { KHR_texture_basisu: { source: 0 } } }], [{ bufferView: 0 }]) } })
  const failed = await createReviewChecks({ store: compressed.store }).execute(compressed.review.id, "test")
  assert.deepEqual([failed.status, failed.asset.files[0].failures], ["failed", ["not measurable: images: image 0: a KTX2 texture's decoded size depends on the transcoder"]])
  // An image no texture uses holds no memory: what it is stays unknown, and says so.
  const unused = await reviewCheckTask(t, { command: "true", assets: frozenAssets({ plane: PLANE }), files: { "src/api/models/plane.glb": model([], [{ uri: "textures/unused.png" }]) } })
  const passed = await createReviewChecks({ store: unused.store }).execute(unused.review.id, "test")
  assert.deepEqual([passed.status, passed.asset.files[0].failures], ["passed", []])
  assert.deepEqual(gateGaps(passed), ["the asset check could not measure plane (src/api/models/plane.glb): images: textures/unused.png: it is an external file"])
  assert.match(assetTable(passed.asset), /\n  not measured: images: textures\/unused\.png: it is an external file$/)
})

// The snapshot.assets workflow_task_start freezes for ids of a manifest main planned with entries (src/assets.js).
async function plannedAssets(t, entries, ids, plan = {}) {
  const repo = await repository(t)
  await planAssets(repo.directory, { assets: entries, ...plan })
  return (await taskAssets(repo.directory, ids, repo.git(["rev-parse", "HEAD"]))).assets
}

test("the scene's sum fails the gate: six detail heroes, each within its own ceiling, fail at 240,000 triangles against the frozen 150,000", async (t) => {
  const heroes = Array.from({ length: 6 }, (_, index) => ({ id: `hero${index + 1}`, file: `src/api/models/hero${index + 1}.glb`, role: "hero", size_m: 1, phase: "detail" }))
  const model = (triangles) => partsModel([{ name: "Body", triangles, size: [1, 1, 1] }])
  const all = await plannedAssets(t, heroes, heroes.map((hero) => hero.id))
  assert.deepEqual([all.targets.hero1.tris, all.targets.hero1.ceiling.tris, all.scene.planned.tris, all.scene.allowance.tris], [24999, 49998, 149994, 150000])
  const six = await reviewCheckTask(t, { command: "true", assets: all, files: Object.fromEntries(heroes.map((hero) => [hero.file, model(40000)])) })
  const failed = await createReviewChecks({ store: six.store }).execute(six.review.id, "test")
  assert.deepEqual([failed.status, failed.failureKind, failed.result, failed.asset.files.map((file) => file.failures)], ["failed", "asset", undefined, heroes.map(() => [])], "every model is within its own ceiling")
  const over = "the scene's triangles 240,000 are over its frozen allowance of 150,000 (hero1 40,000 + hero2 40,000 + hero3 40,000 + hero4 40,000 + hero5 40,000 + hero6 40,000): bring the models toward their targets (every planned asset's model counts as this candidate holds it), or main raises the scene's allowance with workflow_asset_plan"
  assert.deepEqual(failed.asset.scene, { tris: 240000, decodedMB: 0, allowance: { tris: 150000, decodedMB: 128 },
    parts: heroes.map((hero) => ({ id: hero.id, file: hero.file, instances: 1, source: "measured", tris: 40000, decodedMB: 0 })), failures: [over] })
  assert.equal(observedFailure(failed), true, "a scene over its allowance authorizes a repair")
  assert.deepEqual(assetFailures(failed), [`The scene failed: ${over}`])
  assert.match(assetTable(failed.asset), new RegExp(`\n- scene: FAILS: the scene's triangles 240,000 are over`))

  // One hero selected, the other five not built yet: they count at their frozen planned shares, labelled, never at a live manifest.
  const one = await plannedAssets(t, heroes, ["hero1"])
  assert.deepEqual(one.scene.others.hero2, { file: heroes[1].file, instances: 1, tris: 24999, decodedMB: all.targets.hero2.decodedMB })
  const heavy = await reviewCheckTask(t, { command: "true", assets: one, files: { [heroes[0].file]: model(40000) } })
  const alone = await createReviewChecks({ store: heavy.store }).execute(heavy.review.id, "test")
  assert.deepEqual([alone.status, alone.asset.scene.tris, alone.asset.scene.failures], ["failed", 164995,
    ["the scene's triangles 164,995 are over its frozen allowance of 150,000 (hero1 40,000 + 124,995 planned for 5 assets not built yet): bring the models toward their targets (every planned asset's model counts as this candidate holds it), or main raises the scene's allowance with workflow_asset_plan"]])
  assert.deepEqual(alone.asset.scene.parts[1], { id: "hero2", file: heroes[1].file, instances: 1, source: "planned", tris: 24999, decodedMB: all.targets.hero2.decodedMB,
    reason: `not built yet: the candidate has no model file at ${heroes[1].file}` })
  const light = await reviewCheckTask(t, { command: "true", assets: one, files: { [heroes[0].file]: model(24000) } })
  const within = await createReviewChecks({ store: light.store }).execute(light.review.id, "test")
  assert.deepEqual([within.status, within.asset.scene.tris, within.asset.scene.failures], ["passed", 148995, []])
  assert.match(assetTable(within.asset), /\n- scene: 148,995 of 150,000 triangles, [\d.]+ of 128 MB decoded\n  hero1 24,000 measured; hero2 24,999 planned, not built yet; hero3 24,999 planned, not built yet; [^\n]+$/)
})

// Six heroes of 1 m at base phase: each aims at 15,000 triangles with a 30,000 ceiling, in a 150,000-triangle scene.
const BASE_HEROES = Array.from({ length: 6 }, (_, index) => ({ id: `hero${index}`, file: `src/api/models/hero${index}.glb`, role: "hero", size_m: 1 }))
const heroModel = (triangles) => partsModel([{ name: "Body", triangles, size: [1, 1, 1] }])

test("the scene counts the other assets' models as measured: six 30,000-triangle heroes already at the base fail one selected hero at 180,000 against 150,000", async (t) => {
  const one = await plannedAssets(t, BASE_HEROES, ["hero0"])
  assert.deepEqual([one.targets.hero0.tris, one.targets.hero0.ceiling.tris, one.scene.planned.tris, one.scene.allowance.tris], [15000, 30000, 90000, 150000])
  const { store, review } = await reviewCheckTask(t, { command: "true", assets: one, baseFiles: Object.fromEntries(BASE_HEROES.map((hero) => [hero.file, heroModel(30000)])) })
  const result = await createReviewChecks({ store }).execute(review.id, "test")
  assert.deepEqual([result.status, result.failureKind, result.asset.files[0].failures], ["failed", "asset", []], "hero0 is within its own ceiling")
  assert.deepEqual(result.asset.scene, { tris: 180000, decodedMB: 0, allowance: { tris: 150000, decodedMB: 128 },
    parts: BASE_HEROES.map((hero) => ({ id: hero.id, file: hero.file, instances: 1, source: "measured", tris: 30000, decodedMB: 0 })),
    failures: ["the scene's triangles 180,000 are over its frozen allowance of 150,000 (hero0 30,000 + hero1 30,000 + hero2 30,000 + hero3 30,000 + hero4 30,000 + hero5 30,000): bring the models toward their targets (every planned asset's model counts as this candidate holds it), or main raises the scene's allowance with workflow_asset_plan"] })
  assert.match(assetTable(result.asset), /\n- scene: FAILS: the scene's triangles 180,000 [^\n]+\n  hero0 30,000 measured; hero1 30,000 measured; [^\n]+hero5 30,000 measured$/)
})

test("another asset's model counts as the candidate holds it, and only one not built yet counts at its plan, labelled", async (t) => {
  const three = BASE_HEROES.slice(0, 3)
  const assets = await plannedAssets(t, three, ["hero0"], { scene: { tris: 60000, decodedMB: 128 } })
  assert.deepEqual([assets.targets.hero0.tris, assets.scene.others.hero2.tris], [15000, 15000])
  const baseFiles = { [three[0].file]: heroModel(20000), [three[1].file]: heroModel(30000) }
  // At the base: 20,000 + 30,000 measured, and 15,000 planned for hero2, which has no model yet: over 60,000.
  const unchanged = await reviewCheckTask(t, { command: "true", assets, baseFiles })
  const over = await createReviewChecks({ store: unchanged.store }).execute(unchanged.review.id, "test")
  assert.deepEqual([over.status, over.asset.scene.tris, over.asset.scene.failures], ["failed", 65000,
    [`the scene's triangles 65,000 are over its frozen allowance of 60,000 (hero1 30,000 + hero0 20,000 + 15,000 planned for 1 asset not built yet): bring the models toward their targets (every planned asset's model counts as this candidate holds it), or main raises the scene's allowance with workflow_asset_plan`]])
  // The candidate rewrites hero1 at 10,000: the gate measures the candidate's file, not the base's or a plan.
  const edited = await reviewCheckTask(t, { command: "true", assets, baseFiles, files: { [three[1].file]: heroModel(10000) } })
  const within = await createReviewChecks({ store: edited.store }).execute(edited.review.id, "test")
  assert.deepEqual([within.status, within.asset.scene.tris, within.asset.scene.failures], ["passed", 45000, []])
  assert.deepEqual(within.asset.scene.parts, [
    { id: "hero0", file: three[0].file, instances: 1, source: "measured", tris: 20000, decodedMB: 0 },
    { id: "hero1", file: three[1].file, instances: 1, source: "measured", tris: 10000, decodedMB: 0 },
    { id: "hero2", file: three[2].file, instances: 1, source: "planned", tris: 15000, decodedMB: assets.scene.others.hero2.decodedMB, reason: `not built yet: the candidate has no model file at ${three[2].file}` },
  ])
  assert.match(assetTable(within.asset), /\n- scene: 45,000 of 60,000 triangles, [\d.]+ of 128 MB decoded\n  hero0 20,000 measured; hero1 10,000 measured; hero2 15,000 planned, not built yet$/)
})

test("another asset's model that exists but cannot be measured blocks the scene's check, never counted at its plan", async (t) => {
  const three = BASE_HEROES.slice(0, 3)
  const assets = await plannedAssets(t, three, ["hero0"])
  const { store, review } = await reviewCheckTask(t, { command: "true", assets, baseFiles: { [three[0].file]: heroModel(1000), [three[1].file]: "not a model", [`${three[2].file}/inner.txt`]: "a folder" } })
  const result = await createReviewChecks({ store }).execute(review.id, "test")
  assert.deepEqual([result.status, result.failureKind, result.asset.files[0].failures, result.asset.scene.tris, result.asset.scene.decodedMB], ["failed", "asset", [], null, null])
  assert.deepEqual(result.asset.scene.parts.map((part) => [part.id, part.source, part.tris]), [["hero0", "measured", 1000], ["hero1", "unmeasured", null], ["hero2", "unmeasured", null]])
  assert.deepEqual(result.asset.scene.failures.map((line) => line.split(", so the scene's sum is unchecked: ")[0]), [
    `hero1's model ${three[1].file} counts in the scene but cannot be measured`, `hero2's model ${three[2].file} counts in the scene but cannot be measured`])
  assert.match(result.asset.scene.failures[1], /unchecked: src\/api\/models\/hero2\.glb on the candidate is not a regular file\. Make it a measurable model the gate reads, or remove it$/)
  assert.match(assetFailures(result).join("\n"), /^The scene failed: hero1's model [^\n]+ cannot be measured, so the scene's sum is unchecked: not measurable: /)
})

test("many unmeasurable other models stay within the record's lines: ten say why, the rest are named on one line", async () => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-asset-unmeasured-")))
  try {
    await writeFile(path.join(directory, "plane.glb"), plane())
    const others = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`junk${index}`, { file: `junk${index}.glb`, instances: 1, tris: 100, decodedMB: 0 }]))
    for (const other of Object.values(others)) await writeFile(path.join(directory, other.file), "not a model")
    const result = await assetGate(directory, { manifestSha: "c".repeat(64), targets: { plane: PLANE }, files: { plane: "plane.glb" }, scene: { allowance: { tris: 150000, decodedMB: 128 }, others } })
    assert.deepEqual([result.verdict, result.scene.tris, result.scene.failures.length], ["failed", null, 11])
    assert.equal(result.scene.failures[10], "2 more models count in the scene but cannot be measured either: junk10.glb, junk11.glb")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("the scene's other measurements are reused with the record on the same candidate, and measured again by other measuring code", async (t) => {
  const notStarted = () => Promise.reject(Object.assign(new Error("the command was not started"), { code: "NUREL_COMMAND_NOT_STARTED" }))
  const assets = await plannedAssets(t, BASE_HEROES.slice(0, 2), ["hero0"])
  for (const reader of ["same", "0".repeat(16)]) {
    const { store, review, folder } = await reviewCheckTask(t, { command: "true", assets, baseFiles: { [BASE_HEROES[0].file]: heroModel(1000), [BASE_HEROES[1].file]: heroModel(2000) } })
    await assert.rejects(createReviewChecks({ store, run: notStarted }).execute(review.id, "test"), /not started/)
    const first = await folder.read("test.json")
    assert.deepEqual(first.asset.scene.parts.map((part) => [part.source, part.tris]), [["measured", 1000], ["measured", 2000]])
    const marked = { ...first.asset, reader: reader === "same" ? first.asset.reader : reader, scene: { ...first.asset.scene, parts: first.asset.scene.parts.map((part) => ({ ...part, reason: "marker" })) } }
    await folder.write("test.json", { ...first, asset: marked })
    const next = await createReviewChecks({ store }).execute(review.id, "test")
    assert.equal(next.status, "passed")
    assert.deepEqual(next.asset, reader === "same" ? marked : first.asset, reader === "same" ? "reused, not read again" : "other measuring code: measured again")
  }
})

test("the scene's triangles count each model's instances, and its decoded texture once per model, against the frozen allowance", async (t) => {
  const crate = { id: "crate", file: "src/api/models/crate.glb", role: "prop", size_m: 1, instances: 3 }
  const barrel = { id: "barrel", file: "src/api/models/barrel.glb", role: "prop", size_m: 1 }
  const assets = await plannedAssets(t, [crate, barrel], ["crate", "barrel"], { scene: { tris: 150000, decodedMB: 1 } })
  // Each 350 px texture decodes to 0.62 MB, within its 0.67 MB ceiling; the two pass the 1 MB scene.
  const model = (name) => partsModel([{ name, triangles: 100, size: [1, 1, 1] }], { images: [png(350, 350)] })
  const { store, review } = await reviewCheckTask(t, { command: "true", assets, files: { [crate.file]: model("Crate"), [barrel.file]: model("Barrel") } })
  const result = await createReviewChecks({ store }).execute(review.id, "test")
  assert.deepEqual(result.asset.files.map((file) => file.failures), [[], []])
  assert.deepEqual([result.status, result.asset.scene.tris, result.asset.scene.decodedMB], ["failed", 3 * 100 + 100, result.asset.files[0].stats.decodedMB + result.asset.files[1].stats.decodedMB])
  assert.deepEqual(result.asset.scene.failures, ["the scene's decoded texture 1.2 MB is over its frozen allowance of 1 MB: use smaller or fewer textures"])
})

test("mover pivots, axes and bounds are glTF model space: a mover under a translated, rotated parent hinge is found, and its placement counts in the size", async () => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-asset-frame-")))
  try {
    // Body is a 1 m cube at the origin. Flap, a 2 m wide panel along its own x, hangs under Hinge,
    // which sits 3 m up (glTF y is up) turned 90° about z: in model space the flap spans y 2 to 4.
    const box = (size) => ({ componentType: 5126, type: "VEC3", count: 8, min: size.map((value) => -value / 2), max: size.map((value) => value / 2) })
    await mkdir(path.join(directory, "models"))
    await writeFile(path.join(directory, "models/door.glb"), glb({ asset: { version: "2.0" }, scenes: [{ nodes: [0, 1] }],
      nodes: [{ name: "Body", mesh: 0 }, { name: "Hinge", translation: [0, 3, 0], rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2], children: [2] }, { name: "Flap", mesh: 1 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 2 }] }, { primitives: [{ attributes: { POSITION: 1 }, indices: 2 }] }],
      accessors: [box([1, 1, 1]), box([2, 0.1, 0.5]), { componentType: 5123, type: "SCALAR", count: 36 }] }))
    const door = target({ id: "door", role: "prop", size_m: 4.5, movers: [{ name: "Flap", pivot: [0, 3, 0], axis: "z" }] })
    const result = await assetGate(directory, { manifestSha: "c".repeat(64), targets: { door }, files: { door: "models/door.glb" } })
    const [measured] = result.files
    assert.deepEqual([result.verdict, measured.failures], ["passed", []], "found under its parent, and 4.5 m tall with the hinge's placement")
    assert.deepEqual([measured.stats.bounds.min, measured.stats.bounds.max].map((corner) => corner.map((value) => Math.round(value * 1000) / 1000)), [[-0.5, -0.5, -0.5], [0.5, 4, 0.5]])
    assert.match(measured.findings[1], /^size 4\.5 m \(frozen 4\.5 m\); movers Flap found$/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("the asset check measures in the gate's turn and inside its machine slot, like a command: nothing is decided before the slot", async (t) => {
  const { store, review, folder } = await reviewCheckTask(t, { command: "false", assets: frozenAssets({ plane: PLANE }), files: { "src/api/models/plane.glb": plane([{ name: "Body", triangles: 3000, size: [8, 2, 6] }]) } })
  const events = []
  const machine = { slot: async (options) => {
    events.push(["slot", options.command, options.heavy, (await inspectTestGates(store)).map((claim) => claim.state), await folder.read("test.json")])
    return { release: async () => { events.push(["release"]) } }
  } }
  const result = await createReviewChecks({ store, machine, run: () => assert.fail("an asset failure runs no command") }).execute(review.id, "test")
  assert.deepEqual([result.status, result.failureKind], ["failed", "asset"])
  assert.deepEqual(events, [["slot", "false", true, ["waiting"], undefined], ["release"]], "first in line at the test gate, the slot taken, then measured and recorded")
  assert.deepEqual(await inspectTestGates(store), [], "the claim left the gate")
})

test("a check asked again on the same candidate reuses its measured asset evidence while the measuring code is the same, and measures again otherwise", async (t) => {
  const notStarted = () => Promise.reject(Object.assign(new Error("the command was not started"), { code: "NUREL_COMMAND_NOT_STARTED" }))
  for (const reader of ["same", "0".repeat(16)]) {
    const { store, review, folder } = await reviewCheckTask(t, { command: "true", assets: frozenAssets({ plane: PLANE }), files: { "src/api/models/plane.glb": plane() } })
    await assert.rejects(createReviewChecks({ store, run: notStarted }).execute(review.id, "test"), /not started/)
    const first = await folder.read("test.json")
    assert.deepEqual([first.status, first.failureKind, first.asset.verdict], ["failed", "not-started", "passed"])
    assert.match(first.asset.reader, /^[a-f0-9]{16}$/)
    // A marker only the stored evidence holds shows whether the next attempt measured again.
    const marked = { ...first.asset, reader: reader === "same" ? first.asset.reader : reader, files: first.asset.files.map((file) => ({ ...file, findings: [...file.findings, "marker"] })) }
    await folder.write("test.json", { ...first, asset: marked })
    const next = await createReviewChecks({ store }).execute(review.id, "test")
    assert.equal(next.status, "passed")
    assert.deepEqual(next.asset, reader === "same" ? marked : first.asset, reader === "same" ? "reused, not parsed again" : "other measuring code: measured again")
  }
})

test("one gate reads its models four at a time and at most 256 MB in all; a model past that is not read and fails with the numbers", async () => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-asset-bytes-")))
  try {
    // Four sparse 64 MB files (no disk used) spend the budget; the small model after them is not read.
    const files = { a: "a.glb", b: "b.glb", c: "c.glb", d: "d.glb", plane: "plane.glb" }
    for (const name of ["a", "b", "c", "d"]) {
      await writeFile(path.join(directory, files[name]), "")
      await truncate(path.join(directory, files[name]), 64 * 1024 * 1024)
    }
    await writeFile(path.join(directory, files.plane), plane())
    const result = await assetGate(directory, { manifestSha: "c".repeat(64), targets: Object.fromEntries(Object.keys(files).map((id) => [id, target({ id })])), files })
    assert.deepEqual(result.files.slice(0, 4).map((file) => file.failures[0].split(":")[0]), ["not measurable", "not measurable", "not measurable", "not measurable"], "read, and no model")
    assert.deepEqual([result.verdict, result.files[4].stats, result.files[4].failures], ["failed", null,
      [`not read: the models before it take 256 of the 256 MB one gate reads, with no room for its ${Math.ceil(plane().length / 1024)} KB; make the models smaller or freeze fewer per task`]])
    // The scene's other models share the same budget: one past it is not read, and blocks the scene's sum.
    await writeFile(path.join(directory, "other.glb"), plane())
    const scene = { allowance: { tris: 150000, decodedMB: 128 }, others: { other: { file: "other.glb", instances: 1, tris: 1000, decodedMB: 1 } } }
    const four = Object.fromEntries(Object.entries(files).slice(0, 4))
    const withScene = await assetGate(directory, { manifestSha: "c".repeat(64), targets: Object.fromEntries(Object.keys(four).map((id) => [id, target({ id })])), files: four, scene })
    assert.deepEqual([withScene.scene.parts[4].source, withScene.scene.tris], ["unmeasured", null])
    assert.equal(withScene.scene.failures[0], `other's model other.glb counts in the scene but cannot be measured, so the scene's sum is unchecked: not read: the models before it take 256 of the 256 MB one gate reads, with no room for its ${Math.ceil(plane().length / 1024)} KB; make the models smaller. Make it a measurable model the gate reads, or remove it`)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("a task without frozen assets keeps its gate identity and record byte-identical: no asset gate, no asset record, no reviewer table", async (t) => {
  const { store, review, task } = await reviewCheckTask(t, { command: "true" })
  const identity = reviewCheckIdentity(task, review, "test")
  assert.deepEqual(Object.keys(identity), ["version", "reviewID", "taskID", "snapshotDigest", "kind", "directory", "candidate", "base", "artifacts", "command", "commandHash"])
  assert.equal("assets" in task.snapshot, false)
  const result = await createReviewChecks({ store }).execute(review.id, "test")
  assert.deepEqual(Object.keys(result).filter((key) => /asset/i.test(key)), [])
  assert.equal(result.status, "passed")
})

test("L54 + S167 + S175 + S185: candidate-wide asset policy blocks unplanned, undecided, and >256-file candidates (even via bash/copy or forged .asset.json), accepts used/declined/no-match/bespoke/scene-only candidates, and notes embedded Godot meshes", async (t) => {
  const carTarget = target({ id: "car", role: "hero", size_m: 4, tris: 4000, prims: 4, decodedMB: 4, ceiling: { tris: 8000, prims: 8, decodedMB: 8 }, movers: [] })
  const pedTarget = target({ id: "pedestrian", role: "character", size_m: 1.75, tris: 4000, prims: 4, decodedMB: 4, ceiling: { tris: 8000, prims: 8, decodedMB: 8 }, movers: [] })
  const carBytes = plane([{ name: "Body", triangles: 200, size: [1.8, 1.4, 4.0] }])
  const pedBytes = plane([{ name: "Body", triangles: 200, size: [0.5, 1.75, 0.4] }])
  const sha = (bytes) => createHash("sha256").update(bytes).digest("hex")

  // 1. S175 exact loophole: NO frozen assets, candidate adds src/api/models/car.glb directly -> refused before running any command!
  const unplanned = await reviewCheckTask(t, {
    assetPolicy: true,
    command: "true",
    files: { "src/api/models/car.glb": carBytes },
  })
  const unplannedResult = await createReviewChecks({ store: unplanned.store, run: () => assert.fail("unplanned model must fail before running test command") }).execute(unplanned.review.id, "test")
  assert.deepEqual([unplannedResult.status, unplannedResult.failureKind, unplannedResult.asset.verdict], ["failed", "asset", "failed"])
  assert.equal(unplannedResult.asset.files[0].file, "src/api/models/car.glb")
  assert.equal(unplannedResult.asset.files[0].disposition, "unplanned")
  assert.equal(unplannedResult.asset.files[0].kind, "vehicle")
  assert.match(unplannedResult.asset.files[0].failures[0], /plan it with workflow_asset_plan, then workflow_asset_find/)
  assert.match(unplannedResult.asset.embeddedMeshes, /not checked/)
  assert.equal(observedFailure(unplannedResult), true)
  // Tampered receipt claiming unplanned file passed must fail validation closed.
  const identity = reviewCheckIdentity(unplanned.task, unplanned.review, "test")
  const tampered = { ...unplannedResult, status: "passed", failureKind: undefined, asset: { ...unplannedResult.asset, verdict: "passed", files: [{ ...unplannedResult.asset.files[0], failures: [] }] } }
  assert.throws(() => validateReviewCheck(tampered, identity), /Damaged|invalid/i)

  // 2. Generic filename (actor_01.glb) interpreted through task brief under assetPolicy -> refused as unplanned character.
  const generic = await reviewCheckTask(t, {
    assetPolicy: true,
    title: "Add walking pedestrian",
    prompt: "Place the pedestrian in the city street.",
    command: "true",
    files: { "src/api/models/actor_01.glb": pedBytes },
  })
  const genericResult = await createReviewChecks({ store: generic.store, run: () => assert.fail("should fail before command") }).execute(generic.review.id, "test")
  assert.deepEqual([genericResult.status, genericResult.asset.files[0].disposition, genericResult.asset.files[0].kind], ["failed", "unplanned", "character"])

  // 3. Frozen car with NO decision — even with a forged candidate-written .asset.json sidecar — is refused (undecided).
  const forged = await reviewCheckTask(t, {
    assetPolicy: true,
    command: "true",
    assets: frozenAssets({ car: carTarget }),
    files: {
      "src/api/models/car.glb": carBytes,
      "src/api/models/car.glb.asset.json": JSON.stringify({ route: "find", id: "car", candidate: "kenney/forged", model: { sha256: sha(carBytes) } }),
    },
  })
  const forgedResult = await createReviewChecks({ store: forged.store, run: () => assert.fail("forged sidecar must not bypass decision check") }).execute(forged.review.id, "test")
  assert.deepEqual([forgedResult.status, forgedResult.failureKind, forgedResult.asset.files[0].disposition], ["failed", "asset", "undecided"])
  assert.match(forgedResult.asset.files[0].failures[0], /workflow_asset_find/)

  // 4. Frozen car with authoritative recordAssetUsed matching exact bytes -> passes with disposition "used".
  const used = await reviewCheckTask(t, {
    assetPolicy: true,
    command: "true",
    assets: frozenAssets({ car: carTarget }),
    files: { "src/api/models/car.glb": carBytes },
  })
  await recordAssetUsed({ workspace: used.workspace, target: carTarget, file: "src/api/models/car.glb", candidate: "kenney/car-sedan", modelSha256: sha(carBytes) })
  const usedResult = await createReviewChecks({ store: used.store }).execute(used.review.id, "test")
  assert.deepEqual([usedResult.status, usedResult.asset.verdict, usedResult.asset.files[0].disposition, usedResult.asset.files[0].candidate], ["passed", "passed", "used", "kenney/car-sedan"])
  assert.match(assetTable(usedResult.asset), /used: kenney\/car-sedan/)
  assert.match(assetTable(usedResult.asset), /embedded Godot meshes: not checked/)

  // 5. Frozen car with recordAssetUsed whose bytes were later overwritten with different bytes -> refused!
  const swapped = await reviewCheckTask(t, {
    assetPolicy: true,
    command: "true",
    assets: frozenAssets({ car: carTarget }),
    files: { "src/api/models/car.glb": carBytes },
  })
  await recordAssetUsed({ workspace: swapped.workspace, target: carTarget, file: "src/api/models/car.glb", candidate: "kenney/car-sedan", modelSha256: "f".repeat(64) })
  const swappedResult = await createReviewChecks({ store: swapped.store, run: () => assert.fail("byte swap must fail before command") }).execute(swapped.review.id, "test")
  assert.deepEqual([swappedResult.status, swappedResult.asset.files[0].disposition], ["failed", "undecided"])
  assert.match(swappedResult.asset.files[0].failures[0], /do not match the imported catalogue model/)

  // 6. Frozen car with candidates awaiting decision -> refused; after none_fit rejection -> passes with disposition "declined".
  const pending = await reviewCheckTask(t, {
    assetPolicy: true,
    command: "true",
    assets: frozenAssets({ car: carTarget }),
    files: { "src/api/models/car.glb": carBytes },
  })
  await recordFindOutcome({
    workspace: pending.workspace,
    target: carTarget,
    file: "src/api/models/car.glb",
    query: "retro car",
    ranked: [{ entry: { provider: "kenney", id: "car-sedan", title: "Sedan", revision: "1" } }],
    look: { verdicts: { A: "fits" } },
  })
  const pendingResult = await createReviewChecks({ store: pending.store, run: () => assert.fail("pending shortlist must fail before command") }).execute(pending.review.id, "test")
  assert.deepEqual([pendingResult.status, pendingResult.asset.files[0].disposition], ["failed", "undecided"])
  assert.match(pendingResult.asset.files[0].failures[0], /awaiting a decision/)

  const declined = await reviewCheckTask(t, {
    assetPolicy: true,
    command: "true",
    assets: frozenAssets({ car: carTarget }),
    files: { "src/api/models/car.glb": carBytes },
  })
  await recordFindOutcome({
    workspace: declined.workspace,
    target: carTarget,
    file: "src/api/models/car.glb",
    query: "retro car",
    ranked: [{ entry: { provider: "kenney", id: "car-sedan", title: "Sedan", revision: "1" } }],
    look: { verdicts: { A: "fits" } },
  })
  await recordAssetRejection({ workspace: declined.workspace, target: carTarget, file: "src/api/models/car.glb", reason: "A (kenney/car-sedan): doors are fused shut" })
  const declinedResult = await createReviewChecks({ store: declined.store }).execute(declined.review.id, "test")
  assert.deepEqual([declinedResult.status, declinedResult.asset.files[0].disposition, declinedResult.asset.files[0].declined], ["passed", "declined", "A (kenney/car-sedan): doors are fused shut"])

  // 7. S183: completed zero-match Find (outcome: "no-match") passes with disposition "no-match".
  const noMatch = await reviewCheckTask(t, {
    assetPolicy: true,
    command: "true",
    assets: frozenAssets({ car: carTarget }),
    files: { "src/api/models/car.glb": carBytes },
  })
  await recordFindOutcome({ workspace: noMatch.workspace, target: carTarget, file: "src/api/models/car.glb", query: "retro car", ranked: [] })
  const noMatchResult = await createReviewChecks({ store: noMatch.store }).execute(noMatch.review.id, "test")
  assert.deepEqual([noMatchResult.status, noMatchResult.asset.files[0].disposition], ["passed", "no-match"])

  // 8. S167 mixed task: frozen + approved pedestrian alongside an unplanned car in the same candidate -> refused!
  const mixed = await reviewCheckTask(t, {
    assetPolicy: true,
    command: "true",
    assets: frozenAssets({ pedestrian: pedTarget }),
    files: { "src/api/models/pedestrian.glb": pedBytes, "src/api/models/car.glb": carBytes },
  })
  await recordAssetUsed({ workspace: mixed.workspace, target: pedTarget, file: "src/api/models/pedestrian.glb", candidate: "quaternius/pedestrian", modelSha256: sha(pedBytes) })
  const mixedResult = await createReviewChecks({ store: mixed.store, run: () => assert.fail("unplanned car must fail before command") }).execute(mixed.review.id, "test")
  assert.equal(mixedResult.status, "failed")
  assert.deepEqual(mixedResult.asset.files.map((item) => [item.file, item.disposition]), [
    ["src/api/models/pedestrian.glb", "used"],
    ["src/api/models/car.glb", "unplanned"],
  ])

  // 9. Scene-only task touching no GLB (even with preexisting base car.glb) + bespoke terrain GLB both pass, with embedded Godot scene noted as not checked.
  const sceneOnly = await reviewCheckTask(t, {
    assetPolicy: true,
    command: "true",
    baseFiles: { "models/car.glb": carBytes },
    files: { "src/api/scenes/street.tscn": "[gd_scene format=3]\n", "src/api/models/terrain.glb": carBytes },
  })
  const sceneOnlyResult = await createReviewChecks({ store: sceneOnly.store }).execute(sceneOnly.review.id, "test")
  assert.equal(sceneOnlyResult.status, "passed")
  assert.deepEqual(sceneOnlyResult.asset.files.map((item) => [item.file, item.disposition]), [["src/api/models/terrain.glb", "unrecognised"]])
  assert.match(sceneOnlyResult.asset.embeddedMeshes, /not checked.*src\/api\/scenes\/street\.tscn/)

  // 10. S185: 257 changed GLBs (256 bespoke terrain files + 1 covered zzz_car.glb as #257) cannot bypass the receipt cap.
  const manyFiles = Object.fromEntries(Array.from({ length: 256 }, (_, i) => [`src/api/models/terrain_${String(i + 1).padStart(3, "0")}.glb`, carBytes]))
  manyFiles["src/api/models/zzz_car.glb"] = carBytes
  const overflow = await reviewCheckTask(t, { assetPolicy: true, command: "true", files: manyFiles })
  const overflowResult = await createReviewChecks({ store: overflow.store, run: () => assert.fail("overflow + covered car must fail before command") }).execute(overflow.review.id, "test")
  assert.deepEqual([overflowResult.status, overflowResult.failureKind, overflowResult.asset.verdict], ["failed", "asset", "failed"])
  assert.equal(overflowResult.asset.files.length, 256, "receipt stays bounded to ASSET_FILES")
  assert.equal(overflowResult.asset.files[0].file, "src/api/models/zzz_car.glb", "covered unplanned model #257 is prioritized and named first")
  assert.equal(overflowResult.asset.files[0].disposition, "unplanned")
  assert.match(overflowResult.asset.files.at(-1).failures[0], /exceeds the gate limit of 256/)

  // 11. S185: oversize frozen model past MODEL_BYTES under policy fails without reading the file into memory.
  const oversizeDir = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-asset-oversize-")))
  try {
    await writeFile(path.join(oversizeDir, "car.glb"), "")
    await truncate(path.join(oversizeDir, "car.glb"), 65 * 1024 * 1024)
    const oversized = await assetGate(oversizeDir, { manifestSha: "c".repeat(64), targets: { car: carTarget }, files: { car: "car.glb" } }, { policy: true })
    assert.equal(oversized.verdict, "failed")
    assert.match(oversized.files[0].failures[0], /past the 64 MB the gate reads/)
  } finally {
    await rm(oversizeDir, { recursive: true, force: true })
  }

  // 12. S187: changing a nested glTF external buffer OR deleting a sibling buffer flags that glTF, without falsely flagging an unrelated glTF whose node name mentions the filename.
  const nestedBufGltf = JSON.stringify({ asset: { version: "2.0" }, buffers: [{ uri: "buffers/car.bin", byteLength: 4 }] })
  const unrelatedGltf = JSON.stringify({ asset: { version: "2.0" }, nodes: [{ name: "buffers/car.bin" }], buffers: [{ uri: "data:application/octet-stream;base64,AAAAAA==", byteLength: 4 }] })
  const nestedChange = await reviewCheckTask(t, {
    assetPolicy: true,
    command: "true",
    baseFiles: {
      "src/api/models/car.gltf": nestedBufGltf,
      "src/api/models/buffers/car.bin": Buffer.from([1, 2, 3, 4]),
      "src/api/models/other_car.gltf": unrelatedGltf,
    },
    files: { "src/api/models/buffers/car.bin": Buffer.from([9, 9, 9, 9]) },
  })
  const nestedResult = await createReviewChecks({ store: nestedChange.store, run: () => assert.fail("nested glTF buffer change must fail before command") }).execute(nestedChange.review.id, "test")
  assert.deepEqual(nestedResult.asset.files.map((item) => [item.file, item.disposition]), [["src/api/models/car.gltf", "unplanned"]])

  const siblingGltf = JSON.stringify({ asset: { version: "2.0" }, buffers: [{ uri: "car.bin", byteLength: 4 }] })
  const deletedBuf = await reviewCheckTask(t, {
    assetPolicy: true,
    command: "true",
    baseFiles: {
      "src/api/models/car.gltf": siblingGltf,
      "src/api/models/car.bin": Buffer.from([1, 2, 3, 4]),
    },
    files: { "src/api/models/car.bin": null },
  })
  const deletedResult = await createReviewChecks({ store: deletedBuf.store, run: () => assert.fail("deleted glTF buffer must fail before command") }).execute(deletedBuf.review.id, "test")
  assert.deepEqual(deletedResult.asset.files.map((item) => [item.file, item.disposition]), [["src/api/models/car.gltf", "unplanned"]])

  // 13. S191: a source/docs-only candidate (README.md, .js) with tracked .gltf files skips companion scanning and passes with empty files.
  const docsOnly = await reviewCheckTask(t, {
    assetPolicy: true,
    command: "true",
    baseFiles: { "src/api/models/car.gltf": siblingGltf, "src/api/models/car.bin": Buffer.from([1, 2, 3, 4]) },
    files: { "src/api/README.md": "# updated\n" },
  })
  const docsOnlyResult = await createReviewChecks({ store: docsOnly.store }).execute(docsOnly.review.id, "test")
  assert.equal(docsOnlyResult.status, "passed")
  assert.deepEqual(docsOnlyResult.asset.files, [])

  // 14. S194 + S197: uncommon (.dat) AND text-named (.txt) companion buffers trigger exact glTF URI resolution via the content-keyed blob index, and unscanned oversize .gltf fails closed.
  const datGltf = JSON.stringify({ asset: { version: "2.0" }, buffers: [{ uri: "car.dat", byteLength: 4 }] })
  const datChange = await reviewCheckTask(t, {
    assetPolicy: true,
    command: "true",
    baseFiles: { "src/api/models/car.gltf": datGltf, "src/api/models/car.dat": Buffer.from([1, 2, 3, 4]) },
    files: { "src/api/models/car.dat": Buffer.from([5, 6, 7, 8]) },
  })
  const datResult = await createReviewChecks({ store: datChange.store, run: () => assert.fail(".dat buffer change must fail before command") }).execute(datChange.review.id, "test")
  assert.deepEqual(datResult.asset.files.map((item) => [item.file, item.disposition]), [["src/api/models/car.gltf", "unplanned"]])

  const txtGltf = JSON.stringify({ asset: { version: "2.0" }, buffers: [{ uri: "car_verts.txt", byteLength: 4 }] })
  const txtChange = await reviewCheckTask(t, {
    assetPolicy: true,
    command: "true",
    baseFiles: { "src/api/models/car.gltf": txtGltf, "src/api/models/car_verts.txt": Buffer.from([1, 2, 3, 4]) },
    files: { "src/api/models/car_verts.txt": Buffer.from([9, 9, 9, 9]) },
  })
  const txtResult = await createReviewChecks({ store: txtChange.store, run: () => assert.fail(".txt glTF buffer change must fail before command") }).execute(txtChange.review.id, "test")
  assert.deepEqual(txtResult.asset.files.map((item) => [item.file, item.disposition]), [["src/api/models/car.gltf", "unplanned"]])
  // Cache persisted under workspace/.nurel/cache/gltf-refs.json keyed by Git blob OID.
  const cacheJson = JSON.parse(await readFile(path.join(txtChange.workspace, ".nurel", "cache", "gltf-refs.json"), "utf8"))
  assert.ok(Object.values(cacheJson.entries).some((uris) => uris.includes("car_verts.txt")), "glTF blob URI index should be persisted by blob OID")

  const bigScanDir = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-gltf-scan-cap-")))
  try {
    await runGit(bigScanDir, ["init", "-q"])
    await runGit(bigScanDir, ["config", "user.name", "Test"])
    await runGit(bigScanDir, ["config", "user.email", "test@example.com"])
    await mkdir(path.join(bigScanDir, ".nurel"), { recursive: true })
    // S199: commit an actual >64 MB blob so the immutable blob scan hits MODEL_BYTES; also test
    // malformed committed .gltf (must fail closed and never populate cache) and dirty checkout drift
    // (must still read the committed blob OID, not the working tree).
    const bigFile = path.join(bigScanDir, "huge.gltf")
    await writeFile(bigFile, "")
    await truncate(bigFile, 65 * 1024 * 1024)
    const bigOid = (await runGit(bigScanDir, ["hash-object", "-w", bigFile])).toString("utf8").trim()
    await rm(bigFile)
    await runGit(bigScanDir, ["update-index", "--add", "--cacheinfo", `100644,${bigOid},huge.gltf`])
    await writeFile(path.join(bigScanDir, "car.dat"), Buffer.from([1, 2, 3, 4]))
    await runGit(bigScanDir, ["add", "car.dat"])
    await runGit(bigScanDir, ["commit", "-qm", "base"])
    const base = (await runGit(bigScanDir, ["rev-parse", "HEAD"])).toString("utf8").trim()
    await writeFile(path.join(bigScanDir, "car.dat"), Buffer.from([9, 9, 9, 9]))
    await runGit(bigScanDir, ["add", "car.dat"])
    await runGit(bigScanDir, ["commit", "-qm", "change dat"])
    const head = (await runGit(bigScanDir, ["rev-parse", "HEAD"])).toString("utf8").trim()
    const capResult = await assetGate(bigScanDir, undefined, { workspace: bigScanDir, policy: true, baseCommit: base, candidateCommit: head })
    assert.equal(capResult.verdict, "failed")
    assert.match(capResult.files[0].failures[0], /could not check whether huge\.gltf references changed companion files/)

    // S199: malformed pre-existing committed .gltf fails closed when a companion changes and is NOT cached under its OID.
    await runGit(bigScanDir, ["rm", "-q", "--cached", "huge.gltf"])
    await writeFile(path.join(bigScanDir, "broken.gltf"), "{not valid json")
    await runGit(bigScanDir, ["add", "broken.gltf"])
    await runGit(bigScanDir, ["commit", "-qm", "broken gltf base"])
    const brokenBase = (await runGit(bigScanDir, ["rev-parse", "HEAD"])).toString("utf8").trim()
    await writeFile(path.join(bigScanDir, "car.dat"), Buffer.from([1, 1, 1, 1]))
    await runGit(bigScanDir, ["add", "car.dat"])
    await runGit(bigScanDir, ["commit", "-qm", "broken gltf companion change"])
    const brokenHead = (await runGit(bigScanDir, ["rev-parse", "HEAD"])).toString("utf8").trim()
    const brokenOid = (await runGit(bigScanDir, ["rev-parse", `${brokenHead}:broken.gltf`])).toString("utf8").trim()
    const brokenResult = await assetGate(bigScanDir, undefined, { workspace: bigScanDir, policy: true, baseCommit: brokenBase, candidateCommit: brokenHead })
    assert.equal(brokenResult.verdict, "failed")
    assert.match(brokenResult.files[0].failures[0], /could not read or parse committed \.gltf document/)
    const brokenCache = await readFile(path.join(bigScanDir, ".nurel", "cache", "gltf-refs.json"), "utf8").then(JSON.parse).catch(() => ({ entries: {} }))
    assert.equal(Object.hasOwn(brokenCache.entries ?? {}, brokenOid), false, "S199: parse failure must never be cached under blob OID")

    // S199: dirty working-tree corruption of a committed .gltf still reads the committed blob OID.
    await runGit(bigScanDir, ["rm", "-q", "broken.gltf"])
    await writeFile(path.join(bigScanDir, "car.gltf"), JSON.stringify({ asset: { version: "2.0" }, buffers: [{ uri: "car.dat", byteLength: 4 }] }))
    await runGit(bigScanDir, ["add", "car.gltf"])
    await runGit(bigScanDir, ["commit", "-qm", "valid gltf"])
    const validBase = (await runGit(bigScanDir, ["rev-parse", "HEAD"])).toString("utf8").trim()
    await writeFile(path.join(bigScanDir, "car.dat"), Buffer.from([7, 7, 7, 7]))
    await runGit(bigScanDir, ["add", "car.dat"])
    await runGit(bigScanDir, ["commit", "-qm", "mutate car.dat"])
    const validHead = (await runGit(bigScanDir, ["rev-parse", "HEAD"])).toString("utf8").trim()
    await writeFile(path.join(bigScanDir, "car.gltf"), "{corrupted working tree only")
    const driftResult = await assetGate(bigScanDir, undefined, { workspace: bigScanDir, policy: true, baseCommit: validBase, candidateCommit: validHead })
    assert.equal(driftResult.verdict, "failed")
    assert.deepEqual(driftResult.files.map((item) => [item.file, item.disposition]), [["car.gltf", "unplanned"]])
  } finally {
    await rm(bigScanDir, { recursive: true, force: true })
  }
})

test("L55 + S200: candidate asset gate verifies per-path variant digests, rejects missing/tampered/unplanned sibling variants, and accounts triangles per variant instance and decodedMB once per distinct model", async (t) => {
  const sha = (bytes) => createHash("sha256").update(bytes).digest("hex")
  const pedTarget = {
    id: "pedestrian", role: "character", phase: "base", size_m: 1.75, distance_m: 8, instances: 5, variants: 3,
    tris: 1000, prims: 4, decodedMB: 1, ceiling: { tris: 2000, prims: 8, decodedMB: 2 }, movers: [],
  }
  const pedAssets = {
    manifestSha: "b".repeat(64),
    targets: { pedestrian: pedTarget },
    files: { pedestrian: "src/api/models/pedestrian.glb" },
    variantFiles: { pedestrian: ["src/api/models/pedestrian.glb", "src/api/models/pedestrian_b.glb", "src/api/models/pedestrian_c.glb"] },
    scene: { allowance: { tris: 20000, decodedMB: 20 }, viewport: { width: 1280, height: 720, fov: 50 }, planned: { tris: 5000, decodedMB: 3 }, others: {} },
  }
  const modelA = partsModel([{ name: "body", triangles: 100, size: [1, 1.75, 1] }], { images: [png(64, 64)] })
  const modelB = partsModel([{ name: "body", triangles: 200, size: [1, 1.75, 1] }], { images: [png(64, 64)] })
  const modelC = partsModel([{ name: "body", triangles: 300, size: [1, 1.75, 1] }], { images: [png(64, 64)] })
  const oneTexMB = 64 * 64 * 4 / (1024 * 1024)

  // 1. All 3 same-kit variants imported with distinct digests -> passes; scene charges 2*300 + 2*200 + 1*100 = 1100 tris and 3 * oneTexMB decoded.
  const okRun = await reviewCheckTask(t, {
    assetPolicy: true,
    command: "true",
    assets: pedAssets,
    files: {
      "src/api/models/pedestrian.glb": modelA,
      "src/api/models/pedestrian_b.glb": modelB,
      "src/api/models/pedestrian_c.glb": modelC,
    },
  })
  await recordAssetUsed({ workspace: okRun.workspace, target: pedTarget, file: "src/api/models/pedestrian.glb", candidate: "kenney/mini-characters/male-b", kit: "kenney/mini-characters", modelSha256: sha(modelA) })
  await recordAssetUsed({ workspace: okRun.workspace, target: pedTarget, file: "src/api/models/pedestrian.glb", outputFile: "src/api/models/pedestrian_b.glb", candidate: "kenney/mini-characters/female-a", kit: "kenney/mini-characters", modelSha256: sha(modelB) })
  await recordAssetUsed({ workspace: okRun.workspace, target: pedTarget, file: "src/api/models/pedestrian.glb", outputFile: "src/api/models/pedestrian_c.glb", candidate: "kenney/mini-characters/male-c", kit: "kenney/mini-characters", modelSha256: sha(modelC) })
  const okGate = await assetGate(okRun.review.directory, pedAssets, {
    workspace: okRun.workspace,
    policy: true,
    baseCommit: okRun.review.base.commit,
    candidateCommit: okRun.review.candidate.commit,
  })
  assert.equal(okGate.verdict, "passed")
  assert.deepEqual(okGate.files.map((item) => [item.file, item.disposition, item.candidate]), [
    ["src/api/models/pedestrian.glb", "used", "kenney/mini-characters/male-b"],
    ["src/api/models/pedestrian_b.glb", "used", "kenney/mini-characters/female-a"],
    ["src/api/models/pedestrian_c.glb", "used", "kenney/mini-characters/male-c"],
  ])
  assert.equal(okGate.scene.tris, 2 * 300 + 2 * 200 + 1 * 100, "S200: 5 instances distributed heaviest-first across 3 distinct variants")
  const perFileDecoded = okGate.files[0].stats.decodedMB
  assert.ok(perFileDecoded > oneTexMB, "64×64 RGBA texture with mipmaps counts > raw RGBA")
  assert.ok(Math.abs(okGate.scene.decodedMB - 3 * perFileDecoded) < 1e-6, "S200: decoded texture charged once per distinct variant file")

  // 1b. L59 #2: for `used` catalogue imports that pass measured checks, vision confirmation is
  // advisory (recorded in findings, never failing the gate).
  const { prepareConfirmation, recordConfirmation } = await import("../src/asset-confirm.js")
  const failRubric = "RUBRIC silhouette: fail — blocky placeholder shape\nRUBRIC proportions: pass — human proportions\nRUBRIC style: pass — matches street style\nRUBRIC verdict: fail — blocky silhouette"
  const passRubric = "RUBRIC silhouette: pass — clear walking figure\nRUBRIC proportions: pass — coherent proportions\nRUBRIC style: pass — matches street style\nRUBRIC verdict: pass — looks good"
  const prepUseB = await prepareConfirmation({ workspace: okRun.workspace, target: pedTarget, output: { path: "src/api/models/pedestrian_b.glb" }, model: { sha256: sha(modelB) }, files: [], route: "use", candidate: "kenney/mini-characters/female-a" })
  await recordConfirmation({ workspace: okRun.workspace, prepared: prepUseB, description: failRubric, route: "use", candidate: "kenney/mini-characters/female-a" })
  const advisoryGate = await assetGate(okRun.review.directory, pedAssets, {
    workspace: okRun.workspace,
    policy: true,
    baseCommit: okRun.review.base.commit,
    candidateCommit: okRun.review.candidate.commit,
  })
  assert.equal(advisoryGate.verdict, "passed", "L59 #2: advisory vision note never fails a measured catalogue import")
  assert.ok(advisoryGate.files[1].findings.some((line) => /advisory visual check/.test(line)))

  // 1c. L59 #2 + S210 + S219 + S223: for from-scratch Blender models (`declined`), visual failures
  // stay blocking per path, invalidate stale passing broker receipts, and recover cleanly with a valid receipt.
  const scratchRun = await reviewCheckTask(t, {
    assetPolicy: true,
    command: "true",
    assets: pedAssets,
    files: {
      "src/api/models/pedestrian.glb": modelA,
      "src/api/models/pedestrian_b.glb": modelB,
      "src/api/models/pedestrian_c.glb": modelC,
    },
  })
  await recordFindOutcome({ workspace: scratchRun.workspace, target: pedTarget, file: "src/api/models/pedestrian.glb", query: "pedestrian", ranked: [] })
  await recordAssetRejection({ workspace: scratchRun.workspace, target: pedTarget, file: "src/api/models/pedestrian.glb", reason: "No stylized walkers matched our target rig" })
  const prepScratchA = await prepareConfirmation({ workspace: scratchRun.workspace, target: pedTarget, output: { path: "src/api/models/pedestrian.glb" }, model: { sha256: sha(modelA) }, files: [], route: "blender" })
  const prepScratchB = await prepareConfirmation({ workspace: scratchRun.workspace, target: pedTarget, output: { path: "src/api/models/pedestrian_b.glb" }, model: { sha256: sha(modelB) }, files: [], route: "blender" })
  const prepScratchC = await prepareConfirmation({ workspace: scratchRun.workspace, target: pedTarget, output: { path: "src/api/models/pedestrian_c.glb" }, model: { sha256: sha(modelC) }, files: [], route: "blender" })
  await recordConfirmation({ workspace: scratchRun.workspace, prepared: prepScratchA, description: passRubric, route: "blender" })
  await recordConfirmation({ workspace: scratchRun.workspace, prepared: prepScratchB, description: passRubric, route: "blender" })
  await recordConfirmation({ workspace: scratchRun.workspace, prepared: prepScratchC, description: passRubric, route: "blender" })
  const brokerPassed = await createReviewChecks({ store: scratchRun.store }).execute(scratchRun.review.id, "test")
  assert.equal(brokerPassed.status, "passed")
  await recordConfirmation({ workspace: scratchRun.workspace, prepared: prepScratchB, description: failRubric, route: "blender" })
  const brokerRefused = await createReviewChecks({ store: scratchRun.store, run: () => assert.fail("failed scratch confirmation must block before command") }).execute(scratchRun.review.id, "test")
  assert.deepEqual([brokerRefused.status, brokerRefused.failureKind], ["failed", "asset"])
  assert.match(brokerRefused.asset.files[1].failures[0], /visual confirmation failed for pedestrian \(src\/api\/models\/pedestrian_b\.glb\)/)
  // S223: recovering with a passing confirmation publishes a valid receipt that reloads cleanly.
  await recordConfirmation({ workspace: scratchRun.workspace, prepared: prepScratchB, description: passRubric, route: "blender" })
  const brokerRecovered = await createReviewChecks({ store: scratchRun.store }).execute(scratchRun.review.id, "test")
  assert.equal(brokerRecovered.status, "passed")
  const brokerReused = await createReviewChecks({ store: scratchRun.store, run: () => assert.fail("recovered passing receipt must validate and reuse") }).execute(scratchRun.review.id, "test")
  assert.equal(brokerReused.status, "passed")

  // 1d. S220: small-texture ceiling failures display MiB precision instead of rounding to "0 MB".
  const tinyTexTarget = { ...pedTarget, variants: undefined, instances: 1, decodedMB: 0.005, ceiling: { tris: 2000, prims: 8, decodedMB: 0.01 } }
  const tinyTexGate = await assetGate(okRun.review.directory, { manifestSha: "d".repeat(64), targets: { pedestrian: tinyTexTarget }, files: { pedestrian: "src/api/models/pedestrian.glb" } })
  assert.equal(tinyTexGate.verdict, "failed")
  assert.match(tinyTexGate.files[0].failures[0], /decoded texture 0\.021 MB over the ceiling 0\.01 MB \(target 0\.005 MB\)/)

  // 1e. L59 #5: manifest-vs-delivered-files disagreements state the single reconciling action.
  const movedTarget = { ...pedTarget, variants: undefined, instances: 1 }
  const movedRun = await reviewCheckTask(t, {
    assetPolicy: true,
    command: "true",
    assets: { manifestSha: "e".repeat(64), targets: { pedestrian: movedTarget }, files: { pedestrian: "src/api/models/pedestrian.glb" } },
    files: { "src/api/models/pedestrian.glb": modelA },
  })
  await recordAssetUsed({ workspace: movedRun.workspace, target: movedTarget, file: "assets/models/pedestrian.glb", candidate: "kenney/mini-characters/male-b", modelSha256: sha(modelA) })
  const pathMismatchGate = await assetGate(movedRun.review.directory, { manifestSha: "e".repeat(64), targets: { pedestrian: movedTarget }, files: { pedestrian: "src/api/models/pedestrian.glb" } }, { workspace: movedRun.workspace, policy: true })
  assert.equal(pathMismatchGate.verdict, "failed")
  assert.match(pathMismatchGate.files[0].failures[0], /manifest path for pedestrian .* disagrees with the recorded catalogue decision \(assets\/models\/pedestrian\.glb\): re-import pedestrian at src\/api\/models\/pedestrian\.glb/)

  // 2. Missing receipt for B -> fails on B alone; tampered bytes on C (replaced with A's bytes) -> fails on C alone.
  const tamperedRun = await reviewCheckTask(t, {
    assetPolicy: true,
    command: "true",
    assets: pedAssets,
    files: {
      "src/api/models/pedestrian.glb": modelA,
      "src/api/models/pedestrian_b.glb": modelB,
      "src/api/models/pedestrian_c.glb": modelA,
    },
  })
  await recordAssetUsed({ workspace: tamperedRun.workspace, target: pedTarget, file: "src/api/models/pedestrian.glb", candidate: "kenney/mini-characters/male-b", kit: "kenney/mini-characters", modelSha256: sha(modelA) })
  await recordAssetUsed({ workspace: tamperedRun.workspace, target: pedTarget, file: "src/api/models/pedestrian.glb", outputFile: "src/api/models/pedestrian_c.glb", candidate: "kenney/mini-characters/male-c", kit: "kenney/mini-characters", modelSha256: sha(modelC) })
  // S212: an all-no follow-up Find must NOT unlock sibling B while a catalogue import is already recorded.
  await recordFindOutcome({
    workspace: tamperedRun.workspace,
    target: pedTarget,
    file: "src/api/models/pedestrian.glb",
    query: "other",
    ranked: [{ entry: { provider: "kenney", id: "other/static-prop", revision: "1", title: "Static Prop" }, gaps: [] }],
    look: { verdicts: { A: "no — wrong kind" } },
  })
  const tamperedGate = await assetGate(tamperedRun.review.directory, pedAssets, {
    workspace: tamperedRun.workspace,
    policy: true,
    baseCommit: tamperedRun.review.base.commit,
    candidateCommit: tamperedRun.review.candidate.commit,
  })
  assert.equal(tamperedGate.verdict, "failed")
  assert.deepEqual(tamperedGate.files.map((item) => [item.file, item.disposition, item.failures.length > 0]), [
    ["src/api/models/pedestrian.glb", "used", false],
    ["src/api/models/pedestrian_b.glb", "undecided", true],
    ["src/api/models/pedestrian_c.glb", "undecided", true],
  ])

  // 2b. S213: after an explicit none_fit decline, unchanged A stays "used" while replacement C and
  // unimported B honor the explicit decline ("declined") and pass.
  await recordAssetRejection({ workspace: tamperedRun.workspace, target: pedTarget, file: "src/api/models/pedestrian.glb", reason: "Need bespoke replacement for C after catalogue check" })
  const declinedGate = await assetGate(tamperedRun.review.directory, pedAssets, {
    workspace: tamperedRun.workspace,
    policy: true,
    baseCommit: tamperedRun.review.base.commit,
    candidateCommit: tamperedRun.review.candidate.commit,
  })
  assert.equal(declinedGate.verdict, "passed")
  assert.deepEqual(declinedGate.files.map((item) => [item.file, item.disposition]), [
    ["src/api/models/pedestrian.glb", "used"],
    ["src/api/models/pedestrian_b.glb", "declined"],
    ["src/api/models/pedestrian_c.glb", "declined"],
  ])

  // 3. Exact Run-3 failure shape: pedestrian planned without variants (instances: 3), primary imported,
  // Blender-built pedestrian_b.glb and pedestrian_c.glb committed with no decision -> caught as unplanned!
  const run3Target = { ...pedTarget, instances: 3, variants: undefined }
  const run3Assets = {
    manifestSha: "c".repeat(64),
    targets: { pedestrian: run3Target },
    files: { pedestrian: "src/api/models/pedestrian.glb" },
  }
  const run3 = await reviewCheckTask(t, {
    assetPolicy: true,
    command: "true",
    assets: run3Assets,
    files: {
      "src/api/models/pedestrian.glb": modelA,
      "src/api/models/pedestrian_b.glb": modelB,
      "src/api/models/pedestrian_c.glb": modelC,
    },
  })
  await recordAssetUsed({ workspace: run3.workspace, target: run3Target, file: "src/api/models/pedestrian.glb", candidate: "kenney/mini-characters/male-b", kit: "kenney/mini-characters", modelSha256: sha(modelA) })
  const run3Gate = await assetGate(run3.review.directory, run3Assets, {
    workspace: run3.workspace,
    policy: true,
    baseCommit: run3.review.base.commit,
    candidateCommit: run3.review.candidate.commit,
  })
  assert.equal(run3Gate.verdict, "failed")
  assert.deepEqual(run3Gate.files.map((item) => [item.file, item.disposition]), [
    ["src/api/models/pedestrian.glb", "used"],
    ["src/api/models/pedestrian_b.glb", "unplanned"],
    ["src/api/models/pedestrian_c.glb", "unplanned"],
  ])

  // 4. S208: 33 frozen assets × 8 variants (264 files) fails closed within ASSET_FILES (256) so the
  // persisted receipt stays valid under validateReviewCheck instead of being rejected as damaged.
  const overflowAssets = {
    manifestSha: "a".repeat(64),
    targets: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`prop_${i}`, {
      id: `prop_${i}`, role: "prop", phase: "base", size_m: 1, distance_m: 8, instances: 8, variants: 8,
      tris: 500, prims: 2, decodedMB: 0.5, ceiling: { tris: 1000, prims: 4, decodedMB: 1 }, movers: [],
    }])),
    files: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`prop_${i}`, `src/api/models/prop_${i}.glb`])),
    variantFiles: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [
      `prop_${i}`,
      ["", "_b", "_c", "_d", "_e", "_f", "_g", "_h"].map((suffix) => `src/api/models/prop_${i}${suffix}.glb`),
    ])),
    scene: { allowance: { tris: 200000, decodedMB: 200 }, viewport: { width: 1280, height: 720, fov: 50 }, planned: { tris: 1000, decodedMB: 1 }, others: {} },
  }
  const overflowGate = await assetGate(okRun.review.directory, overflowAssets, { workspace: okRun.workspace, policy: true })
  assert.equal(overflowGate.verdict, "failed")
  assert.ok(overflowGate.files.length <= 256, `S208: receipt files ${overflowGate.files.length} must stay <= 256`)
  assert.ok(overflowGate.scene.parts.length <= 256, `S208: scene parts ${overflowGate.scene.parts.length} must stay <= 256`)
  assert.match(overflowGate.files.at(-1).failures[0], /too many frozen model files including variants \(264 exceeds the gate limit of 256\)/)
})

test("a static character can pass geometry checks while its acting remains unverified", async (t) => {
  const actor = target({ id: "actor", role: "character", size_m: 1.8, movers: [] })
  const task = await reviewCheckTask(t, {
    command: "true",
    assets: frozenAssets({ actor }),
    files: { "src/api/models/actor.glb": partsModel([{ name: "Body", triangles: 200, size: [0.6, 1.8, 0.3] }]) },
  })
  const result = await createReviewChecks({ store: task.store }).execute(task.review.id, "test")
  assert.equal(result.asset.verdict, "passed")
  assert.match(result.asset.files[0].findings.join(" "), /Character motion unverified. No skinned mesh/)
})

test("policy asset gate rejects untextured blank models and detached non-mover parts while preserving palette materials, rigs, and declared movers", async (t) => {
  const sha = (bytes) => createHash("sha256").update(bytes).digest("hex")
  const carTarget = target({ id: "car", role: "hero", size_m: 4, tris: 4000, prims: 4, decodedMB: 4, ceiling: { tris: 8000, prims: 8, decodedMB: 8 }, movers: [] })

  // A catalogue receipt for a GLB with no bound texture and a floating second mesh fails both mechanical checks.
  const brokenModel = partsModel([
    { name: "Body", triangles: 200, size: [1.8, 1.4, 4.0] },
    { name: "FloatingSpoiler", triangles: 40, size: [1.4, 0.2, 0.4], translation: [0, 2.5, 0] },
  ])
  const brokenRun = await reviewCheckTask(t, {
    assetPolicy: true,
    command: "true",
    assets: frozenAssets({ car: carTarget }),
    files: { "src/api/models/car.glb": brokenModel },
  })
  await recordAssetUsed({ workspace: brokenRun.workspace, target: carTarget, file: "src/api/models/car.glb", candidate: "kenney/car-sedan", modelSha256: sha(brokenModel) })
  const brokenResult = await createReviewChecks({ store: brokenRun.store, run: () => assert.fail("mechanical asset failure must block before command") }).execute(brokenRun.review.id, "test")
  assert.deepEqual([brokenResult.status, brokenResult.failureKind, brokenResult.asset.verdict], ["failed", "asset", "failed"])
  const brokenFailures = brokenResult.asset.files[0].failures
  assert.ok(brokenFailures.some((line) => /no usable bound texture or palette material/.test(line)), brokenFailures.join("\n"))
  assert.ok(brokenFailures.some((line) => /1 detached part separated from the main body \(FloatingSpoiler/.test(line)), brokenFailures.join("\n"))
  assert.match(assetTable(brokenResult.asset), /under asset policy, without usable bound textures or palette\/vertex-color materials, or with detached non-mover parts within the 512-part assembly limit; larger part counts are shown as not measured and do not fail/)

  // A texture bound without TEXCOORD_0 fails under asset policy, while non-policy frozen gates do not reject detached static islands.
  const noUvModel = partsModel([{ name: "Body", triangles: 200, size: [1.8, 1.4, 4.0] }], { images: [png(64, 64)], texCoords: false })
  const noUvRun = await reviewCheckTask(t, {
    assetPolicy: true,
    command: "true",
    assets: frozenAssets({ car: carTarget }),
    files: { "src/api/models/car.glb": noUvModel },
  })
  await recordAssetUsed({ workspace: noUvRun.workspace, target: carTarget, file: "src/api/models/car.glb", candidate: "kenney/car-nouv", modelSha256: sha(noUvModel) })
  const noUvResult = await createReviewChecks({ store: noUvRun.store, run: () => assert.fail("texture without UVs must fail before command") }).execute(noUvRun.review.id, "test")
  assert.deepEqual([noUvResult.status, noUvResult.failureKind], ["failed", "asset"])
  assert.ok(noUvResult.asset.files[0].failures.some((line) => /no usable bound texture or palette material/.test(line)))

  const nonPolicyRun = await reviewCheckTask(t, {
    command: "true",
    assets: frozenAssets({ car: carTarget }),
    files: { "src/api/models/car.glb": brokenModel },
  })
  const nonPolicyResult = await createReviewChecks({ store: nonPolicyRun.store }).execute(nonPolicyRun.review.id, "test")
  assert.deepEqual([nonPolicyResult.status, nonPolicyResult.asset.verdict, nonPolicyResult.asset.files[0].failures], ["passed", "passed", []])

  // A valid flat-color palette model with an intended separate mover (including a mesh under a mover parent) passes.
  const moverCar = target({
    id: "car", role: "hero", size_m: 4, tris: 4000, prims: 4, decodedMB: 4, ceiling: { tris: 8000, prims: 8, decodedMB: 8 },
    movers: [{ name: "WheelRig", pivot: "center", axis: "x" }],
  })
  const boxAcc = (size) => ({ componentType: 5126, type: "VEC3", count: 8, min: size.map((v) => -v / 2), max: size.map((v) => v / 2) })
  const paletteMoverModel = glb({
    asset: { version: "2.0" },
    scenes: [{ nodes: [0, 1] }],
    nodes: [
      { name: "Body", mesh: 0 },
      { name: "WheelRig", translation: [0, -1.2, 1.2], children: [2] },
      { name: "WheelMesh", mesh: 1 },
    ],
    meshes: [
      { primitives: [{ attributes: { POSITION: 0 }, indices: 2, material: 0 }] },
      { primitives: [{ attributes: { POSITION: 1 }, indices: 2, material: 1 }] },
    ],
    materials: [
      { name: "PaintRed", pbrMetallicRoughness: { baseColorFactor: [0.82, 0.16, 0.12, 1] } },
      { name: "Rubber", pbrMetallicRoughness: { baseColorFactor: [0.12, 0.12, 0.14, 1] } },
    ],
    accessors: [boxAcc([1.8, 1.2, 4.0]), boxAcc([0.3, 0.6, 0.6]), { componentType: 5123, type: "SCALAR", count: 36 }],
  })
  const paletteRun = await reviewCheckTask(t, {
    assetPolicy: true,
    command: "true",
    assets: frozenAssets({ car: moverCar }),
    files: { "src/api/models/car.glb": paletteMoverModel },
  })
  await recordAssetUsed({ workspace: paletteRun.workspace, target: moverCar, file: "src/api/models/car.glb", candidate: "kenney/car-palette", modelSha256: sha(paletteMoverModel) })
  const paletteResult = await createReviewChecks({ store: paletteRun.store }).execute(paletteRun.review.id, "test")
  assert.deepEqual([paletteResult.status, paletteResult.asset.verdict, paletteResult.asset.files[0].failures], ["passed", "passed", []])
  assert.ok(paletteResult.asset.files[0].findings.some((line) => /surface: palette\/vertex-color materials.*assembly: 2 parts joined/.test(line)))

  // Over 512 distinct static parts: assembly is shown as "not measured" and does not fail the gate.
  const manyTarget = target({ id: "car", role: "hero", size_m: 4, tris: 4000, prims: 600, decodedMB: 4, ceiling: { tris: 8000, prims: 1200, decodedMB: 8 }, movers: [] })
  const manyParts = Array.from({ length: 513 }, (_, index) => ({
    name: `Part_${index}`,
    triangles: 2,
    size: [0.05, 0.05, 0.05],
    translation: [((index % 25) - 12) * 0.15, Math.floor(index / 25) * 0.15, 0],
  }))
  const manyModel = partsModel(manyParts, { images: [png(64, 64)] })
  const manyRun = await reviewCheckTask(t, {
    assetPolicy: true,
    command: "true",
    assets: frozenAssets({ car: manyTarget }),
    files: { "src/api/models/car.glb": manyModel },
  })
  await recordAssetUsed({ workspace: manyRun.workspace, target: manyTarget, file: "src/api/models/car.glb", candidate: "kenney/car-many", modelSha256: sha(manyModel) })
  const manyResult = await createReviewChecks({ store: manyRun.store }).execute(manyRun.review.id, "test")
  assert.deepEqual([manyResult.status, manyResult.asset.verdict, manyResult.asset.files[0].failures], ["passed", "passed", []])
  assert.ok(manyResult.asset.files[0].gaps.some((line) => /assembly: 513 distinct mesh parts exceed the 512-part assembly check limit/.test(line)))
  assert.match(assetTable(manyResult.asset), /not measured: assembly: 513 distinct mesh parts exceed the 512-part assembly check limit/)
})

test("missing frozen primary emits one reconciliation finding without a duplicate byte-mismatch failure alongside unplanned siblings", async (t) => {
  const sha = (bytes) => createHash("sha256").update(bytes).digest("hex")
  const carTarget = target({ id: "car", role: "hero", size_m: 4, tris: 4000, prims: 4, decodedMB: 4, ceiling: { tris: 8000, prims: 8, decodedMB: 8 }, movers: [] })
  const pedTarget = target({ id: "pedestrian", role: "character", size_m: 1.75, instances: 3, tris: 4000, prims: 4, decodedMB: 4, ceiling: { tris: 8000, prims: 8, decodedMB: 8 }, movers: [] })
  const carBytes = plane([{ name: "Body", triangles: 200, size: [1.8, 1.4, 4.0] }])
  const pedA = partsModel([{ name: "Body", triangles: 120, size: [0.5, 1.75, 0.4] }], { images: [png(64, 64)] })
  const pedB = partsModel([{ name: "Body", triangles: 140, size: [0.5, 1.75, 0.4] }], { images: [png(64, 64)] })
  const pedC = partsModel([{ name: "Body", triangles: 160, size: [0.5, 1.75, 0.4] }], { images: [png(64, 64)] })

  const run = await reviewCheckTask(t, {
    assetPolicy: true,
    command: "true",
    assets: frozenAssets({ car: carTarget, pedestrian: pedTarget }),
    files: {
      "src/api/models/car.glb": carBytes,
      "src/api/models/pedestrian_a.glb": pedA,
      "src/api/models/pedestrian_b.glb": pedB,
      "src/api/models/pedestrian_c.glb": pedC,
    },
  })
  await recordAssetUsed({ workspace: run.workspace, target: carTarget, file: "src/api/models/car.glb", candidate: "kenney/car-sedan", modelSha256: sha(carBytes) })
  await recordAssetUsed({ workspace: run.workspace, target: pedTarget, file: "src/api/models/pedestrian.glb", candidate: "kenney/mini-characters/male-b", modelSha256: sha(pedC) })

  const result = await createReviewChecks({ store: run.store, run: () => assert.fail("missing primary must fail before command") }).execute(run.review.id, "test")
  assert.deepEqual([result.status, result.failureKind, result.asset.verdict], ["failed", "asset", "failed"])
  const carEntry = result.asset.files.find((item) => item.file === "src/api/models/car.glb")
  const pedEntry = result.asset.files.find((item) => item.file === "src/api/models/pedestrian.glb")
  const extras = result.asset.files.filter((item) => /pedestrian_[abc]\.glb$/.test(item.file))
  assert.deepEqual([carEntry.disposition, carEntry.failures], ["used", []])
  assert.equal(pedEntry.failures.length, 1, `missing primary must emit one reconciliation finding, got: ${pedEntry.failures.join(" | ")}`)
  assert.match(pedEntry.failures[0], /the candidate has no model file at src\/api\/models\/pedestrian\.glb.*pedestrian_a\.glb.*kenney\/mini-characters\/male-b.*variants: 3/)
  assert.equal(pedEntry.failures.some((line) => /do not match/.test(line)), false, "missing primary must not emit a duplicate byte-mismatch finding")
  assert.deepEqual(extras.map((item) => [item.file, item.disposition, item.failures.length]), [
    ["src/api/models/pedestrian_a.glb", "unplanned", 1],
    ["src/api/models/pedestrian_b.glb", "unplanned", 1],
    ["src/api/models/pedestrian_c.glb", "unplanned", 1],
  ])
  assert.match(extras[0].failures[0], /do not copy a model to another name; the gate refuses it.*A running task keeps the assets it froze.*continue_from.*assets:/)

  // A newly frozen 3-instance, 1-file target (explicit single-path variantFiles) keeps sibling files unplanned
  // even if a variant entry exists in decision state, while a legacy snapshot without variantFiles retains its recorded implicit slots.
  await recordAssetUsed({ workspace: run.workspace, target: pedTarget, file: "src/api/models/pedestrian.glb", outputFile: "src/api/models/pedestrian_b.glb", candidate: "kenney/mini-characters/female-a", modelSha256: sha(pedB) })
  const freshFrozen = {
    ...frozenAssets({ car: carTarget, pedestrian: pedTarget }),
    variantFiles: { car: ["src/api/models/car.glb"], pedestrian: ["src/api/models/pedestrian.glb"] },
  }
  const freshCheck = await assetGate(run.review.directory, freshFrozen, {
    workspace: run.workspace,
    policy: true,
    baseCommit: run.review.base.commit,
    candidateCommit: run.review.candidate.commit,
  })
  assert.equal(freshCheck.verdict, "failed")
  assert.equal(freshCheck.files.find((item) => item.file === "src/api/models/pedestrian_b.glb")?.disposition, "unplanned")

  const legacyRun = await reviewCheckTask(t, {
    assetPolicy: true,
    command: "true",
    assets: frozenAssets({ pedestrian: pedTarget }),
    files: {
      "src/api/models/pedestrian.glb": pedA,
      "src/api/models/pedestrian_b.glb": pedB,
    },
  })
  await recordAssetUsed({ workspace: legacyRun.workspace, target: pedTarget, file: "src/api/models/pedestrian.glb", candidate: "kenney/mini-characters/male-b", modelSha256: sha(pedA) })
  await recordAssetUsed({ workspace: legacyRun.workspace, target: pedTarget, file: "src/api/models/pedestrian.glb", outputFile: "src/api/models/pedestrian_b.glb", candidate: "kenney/mini-characters/female-a", modelSha256: sha(pedB) })
  const legacyCheck = await assetGate(legacyRun.review.directory, frozenAssets({ pedestrian: pedTarget }), {
    workspace: legacyRun.workspace,
    policy: true,
    baseCommit: legacyRun.review.base.commit,
    candidateCommit: legacyRun.review.candidate.commit,
  })
  assert.equal(legacyCheck.verdict, "passed")
  assert.deepEqual(legacyCheck.files.map((item) => [item.file, item.disposition]), [
    ["src/api/models/pedestrian.glb", "used"],
    ["src/api/models/pedestrian_b.glb", "used"],
  ])
})

test("the Godot gate fails a cleanly compiling candidate that violates a saved gameplay replay", { timeout: 120000 }, async (t) => {
  const { findGodot } = await import("../src/plugins/godot/install.js")
  if (!await findGodot()) return t.skip("No Godot installed")
  const files = GODOT_FILES("extends Node2D\nfunc _physics_process(_delta: float) -> void:\n	position.x += 5\n")
  files["src/api/game/test/replays.json"] = JSON.stringify([{ name: "stop on release", track: ".", phases: [{ hold: "-", ticks: 3, expect: { travel: [0, 1] } }] }])
  const { store, review } = await reviewCheckTask(t, { command: "true", godot: true, files })
  const result = await createReviewChecks({ store }).execute(review.id, "test")
  assert.equal(result.status, "failed", JSON.stringify(result))
  assert.equal(result.godot.runs[0].passed, true, JSON.stringify(result.godot))
  assert.match(result.godot.runs[1].summary, /stop on release.*travel expected.*got 15/)
})

test("the detected Godot command runs the candidate check and script suite only once in its gate", async (t) => {
  const { GODOT_TEST_COMMAND } = await import("../src/test-tiers.js")
  const fake = await fakeGodot(t)
  const files = GODOT_FILES()
  files["src/api/game/test/test_move.gd"] = "extends Node\nfunc test_move(t):\n\tt.ok(true)\n"
  files["src/api/game/test/test_move.gd.uid"] = "uid\n"
  files["src/api/game/runner-fixture.json"] = JSON.stringify({ total: 1, passed: 1, failed: 0, errors: 0,
    tests: [{ script: "res://test/test_move.gd", name: "test_move", status: "pass" }] })
  const { store, review } = await reviewCheckTask(t, { command: GODOT_TEST_COMMAND, godot: true, files })
  const result = await createReviewChecks({ store, env: { ...process.env, NURELCODE_GODOT: fake.executable } }).execute(review.id, "test")
  assert.equal(result.status, "passed", JSON.stringify(result.result))
  assert.deepEqual(result.godot.runs.map((run) => run.action), ["check", "test"])
  const calls = await fake.calls()
  assert.equal(calls.filter((call) => call.includes("check.gd")).length, 1, result.result.stdout)
  assert.equal(calls.filter((call) => call.includes("runner.gd")).length, 1)
})

test("a successful command with incomplete Godot output still needs independent verification", async (t) => {
  const { GODOT_TEST_COMMAND } = await import("../src/test-tiers.js")
  const fake = await fakeGodot(t)
  const { store, review } = await reviewCheckTask(t, { command: GODOT_TEST_COMMAND, godot: true, files: GODOT_FILES("extends Node2D\nBROKEN\n") })
  const result = await createReviewChecks({ store, env: { ...process.env, NURELCODE_GODOT: fake.executable },
    run: async () => ({ ...commandResult(), stdout: "check: {}\ntest: {}\n" }) }).execute(review.id, "test")
  assert.equal(result.status, "failed")
  assert.match(result.godot.runs[0].summary, /Parse Error/)
})
