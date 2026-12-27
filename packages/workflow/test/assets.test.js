import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { assetEnv, assetNote, assetSentence, assetTargets, PHASES, planAssets, readAssetManifest, ROLES, segmentsFor, taskAssets, validateAssetEntries } from "../src/assets.js"
import { freezeTask } from "../src/team-config.js"
import { requireSettings } from "../src/test-tiers.js"
import { taskPath } from "../src/team-worktree.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { repository } from "./fixtures/team-repo.js"
import { assetAttemptsLeft, assetAttemptsStatus, planWithRetry, spendAssetAttempt } from "../src/asset-attempts.js"
import { removeLast } from "./fixtures/remove-last.js"

const shared = JSON.parse(await readFile(new URL("./fixtures/asset-targets.json", import.meta.url), "utf8"))
const PLANE = { id: "plane", file: "public/models/plane.glb", role: "hero", size_m: 8, distance_m: 10,
  movers: ["propeller", "aileron_l", "aileron_r", "elevator", "rudder"].map((name) => ({ name, pivot: "center", axis: "x" })) }
const CRATE = { id: "crate", file: "public/models/crate.glb", role: "prop", size_m: 1, instances: 12 }

test("the shared fixture's manifests give its targets, scene totals and segment counts, as nurel_bpy's twin checks too", () => {
  for (const item of shared.cases) {
    const planned = assetTargets(item.manifest.assets, item.manifest)
    assert.deepEqual(planned.targets, item.targets, item.name)
    assert.deepEqual(planned.scene, item.scene, item.name)
    assert.deepEqual(planned.assumptions, item.assumptions, item.name)
    for (const expected of item.segments) assert.equal(segmentsFor(expected.radius_m, item.targets[expected.asset]), expected.segments, `${item.name}: ${expected.asset} r ${expected.radius_m}`)
  }
  for (const item of shared.refused) assert.throws(() => assetTargets(item.manifest.assets, item.manifest), new RegExp(item.needs.toLocaleString("en-US")))
})

test("a hero is seen at its distance: pixels per meter, projected size, atlas, decoded texture, primitives and twice-target ceilings", () => {
  const planned = assetTargets([PLANE])
  const plane = planned.targets.plane
  // 800 px / (2 · 10 m · tan 25°) = 85.78 px per meter; 8 m spans 686 px, so a 1024 px atlas (nearest power of two to 1372).
  assert.deepEqual([plane.ppm, plane.px, plane.feature_m, plane.atlas, plane.maps], [85.78, 686.242, 0.035, 1024, 1])
  // Alone in the scene its share is the whole allowance, held to the hero cap at base: 30,000 × 0.5.
  assert.equal(plane.tris, ROLES.hero.cap * PHASES.base)
  assert.equal(plane.decodedMB, 1024 ** 2 * 4 * 4 / 3 / 1024 / 1024)
  assert.deepEqual(plane.ceiling, { tris: 30000, prims: 18, decodedMB: plane.decodedMB * 2 })
  assert.equal(plane.prims, ROLES.hero.prims + 5)
  assert.equal(assetSentence(plane), "plane: hero, 8 m, seen from 10 m — aim ≤ 15,000 triangles (ceiling 30,000), 4 static primitives + 5 movers, 1024 px atlas, ≤ 5.3 MB decoded")
  // One segment per 4 projected px: 2π · 0.2 m · 85.78 / 4 = 26.9; never under 6 or over 48.
  assert.deepEqual([segmentsFor(0.2, plane), segmentsFor(0.001, plane), segmentsFor(10, plane)], [27, 6, 48])
})

test("every default is printed: the viewport, the allowance, each asset's distance, instances, weight, phase and maps", () => {
  const planned = assetTargets([{ id: "hangar", file: "a/hangar.glb", role: "set", size_m: 30 }])
  assert.match(planned.assumptions[0], /^viewport 1280×800 at a 50° vertical field of view/)
  assert.match(planned.assumptions[1], /^scene allowance 150,000 triangles and 128 MB decoded texture/)
  assert.deepEqual(planned.targets.hangar.assumptions, ["seen from 60 m (2 × its size, the set default)", "1 instance", "weight 1", "base phase", "1 texture map (only the varying channel)"])
  assert.deepEqual(assetTargets([PLANE], { viewport: { width: 390, height: 844, fov: 60 }, scene: { tris: 60000, decodedMB: 64 } }).assumptions, [], "a manifest's own view and allowance are no assumption")
})

test("a target carries its entry's style and the view's field of view, which find ranks by, use restyles to and the distance render takes", async (t) => {
  const style = "weathered red WWI biplane"
  const planned = assetTargets([{ ...PLANE, style }, CRATE], { viewport: { width: 390, height: 844, fov: 60 }, scene: { tris: 60000, decodedMB: 64 } })
  assert.equal(planned.targets.plane.style, style)
  assert.equal(Object.hasOwn(planned.targets.crate, "style"), false, "an entry without a style gives a target without one")
  assert.deepEqual([planned.targets.plane.fov, planned.targets.crate.fov, assetTargets([CRATE]).targets.crate.fov], [60, 60, 50])
  // What a coder's workflow_asset_find and workflow_asset_use read: the target its task froze.
  const repo = await repository(t)
  await planAssets(repo.directory, { assets: [{ ...PLANE, style }], viewport: { width: 390, height: 844, fov: 60 } })
  const frozen = await taskAssets(repo.directory, ["plane"], repo.git(["rev-parse", "HEAD"]))
  assert.deepEqual([frozen.assets.targets.plane.style, frozen.assets.targets.plane.fov], [style, 60])
})

test("floors that cannot fit are refused with the numbers and the fixes; floors that push the scene over scale every share down", () => {
  assert.throws(() => assetTargets([{ ...CRATE, instances: 1001 }]),
    /their floors need 150,150 triangles, over the 150,000-triangle allowance: crate 1,001 × 150 \(prop floor\)\. Fix it with fewer instances, billboards or a smaller role .*raised allowance \(scene: \{ tris \}\)/)
  const scaled = assetTargets([{ id: "hero", file: "a/hero.glb", role: "hero", size_m: 8 }, { id: "rock", file: "a/rock.glb", role: "prop", size_m: 1, instances: 950, distance_m: 100 }])
  assert.ok(scaled.scene.tris <= 150000)
  assert.equal(scaled.targets.rock.tris, ROLES.prop.floor)
  assert.equal(scaled.targets.hero.tris, 150000 - 950 * 150)
  assert.match(scaled.assumptions.at(-1), /floors over the 150,000-triangle allowance, so every asset above its floor was scaled to 7% of its share/)
})

test("an authorized limit is the asset's target and ceiling, bounded by the machine's limits and the scene allowance", () => {
  const limits = { tris: 80000, reason: "the user asked for a high-detail plane" }
  const planned = assetTargets([{ ...PLANE, limits }, CRATE])
  assert.deepEqual([planned.targets.plane.tris, planned.targets.plane.ceiling.tris, planned.targets.plane.limitsOverride], [80000, 80000, limits])
  assert.equal(planned.targets.crate.tris, 1500, "the others share what the authorized limit leaves")
  assert.match(assetSentence(planned.targets.plane), /aim ≤ 80,000 triangles \(ceiling 80,000\).*\(authorized: the user asked for a high-detail plane\)$/)
  assert.throws(() => assetTargets([{ ...PLANE, instances: 2, limits }]), /their authorized limits and floors need 160,000 triangles.*plane's authorized 2 × 80,000/)
  assert.throws(() => assetTargets([{ ...PLANE, instances: 2, limits: { ...limits, decodedMB: 112 } }], { scene: { tris: 150000, decodedMB: 100 } }),
    /need 160,000 triangles.*\n.*textures cannot fit.*112.0 MB/, "both constraints are available in one planning response")
  assert.deepEqual(validateAssetEntries([{ ...PLANE, limits: { tris: 200001, reason: "more" } }]).errors, ["assets[0].limits.tris: must be whole triangles from 1 to 200,000, the machine's limit (got 200001)"])
  assert.match(validateAssetEntries([{ ...PLANE, limits: { decodedMB: 300, reason: "more" } }]).errors[0], /decodedMB: must be decoded megabytes above 0 and at most 256/)
})

test("entries are checked at the boundary: closed keys, types and nulls, each error naming what is accepted", () => {
  assert.deepEqual(validateAssetEntries("plane").errors, ["assets: must be a list of at most 256 asset entries (got \"plane\")"])
  assert.deepEqual(validateAssetEntries([{ id: "Plane", file: "/plane.glb", role: "vehicle", size_m: null, colour: "red", phase: "final", instances: 1.5,
    movers: [{ name: "prop", pivot: "middle", axis: "w", speed: 2 }, { name: "prop", pivot: [0, 1, 0], axis: "z" }], limits: { reason: "" } }, null, { ...CRATE, file: "public/models/plane.glb" }]).errors, [
    "assets[0]: unknown key colour; an entry takes only id, file, role, size_m, distance_m, instances, variants, weight, phase, movers, style, limits",
    "assets[0].id: must be 1-48 lowercase letters, digits, - or _, starting with a letter or digit, such as \"plane\" (got \"Plane\")",
    "assets[0].file: must be the model's repo-relative path, a .glb or .gltf file such as public/models/plane.glb (no leading / and no part starting with .) (got \"/plane.glb\")",
    "assets[0].role: must be one of hero, character, set, prop, pickup, background (got \"vehicle\")",
    "assets[0].size_m: must be the asset's largest real extent in meters, from 0.01 to 10000 (got null)",
    "assets[0].instances: must be how many show at once, a whole number from 1 to 100000 (got 1.5)",
    "assets[0].phase: must be one of blockout, base, detail (got \"final\")",
    "assets[0].movers[0]: unknown key speed; a mover takes only name, pivot, axis",
    "assets[0].movers[0].pivot: must be center or base, or a point [x, y, z] in meters (got \"middle\")",
    "assets[0].movers[0].axis: must be one of x, y, z (got \"w\")",
    "assets[0].movers: prop is named more than once",
    "assets[0].limits: must authorize at least one of tris, prims or decodedMB",
    "assets[0].limits.reason: must say why the limit is authorized, such as the user's ask, in at most 500 characters (got \"\")",
    "assets[1]: must be an object such as { \"id\": \"plane\", \"file\": \"public/models/plane.glb\", \"role\": \"hero\", \"size_m\": 8 } (got null)",
  ])
  assert.deepEqual(validateAssetEntries([PLANE, { ...CRATE, id: "plane", file: PLANE.file }]).errors, ["assets: id plane is given more than once; each asset has one entry", "assets: file public/models/plane.glb is given more than once; each model file is one asset"])
  assert.deepEqual(validateAssetEntries([PLANE]), { ok: true, entries: [PLANE] })
})

test("the one sentence names instances, a phase other than base and singular counts", () => {
  const planned = assetTargets([{ id: "coin", file: "a/coin.glb", role: "pickup", size_m: 0.3, instances: 40, phase: "blockout" }, { ...PLANE, movers: [PLANE.movers[0]] }])
  assert.equal(assetSentence(planned.targets.coin), "coin: pickup ×40, blockout phase, 0.3 m, seen from 2.4 m — aim ≤ 200 triangles each (ceiling 400), 1 static primitive, 256 px atlas, ≤ 0.33 MB decoded")
  assert.match(assetSentence(planned.targets.plane), /4 static primitives \+ 1 mover,/)
})

test("testing.json's assets key names the manifest: a repo-relative .json path, never outside the checkout", () => {
  assert.equal(requireSettings({ assets: "design/assets.json" }, "testing.json").assets, "design/assets.json")
  for (const value of ["../assets.json", "/etc/assets.json", ".nurel/assets.json", "assets/assets.js", null, 3])
    assert.throws(() => requireSettings({ assets: value }, "testing.json"), /assets in testing\.json must be the repo-relative path of the project's asset manifest/, String(value))
  assert.throws(() => requireSettings({ asset: "a.json" }, "testing.json"), /accepts only .*motion, assets, challenges, finish and \$schema/)
})

test("an asset's attempts are per phase: a new phase starts a fresh ledger, and main's retry with a reason gives the frozen phase one more round, refused whole when it names an unplanned asset", async (t) => {
  const repo = await repository(t)
  const store = repo.store
  const plan = (request) => planAssets(repo.directory, request, { target: "main" })
  await planWithRetry(store, { assets: [PLANE] }, plan)
  // A task's snapshot as workflow_task_start freezes it (src/assets.js taskAssets).
  const frozen = async () => ({ snapshot: { assets: (await taskAssets(repo.directory, ["plane"])).assets } })
  const spend = (task, tool = "workflow_asset_find") => store.withStoreLock((tx) => spendAssetAttempt(tx, task, tool, { asset: "plane" }))
  const base = await frozen()
  await spend(base)
  await spend(base)
  await assert.rejects(spend(base), /Not run: plane has used its 2 finds in the base phase\. Build it with workflow_blender \(state why no base fit\)/)
  const head = repo.git(["rev-parse", "HEAD"])
  await assert.rejects(planWithRetry(store, { retry: { plane: "the Kenney sync added biplanes", tower: "taller" } }, plan), /^Error: Nothing was planned: retry names tower, which the asset plan does not have; it plans plane\. Use the shape \{"plane": "<why>"\}\.$/)
  await assert.rejects(planWithRetry(store, { retry: { id: "plane", why: "need more tries" } }, plan), /retry names id, why, which the asset plan does not have; it plans plane\. Do not pass id\/why as keys; use the planned asset id itself as the key, e\.g\. \{"plane": "<why>"\}\./)
  await assert.rejects(planWithRetry(store, { retry: { why: "need more tries" } }, plan), /retry names why, which the asset plan does not have; it plans plane\. Do not pass why as keys; use the planned asset id itself as the key, e\.g\. \{"plane": "<why>"\}\./)
  await assert.rejects(planWithRetry(store, { retry: "need more tries" }, plan), /retry maps each asset id to why it gets another round.*using the shape \{"plane": "<why>"\}/)
  await assert.rejects(planWithRetry(store, { assets: [CRATE], retry: { plane: " " } }, plan), /retry maps each asset id to why it gets another round/)
  assert.equal(repo.git(["rev-parse", "HEAD"]), head, "a refused retry plans nothing")
  assert.equal(await assetAttemptsLeft(store, base.snapshot, "plane"), "plane, base phase: 0 of 2 finds and 2 of 2 imports left")
  // A retry alone changes no requirement and commits nothing; the running task's base phase gets the round.
  assert.equal(await planWithRetry(store, { retry: { plane: "the Kenney sync added biplanes" } }, plan),
    "Retry granted: plane, base phase: 2 of 4 finds and 4 of 4 imports left (1 more round from main: the Kenney sync added biplanes).")
  assert.equal(repo.git(["rev-parse", "HEAD"]), head)
  await spend(base)
  await spend(base)
  await assert.rejects(spend(base), /plane has used its 4 finds in the base phase/)
  // Main raises the phase: a task that freezes it starts a fresh ledger, and the base phase keeps its own.
  assert.match(await planWithRetry(store, { assets: [{ ...PLANE, phase: "detail" }] }, plan), /planned plane\. Committed/)
  const detail = await frozen()
  await spend(detail)
  await spend(detail, "workflow_asset_use")
  assert.deepEqual(await assetAttemptsStatus(store, detail), { assetAttempts: { plane: "plane, detail phase: 1 of 2 finds and 1 of 2 imports left" } })
  assert.equal(await assetAttemptsLeft(store, base.snapshot, "plane"), "plane, base phase: 0 of 4 finds and 4 of 4 imports left (1 more round from main: the Kenney sync added biplanes)")
  // A plan and a retry together: the retry goes to the phase the plan leaves the asset in.
  assert.match(await planWithRetry(store, { assets: [CRATE], retry: { plane: "a closer view needs a better base" } }, plan),
    /planned crate\. Committed [\s\S]*\nRetry granted: plane, detail phase: 3 of 4 finds and 3 of 4 imports left \(1 more round from main: a closer view needs a better base\)\.$/)
})

test("workflow_asset_plan never writes the manifest through a folder that links outside the project", async (t) => {
  const repo = await repository(t)
  const { mkdtemp, readdir, symlink } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const outside = await mkdtemp(path.join(tmpdir(), "nurel-assets-outside-"))
  t.after(() => import("node:fs/promises").then((fs) => fs.rm(outside, { recursive: true, force: true })))
  await symlink(outside, path.join(repo.directory, "assets"))
  await assert.rejects(planAssets(repo.directory, { assets: [PLANE] }, { target: "main" }), /The asset plan was not written: assets\/assets\.json leads outside the project through a link/)
  assert.deepEqual(await readdir(outside), [], "nothing was written there")
})

test("workflow_asset_plan writes and commits the manifest, revises and removes by id, and a refusal changes nothing", async (t) => {
  const repo = await repository(t)
  const file = path.join(repo.directory, "assets/assets.json")
  const first = await planAssets(repo.directory, { assets: [PLANE, CRATE] }, { target: "main" })
  assert.match(first, /^assets\/assets\.json: planned plane, crate\. Committed [0-9a-f]{10} on main\.\n/)
  assert.match(first, /\n- plane: hero, 8 m, seen from 10 m — aim ≤ 15,000 triangles/)
  assert.match(first, /\nScene: [\d,]+ of 150,000 triangles, [\d.]+ of 128 MB decoded\.\n/)
  assert.match(first, /\nAssumed: viewport 1280×800.*\nAssumed for crate: seen from 8 m/s)
  assert.equal(repo.git(["log", "-1", "--format=%s"]), "Plan 3D assets: plane, crate")
  assert.equal(repo.git(["status", "--porcelain"]), "", "the new manifest is committed, nothing else changed")
  const manifest = JSON.parse(await readFile(file, "utf8"))
  assert.deepEqual(manifest, { version: 1, assets: [PLANE, CRATE] })

  const second = await planAssets(repo.directory, { assets: [{ ...PLANE, size_m: 9 }], remove: ["crate"], scene: { tris: 60000, decodedMB: 64 } }, { target: "main" })
  assert.match(second, /planned plane; removed crate; set the scene's view and allowance\. Committed/)
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { version: 1, scene: { tris: 60000, decodedMB: 64 }, assets: [{ ...PLANE, size_m: 9 }] })
  assert.match(await planAssets(repo.directory, { assets: [{ ...PLANE, size_m: 9 }] }, { target: "main" }), /Unchanged, so nothing was committed\./)

  const head = repo.git(["rev-parse", "HEAD"])
  const before = await readFile(file, "utf8")
  await assert.rejects(planAssets(repo.directory, { remove: ["boat"] }), /remove: boat is not in assets\/assets\.json, which plans plane/)
  await assert.rejects(planAssets(repo.directory, { assets: [{ ...CRATE, instances: 401 }] }), /their floors need/)
  await assert.rejects(planAssets(repo.directory, { assets: [{ ...CRATE, role: "box" }] }), /Nothing was planned:\nassets\[0\]\.role: must be one of hero/)
  await assert.rejects(planAssets(repo.directory, {}), /give assets to plan, ids to remove, or the scene's viewport or allowance/)
  await assert.rejects(planAssets(repo.directory, { assets: [CRATE] }, { target: "release" }), /The asset plan was not committed, so assets\/assets\.json is as it was: The main checkout is on main, not the team's target branch release/)
  assert.deepEqual([repo.git(["rev-parse", "HEAD"]), await readFile(file, "utf8"), repo.git(["status", "--porcelain"])], [head, before, ""], "every refusal leaves the branch, the manifest and the index as they were")
})

test("a refused first plan leaves no manifest and no index entry behind", async (t) => {
  const repo = await repository(t)
  await assert.rejects(planAssets(repo.directory, { assets: [PLANE] }, { target: "release" }), /not committed/)
  assert.equal(await readFile(path.join(repo.directory, "assets/assets.json"), "utf8").catch(() => "absent"), "absent")
  assert.equal(repo.git(["status", "--porcelain", "--untracked-files=all"]), "")
})

test("readers get the manifest from the checkout or a commit, checked, and testing.json may move it", async (t) => {
  const repo = await repository(t)
  assert.deepEqual(await readAssetManifest(repo.directory), { file: "assets/assets.json", status: "absent" })
  await mkdir(path.join(repo.directory, ".nurel"), { recursive: true })
  await writeFile(path.join(repo.directory, ".nurel/testing.json"), JSON.stringify({ assets: "design/assets.json" }))
  await planAssets(repo.directory, { assets: [PLANE] })
  const text = await readFile(path.join(repo.directory, "design/assets.json"), "utf8")
  const read = await readAssetManifest(repo.directory, { commit: repo.git(["rev-parse", "HEAD"]) })
  assert.deepEqual(read, { file: "design/assets.json", status: "ok", manifest: { version: 1, assets: [PLANE] }, sha256: createHash("sha256").update(text).digest("hex") })
  await writeFile(path.join(repo.directory, "design/assets.json"), "{ not json")
  assert.equal((await readAssetManifest(repo.directory)).status, "not-json")
  await writeFile(path.join(repo.directory, "design/assets.json"), JSON.stringify({ version: 2, assets: [{ ...PLANE, role: "boss" }], extra: 1 }))
  assert.deepEqual((await readAssetManifest(repo.directory)).errors, ["unknown key extra; the manifest takes only version, viewport, scene, assets", "version: must be 1 (got 2)",
    "assets[0].role: must be one of hero, character, set, prop, pickup, background (got \"boss\")"])
  await assert.rejects(planAssets(repo.directory, { assets: [CRATE] }), /design\/assets\.json cannot be planned on: it is invalid:\nunknown key extra/)
})

test("a base commit's manifest is the one its own testing.json names: changing only the working testing.json never moves the base's read", async (t) => {
  const repo = await repository(t)
  await mkdir(path.join(repo.directory, ".nurel"), { recursive: true })
  await writeFile(path.join(repo.directory, ".nurel/testing.json"), JSON.stringify({ assets: "assets/old.json" }))
  repo.git(["add", "-f", ".nurel/testing.json"])
  repo.git(["commit", "-qm", "point at old.json"])
  await planAssets(repo.directory, { assets: [PLANE] })
  const base = repo.git(["rev-parse", "HEAD"])
  const before = await readAssetManifest(repo.directory, { commit: base })
  assert.deepEqual([before.file, before.status], ["assets/old.json", "ok"])
  await writeFile(path.join(repo.directory, ".nurel/testing.json"), JSON.stringify({ assets: "assets/new.json" }))
  assert.deepEqual(await readAssetManifest(repo.directory, { commit: base }), before, "the base read is unchanged")
  assert.deepEqual(await readAssetManifest(repo.directory), { file: "assets/new.json", status: "absent" }, "the working read follows the working testing.json")
  assert.deepEqual(Object.keys((await taskAssets(repo.directory, ["plane"], base)).assets.targets), ["plane"], "a task at the base still freezes the base's asset")
  // A base that holds no testing.json (a project that keeps it untracked) reads the workspace's.
  repo.git(["rm", "-q", "--cached", ".nurel/testing.json"])
  repo.git(["commit", "-qm", "untrack testing.json"])
  assert.equal((await readAssetManifest(repo.directory, { commit: repo.git(["rev-parse", "HEAD"]) })).file, "assets/new.json")
})

test("a task freezes its assets' targets at its base, and the manifest's path whenever the base has one", async (t) => {
  const repo = await repository(t)
  const base = repo.git(["rev-parse", "HEAD"])
  assert.deepEqual(await taskAssets(repo.directory, undefined, base), {}, "no manifest: nothing frozen")
  await assert.rejects(taskAssets(repo.directory, ["plane"], base), /There is no asset manifest at assets\/assets\.json on the main branch, so assets plane name nothing: plan them with workflow_asset_plan first/)
  await planAssets(repo.directory, { assets: [PLANE, CRATE] })
  const head = repo.git(["rev-parse", "HEAD"])
  await planAssets(repo.directory, { assets: [{ ...PLANE, size_m: 20 }] })
  assert.deepEqual(await taskAssets(repo.directory, undefined, head), { manifest: "assets/assets.json" })
  await assert.rejects(taskAssets(repo.directory, ["plane", "boat"], head), /No asset boat in assets\/assets\.json on the main branch, which plans plane, crate/)
  await assert.rejects(taskAssets(repo.directory, "plane", head), /assets must list 1 to 64 asset ids/)
  const frozen = await taskAssets(repo.directory, ["plane", "plane"], head)
  const planned = assetTargets([PLANE, CRATE])
  assert.deepEqual(frozen, { manifest: "assets/assets.json", assets: { manifestSha: (await readAssetManifest(repo.directory, { commit: head })).sha256,
    targets: { plane: planned.targets.plane }, files: { plane: PLANE.file }, variantFiles: { plane: [PLANE.file] },
    scene: { allowance: planned.scene.allowance, viewport: planned.viewport, planned: { tris: planned.scene.tris, decodedMB: planned.scene.decodedMB },
      others: { crate: { file: CRATE.file, instances: 12, tris: planned.targets.crate.tris, decodedMB: planned.targets.crate.decodedMB } } } } }, "the base's manifest decides, never the checkout's newer one")
})

// The phase row of the finish level (src/finish.js): a task freezes no phase above its criterion's
// level, read from its goal link, which goalLink makes on the real ledger and store.
test("a task can't freeze an asset phase above its criterion's finish level: detail only at polish, and the refusal says how to go on", async (t) => {
  const { applyCriterionChange, setUserGoal } = await import("../src/goal.js")
  const { goalFocus, goalLink } = await import("../src/goal-focus.js")
  const { teamStore } = await import("../src/team-store.js")
  const repo = await repository(t)
  await planAssets(repo.directory, { assets: [{ ...PLANE, phase: "detail" }, { ...CRATE, phase: "blockout" }] })
  const head = repo.git(["rev-parse", "HEAD"])
  await setUserGoal(repo.directory, "A biplane over the field", "ses_main")
  const change = (action, payload) => applyCriterionChange(repo.directory, { action, payload, reason: "The user named it", by: "user" })
  await change("add", { text: "The biplane reads as a biplane up close" })
  const link = async (serves) => goalLink(await goalFocus(await teamStore(repo.directory)), serves === "side" ? { serves, sideReason: "The hangar door blocks the runway" } : { serves })
  for (const level of ["solid", "ship"]) {
    if (level === "ship") await change("level", { finish: "ship" })
    await assert.rejects(taskAssets(repo.directory, ["plane"], head, await link("C1")),
      new RegExp(`^Error: Asset plane is planned at detail phase, above base, the most C1's finish level \\(${level}\\) takes\\. Plan it at base with workflow_asset_plan, or ask the user whether C1 should be polish: record the level they choose with workflow_goal_plan action level, then start the task again\\.$`), level)
    assert.equal((await taskAssets(repo.directory, ["crate"], head, await link("C1"))).assets.targets.crate.phase, "blockout", `${level}: a phase under the ceiling freezes`)
  }
  await assert.rejects(taskAssets(repo.directory, ["plane"], head, await link("side")), /the most goal G1's finish level \(ship\) takes/, "side work takes the goal's level")
  await change("level", { criterion: "C1", finish: "polish" })
  assert.equal((await taskAssets(repo.directory, ["plane"], head, await link("C1"))).assets.targets.plane.phase, "detail", "polish: the criterion's own level beats the goal's")
  assert.equal((await taskAssets(repo.directory, ["plane"], head)).assets.targets.plane.phase, "detail", "a task outside a goal has no ceiling")
})

test("a task freezes its admitted context: viewport, scene allowance, the planned totals and the other assets' files and planned shares, with each target's instances, style and fov", async (t) => {
  const repo = await repository(t)
  const viewport = { width: 390, height: 844, fov: 60 }
  const scene = { tris: 60000, decodedMB: 64 }
  const coin = { id: "coin", file: "public/models/coin.glb", role: "pickup", size_m: 0.3, instances: 40 }
  await planAssets(repo.directory, { assets: [{ ...PLANE, style: "IMG-7", instances: 2 }, CRATE, coin], viewport, scene })
  const base = repo.git(["rev-parse", "HEAD"])
  const frozen = (await taskAssets(repo.directory, ["plane"], base)).assets
  const planned = assetTargets([{ ...PLANE, style: "IMG-7", instances: 2 }, CRATE, coin], { viewport, scene })
  assert.deepEqual(frozen.scene, { allowance: scene, viewport, planned: { tris: planned.scene.tris, decodedMB: planned.scene.decodedMB },
    others: { crate: { file: CRATE.file, instances: 12, tris: planned.targets.crate.tris, decodedMB: planned.targets.crate.decodedMB },
      coin: { file: coin.file, instances: 40, tris: planned.targets.coin.tris, decodedMB: planned.targets.coin.decodedMB } } })
  assert.deepEqual([frozen.targets.plane.instances, frozen.targets.plane.style, frozen.targets.plane.fov], [2, "IMG-7", 60])
  // A later plan with another view and allowance never reaches the frozen admission.
  await planAssets(repo.directory, { assets: [CRATE], viewport: { width: 1280, height: 800, fov: 40 }, scene: { tris: 150000, decodedMB: 128 } })
  assert.deepEqual((await taskAssets(repo.directory, ["plane"], base)).assets, frozen)
  assert.match(assetNote({ assets: frozen }), /\nThe gate also holds the whole scene to its allowance: every planned asset's model as this candidate holds it, measured \(triangles × instances, the planned target only for a model not built yet\), within 60,000 triangles \(planned [\d,]+\), and their decoded texture within 64 MB\.\nAim at the targets: only a ceiling or the scene's allowance fails the gate\./)
})

test("a size or distance too small to see is refused, and any derived number that is not finite refuses the plan with a reason", () => {
  assert.deepEqual(validateAssetEntries([{ ...PLANE, distance_m: Number.MIN_VALUE }, { ...CRATE, size_m: 0.001 }]).errors, [
    "assets[0].distance_m: must be its viewing distance in meters, from 0.01 to 100000, or left out for the role's default (got 5e-324)",
    "assets[1].size_m: must be the asset's largest real extent in meters, from 0.01 to 10000 (got 0.001)",
  ])
  assert.equal(validateAssetEntries([{ ...PLANE, size_m: 0.01, distance_m: 0.01 }]).ok, true)
  // Past the boundary (a manifest no validation saw), Infinity pixels per meter and NaN triangles never freeze as null.
  assert.throws(() => assetTargets([{ ...PLANE, distance_m: Number.MIN_VALUE }, CRATE]),
    /^Error: The assets cannot be sized: plane's ppm comes to Infinity \(size_m 8, distance_m 5e-324\); plane's px comes to Infinity .*Give each a real size and viewing distance, at least 0\.01 m\. Nothing was planned\.$/)
})

test("freezing keeps every snapshot without assets byte-identical, and stores them only when given", () => {
  const registry = teamRegistry()
  const plain = JSON.stringify(freezeTask(registry, "glm-coder", { paths: ["src/**"] }))
  assert.equal(JSON.stringify(freezeTask(registry, "glm-coder", { paths: ["src/**"], assets: undefined, manifest: undefined })), plain)
  assert.equal(Object.hasOwn(JSON.parse(plain), "assets"), false)
  assert.equal(Object.hasOwn(JSON.parse(plain).permission, "manifest"), false)
  const assets = { manifestSha: "a".repeat(64), targets: { plane: assetTargets([PLANE]).targets.plane }, files: { plane: PLANE.file } }
  const snapshot = freezeTask(registry, "glm-coder", { paths: ["src/**"], assets, manifest: "assets/assets.json" })
  assert.deepEqual([snapshot.assets, snapshot.permission.manifest], [assets, "assets/assets.json"])
})

test("asset environments retain the public serializer through the lightweight tool helpers", async () => {
  assert.equal((await import("../src/asset-tools.js")).assetEnv, assetEnv)
  assert.deepEqual(assetEnv(undefined), {})
  assert.deepEqual(assetEnv(null), {})
})

test("a coder may never write the asset manifest its task froze, in any case of its name", async (t) => {
  const worktree = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-asset-task-")))
  removeLast(t, worktree)
  const task = { id: "task-assets", worktree, snapshot: { permission: { maximumPaths: null, taskPaths: null, bash: null, manifest: "assets/assets.json" } } }
  await assert.rejects(taskPath(task, "assets/assets.json", { write: true }), /Task cannot change the asset manifest assets\/assets\.json: it holds main's requirements.*workflow_asset_plan/)
  await assert.rejects(taskPath(task, path.join(worktree, "Assets/Assets.json"), { write: true }), /cannot change the asset manifest/)
  assert.equal(await taskPath(task, "assets/assets.json"), "assets/assets.json", "it may read it")
  assert.equal(await taskPath(task, "assets/plane.json", { write: true }), "assets/plane.json")
  const { manifest, ...permission } = task.snapshot.permission
  assert.equal(await taskPath({ ...task, snapshot: { permission } }, "assets/assets.json", { write: true }), "assets/assets.json", `a task frozen without ${manifest} may write there`)
})

test("a task's coder reads one sentence per frozen asset, and its Blender runs get the targets by file", () => {
  const targets = assetTargets([PLANE, CRATE]).targets
  const snapshot = { assets: { manifestSha: "b".repeat(64), targets: { plane: targets.plane, crate: targets.crate }, files: { plane: PLANE.file, crate: CRATE.file } } }
  const note = assetNote(snapshot)
  assert.equal(note.split("\n").length, 4)
  assert.equal(note.split("\n")[1], `- public/models/plane.glb: ${assetSentence(targets.plane)}`)
  assert.match(note, /never edit it/)
  assert.deepEqual(JSON.parse(assetEnv(snapshot).NURELCODE_ASSET), { [PLANE.file]: targets.plane, [CRATE.file]: targets.crate })
  assert.equal(assetNote({}), undefined)
  assert.deepEqual(assetEnv({}), {})
})

test("L55 + S201 + S204: variants validation, frozen variant paths, texture budgeting, free distinct same-kit imports, and motion-ranked exhaustion advice", async (t) => {
  const { updateCatalogue } = await import("../src/asset-catalogue.js")
  const { recordFindOutcome } = await import("../src/asset-find-gate.js")
  const pedEntry = { id: "pedestrian", file: "models/pedestrian.glb", role: "character", size_m: 1.75, variants: 3 }
  const singleEntry = { id: "pedestrian", file: "models/pedestrian.glb", role: "character", size_m: 1.75 }
  assert.equal(validateAssetEntries([pedEntry]).ok, true)
  assert.match(validateAssetEntries([{ ...pedEntry, variants: 0 }]).errors[0], /variants: must be how many distinct models/)
  assert.match(validateAssetEntries([{ ...pedEntry, variants: 9 }]).errors[0], /variants: must be how many distinct models/)
  assert.match(validateAssetEntries([{ ...pedEntry, instances: 2, variants: 3 }]).errors[0], /variants: cannot exceed instances/)
  assert.match(validateAssetEntries([pedEntry, { id: "extra", file: "models/pedestrian_b.glb", role: "character", size_m: 1.75 }]).errors[0], /models\/pedestrian_b\.glb is given more than once/)
  // S208: 33 assets × 8 variants = 264 planned model files exceeds MAX_ASSETS (256) and is refused at plan time.
  const tooManyVariants = Array.from({ length: 33 }, (_, i) => ({ id: `prop_${i}`, file: `models/prop_${i}.glb`, role: "prop", size_m: 1, variants: 8 }))
  assert.match(validateAssetEntries(tooManyVariants).errors[0], /total planned model files including variants \(264\) exceeds the limit of 256/)

  const plannedSingle = assetTargets([singleEntry])
  const plannedMulti = assetTargets([pedEntry])
  assert.equal(plannedMulti.targets.pedestrian.instances, 3, "variants defaults instances when omitted")
  assert.equal(plannedMulti.targets.pedestrian.variants, 3)
  assert.equal(plannedMulti.scene.decodedMB, 3 * plannedMulti.targets.pedestrian.decodedMB, "planned scene decoded texture counts each distinct variant")
  assert.equal(plannedSingle.scene.decodedMB, plannedSingle.targets.pedestrian.decodedMB)
  assert.match(assetSentence(plannedMulti.targets.pedestrian), /character ×3 \(3 distinct variants\)/)

  const repo = await repository(t)
  await planAssets(repo.directory, { assets: [pedEntry] })
  const frozen = await taskAssets(repo.directory, ["pedestrian"])
  assert.deepEqual(frozen.assets.variantFiles, {
    pedestrian: ["models/pedestrian.glb", "models/pedestrian_b.glb", "models/pedestrian_c.glb"],
  })
  const envMap = JSON.parse(assetEnv({ assets: frozen.assets }).NURELCODE_ASSET)
  assert.deepEqual(Object.keys(envMap).sort(), ["models/pedestrian.glb", "models/pedestrian_b.glb", "models/pedestrian_c.glb"], "S205: assetEnv maps every variant path to target")
  assert.match(assetNote({ assets: frozen.assets }), /models\/pedestrian\.glb, models\/pedestrian_b\.glb, models\/pedestrian_c\.glb/)

  // Admission accounting with a local kit: kit listing = 0 imports, 1st member = 1 paid import,
  // repeated member on variant b = refused (0 spent), distinct members on b and c = 0 extra paid
  // imports, variant d past cap = refused, exhausted find ranks animated characters above canes.
  const home = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-l55-cat-")))
  removeLast(t, home)
  const rig = { skins: 1, animations: 3, clips: ["walk", "idle", "sprint"] }
  await updateCatalogue(home, () => [
    { provider: "kenney", id: "mini-characters", revision: "1", title: "Mini Characters", tags: ["character", "walk"], kind: "kit", formats: ["glb"], payload: { url: "https://kenney.nl/mini" }, syncedAt: new Date().toISOString() },
    { provider: "kenney", id: "mini-characters/aid-cane", revision: "1", title: "Aid Cane", tags: ["character", "prop"], kind: "model", formats: ["glb"], payload: { url: "https://kenney.nl/mini", member: "aid-cane.glb" }, stats: { triangles: 120 }, syncedAt: new Date().toISOString() },
    { provider: "kenney", id: "mini-characters/aid-cane-blind", revision: "1", title: "Aid Cane Blind", tags: ["character", "prop"], kind: "model", formats: ["glb"], payload: { url: "https://kenney.nl/mini", member: "aid-cane-blind.glb" }, stats: { triangles: 120 }, syncedAt: new Date().toISOString() },
    { provider: "kenney", id: "mini-characters/character-male-b", revision: "1", title: "Character Male B", tags: ["character", "walk", "pedestrian"], kind: "model", formats: ["glb"], payload: { url: "https://kenney.nl/mini", member: "character-male-b.glb" }, stats: { triangles: 1200 }, rig, syncedAt: new Date().toISOString() },
    { provider: "kenney", id: "mini-characters/character-female-a", revision: "1", title: "Character Female A", tags: ["character", "walk", "pedestrian"], kind: "model", formats: ["glb"], payload: { url: "https://kenney.nl/mini", member: "character-female-a.glb" }, stats: { triangles: 1200 }, rig, syncedAt: new Date().toISOString() },
    { provider: "kenney", id: "mini-characters/character-male-c", revision: "1", title: "Character Male C", tags: ["character", "walk", "pedestrian"], kind: "model", formats: ["glb"], payload: { url: "https://kenney.nl/mini", member: "character-male-c.glb" }, stats: { triangles: 1200 }, rig, syncedAt: new Date().toISOString() },
    { provider: "kenney", id: "mini-characters/character-female-b", revision: "1", title: "Character Female B", tags: ["character", "walk", "pedestrian"], kind: "model", formats: ["glb"], payload: { url: "https://kenney.nl/mini", member: "character-female-b.glb" }, stats: { triangles: 1200 }, rig, syncedAt: new Date().toISOString() },
    { provider: "kenney", id: "mini-characters/character-male-d", revision: "1", title: "Character Male D", tags: ["character", "walk", "pedestrian"], kind: "model", formats: ["glb"], payload: { url: "https://kenney.nl/mini", member: "character-male-d.glb" }, stats: { triangles: 1200 }, rig, syncedAt: new Date().toISOString() },
  ])
  const records = new Map()
  const tx = {
    readRecord: async (file) => records.get(file),
    writeRecord: async (file, value) => { records.set(file, structuredClone(value)) },
  }
  const pedTarget = { ...frozen.assets.targets.pedestrian, style: "walking pedestrian character" }
  const task = { snapshot: { assets: { ...frozen.assets, targets: { pedestrian: pedTarget } } } }
  const opts = { workspace: repo.directory, home }
  // 1. Kit listing spends 0 imports.
  await spendAssetAttempt(tx, task, "workflow_asset_use", { asset: "pedestrian", candidate: "kenney/mini-characters" }, opts)
  assert.equal(records.get("asset-attempts/pedestrian.base.json").imports, 0)
  // 2. First kit member spends 1 paid import.
  await spendAssetAttempt(tx, task, "workflow_asset_use", { asset: "pedestrian", candidate: "kenney/mini-characters/character-male-b" }, opts)
  assert.equal(records.get("asset-attempts/pedestrian.base.json").imports, 1)
  // 3. S201: repeating the first member on variant b is refused without spending attempts or slots.
  await assert.rejects(
    spendAssetAttempt(tx, task, "workflow_asset_use", { asset: "pedestrian", candidate: "kenney/mini-characters/character-male-b", variant: "b" }, opts),
    /already used for models\/pedestrian\.glb; choose a different member/,
  )
  assert.equal(records.get("asset-attempts/pedestrian.base.json").imports, 1)
  assert.deepEqual(Object.keys(records.get("asset-attempts/pedestrian.base.json").kitSlots["kenney/mini-characters"]), ["models/pedestrian.glb"])
  // 4. S204: exhausting find budget with kit open suggests unused walking characters (NOT aid-cane, NOT workflow_blender).
  await spendAssetAttempt(tx, task, "workflow_asset_find", { asset: "pedestrian" }, opts)
  await spendAssetAttempt(tx, task, "workflow_asset_find", { asset: "pedestrian" }, opts)
  await assert.rejects(
    spendAssetAttempt(tx, task, "workflow_asset_find", { asset: "pedestrian" }, opts),
    (error) => {
      assert.doesNotMatch(error.message, /Build it with workflow_blender/)
      assert.match(error.message, /Use another member of the kit you already opened/)
      assert.doesNotMatch(error.message, /aid-cane/)
      assert.doesNotMatch(error.message, /character-male-b/)
      assert.match(error.message, /character-(?:female|male)-/)
      return true
    },
  )
  // 5. Distinct members on variant b and c spend 0 extra paid imports.
  await spendAssetAttempt(tx, task, "workflow_asset_use", { asset: "pedestrian", candidate: "kenney/mini-characters/character-female-a", variant: "b" }, opts)
  await spendAssetAttempt(tx, task, "workflow_asset_use", { asset: "pedestrian", candidate: "kenney/mini-characters/character-male-c", variant: "c" }, opts)
  assert.equal(records.get("asset-attempts/pedestrian.base.json").imports, 1)
  // 6. Variant d exceeds planned cap of 3 -> refused.
  await assert.rejects(
    spendAssetAttempt(tx, task, "workflow_asset_use", { asset: "pedestrian", candidate: "kenney/mini-characters/character-female-b", variant: "d" }, opts),
    /not one of pedestrian's 3 planned variant paths/,
  )
  // 7. Exhausting paid imports on a covered kind with fitting find candidates NEVER says Build it with workflow_blender.
  const carTarget = assetTargets([{ id: "car", file: "models/car.glb", role: "prop", size_m: 4 }]).targets.car
  await recordFindOutcome({
    workspace: repo.directory,
    target: carTarget,
    file: "models/car.glb",
    query: "car",
    ranked: [{ entry: { provider: "kenney", id: "car-kit/sedan", revision: "1", title: "Sedan" }, gaps: [] }],
    look: { verdicts: { A: "fits" } },
  })
  const carTask = { snapshot: { assets: { targets: { car: carTarget }, files: { car: "models/car.glb" } } } }
  await spendAssetAttempt(tx, carTask, "workflow_asset_use", { asset: "car", candidate: "other/car-1" }, opts)
  await spendAssetAttempt(tx, carTask, "workflow_asset_use", { asset: "car", candidate: "other/car-2" }, opts)
  await assert.rejects(
    spendAssetAttempt(tx, carTask, "workflow_asset_use", { asset: "car", candidate: "other/car-3" }, opts),
    (error) => {
      assert.doesNotMatch(error.message, /Build it with workflow_blender/)
      assert.match(error.message, /Fitting catalogue candidates exist \(kenney\/car-kit\/sedan\)/)
      return true
    },
  )

  // Freshly frozen 3-instance, 1-file target freezes a single-path variantFiles list and refuses variant b,
  // while a legacy snapshot without variantFiles keeps its implicit instance slots with the same target hash.
  const { frozenAssetFiles } = await import("../src/asset-tools.js")
  const { assetTargetHash } = await import("../src/asset-find-gate.js")
  const singleRepo = await repository(t)
  await planAssets(singleRepo.directory, { assets: [{ id: "pedestrian", file: "models/pedestrian.glb", role: "character", size_m: 1.75, instances: 3 }] })
  const freshFrozen = (await taskAssets(singleRepo.directory, ["pedestrian"])).assets
  assert.deepEqual(freshFrozen.variantFiles, { pedestrian: ["models/pedestrian.glb"] })
  assert.deepEqual(frozenAssetFiles(freshFrozen, "pedestrian"), ["models/pedestrian.glb"])
  const freshTask = { snapshot: { assets: freshFrozen } }
  await assert.rejects(
    spendAssetAttempt(tx, freshTask, "workflow_asset_use", { asset: "pedestrian", candidate: "kenney/mini-characters/character-female-a", variant: "b" }, opts),
    /planned as a single model \(models\/pedestrian\.glb\)/,
  )
  const legacyAssets = { manifestSha: freshFrozen.manifestSha, targets: freshFrozen.targets, files: freshFrozen.files }
  assert.equal(assetTargetHash(legacyAssets.targets.pedestrian), assetTargetHash(freshFrozen.targets.pedestrian))
  assert.deepEqual(frozenAssetFiles(legacyAssets, "pedestrian"), ["models/pedestrian.glb", "models/pedestrian_b.glb", "models/pedestrian_c.glb"])
  const legacyRecords = new Map()
  const legacyTx = {
    readRecord: async (file) => legacyRecords.get(file),
    writeRecord: async (file, value) => { legacyRecords.set(file, structuredClone(value)) },
  }
  const legacyTask = { snapshot: { assets: legacyAssets } }
  await spendAssetAttempt(legacyTx, legacyTask, "workflow_asset_use", { asset: "pedestrian", candidate: "kenney/mini-characters/character-male-b" }, opts)
  await spendAssetAttempt(legacyTx, legacyTask, "workflow_asset_use", { asset: "pedestrian", candidate: "kenney/mini-characters/character-female-a", variant: "b" }, opts)
  assert.equal(legacyRecords.get("asset-attempts/pedestrian.base.json").imports, 1)
})

test("workflow_asset_plan appends one continuation note per active task when a frozen asset's files or variants change or a new id is added", async (t) => {
  const repo = await repository(t)
  const plan = (request) => planAssets(repo.directory, request, { target: "main" })
  const ped = { id: "pedestrian", file: "models/pedestrian.glb", role: "character", size_m: 1.75, instances: 3 }
  const car = { id: "car", file: "models/car.glb", role: "hero", size_m: 4 }
  await planWithRetry(repo.store, { assets: [ped, car] }, plan)
  const frozen = (await taskAssets(repo.directory, ["pedestrian"])).assets
  const runningTask = { id: "task-11111111111111111111111111111111", agent: "coder-1", state: "running", snapshot: { assets: frozen } }
  const endedTask = { id: "task-22222222222222222222222222222222", agent: "coder-2", state: "merged", snapshot: { assets: frozen } }
  const codeOnlyTask = { id: "task-33333333333333333333333333333333", agent: "coder-3", state: "running", snapshot: {} }
  const storeWithTasks = Object.create(repo.store, {
    tasks: { value: async () => [runningTask, endedTask, codeOnlyTask] },
  })

  // Changing size_m alone (no file/variant change, no added id) appends no running-task note.
  const resized = await planWithRetry(storeWithTasks, { assets: [{ ...ped, size_m: 1.8 }] }, plan)
  assert.doesNotMatch(resized, /Running task/)

  // Changing variants of a frozen id warns the active task (and not ended or code-only tasks).
  const widened = await planWithRetry(storeWithTasks, { assets: [{ ...ped, size_m: 1.8, variants: 3 }] }, plan)
  assert.match(widened, /Running task task-11111111111111111111111111111111 \(coder-1\) keeps the assets it froze \(pedestrian \(models\/pedestrian\.glb\)\); it will not see this plan change\. To give it the updated assets: have coder-1 commit, cancel task-11111111111111111111111111111111, and start again with continue_from: "task-11111111111111111111111111111111" and assets listing every id it needs\./)
  assert.doesNotMatch(widened, /task-22222222222222222222222222222222|task-33333333333333333333333333333333/)

  // Adding a new id while an active task has frozen assets also warns that running task.
  const added = await planWithRetry(storeWithTasks, { assets: [{ id: "lamp", file: "models/lamp.glb", role: "prop", size_m: 3 }] }, plan)
  assert.match(added, /Running task task-11111111111111111111111111111111 \(coder-1\) keeps the assets it froze/)

  // A failing task-store advisory lookup never breaks a committed plan or a granted retry, and advisory runs after the ledger lock.
  const order = []
  const failingAdvisoryStore = Object.create(repo.store, {
    withStoreLock: { value: async (fn, opts) => {
      order.push(`lock:${opts?.operation}`)
      return repo.store.withStoreLock(fn, opts)
    } },
    tasks: { value: async () => {
      order.push("tasks")
      throw new Error("transient task read failure")
    } },
  })
  const planAndRetry = await planWithRetry(failingAdvisoryStore, {
    assets: [{ id: "bench", file: "models/bench.glb", role: "prop", size_m: 1.5 }],
    retry: { pedestrian: "need sharper walking figure" },
  }, plan)
  assert.match(planAndRetry, /Retry granted: pedestrian, base phase: 4 of 4 finds and 4 of 4 imports left \(1 more round from main: need sharper walking figure\)\./)
  assert.deepEqual(order, ["lock:asset.retry", "tasks"], "retry ledger lock completes before advisory reads active tasks")

  // Plan-plus-retry uses the strict post-plan manifest read rather than falling back to pre-plan assets if the manifest is invalid.
  await assert.rejects(planWithRetry(repo.store, {
    assets: [{ ...ped, phase: "polish" }],
    retry: { pedestrian: "second pass after phase bump" },
  }, async () => {
    await writeFile(path.join(repo.directory, "assets/assets.json"), "{invalid json\n")
    return "simulated broken write"
  }), /TypeError|Cannot read properties of undefined/)
})
