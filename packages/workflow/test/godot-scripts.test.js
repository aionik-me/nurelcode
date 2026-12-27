import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { constants } from "node:fs"
import { access, cp, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { removeLast } from "./fixtures/remove-last.js"

// NurelCode's Godot scripts (src/plugins/godot/audit.gd and runner.gd) run by a real Godot, the one
// NURELCODE_GODOT names; without it these tests are skipped, like the real-Blender ones. Each fixture
// project is copied to a temporary folder (Godot writes .godot/ into a project it runs) and Godot's
// HOME is a temporary folder too, so a run leaves nothing in the checkout or the user's data.
const exec = promisify(execFile)
const scripts = fileURLToPath(new URL("../src/plugins/godot/", import.meta.url))
const fixtures = fileURLToPath(new URL("fixtures/godot/", import.meta.url))
const godot = process.env.NURELCODE_GODOT && await access(process.env.NURELCODE_GODOT, constants.X_OK).then(() => process.env.NURELCODE_GODOT, () => undefined)
const real = { skip: !godot && "NURELCODE_GODOT names no Godot executable here", timeout: 120000 }

async function project(t, fixture) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), `nurel-godot-${fixture}-`)))
  removeLast(t, dir)
  await cp(path.join(fixtures, fixture), path.join(dir, "project"), { recursive: true })
  await mkdir(path.join(dir, "home"))
  return dir
}

// One headless Godot run of a NurelCode script, passed by absolute path from outside the project.
async function godotRun(dir, args) {
  const started = performance.now()
  const result = await exec(godot, ["--headless", "--path", path.join(dir, "project"), ...args],
    { env: { PATH: process.env.PATH, TMPDIR: tmpdir(), HOME: path.join(dir, "home") }, timeout: 60000, maxBuffer: 8 << 20 })
  return { ...result, ms: Math.round(performance.now() - started) }
}

async function audit(t, dir, name, args, script = path.join(scripts, "audit.gd")) {
  const out = path.join(dir, `${name}.json`)
  const run = await godotRun(dir, ["--script", script, "--", ...args, "--out", out])
  t.diagnostic(`${path.basename(script)} ${args.join(" ")}: ${run.ms} ms`)
  return JSON.parse(await readFile(out, "utf8"))
}

async function runner(t, dir, name, args, script = path.join(scripts, "runner.gd")) {
  const out = path.join(dir, `${name}.json`)
  const run = await godotRun(dir, ["--script", script, "--", ...args, "--out", out])
  t.diagnostic(`${path.basename(script)} ${args.join(" ")}: ${run.ms} ms`)
  return { ...JSON.parse(await readFile(out, "utf8")), output: run.stdout + run.stderr }
}

// A private copy of a NurelCode script with some of its limits lowered, to reach what the real limits
// reach only on scenes or suites too large for a test. Only the named constants differ.
async function lowered(dir, script, limits) {
  const source = await readFile(path.join(scripts, script), "utf8")
  const copy = path.join(dir, `lowered-${Object.keys(limits).join("-")}-${script}`)
  await writeFile(copy, Object.entries(limits).reduce((text, [name, value]) => {
    assert.match(text, new RegExp(`^const ${name} := \\d+$`, "m"), name)
    return text.replace(new RegExp(`^const ${name} := \\d+$`, "m"), `const ${name} := ${value}`)
  }, source))
  return copy
}

// A result without its timings (and the run's output), which differ run to run.
function untimed(results) {
  return Object.fromEntries(Object.entries(results).filter(([key]) => key !== "output").map(([key, value]) => [key, key === "tests" ? value.map((entry) => Object.fromEntries(Object.entries(entry).filter(([field]) => field !== "ms"))) : value]))
}

// Settled positions differ in the last decimals between machines; one decimal holds them steady.
function settled(body) {
  const round = (value) => Math.round(value * 10) / 10 || 0
  return Object.fromEntries(Object.entries(body).map(([key, value]) => [key, typeof value === "number" ? round(value) : Array.isArray(value) ? value.map(round) : value]))
}

test("both scripts are SceneTree scripts that read their arguments after --, keep the contract's bounds, write their JSON to --out and render nothing", async () => {
  const auditScript = await readFile(path.join(scripts, "audit.gd"), "utf8")
  const runnerScript = await readFile(path.join(scripts, "runner.gd"), "utf8")
  for (const script of [auditScript, runnerScript]) {
    assert.match(script, /^extends SceneTree\n/)
    for (const check of ["OS.get_cmdline_user_args()", "FileAccess.open(out_path, FileAccess.WRITE)", "JSON.stringify(report)", "quit()", "OS.add_logger(capture)", "@warning_ignore_start("])
      assert.ok(script.includes(check), check)
    assert.doesNotMatch(script, /get_texture\(\)|save_png|DisplayServer\.window|OS\.execute|OS\.shell_open/, "no frame capture, window or process of its own")
  }
  for (const check of ["const MAX_BODIES := 300", "const MAX_PAIRS := 2000", "const MAX_LISTED := 50", "const MAX_QUERIES := 4000", "intersect_shape(params, PAGE)", "collide_shape(params, MAX_CONTACTS)", "map_get_path(", "await physics_frame", "snappedf(value, 0.0001)"])
    assert.ok(auditScript.includes(check), check)
  for (const check of ["const MAX_TESTS := 2000", "\"test_\"", "\"before_all\"", "\"after_all\"", "\"before_each\"", "\"after_each\"", "get_stack()", "DirAccess.open(dir)"])
    assert.ok(runnerScript.includes(check), check)
})

test("Godot parses both scripts with --check-only, in a project that raises GDScript's strict warnings to errors", real, async (t) => {
  const dir = await project(t, "physics2d")
  for (const script of ["audit.gd", "runner.gd"]) {
    // Godot 4.7 exits 0 on a parse error too; its output says whether the script parsed.
    const run = await godotRun(dir, ["--check-only", "--script", path.join(scripts, script)])
    assert.doesNotMatch(run.stdout + run.stderr, /SCRIPT ERROR|Parse Error|Failed to load script/, `${script}: ${run.stderr}`)
    t.diagnostic(`--check-only ${script}: ${run.ms} ms`)
  }
})

test("the 3D audit settles a crate on the floor and reports the sunk, shapeless, stretched, tunneling and lost bodies, a related overlap, navigation around a wall and the scene's script error", real, async (t) => {
  const dir = await project(t, "physics3d")
  const report = await audit(t, dir, "main", ["--scene", "res://main.tscn", "--frames", "120", "--markers", "Start,Sky,Start,Goal,Blocked,Nowhere"])
  assert.deepEqual(Object.keys(report).sort(), ["bodies", "checked", "dimension", "floor", "frames", "meshSources", "navigation", "overlaps", "scene", "scriptErrors", "units", "warnings"])
  assert.deepEqual(report.meshSources, { inTree: 0, primitives: 0, models: [], incomplete: false })
  assert.deepEqual([report.scene, report.frames, report.dimension, report.units], ["res://main.tscn", 120, "3d", "m"])
  assert.deepEqual(report.floor, { level: 0, from: "Nav/Floor" })
  // Flagged bodies first (in an unrelated overlap, below the floor, fallen through, without a shape,
  // stretched or still moving), then the rest, each group by path.
  assert.deepEqual(report.bodies.map(settled), [
    { path: "Bullet", type: "RigidBody3D", start: [8, 1, -2], end: [8, -741.9, -2], moved: true, sleeping: false, stillMoving: true, fellThrough: true, belowFloor: 742 },
    { path: "Ghost", type: "RigidBody3D", noCollisionShape: true, start: [-4, 0.5, -2], end: [-4, -18, -2], moved: true, sleeping: false, stillMoving: true, fellThrough: true, belowFloor: 18 },
    { path: "Lost", type: "RigidBody3D", start: [12, -5, -2], end: [12, -5, -2], moved: false, sleeping: false, belowFloor: 5.5 },
    { path: "Nav/Floor", type: "StaticBody3D", start: [0, -0.5, 0], end: [0, -0.5, 0], moved: false, sleeping: false },
    { path: "Plank", type: "RigidBody3D", nonUniformScale: [3, 0.2, 1], start: [-8, 1, -2], end: [-8, 0.1, -2], moved: true, sleeping: true },
    { path: "Sunk", type: "RigidBody3D", start: [4, 0.1, -2], end: [4, 0.1, -2], moved: false, sleeping: false, belowFloor: 0.4 },
    { path: "Cart", type: "RigidBody3D", start: [16, 0.5, -2], end: [16, 0.5, -2], moved: false, sleeping: false },
    { path: "Cart/Bumper", type: "StaticBody3D", start: [16.4, 0.5, -2], end: [16.4, 0.5, -2], moved: false, sleeping: false },
    { path: "Crate", type: "RigidBody3D", start: [0, 3, -2], end: [0, 0.5, -2], moved: true, sleeping: true },
    { path: "Nav/Wall", type: "StaticBody3D", start: [0, 1.5, 10], end: [0, 1.5, 10], moved: false, sleeping: false },
    { path: "Player", type: "CharacterBody3D", start: [-12, 1, -2], end: [-12, 1, -2], moved: false, sleeping: false },
  ])
  assert.ok(Math.abs(report.bodies.find((body) => body.path === "Crate").end[1] - 0.5) <= 0.04, "the crate rests on the floor within the solver's slop")
  // The resting crate, plank and player touch the floor without counting as overlaps; the parent and its child are marked related.
  assert.deepEqual(report.overlaps, [{ a: "Nav/Floor", b: "Sunk", depth: 0.4 }, { a: "Cart", b: "Cart/Bumper", depth: 0.6, related: true }])
  // Sky hangs 1000 m above the floor: neither a route to it nor one from it is reachable, though
  // Godot answers both with a route between the mesh points closest to their ends.
  assert.deepEqual(report.navigation.map(settled), [
    { from: "Start", to: "Sky", reachable: false, gap: 999.5 },
    { from: "Sky", to: "Start", reachable: false, gap: 0.5, gapFrom: 999.5 },
    { from: "Start", to: "Goal", reachable: true, length: 11.2 },
    { from: "Goal", to: "Blocked", reachable: false, gap: 6 },
    { from: "Blocked", to: "Nowhere", reachable: false, error: "No Node3D node named Nowhere in the scene." },
  ])
  assert.equal(report.navigation[2].length, 11.1803, "an open floor's path is the straight line, to 4 decimals")
  assert.deepEqual(report.warnings, [
    "Nav had no baked polygons; the audit baked them from its source geometry for this check only (4 polygons). Bake it in the editor or at runtime, or the game has no navigation there.",
    "res://boom.gd:7: Cannot call method 'queue_free' on a null value.",
  ])
  assert.deepEqual(report.scriptErrors, [report.warnings[1]])
  assert.deepEqual(report.checked, { bodies: 11, pairs: 8, skippedBodies: 0, skippedPairs: 0, frames: 120 })
})

test("the 2D audit reads pixels with Y down: a settled crate, a sunk crate, a shapeless and a tunneling body, a stretched shape and a baked navigation polygon with two islands", real, async (t) => {
  const dir = await project(t, "physics2d")
  const report = await audit(t, dir, "main", ["--scene=res://main.tscn", "--frames=120", "--markers=Start,Goal,Far"])
  assert.deepEqual([report.scene, report.frames, report.dimension, report.units], ["res://main.tscn", 120, "2d", "px"])
  assert.deepEqual(report.floor, { level: 480, from: "Floor" })
  assert.deepEqual(report.bodies.map(settled), [
    { path: "Bullet", type: "RigidBody2D", start: [400, 400], end: [400, 56583], moved: true, sleeping: false, stillMoving: true, fellThrough: true, belowFloor: 56107 },
    { path: "Floor", type: "StaticBody2D", start: [0, 500], end: [0, 500], moved: false, sleeping: false },
    { path: "Ghost", type: "RigidBody2D", noCollisionShape: true, start: [-200, 400], end: [-200, 2251.9], moved: true, sleeping: false, stillMoving: true, fellThrough: true, belowFloor: 1771.9 },
    { path: "Stretched", type: "RigidBody2D", nonUniformScale: [3, 0.5], start: [-400, 400], end: [-400, 470.3], moved: true, sleeping: true },
    { path: "Sunk", type: "RigidBody2D", start: [200, 480], end: [200, 480], moved: false, sleeping: false, belowFloor: 20 },
    { path: "Crate", type: "RigidBody2D", start: [0, 300], end: [0, 460.3], moved: true, sleeping: true },
  ])
  assert.deepEqual(report.overlaps, [{ a: "Floor", b: "Sunk", depth: 20 }])
  assert.deepEqual(report.navigation, [{ from: "Start", to: "Goal", reachable: true, length: 608.2764 }, { from: "Goal", to: "Far", reachable: false, gap: 900 }])
  assert.deepEqual(report.warnings, [])
  assert.deepEqual(report.checked, { bodies: 6, pairs: 3, skippedBodies: 0, skippedPairs: 0, frames: 120 })
  assert.equal("navigation" in await audit(t, dir, "plain", ["--scene", "res://main.tscn", "--frames", "1"]), false, "navigation only when markers are asked for")
})

test("the audit never crashes on bad input: a missing, unparsable or non-scene file and bad arguments each give { scene, error }", real, async (t) => {
  const dir = await project(t, "physics3d")
  assert.deepEqual(await audit(t, dir, "missing", ["--scene", "res://missing.tscn"]), { scene: "res://missing.tscn", error: "There is no scene at res://missing.tscn." })
  const broken = await audit(t, dir, "broken", ["--scene", "broken.tscn"])
  assert.deepEqual(Object.keys(broken).sort(), ["error", "scene"])
  assert.equal(broken.scene, "res://broken.tscn")
  assert.match(broken.error, /^res:\/\/broken\.tscn did not load as a scene\. Parse Error: .*\[Resource file res:\/\/broken\.tscn:5\]/)
  assert.doesNotMatch(broken.error, /\.cpp/, "engine source files are left out")
  assert.deepEqual(await audit(t, dir, "script", ["--scene", "res://boom.gd"]), { scene: "res://boom.gd", error: "res://boom.gd is a GDScript, not a scene." })
  assert.deepEqual(await audit(t, dir, "frames", ["--scene", "res://main.tscn", "--frames", "0"]), { scene: "res://main.tscn", error: "--frames takes a whole number of physics frames, 1 or more (got \"0\")." })
  assert.deepEqual(await audit(t, dir, "noscene", []), { scene: "", error: "--scene res://path.tscn is required." })
})

test("the runner finds test_*.gd recursively, runs each test with t in source order between its hooks, and reports passes, failures with lines, script errors and a parse error", real, async (t) => {
  const dir = await project(t, "tests")
  // The default 10 s timeout: on a loaded machine a short one could catch the 50 ms timer test.
  const results = await runner(t, dir, "all", ["--dir", "res://test"])
  assert.deepEqual(Object.keys(results).sort(), ["errors", "failed", "incomplete", "notRun", "output", "passed", "tests", "total"])
  assert.deepEqual([results.total, results.passed, results.failed, results.errors, results.incomplete], [11, 5, 2, 4, true])
  for (const entry of results.tests) assert.ok(typeof entry.ms === "number" && entry.ms >= 0, `${entry.name} has its ms`)
  // The test after a failed before_all is not run, and says so.
  assert.deepEqual(results.notRun, [{ script: "res://test/nested/test_setup.gd", name: "test_skipped_after_failed_setup", reason: "before_all failed, so the script's tests did not run." }])
  const async = "res://test/nested/test_async.gd"
  const math = "res://test/test_math.gd"
  assert.deepEqual(untimed(results).tests, [
    { script: async, name: "test_ready_ran_in_tree", status: "pass" },
    { script: async, name: "test_awaits_a_timer", status: "pass" },
    { script: async, name: "test_script_error", status: "error", message: "Cannot call method 'queue_free' on a null value.", line: 21 },
    { script: async, name: "test_error_after_await", status: "error", message: "Out of bounds get index '3' (on base: 'Array')", line: 28 },
    { script: "res://test/nested/test_setup.gd", name: "before_all", status: "error", message: "Invalid access to property or key 'missing' on a base object of type 'Dictionary'.", line: 6 },
    { script: "res://test/test_broken.gd", name: "(load)", status: "error", message: "Parse Error: Expected expression for variable initial value after \"=\".", line: 5 },
    { script: math, name: "test_adds", status: "pass" },
    { script: math, name: "test_compares_mixed_types", status: "fail", message: "an int is not a string: expected \"1\", got 1", line: 25 },
    { script: math, name: "test_hooks_ran_in_order", status: "pass" },
    { script: math, name: "test_without_t", status: "pass" },
    { script: math, name: "test_keeps_the_first_failure", status: "fail", message: "vectors: expected Vector2(1, 1.5) within 0.1, got Vector2(1, 1)", line: 37 },
  ])
})

test("the runner's filter runs only matching tests without loading other files, and a missing folder or a bad argument still writes the results shape", real, async (t) => {
  const dir = await project(t, "tests")
  // The unparsable test_broken.gd declares no test named so: it is skipped unloaded, not reported.
  const filtered = await runner(t, dir, "filtered", ["--dir=res://test/", "--filter", "adds"])
  assert.deepEqual(untimed(filtered), { total: 1, passed: 1, failed: 0, errors: 0, tests: [{ script: "res://test/test_math.gd", name: "test_adds", status: "pass" }] })
  assert.deepEqual(untimed(await runner(t, dir, "missing", ["--dir", "res://nope"])), { total: 0, passed: 0, failed: 0, errors: 0, tests: [], error: "There is no folder res://nope." })
  assert.deepEqual(untimed(await runner(t, dir, "badtimeout", ["--timeout-ms", "soon"])),
    { total: 0, passed: 0, failed: 0, errors: 0, tests: [], error: "--timeout-ms takes a whole number of milliseconds, 1 or more (got \"soon\")." })
})

test("a test or hook that times out ends the run before anything can run beside its late coroutine: the rest is listed as not run and the report is incomplete", real, async (t) => {
  const dir = await project(t, "tests")
  // Each timed-out call awaits 3 s against a 1 s timeout, a margin no loaded machine blurs, and the
  // process ends long before the call would resume. test_cleanup.gd's after_each, its next test, its
  // after_all and the later scripts' tests would all have run beside its first test.
  const stoppedBy = (what, script) => `${what} in ${script} timed out after 1000 ms and may still be running, so the runner stopped rather than run anything beside it.`
  const cleanup = "res://timeouts/test_cleanup.gd"
  const hook = "res://timeouts/test_hook.gd"
  const overlap = "res://timeouts/test_overlap.gd"
  const all = await runner(t, dir, "all", ["--dir", "res://timeouts", "--timeout-ms", "1000"])
  const late = stoppedBy("test_resumes_late", cleanup)
  assert.deepEqual(untimed(all), { total: 1, passed: 0, failed: 1, errors: 0, incomplete: true,
    tests: [{ script: cleanup, name: "test_resumes_late", status: "timeout", message: "The test did not finish within 1000 ms." }],
    notRun: [{ script: cleanup, name: "after_each", reason: late }, { script: cleanup, name: "test_after", reason: late }, { script: cleanup, name: "after_all", reason: late },
      { script: hook, name: "test_first", reason: late }, { script: hook, name: "test_second", reason: late },
      { script: overlap, name: "test_first_times_out", reason: late }, { script: overlap, name: "test_second_is_not_changed_by_the_timed_out_test", reason: late }] })
  assert.ok(all.tests[0].ms >= 1000)
  await writeFile(path.join(dir, "project/timeouts/cleanup_test.gd"), `extends Node
func test_ok(t) -> void:
	t.ok(true)
func after_all() -> void:
	await get_tree().create_timer(2.0).timeout
`)
  const teardown = await runner(t, dir, "teardown", ["--dir", "res://timeouts", "--timeout-ms", "150", "--filter", "cleanup_test.gd"])
  assert.deepEqual(teardown.tests.map((entry) => [entry.name, entry.status]), [["test_ok", "pass"], ["after_all", "timeout"]])
  assert.ok(teardown.tests[1].ms >= 150)
  // A before_each that resumes late stops the run the same way.
  const slowHook = stoppedBy("before_each of test_first", hook)
  assert.deepEqual(untimed(await runner(t, dir, "hook", ["--dir", "res://timeouts", "--timeout-ms", "1000", "--filter", "hook"])), { total: 1, passed: 0, failed: 1, errors: 0, incomplete: true,
    tests: [{ script: hook, name: "test_first", status: "timeout", message: "before_each did not finish within 1000 ms." }],
    notRun: [{ script: hook, name: "test_second", reason: slowHook }, { script: hook, name: "after_all", reason: slowHook }] })
  // The reviewer's case: the second test never runs while the first, timed out, can still set late.
  const reviewed = await runner(t, dir, "overlap", ["--dir", "res://timeouts", "--timeout-ms", "1000", "--filter", "overlap"])
  assert.deepEqual(untimed(reviewed), { total: 1, passed: 0, failed: 1, errors: 0, incomplete: true,
    tests: [{ script: overlap, name: "test_first_times_out", status: "timeout", message: "The test did not finish within 1000 ms." }],
    notRun: [{ script: overlap, name: "test_second_is_not_changed_by_the_timed_out_test", reason: stoppedBy("test_first_times_out", overlap) }] })
  // What must never run is anything beside the timed-out call: after_each, a later test or after_all.
  for (const run of [all, reviewed]) assert.doesNotMatch(run.output, /ran beside/, "no cleanup or later test ran beside the timed-out call")
})

test("the runner's limits are reported: past 500 loaded scripts or 2000 tests the rest is counted and listed as not run, and the result is incomplete rather than green", real, async (t) => {
  const dir = await project(t, "tests")
  const declare = (count) => `extends RefCounted\n${Array.from({ length: count }, (_, index) => `\n\nfunc test_${String(index).padStart(4, "0")}(t) -> void:\n\tt.ok(true)\n`).join("")}`
  // 501 scripts of one test each: the 501st is past the script limit.
  await mkdir(path.join(dir, "project", "many"))
  for (let index = 0; index <= 500; index++) await writeFile(path.join(dir, "project", "many", `test_${String(index).padStart(3, "0")}.gd`), declare(1))
  const many = await runner(t, dir, "many", ["--dir", "res://many"])
  assert.deepEqual([many.total, many.passed, many.incomplete], [500, 500, true])
  assert.deepEqual(many.truncated, { maxScripts: 500, scriptsNotRun: 1, testsNotRun: 1 })
  assert.deepEqual(many.notRun, [{ script: "res://many/test_500.gd", name: "test_0000", reason: "The runner runs at most 500 test scripts; this one is beyond that." }])
  // One script of 2001 tests, then one more script: the last test and the next script are past the test limit.
  await mkdir(path.join(dir, "project", "long"))
  await writeFile(path.join(dir, "project", "long", "test_a.gd"), declare(2001))
  await writeFile(path.join(dir, "project", "long", "test_b.gd"), declare(1))
  const long = await runner(t, dir, "long", ["--dir", "res://long"])
  assert.deepEqual([long.total, long.passed, long.incomplete], [2000, 2000, true])
  assert.deepEqual(long.truncated, { maxTests: 2000, scriptsNotRun: 1, testsNotRun: 2 })
  const reason = "The runner runs at most 2000 tests; they had all run before this one."
  assert.deepEqual(long.notRun, [{ script: "res://long/test_a.gd", name: "test_2000", reason }, { script: "res://long/test_b.gd", name: "test_0000", reason }])
})

test("the overlap check accounts for every pair of a body touching more than 32 colliders, each with its own depth, in 3D and in 2D", real, async (t) => {
  // The reviewer's scene: a frozen 30 m cube with 32 static 1 m cubes sunk 0.75 m into its face and one inside it (15.5 m deep).
  const dir3 = await project(t, "physics3d")
  const crowded3 = await audit(t, dir3, "crowded", ["--scene", "res://crowded.tscn", "--frames", "2"])
  // Equal depths come in the engine's order, so each pair's depth is compared by name, then the order by depth.
  const depths3 = Object.fromEntries(crowded3.overlaps.map((pair) => [pair.b, pair.depth]))
  assert.deepEqual(depths3, Object.fromEntries([...Array.from({ length: 32 }, (_, index) => [`Collider${String(index).padStart(2, "0")}`, 0.75]), ["Collider32", 15.5]]))
  assert.ok(crowded3.overlaps.every((pair) => pair.a === "Central" && Object.keys(pair).length === 3), "every pair is Central's, with no incomplete or related mark")
  assert.equal(crowded3.overlaps[0].b, "Collider32", "the deepest first")
  assert.deepEqual(crowded3.checked, { bodies: 34, pairs: 33, skippedBodies: 0, skippedPairs: 0, frames: 2 })
  // In 2D the 32 colliders are sunk 4, 6, 8 or 10 px by turn and the inner one 1520 px.
  const dir2 = await project(t, "physics2d")
  const crowded2 = await audit(t, dir2, "crowded", ["--scene", "res://crowded.tscn", "--frames", "2"])
  const depths = Object.fromEntries(crowded2.overlaps.map((pair) => [pair.b, pair.depth]))
  assert.deepEqual(depths, Object.fromEntries([...Array.from({ length: 32 }, (_, index) => [`Collider${String(index).padStart(2, "0")}`, 4 + (index % 4) * 2]), ["Collider32", 1520]]))
  assert.ok(crowded2.overlaps.every((pair) => pair.a === "Central" && Object.keys(pair).length === 3), "every pair is Central's, with no incomplete or related mark")
  assert.deepEqual(crowded2.overlaps.map((pair) => pair.depth), [...crowded2.overlaps.map((pair) => pair.depth)].sort((a, b) => b - a))
  assert.deepEqual(crowded2.checked, { bodies: 34, pairs: 33, skippedBodies: 0, skippedPairs: 0, frames: 2 })
})

test("navigation checks both ends against the mesh: an off-mesh origin or destination is unreachable with its gap, though Godot routes between the closest mesh points", real, async (t) => {
  // The reviewer's scene: Outside hangs 9530 px below the left island that holds Start and Goal.
  const dir = await project(t, "physics2d")
  const report = await audit(t, dir, "offmesh", ["--scene", "res://offmesh.tscn", "--frames", "2", "--markers", "Outside,Goal,Outside,Start,Goal"])
  assert.deepEqual(report.navigation.map(settled), [
    { from: "Outside", to: "Goal", reachable: false, gap: 0, gapFrom: 9530 },
    { from: "Goal", to: "Outside", reachable: false, gap: 9530 },
    { from: "Outside", to: "Start", reachable: false, gap: 0, gapFrom: 9530 },
    { from: "Start", to: "Goal", reachable: true, length: 608.3 },
  ])
})

test("an overlap is claimed only for what was measured: a query budget cut short leaves its pairs unverified without a depth, keeps an attributable bound, and a full contact list gives depthAtLeast", real, async (t) => {
  // budget.tscn is the 2D crowded scene (32 colliders sunk 4 to 10 px, one enclosed 1520 px deep) plus
  // Near, which Central's first shape, Probe, sinks 25 px into. With the real budget every depth is exact.
  const dir = await project(t, "physics2d")
  const full = await audit(t, dir, "full", ["--scene", "res://budget.tscn", "--frames", "2"])
  assert.deepEqual(Object.fromEntries(full.overlaps.map((pair) => [pair.b, pair.depth])),
    Object.fromEntries([...Array.from({ length: 32 }, (_, index) => [`Collider${String(index).padStart(2, "0")}`, 4 + (index % 4) * 2]), ["Collider32", 1520], ["Near", 25]]))
  assert.ok(full.overlaps.every((pair) => Object.keys(pair).length === 3) && !full.checked.incomplete)
  // With 2 queries Probe finds Near in one, and Central's big shape gets one full page of 32 of its 34
  // colliders before the budget ends; the statics get none. Nothing the cut page saw has a depth (an
  // unseen collider's contacts would have been counted as its), and Near keeps Probe's 25 px as a bound.
  const cut = await audit(t, dir, "cut", ["--scene", "res://budget.tscn", "--frames", "2"], await lowered(dir, "audit.gd", { MAX_QUERIES: 2 }))
  assert.deepEqual(cut.overlaps[0], { a: "Central", b: "Near", depthAtLeast: 25, unverified: true })
  assert.equal(cut.overlaps.length, 32, "the 31 other colliders the page saw (and Near), and none it did not")
  for (const pair of cut.overlaps.slice(1)) assert.deepEqual(pair, { a: "Central", b: pair.b, unverified: true })
  assert.equal(cut.checked.incomplete, true)
  assert.match(cut.warnings[0], /^The overlap check ran out of its 2 shape queries before finding everything that touches Central, .*; their pairs are unverified \(no depth is claimed for them\)/)
  // Fully enumerated pairs whose contacts fill the answer (here a single contact) report a lower bound.
  const crowded = await audit(t, dir, "contacts", ["--scene", "res://crowded.tscn", "--frames", "2"], await lowered(dir, "audit.gd", { MAX_CONTACTS: 1 }))
  assert.equal(crowded.overlaps.length, 33)
  for (const pair of crowded.overlaps) {
    assert.deepEqual(Object.keys(pair).sort(), ["a", "b", "depthAtLeast"])
    assert.ok(pair.depthAtLeast <= full.overlaps.find((exact) => exact.b === pair.b).depth, `${pair.b}: a bound never above the exact depth`)
  }
  assert.equal(crowded.checked.incomplete, undefined, "every collider was found; only the depths are bounds")
})

test("the runner records scope it did not inspect: discovery past its limit, and a capped script that only inherits its tests", real, async (t) => {
  // scope/ holds test_a, test_b, test_c (which inherits test_inherited from lib/base.gd), test_d and test_zz.
  const dir = await project(t, "tests")
  const complete = await runner(t, dir, "complete", ["--dir", "res://scope"])
  assert.deepEqual(untimed(complete).tests.map((entry) => `${entry.script}:${entry.name}:${entry.status}`), ["res://scope/test_a.gd:test_a:pass", "res://scope/test_b.gd:test_b:pass",
    "res://scope/test_c.gd:test_inherited:pass", "res://scope/test_d.gd:test_one:pass", "res://scope/test_zz.gd:test_zz_found:pass"])
  assert.equal(complete.incomplete, undefined)
  // A filter that names only an inherited test still loads the script that inherits it.
  assert.deepEqual(untimed(await runner(t, dir, "inherited", ["--dir", "res://scope", "--filter", "inherited"])).tests, [{ script: "res://scope/test_c.gd", name: "test_inherited", status: "pass" }])
  // Discovery limited to 4 scripts and runs to 2 (a private copy): test_zz is never found, test_c and
  // test_d are past the script limit, and test_c is counted though its source names no test.
  const capped = await lowered(dir, "runner.gd", { MAX_FOUND: 4, MAX_SCRIPTS: 2 })
  const limits = "The runner runs at most 2 test scripts; this one is beyond that."
  assert.deepEqual(untimed(await runner(t, dir, "capped", ["--dir", "res://scope"], capped)), { total: 2, passed: 2, failed: 0, errors: 0, incomplete: true,
    tests: [{ script: "res://scope/test_a.gd", name: "test_a", status: "pass" }, { script: "res://scope/test_b.gd", name: "test_b", status: "pass" }],
    notRun: [{ script: "res://scope/test_c.gd", name: "(script)", reason: `${limits} Its own source declares no test; any it inherits were not inspected.` },
      { script: "res://scope/test_d.gd", name: "test_one", reason: limits }],
    truncated: { maxFound: 4, maxScripts: 2, scriptsNotRun: 2, testsNotRun: 1 } })
  // A filter whose only match lies past discovery's limit is not "no tests": the run says it is incomplete.
  assert.deepEqual(untimed(await runner(t, dir, "beyond", ["--dir", "res://scope", "--filter", "zz"], capped)),
    { total: 0, passed: 0, failed: 0, errors: 0, tests: [], incomplete: true, truncated: { maxFound: 4 } })
})

test("a 2D replay reports pixel positions and a misplaced shape, and keeps the actual floor", real, async (t) => {
  const dir = await project(t, "physics2d")
  await writeFile(path.join(dir, "project/move.gd"), `extends CharacterBody2D
func _physics_process(delta: float) -> void:
	if Input.is_action_pressed("ui_right"):
		position.x += delta * 60.0
`)
  await writeFile(path.join(dir, "project/level.tscn"), `[gd_scene format=3]
[ext_resource type="Script" path="res://move.gd" id="1"]
[sub_resource type="RectangleShape2D" id="box"]
size = Vector2(32, 8)
[node name="Level" type="Node2D"]
[node name="Platform" type="StaticBody2D" parent="."]
[node name="Floor" type="CollisionShape2D" parent="Platform"]
position = Vector2(0, 24)
shape = SubResource("box")
[node name="Visual" type="Node2D" parent="."]
[node name="Misplaced" type="CollisionShape2D" parent="Visual"]
shape = SubResource("box")
[node name="Player" type="CharacterBody2D" parent="."]
script = ExtResource("1")
[node name="Shape" type="CollisionShape2D" parent="Player"]
shape = SubResource("box")
`)
  const report = await audit(t, dir, "level", ["--scene=level.tscn", "--track=Player", "--play=ui_right:15", "--frames=16"])
  assert.equal(report.trace?.units, "px", JSON.stringify(report))
  assert.deepEqual(report.trace.samples.map((sample) => sample.position), [[0, 0], [15, 0], [15, 0]])
  assert.deepEqual(report.trace.samples.slice(1).map((sample) => [sample.distance, sample.floorTicks]), [[15, 0], [0, 0]])
  assert.ok(!report.bodies.find((body) => body.path === "Player").stillMoving)
  assert.deepEqual(report.floor, { level: 20, from: "Platform" })
  assert.match(report.warnings.join(" "), /Visual\/Misplaced is under Node2D.*StaticBody2D/)
})

test("a replay measures a jump that lands back at its starting position within one phase", real, async (t) => {
  const dir = await project(t, "physics2d")
  await writeFile(path.join(dir, "project/jump.gd"), `extends CharacterBody2D
func _physics_process(_delta: float) -> void:
	position.y = -12 if Input.is_action_just_pressed("ui_accept") else 0
`)
  await writeFile(path.join(dir, "project/jump.tscn"), `[gd_scene format=3]
[ext_resource type="Script" path="res://jump.gd" id="1"]
[node name="Player" type="CharacterBody2D"]
script = ExtResource("1")
`)
  const report = await audit(t, dir, "jump", ["--scene=jump.tscn", "--track=.", "--play=ui_accept:3", "--frames=4"])
  assert.deepEqual(report.trace?.samples.map((sample) => sample.position), [[0, 0], [0, 0], [0, 0]], JSON.stringify(report))
  assert.deepEqual(report.trace.samples.slice(1).map((sample) => sample.distance), [24, 0])
  assert.deepEqual(report.trace.samples[1].min, [0, -12])
  assert.deepEqual([report.trace.samples[1].peakStep, report.trace.samples[1].peakAt, report.trace.samples[1].firstAir], [12, 1, 1])
  assert.deepEqual(report.trace.samples[2].min, [0, 0])
})

test("a grounded 3D player travels one metre and stops on release without losing floor contact", real, async (t) => {
  const dir = await project(t, "physics3d")
  await writeFile(path.join(dir, "project/player.gd"), `extends CharacterBody3D
func _physics_process(delta: float) -> void:
	velocity.x = 2.0 * Input.get_action_strength("ui_right")
	velocity.y -= 9.8 * delta
	move_and_slide()
`)
  await writeFile(path.join(dir, "project/walk.tscn"), `[gd_scene format=3]
[ext_resource type="Script" path="res://player.gd" id="1"]
[sub_resource type="BoxShape3D" id="ground"]
size = Vector3(10, 1, 10)
[sub_resource type="BoxShape3D" id="player"]
[node name="Scene" type="Node3D"]
[node name="Floor" type="StaticBody3D" parent="."]
[node name="Shape" type="CollisionShape3D" parent="Floor"]
position = Vector3(0, -0.5, 0)
shape = SubResource("ground")
[node name="Player" type="CharacterBody3D" parent="."]
position = Vector3(0, 0.5, 0)
script = ExtResource("1")
[node name="Shape" type="CollisionShape3D" parent="Player"]
shape = SubResource("player")
`)
  const report = await audit(t, dir, "walk", ["--scene=walk.tscn", "--track=Player", "--play=ui_right:30,-:15", "--frames=45"])
  assert.deepEqual(report.trace?.samples.slice(1).map((sample) => [sample.frame, sample.position[0], sample.floorTicks, sample.onFloor]),
    [[30, 1, 30, true], [45, 1, 15, true]], JSON.stringify(report))
  // The path includes sub-millimetre vertical corrections when the box settles onto the floor.
  assert.ok(Math.abs(report.trace.samples[1].distance - 1) < 0.002)
  assert.equal(report.trace.samples[2].distance, 0)
  assert.deepEqual(report.trace.samples[1].contacts, ["Floor"])
})

test("an audit retains the final score when the watched collectible disappears", real, async (t) => {
  const dir = await project(t, "physics2d")
  await writeFile(path.join(dir, "project/collect.gd"), `extends Node2D
var score: int = 0
var phase: Variant = 0
func _physics_process(_delta: float) -> void:
	if Input.is_action_just_pressed("ui_accept"):
		score += 1
		phase = "won"
		$Coin.queue_free()
`)
  await writeFile(path.join(dir, "project/collect.tscn"), `[gd_scene format=3]
[ext_resource type="Script" path="res://collect.gd" id="1"]
[node name="Level" type="Node2D"]
script = ExtResource("1")
[node name="Coin" type="Node2D" parent="."]
`)
  const report = await audit(t, dir, "collect", ["--scene=collect.tscn", "--track=.", "--play=ui_accept:4", "--frames=4", "--watch=.:score,.:phase,Coin:visible"])
  assert.deepEqual(report.trace?.state, { ".:score": 1, ".:phase": "won", "Coin:visible": null }, JSON.stringify(report))
  assert.match(report.warnings.join(" "), /Coin:visible.*unavailable/)
})

test("terminal_cases tests both event orders, duplicate outcomes, reset and state agreement", real, async (t) => {
  const dir = await project(t, "tests")
  await mkdir(path.join(dir, "project", "rounds"))
  await writeFile(path.join(dir, "project", "rounds", "test_round.gd"), `extends RefCounted
var phase := "play"
var events := []
var mode := ""
var resets := 0

func reset():
    resets += 1
    phase = "lost" if mode == "reset" else "play"

func finish(outcome):
    if phase != "play":
        if mode == "duplicate" and phase == outcome:
            events.append(outcome)
        if mode == "order" and phase == "lost" and outcome == "won":
            events.append(outcome)
        return
    events.append(outcome)
    if mode != "state" or outcome != "lost":
        phase = outcome

func cases(t, fault):
    mode = fault
    await t.terminal_cases(reset, {"won": finish.bind("won"), "lost": finish.bind("lost")}, func(): return phase, events)

func test_ok(t):
    await cases(t, "")
    t.eq(resets, 5)
    t.eq(phase, "play")
    t.eq(events.size(), 0)

func test_both(t):
    await cases(t, "order")

func test_same(t):
    await cases(t, "duplicate")

func test_phase(t):
    await cases(t, "state")

func test_reset(t):
    await cases(t, "reset")
`)
  const results = await runner(t, dir, "rounds", ["--dir", "res://rounds"])
  assert.deepEqual([results.passed, results.failed, results.errors], [1, 4, 0], results.output)
  assert.match(results.tests[1].message, /lost.*won.*expected only/)
  assert.match(results.tests[2].message, /won.*won.*expected only/)
  assert.match(results.tests[3].message, /state "play"/)
  assert.match(results.tests[4].message, /reset left terminal/)
})

test("the 3D audit reads active material overrides in memory once, skipping hidden meshes", real, async (t) => {
  const dir = await project(t, "physics3d")
  await writeFile(path.join(dir, "project/materials.tscn"), `[gd_scene format=3]
[sub_resource type="GradientTexture1D" id="texture"]
[sub_resource type="StandardMaterial3D" id="paint"]
albedo_texture = SubResource("texture")
normal_enabled = true
normal_texture = SubResource("texture")
[sub_resource type="ShaderMaterial" id="effect"]
[sub_resource type="BoxMesh" id="form"]
material = SubResource("paint")
[node name="Main" type="Node3D"]
[node name="Painted" type="MeshInstance3D" parent="."]
mesh = SubResource("form")
[node name="Overridden" type="MeshInstance3D" parent="."]
mesh = SubResource("form")
material_override = SubResource("effect")
[node name="Hidden" type="MeshInstance3D" parent="."]
mesh = SubResource("form")
visible = false
`)
  const report = await audit(t, dir, "materials", ["--scene", "res://materials.tscn", "--frames", "2"])
  assert.deepEqual(report.materials, { surfaces: 2, unassigned: 0, albedoMaps: 1, normalMaps: 1, shaders: 1, incomplete: false }, JSON.stringify(report))
})
