import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { FINISH } from "./finish.js"
import { LIMITS } from "./plugins/blender/run.js"
import { ASSET_MANIFEST_BYTES, assetManifestText } from "./asset-manifest.js"
import { variantFiles } from "./asset-tools.js"

export { assetEnv } from "./asset-tools.js"
export { ASSET_MANIFEST_BYTES, MANIFEST_FILE } from "./asset-manifest.js"

// A project's 3D asset requirements (design/asset-council/FINAL.md §2-§3): one manifest, the file the
// .nurel/testing.json assets key names (assets/assets.json by default), written only by main's
// workflow_asset_plan and read by everyone through readAssetManifest. Each asset's targets are
// computed here from its role, real size and viewing distance, never hand-written: what it may spend
// is its share of the scene's allowance by how large it shows on screen. A task given asset ids
// freezes their targets (taskAssets); its coder reads one sentence per asset (assetNote) and its
// Blender runs get them as NURELCODE_ASSET (assetEnv). A library, not a plugin.
//
// Frame and units: every size, distance and mover is in meters, and a mover's pivot point and axis
// are in the model's own glTF space (Y up, asset-specific front, meters, the model's root before any scene
// placement), as the merge gate measures the exported file (src/glb-stats.js): bounds include every
// parent node's translation, rotation and scale, and a mover is the node of that name wherever it
// sits in the hierarchy. A pivot [x, y, z] is a point in that model space, "center" the centre of
// the mover's own bounds and "base" the middle of their lowest (min y) face; axis names a model-space
// axis. Blender (Z up) converts on export, so a script that names a pivot or axis in Blender's frame
// converts it: glTF x = Blender x, y = Blender z, z = -Blender y.

// Per role: the most triangles a full-detail asset aims at (cap), the fewest any phase gets (floor),
// its static primitives before movers (prims), and its default viewing distance in sizes (distance).
export const ROLES = {
  hero: { cap: 30000, floor: 2000, prims: 4, distance: 2 },
  character: { cap: 15000, floor: 1000, prims: 3, distance: 8 },
  set: { cap: 30000, floor: 1000, prims: 8, distance: 2 },
  prop: { cap: 3000, floor: 150, prims: 1, distance: 8 },
  pickup: { cap: 800, floor: 60, prims: 1, distance: 8 },
  background: { cap: 1500, floor: 12, prims: 1, distance: 30 },
}
// The share of a role's cap each phase aims at. Detail follows only the user's ask.
export const PHASES = { blockout: 0.25, base: 0.5, detail: 1 }
// The app's view when the manifest names none (fov is vertical, as three.js's camera takes it), and
// the scene's allowance: calibration hypotheses for the web, printed whenever they are assumed.
const VIEWPORT = { width: 1280, height: 800, fov: 50 }
const SCENE = { tris: 150000, decodedMB: 128 }
// Texture maps a phase plans for: the varying channel (colour) until detail, then up to three.
const MAPS = { blockout: 1, base: 1, detail: 3 }
const ATLAS = { min: 64, max: 2048 }
const MIB = 1024 * 1024
// Bytes per texel, decoded RGBA, with mipmaps.
const TEXEL = 4 * 4 / 3
const ENTRY_KEYS = ["id", "file", "role", "size_m", "distance_m", "instances", "variants", "weight", "phase", "movers", "style", "limits"]
const MOVER_KEYS = ["name", "pivot", "axis"]
const LIMIT_KEYS = ["tris", "prims", "decodedMB", "reason"]
const MANIFEST_KEYS = ["version", "viewport", "scene", "assets"]
const AXES = ["x", "y", "z"]
const PIVOTS = ["center", "base"]
const MAX_ASSETS = 256
const MAX_VARIANTS = 8
const MAX_MOVERS = 32
const MAX_PRIMS = 10000
// The smallest size and viewing distance a plan takes, in meters: nearer zero, pixels per meter
// and every target derived from them stop being real numbers.
const MIN_METERS = 0.01
// One map at the machine's largest texture, decoded; an asset may be authorized at most three.
const MAP_LIMIT = LIMITS.texture ** 2 * TEXEL / MIB
const MAX_DECODED = 3 * MAP_LIMIT
const ID = /^[a-z0-9][a-z0-9_-]{0,47}$/
const MODEL = /^(?:[\w@+-][\w.@+-]*\/)*[\w@+-][\w.@+-]*\.(?:glb|gltf)$/

/**
 * Each asset's targets and the scene's totals (FINAL §3). entries are validated manifest entries;
 * viewport and scene are the manifest's, each defaulted (and said so) when left out. Resolves
 * { targets: { [id]: Target }, scene: { tris, decodedMB, allowance }, viewport, assumptions }, and
 * throws with the numbers and the fixes when the scene cannot hold every asset's floor, or when a
 * derived number is not finite.
 */
export function assetTargets(entries, { viewport, scene } = {}) {
  const view = viewport ?? VIEWPORT
  const allowance = scene ?? SCENE
  const assumptions = [
    ...viewport ? [] : [`viewport ${VIEWPORT.width}×${VIEWPORT.height} at a ${VIEWPORT.fov}° vertical field of view (the manifest names none)`],
    ...scene ? [] : [`scene allowance ${count(SCENE.tris)} triangles and ${SCENE.decodedMB} MB decoded texture (web defaults; the manifest names none)`],
  ]
  const assets = entries.map((entry) => measure(entry, view))
  const tris = allocateTriangles(assets, allowance.tris)
  const atlases = allocateTexture(assets, allowance.decodedMB)
  if (tris.error || atlases.error) throw new Error([tris.error, atlases.error].filter(Boolean).join("\n"))
  const targets = Object.fromEntries(assets.map((asset) => [asset.entry.id, target(asset, tris, atlases.atlas, allowance, view)]))
  const values = Object.values(targets)
  const planned = {
    targets,
    scene: { tris: values.reduce((sum, item) => sum + item.instances * item.tris, 0), decodedMB: values.reduce((sum, item) => sum + (item.variants ?? 1) * item.decodedMB, 0), allowance: { ...allowance } },
    viewport: { ...view },
    assumptions: [...assumptions, ...tris.note ? [tris.note] : [], ...atlases.notes],
  }
  requireFinite(planned)
  return planned
}

/** A helper's segment count for a round part of radius_m on target: one segment per 4 projected px, 6 to 48. */
export function segmentsFor(radius_m, target) {
  // floor(x + 0.5) rounds as nurel_bpy's twin does; Python's round() would round halves to even.
  return Math.min(48, Math.max(6, Math.floor(2 * Math.PI * radius_m * target.ppm / 4 + 0.5)))
}

/** The one line a coder's assignment carries for an asset. */
export function assetSentence(target) {
  const movers = target.movers.length
  return `${target.id}: ${target.role}${target.instances > 1 ? ` ×${count(target.instances)}` : ""}${target.variants > 1 ? ` (${target.variants} distinct variants)` : ""}${target.phase === "base" ? "" : `, ${target.phase} phase`}, ${meters(target.size_m)} m, seen from ${meters(target.distance_m)} m`
    + ` — aim ≤ ${count(target.tris)} triangles${target.instances > 1 ? " each" : ""} (ceiling ${count(target.ceiling.tris)}),`
    + ` ${plural(target.prims - movers, "static primitive")}${movers ? ` + ${plural(movers, "mover")}` : ""}, ${target.atlas} px atlas, ≤ ${megabytes(target.decodedMB)} MB decoded`
    + `${target.limitsOverride ? ` (authorized: ${target.limitsOverride.reason})` : ""}`
}

/**
 * Validates manifest entries at the boundary: closed keys, types, ranges and the allowed values, each
 * error naming what is accepted. Resolves { ok: true, entries } (copies) or { ok: false, errors }.
 */
export function validateAssetEntries(entries) {
  if (!Array.isArray(entries) || entries.length > MAX_ASSETS) return { ok: false, errors: [`assets: must be a list of at most ${MAX_ASSETS} asset entries (got ${shown(entries)})`] }
  const errors = entries.flatMap((entry, index) => entryErrors(entry, `assets[${index}]`))
  const repeated = (key) => entries.map((entry) => entry?.[key]).filter((value, index, all) => typeof value === "string" && all.indexOf(value) !== index)
  const allFiles = entries.flatMap((entry) => typeof entry?.file === "string" ? variantFiles(entry.file, Number.isSafeInteger(entry.variants) ? entry.variants : 1) : [])
  const repeatedFiles = allFiles.filter((file, index) => allFiles.indexOf(file) !== index)
  if (allFiles.length > MAX_ASSETS) errors.push(`assets: total planned model files including variants (${allFiles.length}) exceeds the limit of ${MAX_ASSETS}; use fewer assets or fewer variants`)
  errors.push(...[...new Set(repeated("id"))].map((id) => `assets: id ${id} is given more than once; each asset has one entry`),
    ...[...new Set(repeatedFiles)].map((file) => `assets: file ${file} is given more than once; each model file is one asset`))
  return errors.length ? { ok: false, errors } : { ok: true, entries: structuredClone(entries) }
}

/**
 * The project's asset manifest, from the main checkout or, with commit, as that commit holds it. The
 * path is .nurel/testing.json assets (with commit, as that commit holds testing.json), else
 * assets/assets.json. Resolves { file, status, ... }:
 * "ok" with manifest and sha256 (of its bytes); "absent"; "outside" (a link out of the checkout);
 * "not-a-file"; "too-large" with bytes; "not-json" with detail; "invalid" with errors.
 */
export async function readAssetManifest(workspace, { commit } = {}) {
  const read = await assetManifestText(workspace, { commit })
  if (read.status) return read
  const parsed = await Promise.resolve(read.text).then(JSON.parse).then((json) => ({ json }), (error) => ({ error: error.message }))
  if (parsed.error) return { file: read.file, status: "not-json", detail: parsed.error }
  const checked = validateManifest(parsed.json)
  if (!checked.ok) return { file: read.file, status: "invalid", errors: checked.errors }
  return { file: read.file, status: "ok", manifest: checked.manifest, sha256: createHash("sha256").update(read.text).digest("hex") }
}

/**
 * workflow_asset_plan: main's one way to change the manifest. Validates the entries given (an id
 * given again replaces its whole entry) and the ids to remove, computes every target and the scene
 * totals, writes the manifest and commits it on the main checkout's branch (target: the team's
 * target branch, when set). A refusal changes nothing. Resolves the text main reads.
 */
export async function planAssets(workspace, args, { target, readiness } = {}) {
  const current = await readAssetManifest(workspace).catch(() => undefined)
  const before = current?.status === "ok" ? current.manifest : { version: 1, assets: [] }
  const request = requirePlan(args, before)
  const manifestRead = current ?? await readAssetManifest(workspace)
  if (!["ok", "absent"].includes(manifestRead.status)) throw new Error(`${manifestRead.file} cannot be planned on: ${manifestProblem(manifestRead)}. Fix or delete it, then plan again.`)
  const missing = request.remove.filter((id) => !before.assets.some((entry) => entry.id === id))
  if (missing.length) throw new Error(`remove: ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not in ${manifestRead.file}, which plans ${before.assets.map((entry) => entry.id).join(", ") || "no assets yet"}${formatPlanSuggestion(suggestPlanFix(args, before))}`)
  const next = mergeManifest(before, request)
  const checked = validateManifest(next)
  if (!checked.ok) throw new Error(`Nothing was planned:\n${checked.errors.join("\n")}${formatPlanSuggestion(suggestPlanFix(args, before))}`)
  requireLimitRaiseCause(before, request.assets)
  const planned = computeTargetsOrSuggest(next, args, before)
  const text = `${JSON.stringify(next, null, 2)}\n`
  const commit = await commitManifest(workspace, manifestRead.file, text, { target, message: planMessage(request) })
  const ready = readiness
    ? await import("./asset-readiness.js").then(({ assetReadinessReport }) => assetReadinessReport({ workspace, entries: next.assets, targets: planned.targets, ...readiness }))
    : undefined
  return [
    `${manifestRead.file}: ${[request.assets.length && `planned ${request.assets.map((entry) => entry.id).join(", ")}`, request.remove.length && `removed ${request.remove.join(", ")}`,
      (request.viewport || request.scene) && "set the scene's view and allowance"].filter(Boolean).join("; ")}. ${commit ? `Committed ${commit.committed.slice(0, 10)} on ${commit.branch}.` : "Unchanged, so nothing was committed."}`,
    ...next.assets.length ? ["Targets (a task given these ids in workflow_task_start assets freezes them):", ...next.assets.map((entry) => `- ${assetSentence(planned.targets[entry.id])}`)] : ["The manifest plans no assets."],
    `Scene: ${count(planned.scene.tris)} of ${count(planned.scene.allowance.tris)} triangles, ${megabytes(planned.scene.decodedMB)} of ${planned.scene.allowance.decodedMB} MB decoded.`,
    ...planned.assumptions.map((line) => `Assumed: ${line}.`),
    ...next.assets.filter((entry) => planned.targets[entry.id].assumptions.length).map((entry) => `Assumed for ${entry.id}: ${planned.targets[entry.id].assumptions.join(", ")}.`),
    ...ready ? [ready] : [],
  ].join("\n")
}

/**
 * What a task freezes of the manifest at its base commit (the manifest its testing.json names
 * there): manifest, the manifest's path when the project has one there (its coder may never change
 * it), and with ids, assets: { manifestSha, targets, files, scene } of those assets, their targets
 * computed over the whole manifest's scene. scene is the admitted context the gate checks the
 * scene's sum against: { allowance: { tris, decodedMB }, viewport: { width, height, fov }, planned:
 * { tris, decodedMB } (the whole manifest's totals), others: { [id]: { file, instances, tris, decodedMB } }
 * (the planned assets the task did not select: the gate measures each one's model file on the
 * candidate, and counts its planned tris and decodedMB only while that file does not exist yet) }.
 * Refuses ids the manifest lacks, and a missing or broken manifest when ids are given. goal is the
 * task's goal link (src/goal-focus.js goalLink): an asset planned at a phase above its finish level's
 * ceiling (src/finish.js: detail only at polish) is refused, saying how to plan it or which level allows it.
 */
export async function taskAssets(workspace, ids, commit, goal) {
  if (ids !== undefined && !(Array.isArray(ids) && ids.length >= 1 && ids.length <= 64 && ids.every((id) => typeof id === "string")))
    throw new Error(`assets must list 1 to 64 asset ids from the asset manifest, such as ["plane"] (got ${shown(ids)})`)
  const read = await readAssetManifest(workspace, { commit })
  if (ids === undefined) return read.status === "absent" ? {} : { manifest: read.file }
  if (read.status === "absent") throw new Error(`There is no asset manifest at ${read.file} on the main branch, so assets ${ids.join(", ")} name nothing: plan them with workflow_asset_plan first`)
  if (read.status !== "ok") throw new Error(`The asset manifest ${read.file} on the main branch cannot be used: ${manifestProblem(read)}. Plan again with workflow_asset_plan.`)
  const chosen = [...new Set(ids)]
  const missing = chosen.filter((id) => !read.manifest.assets.some((entry) => entry.id === id))
  if (missing.length) throw new Error(`No asset ${missing.join(", ")} in ${read.file} on the main branch, which plans ${read.manifest.assets.map((entry) => entry.id).join(", ") || "none"}: plan ${missing.length === 1 ? "it" : "them"} with workflow_asset_plan first`)
  const planned = assetTargets(read.manifest.assets, read.manifest)
  requirePhaseCeiling(chosen.map((id) => planned.targets[id]), goal)
  const frozenVariants = Object.fromEntries(chosen.map((id) => {
    const count = planned.targets[id].variants ?? 1
    const baseFile = read.manifest.assets.find((entry) => entry.id === id).file
    return [id, variantFiles(baseFile, count)]
  }))
  return { manifest: read.file, assets: { manifestSha: read.sha256, targets: Object.fromEntries(chosen.map((id) => [id, planned.targets[id]])),
    files: Object.fromEntries(chosen.map((id) => [id, read.manifest.assets.find((entry) => entry.id === id).file])),
    variantFiles: frozenVariants,
    // The scene as admitted: the gate holds every model it can measure, the other assets' too, to
    // this allowance, and nothing reads the manifest or testing.json for it again.
    scene: { allowance: planned.scene.allowance, viewport: planned.viewport, planned: { tris: planned.scene.tris, decodedMB: planned.scene.decodedMB },
      others: Object.fromEntries(Object.values(planned.targets).filter((item) => !chosen.includes(item.id))
        .map((item) => {
          const otherFile = read.manifest.assets.find((entry) => entry.id === item.id).file
          return [item.id, { file: otherFile, instances: item.instances, tris: item.tris, decodedMB: item.decodedMB,
            ...item.variants > 1 ? { variants: item.variants, variantFiles: variantFiles(otherFile, item.variants) } : {} }]
        })) } } }
}

// A task freezes no phase above its finish level's ceiling (the phase row of src/finish.js FINISH).
function requirePhaseCeiling(targets, goal) {
  if (!goal?.finish) return
  const ceiling = FINISH[goal.finish].phase
  const order = Object.keys(PHASES)
  const above = targets.filter((target) => order.indexOf(target.phase) > order.indexOf(ceiling))
  if (!above.length) return
  const allows = Object.keys(FINISH).filter((level) => order.indexOf(FINISH[level].phase) >= Math.max(...above.map((target) => order.indexOf(target.phase))))
  const owner = goal.serves === "side" ? `goal ${goal.goal}` : goal.serves
  throw new Error(`Asset ${above.map((target) => `${target.id} is planned at ${target.phase} phase`).join(", ")}, above ${ceiling}, the most ${owner}'s finish level (${goal.finish}) takes. Plan it at ${ceiling} with workflow_asset_plan, or ask the user whether ${owner} should be ${allows.join(" or ")}: record the level they choose with workflow_goal_plan action level, then start the task again.`)
}

/** The note a coder's assignment carries for its frozen assets, one sentence each; undefined without any. */
export function assetNote(snapshot) {
  if (!snapshot?.assets) return
  const scene = snapshot.assets.scene
  return ["[Assets] This task's asset targets, frozen from the asset manifest when it started (only main changes the manifest; never edit it):",
    ...Object.values(snapshot.assets.targets).map((target) => {
      const files = snapshot.assets.variantFiles?.[target.id]
      const label = files?.length > 1 ? files.join(", ") : snapshot.assets.files[target.id]
      return `- ${label}: ${assetSentence(target)}`
    }),
    ...scene ? [`The gate also holds the whole scene to its allowance: every planned asset's model as this candidate holds it, measured (triangles × instances, the planned target only for a model not built yet), within ${count(scene.allowance.tris)} triangles (planned ${count(scene.planned.tris)}), and their decoded texture within ${scene.allowance.decodedMB} MB.`] : [],
    "Aim at the targets: only a ceiling or the scene's allowance fails the gate. Blender scripts read them with nb.target()."].join("\n")
}

// An entry's view: its distance (the role's default when left out), pixels per meter at that
// distance, its projected size, and the defaults it was given.
function measure(entry, view) {
  const role = ROLES[entry.role]
  const distance = entry.distance_m ?? role.distance * entry.size_m
  const ppm = view.height / (2 * distance * Math.tan(view.fov * Math.PI / 360))
  const phase = entry.phase ?? "base"
  return { entry, role, phase, distance, ppm, px: entry.size_m * ppm, instances: entry.instances ?? entry.variants ?? 1, variants: entry.variants ?? 1, weight: entry.weight ?? 1,
    cap: role.cap * PHASES[phase], defaults: [
      entry.distance_m === undefined && `seen from ${meters(distance)} m (${role.distance} × its size, the ${entry.role} default)`,
      entry.instances === undefined && entry.variants === undefined && "1 instance", entry.weight === undefined && "weight 1", entry.phase === undefined && "base phase",
      `${plural(MAPS[phase], "texture map")} (${phase === "detail" ? "up to three channels at detail" : "only the varying channel"})`,
    ].filter(Boolean) }
}

// Each asset's triangles: its share of the allowance by n·w·px², within its phase's cap and its floor.
// Authorized limits come off the allowance first. When floors push the scene over, every share is
// scaled down until it fits; floors that cannot fit at all are refused with the numbers.
function allocateTriangles(assets, allowance) {
  const fixed = assets.filter((asset) => asset.entry.limits?.tris !== undefined)
  const free = assets.filter((asset) => asset.entry.limits?.tris === undefined)
  const authorized = fixed.reduce((sum, asset) => sum + asset.instances * asset.entry.limits.tris, 0)
  const floors = free.reduce((sum, asset) => sum + asset.instances * asset.role.floor, 0)
  if (authorized + floors > allowance) return { error: infeasible({ fixed, free, authorized, floors, allowance }) }
  const budget = allowance - authorized
  const weights = free.reduce((sum, asset) => sum + asset.instances * asset.weight * asset.px ** 2, 0)
  const at = (scale) => new Map(free.map((asset) => [asset, Math.floor(Math.max(asset.role.floor, Math.min(asset.cap, scale * budget * asset.weight * asset.px ** 2 / weights)))]))
  const total = (shares) => free.reduce((sum, asset) => sum + asset.instances * shares.get(asset), 0)
  const full = at(1)
  if (total(full) <= budget) return { get: (asset) => fixed.includes(asset) ? asset.entry.limits.tris : full.get(asset) }
  // The scene is monotonic in the scale, and fits at 0 (every floor), so halving finds the largest scale that fits.
  const scale = Array.from({ length: 60 }).reduce((range) => {
    const middle = (range.low + range.high) / 2
    return total(at(middle)) <= budget ? { low: middle, high: range.high } : { low: range.low, high: middle }
  }, { low: 0, high: 1 }).low
  const scaled = at(scale)
  return { get: (asset) => fixed.includes(asset) ? asset.entry.limits.tris : scaled.get(asset),
    note: `the shares put the floors over the ${count(allowance)}-triangle allowance, so every asset above its floor was scaled to ${Math.round(scale * 100)}% of its share` }
}

function infeasible({ fixed, free, authorized, floors, allowance }) {
  const parts = [...fixed.map((asset) => ({ text: `${asset.entry.id}'s authorized ${asset.instances > 1 ? `${count(asset.instances)} × ` : ""}${count(asset.entry.limits.tris)}`, tris: asset.instances * asset.entry.limits.tris })),
    ...free.map((asset) => ({ text: `${asset.entry.id} ${count(asset.instances)} × ${count(asset.role.floor)} (${asset.entry.role} floor)`, tris: asset.instances * asset.role.floor }))]
    .sort((a, b) => b.tris - a.tris)
  return `The scene cannot hold its assets: ${fixed.length ? "their authorized limits and floors" : "their floors"} need ${count(authorized + floors)} triangles, over the ${count(allowance)}-triangle allowance: `
    + `${parts.slice(0, 5).map((part) => part.text).join(" + ")}${parts.length > 5 ? ` + ${parts.length - 5} more` : ""}. `
    + `Fix it with fewer instances, billboards or a smaller role for the many (background's floor is ${ROLES.background.floor}), a lower authorized limit, or a raised allowance (scene: { tris }). Nothing was planned.`
}

// Each asset's atlas: a power of two near twice its projected size, 64 to 2048 px; decoded texture
// counts once per distinct model file (variants each upload their own atlas, instances of one model
// share it). Over the allowance, the largest atlases halve first.
function allocateTexture(assets, allowance) {
  const decoded = (asset, size) => asset.entry.limits?.decodedMB ?? MAPS[asset.phase] * size ** 2 * TEXEL / MIB
  const start = new Map(assets.map((asset) => [asset, Math.min(ATLAS.max, Math.max(ATLAS.min, 2 ** Math.floor(Math.log2(2 * asset.px) + 0.5)))]))
  const sum = (atlas) => assets.reduce((total, asset) => total + asset.variants * decoded(asset, atlas.get(asset)), 0)
  const halve = (atlas) => {
    const largest = assets.filter((asset) => asset.entry.limits?.decodedMB === undefined && atlas.get(asset) > ATLAS.min)
      .reduce((found, asset) => found && found.variants * decoded(found, atlas.get(found)) >= asset.variants * decoded(asset, atlas.get(asset)) ? found : asset, undefined)
    return largest && new Map(atlas).set(largest, atlas.get(largest) / 2)
  }
  const fit = (atlas, steps) => {
    if (sum(atlas) <= allowance) return { atlas, steps }
    const smaller = halve(atlas)
    if (!smaller) return { error: `The scene's textures cannot fit: even at ${ATLAS.min} px atlases they decode to ${megabytes(sum(atlas))} MB, over the ${allowance} MB allowance. Fix it with fewer assets, a lower authorized decodedMB, or a raised allowance (scene: { decodedMB }). Nothing was planned.` }
    return fit(smaller, steps + 1)
  }
  const done = fit(start, 0)
  if (done.error) return done
  return { atlas: done.atlas, notes: done.steps ? [`the atlases decoded past the ${allowance} MB allowance, so the largest were halved ${plural(done.steps, "time")}`] : [] }
}

function target(asset, tris, atlas, allowance, view) {
  const entry = asset.entry
  const limits = entry.limits
  const triangles = tris.get(asset)
  const prims = limits?.prims ?? asset.role.prims + (entry.movers?.length ?? 0)
  const size = atlas.get(asset)
  const decodedMB = limits?.decodedMB ?? MAPS[asset.phase] * size ** 2 * TEXEL / MIB
  return {
    id: entry.id, role: entry.role, phase: asset.phase, size_m: entry.size_m, distance_m: asset.distance, instances: asset.instances,
    ...entry.variants > 1 ? { variants: entry.variants } : {},
    // The view the ppm is measured in, its vertical field of view and its size in px: the distance
    // render takes both (src/plugins/blender/run.js), so its pixels per meter are the target's.
    fov: view.fov, viewport: { width: view.width, height: view.height }, ppm: round(asset.ppm), px: round(asset.px), feature_m: round(3 / asset.ppm),
    tris: triangles, prims, atlas: size, maps: MAPS[asset.phase], decodedMB,
    // Twice the target, within the machine's limits and the scene's allowance; an authorized limit is its own ceiling.
    ceiling: { tris: limits?.tris ?? Math.min(2 * triangles, LIMITS.triangles, allowance.tris), prims: limits?.prims ?? 2 * prims,
      decodedMB: limits?.decodedMB ?? Math.min(2 * decodedMB, allowance.decodedMB, MAP_LIMIT * MAPS[asset.phase]) },
    movers: (entry.movers ?? []).map((mover) => ({ name: mover.name, pivot: mover.pivot, axis: mover.axis })),
    ...limits ? { limitsOverride: { ...limits } } : {},
    // The style reference a catalogue search ranks by and an import restyles to (src/asset-find.js, src/asset-use.js).
    ...entry.style ? { style: entry.style } : {},
    assumptions: asset.defaults,
  }
}

// Every number a plan freezes is a real one: a size or distance near zero gives an infinite
// pixels-per-meter and NaN triangles, which JSON would freeze as null.
function requireFinite(planned) {
  const numbers = (item) => [...["distance_m", "ppm", "px", "feature_m", "tris", "prims", "atlas", "decodedMB"].map((key) => [key, item[key]]),
    ...Object.entries(item.ceiling).map(([key, value]) => [`ceiling ${key}`, value])]
  const bad = [...Object.values(planned.targets).flatMap((item) => numbers(item).filter(([, value]) => !Number.isFinite(value))
    .map(([key, value]) => `${item.id}'s ${key} comes to ${value} (size_m ${item.size_m}, distance_m ${item.distance_m})`)),
  ...["tris", "decodedMB"].filter((key) => !Number.isFinite(planned.scene[key])).map((key) => `the scene's ${key} comes to ${planned.scene[key]}`)]
  if (bad.length) throw new Error(`The assets cannot be sized: ${bad.slice(0, 6).join("; ")}${bad.length > 6 ? `; ${bad.length - 6} more` : ""}. Give each a real size and viewing distance, at least ${MIN_METERS} m. Nothing was planned.`)
}

function entryErrors(entry, where) {
  if (!plain(entry)) return [`${where}: must be an object such as { "id": "plane", "file": "public/models/plane.glb", "role": "hero", "size_m": 8 } (got ${shown(entry)})`]
  return [
    ...Object.keys(entry).filter((key) => !ENTRY_KEYS.includes(key)).map((key) => `${where}: unknown key ${key}; an entry takes only ${ENTRY_KEYS.join(", ")}`),
    !(typeof entry.id === "string" && ID.test(entry.id)) && `${where}.id: must be 1-48 lowercase letters, digits, - or _, starting with a letter or digit, such as "plane" (got ${shown(entry.id)})`,
    !(typeof entry.file === "string" && entry.file.length <= 500 && MODEL.test(entry.file)) && `${where}.file: must be the model's repo-relative path, a .glb or .gltf file such as public/models/plane.glb (no leading / and no part starting with .) (got ${shown(entry.file)})`,
    !Object.hasOwn(ROLES, entry.role) && `${where}.role: must be one of ${Object.keys(ROLES).join(", ")} (got ${shown(entry.role)})`,
    !(between(entry.size_m, 0, 10000) && entry.size_m >= MIN_METERS) && `${where}.size_m: must be the asset's largest real extent in meters, from ${MIN_METERS} to 10000 (got ${shown(entry.size_m)})`,
    entry.distance_m !== undefined && !(between(entry.distance_m, 0, 100000) && entry.distance_m >= MIN_METERS)
      && `${where}.distance_m: must be its viewing distance in meters, from ${MIN_METERS} to 100000, or left out for the role's default (got ${shown(entry.distance_m)})`,
    entry.instances !== undefined && !(Number.isSafeInteger(entry.instances) && entry.instances >= 1 && entry.instances <= 100000) && `${where}.instances: must be how many show at once, a whole number from 1 to 100000 (got ${shown(entry.instances)})`,
    entry.variants !== undefined && !(Number.isSafeInteger(entry.variants) && entry.variants >= 1 && entry.variants <= MAX_VARIANTS) && `${where}.variants: must be how many distinct models to use, a whole number from 1 to ${MAX_VARIANTS} (got ${shown(entry.variants)})`,
    Number.isSafeInteger(entry.instances) && Number.isSafeInteger(entry.variants) && entry.variants > entry.instances && `${where}.variants: cannot exceed instances (${entry.variants} > ${entry.instances})`,
    entry.weight !== undefined && !between(entry.weight, 0, 100) && `${where}.weight: must be its importance, a number above 0 and at most 100 (default 1) (got ${shown(entry.weight)})`,
    entry.phase !== undefined && !Object.hasOwn(PHASES, entry.phase) && `${where}.phase: must be one of ${Object.keys(PHASES).join(", ")} (got ${shown(entry.phase)})`,
    entry.style !== undefined && !(typeof entry.style === "string" && entry.style.trim() && entry.style.length <= 500) && `${where}.style: must be a style reference of at most 500 characters, or an IMG id (got ${shown(entry.style)})`,
    ...moverErrors(entry.movers, `${where}.movers`),
    ...limitErrors(entry.limits, `${where}.limits`),
  ].filter(Boolean)
}

function moverErrors(movers, where) {
  if (movers === undefined) return []
  if (!Array.isArray(movers) || movers.length > MAX_MOVERS) return [`${where}: must be a list of at most ${MAX_MOVERS} moving parts, each { "name": "propeller", "pivot": "center", "axis": "z" } (got ${shown(movers)})`]
  const names = movers.map((mover) => mover?.name)
  return [...movers.flatMap((mover, index) => {
    const at = `${where}[${index}]`
    if (!plain(mover)) return [`${at}: must be { "name", "pivot", "axis" } (got ${shown(mover)})`]
    return [
      ...Object.keys(mover).filter((key) => !MOVER_KEYS.includes(key)).map((key) => `${at}: unknown key ${key}; a mover takes only ${MOVER_KEYS.join(", ")}`),
      !(typeof mover.name === "string" && mover.name.trim() && mover.name.length <= 64 && !/[\0-\x1f]/.test(mover.name)) && `${at}.name: must be its node name in the model, 1-64 characters (got ${shown(mover.name)})`,
      !(PIVOTS.includes(mover.pivot) || Array.isArray(mover.pivot) && mover.pivot.length === 3 && mover.pivot.every(Number.isFinite)) && `${at}.pivot: must be ${PIVOTS.join(" or ")}, or a point [x, y, z] in meters (got ${shown(mover.pivot)})`,
      !AXES.includes(mover.axis) && `${at}.axis: must be one of ${AXES.join(", ")} (got ${shown(mover.axis)})`,
    ].filter(Boolean)
  }), ...[...new Set(names.filter((name, index) => typeof name === "string" && names.indexOf(name) !== index))].map((name) => `${where}: ${name} is named more than once`)]
}

function limitErrors(limits, where) {
  if (limits === undefined) return []
  if (!plain(limits)) return [`${where}: must be { "tris"?, "prims"?, "decodedMB"?, "reason" } (got ${shown(limits)})`]
  return [
    ...Object.keys(limits).filter((key) => !LIMIT_KEYS.includes(key)).map((key) => `${where}: unknown key ${key}; limits take only ${LIMIT_KEYS.join(", ")}`),
    !["tris", "prims", "decodedMB"].some((key) => limits[key] !== undefined) && `${where}: must authorize at least one of tris, prims or decodedMB`,
    limits.tris !== undefined && !(Number.isSafeInteger(limits.tris) && limits.tris >= 1 && limits.tris <= LIMITS.triangles) && `${where}.tris: must be whole triangles from 1 to ${count(LIMITS.triangles)}, the machine's limit (got ${shown(limits.tris)})`,
    limits.prims !== undefined && !(Number.isSafeInteger(limits.prims) && limits.prims >= 1 && limits.prims <= MAX_PRIMS) && `${where}.prims: must be whole primitives from 1 to ${MAX_PRIMS} (got ${shown(limits.prims)})`,
    limits.decodedMB !== undefined && !between(limits.decodedMB, 0, MAX_DECODED) && `${where}.decodedMB: must be decoded megabytes above 0 and at most ${MAX_DECODED}, three maps at the machine's ${LIMITS.texture} px limit (got ${shown(limits.decodedMB)})`,
    !(typeof limits.reason === "string" && limits.reason.trim() && limits.reason.length <= 500) && `${where}.reason: must say why the limit is authorized, such as the user's ask, in at most 500 characters (got ${shown(limits.reason)})`,
  ].filter(Boolean)
}

// The whole manifest: its closed keys, version, view and allowance, its entries, and each authorized
// limit within the scene's allowance.
function validateManifest(value) {
  if (!plain(value)) return { ok: false, errors: [`the manifest must be an object { "version": 1, "assets": [...] } (got ${shown(value)})`] }
  const entries = validateAssetEntries(value.assets)
  const scene = value.scene ?? SCENE
  const errors = [
    ...Object.keys(value).filter((key) => !MANIFEST_KEYS.includes(key)).map((key) => `unknown key ${key}; the manifest takes only ${MANIFEST_KEYS.join(", ")}`),
    value.version !== 1 && `version: must be 1 (got ${shown(value.version)})`,
    ...viewportErrors(value.viewport), ...sceneErrors(value.scene),
    ...entries.ok ? [] : entries.errors,
    ...entries.ok && plain(scene) ? value.assets.flatMap((entry) => [
      Number.isFinite(scene.tris) && entry.limits?.tris !== undefined && (entry.instances ?? 1) * entry.limits.tris > scene.tris
        && `${entry.id}.limits.tris: ${count((entry.instances ?? 1) * entry.limits.tris)} triangles for its instances is over the scene's ${count(scene.tris)}-triangle allowance`,
      Number.isFinite(scene.decodedMB) && entry.limits?.decodedMB !== undefined && entry.limits.decodedMB > scene.decodedMB
        && `${entry.id}.limits.decodedMB: ${entry.limits.decodedMB} MB is over the scene's ${scene.decodedMB} MB allowance`,
    ]).filter(Boolean) : [],
  ].filter(Boolean)
  return errors.length ? { ok: false, errors } : { ok: true, manifest: structuredClone(value) }
}

function viewportErrors(viewport) {
  if (viewport === undefined) return []
  const keys = ["width", "height", "fov"]
  if (!plain(viewport) || Object.keys(viewport).some((key) => !keys.includes(key)) || !keys.every((key) => viewport[key] !== undefined))
    return [`viewport: must be { "width", "height", "fov" }, the app's view in px and its vertical field of view in degrees (got ${shown(viewport)})`]
  return [
    !(Number.isSafeInteger(viewport.width) && viewport.width >= 64 && viewport.width <= 16384) && `viewport.width: must be whole px from 64 to 16384 (got ${shown(viewport.width)})`,
    !(Number.isSafeInteger(viewport.height) && viewport.height >= 64 && viewport.height <= 16384) && `viewport.height: must be whole px from 64 to 16384 (got ${shown(viewport.height)})`,
    !(Number.isFinite(viewport.fov) && viewport.fov >= 1 && viewport.fov <= 170) && `viewport.fov: must be the vertical field of view, 1 to 170 degrees (got ${shown(viewport.fov)})`,
  ].filter(Boolean)
}

function sceneErrors(scene) {
  if (scene === undefined) return []
  const keys = ["tris", "decodedMB"]
  if (!plain(scene) || Object.keys(scene).some((key) => !keys.includes(key)) || !keys.every((key) => scene[key] !== undefined))
    return [`scene: must be { "tris", "decodedMB" }, the scene's allowance (web ${count(SCENE.tris)} and ${SCENE.decodedMB}, phone 60,000 and 64) (got ${shown(scene)})`]
  return [
    !(Number.isSafeInteger(scene.tris) && scene.tris >= 1 && scene.tris <= 100000000) && `scene.tris: must be whole triangles from 1 to 100,000,000 (got ${shown(scene.tris)})`,
    !between(scene.decodedMB, 0, 65536) && `scene.decodedMB: must be decoded megabytes above 0 and at most 65536 (got ${shown(scene.decodedMB)})`,
  ].filter(Boolean)
}

// The tool's arguments, as main gave them: entries, ids to remove, and the scene's view and allowance.
function requirePlan(args, before) {
  const assets = args?.assets ?? []
  const remove = args?.remove ?? []
  const checked = validateAssetEntries(assets)
  const errors = [
    ...checked.ok ? [] : checked.errors,
    ...!Array.isArray(remove) || remove.some((id) => typeof id !== "string") ? [`remove: must list the ids of planned assets to remove, such as ["crate"] (got ${shown(remove)})`]
      : Array.isArray(assets) ? remove.filter((id) => assets.some((entry) => entry?.id === id)).map((id) => `remove: ${id} is also given in assets; plan it or remove it, not both`) : [],
    ...viewportErrors(args?.viewport), ...sceneErrors(args?.scene),
  ]
  if (errors.length) {
    const suggestion = before ? suggestPlanFix(args, before) : undefined
    throw new Error(`Nothing was planned:\n${errors.join("\n")}${formatPlanSuggestion(suggestion)}`)
  }
  if (!assets.length && !remove.length && !args?.viewport && !args?.scene) throw new Error("Nothing was planned: give assets to plan, ids to remove, or the scene's viewport or allowance")
  return { assets: checked.entries, remove, viewport: args?.viewport, scene: args?.scene }
}

function mergeManifest(before, request) {
  const assets = request.assets ?? []
  const remove = request.remove ?? []
  const given = new Map(assets.map((entry) => [entry.id, entry]))
  return {
    version: 1,
    ...request.viewport ?? before.viewport ? { viewport: request.viewport ?? before.viewport } : {},
    ...request.scene ?? before.scene ? { scene: request.scene ?? before.scene } : {},
    assets: [...before.assets.filter((entry) => !remove.includes(entry.id)).map((entry) => given.get(entry.id) ?? entry),
      ...assets.filter((entry) => !before.assets.some((existing) => existing.id === entry.id))],
  }
}

function computeTargetsOrSuggest(next, args, before) {
  try {
    return assetTargets(next.assets, next)
  } catch (error) {
    const suggestion = suggestPlanFix(args, before, { skipFloorNote: true })
    if (!suggestion) throw error
    throw new Error(`${error.message}${formatPlanSuggestion(suggestion)}`)
  }
}

// L40 #4 + S69: builds a corrected workflow_asset_plan request against the current manifest and
// scene allowance, preserving valid fields, omitting unknown keys and unauthorized limits, surfacing
// scene-floor tradeoffs on the first refusal, and emitting the example only when it passes every check.
function suggestPlanFix(args, before, { skipFloorNote = false } = {}) {
  if (!plain(args)) return undefined
  const viewport = args.viewport !== undefined && !viewportErrors(args.viewport).length ? structuredClone(args.viewport) : undefined
  const scene = args.scene !== undefined && !sceneErrors(args.scene).length ? structuredClone(args.scene) : undefined
  const allowance = scene ?? before.scene ?? SCENE
  const rawRemove = Array.isArray(args.remove)
    ? [...new Set(args.remove.filter((id) => typeof id === "string" && before.assets.some((entry) => entry.id === id)))]
    : []
  const sanitized = sanitizeSuggestedAssets(args.assets, before, rawRemove, allowance)
  const givenIds = new Set(sanitized.map((entry) => entry.id))
  const remove = rawRemove.filter((id) => !givenIds.has(id))
  const candidate = {
    ...sanitized.length ? { assets: sanitized } : {},
    ...remove.length ? { remove } : {},
    ...viewport ? { viewport } : {},
    ...scene ? { scene } : {},
  }
  if (!Object.keys(candidate).length) return undefined

  const initialMerged = mergeManifest(before, candidate)
  const needed = sceneTriangleFloors(initialMerged.assets)
  const note = !skipFloorNote && needed > allowance.tris
    ? `Also, the merged scene's triangle floors need ${count(needed)} triangles, over the ${count(allowance.tris)}-triangle allowance. Tradeoff choice: lower simultaneous instances (shown below), raise scene.tris to at least ${count(needed)}, or use role "background" (floor ${ROLES.background.floor}).`
    : undefined
  if (needed > allowance.tris && candidate.assets?.length) fitTriangleFloors(candidate.assets, needed - allowance.tris)

  const adjusted = mergeManifest(before, candidate)
  if (!passesAllPlanChecks(candidate, adjusted, before)) return undefined
  return { note, example: candidate }
}

function sanitizeSuggestedAssets(rawAssets, before, remove, allowance) {
  if (!Array.isArray(rawAssets)) return []
  const usedIds = new Set()
  const preliminary = rawAssets.slice(0, MAX_ASSETS).flatMap((entry, index) => {
    if (!plain(entry)) return []
    const id = uniqueSuggestedId(entry.id, index, usedIds)
    usedIds.add(id)
    const role = Object.hasOwn(ROLES, entry.role) ? entry.role : "prop"
    const size_m = between(entry.size_m, 0, 10000) && entry.size_m >= MIN_METERS ? entry.size_m : 1
    const clean = { id, file: validSuggestedFile(entry.file, id), role, size_m }
    if (between(entry.distance_m, 0, 100000) && entry.distance_m >= MIN_METERS) clean.distance_m = entry.distance_m
    if (Number.isSafeInteger(entry.instances) && entry.instances >= 1 && entry.instances <= 100000) clean.instances = entry.instances
    if (between(entry.weight, 0, 100)) clean.weight = entry.weight
    if (Object.hasOwn(PHASES, entry.phase)) clean.phase = entry.phase
    if (typeof entry.style === "string" && entry.style.trim() && entry.style.length <= 500) clean.style = entry.style
    if (entry.movers !== undefined && !moverErrors(entry.movers, "movers").length) clean.movers = structuredClone(entry.movers)
    if (entry.limits !== undefined && !limitErrors(entry.limits, "limits").length) {
      const fitsAllowance = (entry.limits.tris === undefined || (clean.instances ?? 1) * entry.limits.tris <= allowance.tris)
        && (entry.limits.decodedMB === undefined || entry.limits.decodedMB <= allowance.decodedMB)
      if (fitsAllowance && limitRaiseAllowed(before, { ...clean, limits: entry.limits })) clean.limits = structuredClone(entry.limits)
    }
    return [clean]
  })
  const usedFiles = new Set(before.assets.filter((entry) => !remove.includes(entry.id) && !usedIds.has(entry.id)).map((entry) => entry.file))
  return preliminary.map((entry) => {
    const file = uniqueSuggestedFile(entry.file, entry.id, usedFiles)
    usedFiles.add(file)
    return { ...entry, file }
  })
}

function uniqueSuggestedId(raw, index, used) {
  const base = typeof raw === "string" && ID.test(raw)
    ? raw
    : String(raw ?? `asset-${index + 1}`).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z0-9]+/, "").replace(/-+$/, "").slice(0, 44) || `asset-${index + 1}`
  if (!used.has(base)) return base
  const suffix = Array.from({ length: 99 }, (_, n) => `${base.slice(0, 44)}-${n + 2}`).find((candidate) => !used.has(candidate))
  return suffix ?? `asset-${index + 1}`
}

function validSuggestedFile(raw, id) {
  return typeof raw === "string" && raw.length <= 500 && MODEL.test(raw) ? raw : `public/models/${id}.glb`
}

function uniqueSuggestedFile(file, id, used) {
  if (!used.has(file)) return file
  const fallback = `public/models/${id}.glb`
  if (!used.has(fallback)) return fallback
  return Array.from({ length: 99 }, (_, n) => `public/models/${id}-${n + 2}.glb`).find((candidate) => !used.has(candidate)) ?? fallback
}

function sceneTriangleFloors(entries) {
  return entries.reduce((sum, entry) => sum + (entry.instances ?? 1) * (entry.limits?.tris ?? ROLES[entry.role].floor), 0)
}

function fitTriangleFloors(assets, initialExcess) {
  const adjustable = assets
    .filter((entry) => (entry.instances ?? 1) > 1 && entry.limits?.tris === undefined)
    .toSorted((a, b) => (b.instances * ROLES[b.role].floor) - (a.instances * ROLES[a.role].floor))
  adjustable.reduce((excess, entry) => {
    if (excess <= 0) return 0
    const floor = ROLES[entry.role].floor
    const drop = Math.min(entry.instances - 1, Math.ceil(excess / floor))
    entry.instances -= drop
    return Math.max(0, excess - drop * floor)
  }, initialExcess)
}

function limitRaiseAllowed(before, entry) {
  try {
    requireLimitRaiseCause(before, [entry])
    return true
  } catch {
    return false
  }
}

function passesAllPlanChecks(candidate, merged, before) {
  try {
    requirePlan(candidate)
    if (!validateManifest(merged).ok) return false
    requireLimitRaiseCause(before, candidate.assets ?? [])
    assetTargets(merged.assets, merged)
    return true
  } catch {
    return false
  }
}

function formatPlanSuggestion(suggestion) {
  if (!suggestion) return ""
  return [
    ...suggestion.note ? [`\n${suggestion.note}`] : [],
    `\nCorrected example (validated against the current plan):\n${JSON.stringify(suggestion.example, null, 2)}`,
  ].join("")
}

// L40 #3: raising triangle or texture limits on an already-planned asset requires a reason naming
// a concrete finding that identifies that limit as the cause (or an explicit user ask).
const LIMIT_FINDING_CUE = /\b(?:finding|warning|ceiling|review|gate|confirm|rubric|user(?:'s)?\s+ask|user\s+request|owner(?:'s)?\s+ask|owner\s+request|decimat|facet|jagged|silhouette|blurr|texel|atlas|resolution|pixelat)\b/i
const TRIANGLE_LIMIT_CUE = /\b(?:triang|tris|poly|polygon|mesh|ceiling|limit|budget)\b/i
const TEXTURE_LIMIT_CUE = /\b(?:textur|atlas|decoded|mb|resolution|texel|mip|pixel|ceiling|limit|budget)\b/i

function requireLimitRaiseCause(before, givenAssets) {
  if (!before.assets.length || !givenAssets.length) return
  const beforeTargets = assetTargets(before.assets, before).targets
  for (const entry of givenAssets) {
    if (!entry.limits) continue
    const previous = before.assets.find((item) => item.id === entry.id)
    if (!previous) continue
    const prevTarget = beforeTargets[entry.id]
    const reason = entry.limits.reason?.trim() ?? ""
    const prevTris = previous.limits?.tris ?? prevTarget?.tris
    if (entry.limits.tris !== undefined && prevTris !== undefined && entry.limits.tris > prevTris) {
      if (!LIMIT_FINDING_CUE.test(reason) || !TRIANGLE_LIMIT_CUE.test(reason)) {
        throw new Error(`Nothing was planned: cannot raise ${entry.id}'s triangle limit without a finding that names the triangle limit as the cause (or an explicit user ask). Do not raise triangle or texture limits to work around a failed check — change the method or candidate instead.`)
      }
    }
    const prevMB = previous.limits?.decodedMB ?? prevTarget?.decodedMB
    if (entry.limits.decodedMB !== undefined && prevMB !== undefined && entry.limits.decodedMB > prevMB) {
      if (!LIMIT_FINDING_CUE.test(reason) || !TEXTURE_LIMIT_CUE.test(reason)) {
        throw new Error(`Nothing was planned: cannot raise ${entry.id}'s texture limit without a finding that names the texture limit as the cause (or an explicit user ask). Do not raise triangle or texture limits to work around a failed check — change the method or candidate instead.`)
      }
    }
  }
}

function planMessage(request) {
  return `Plan 3D assets: ${[request.assets.length && request.assets.map((entry) => entry.id).join(", "), request.remove.length && `remove ${request.remove.join(", ")}`,
    (request.viewport || request.scene) && "scene allowance"].filter(Boolean).join("; ")}`
}

// Writes the manifest and commits it alone on the main checkout's branch (src/team-checkout.js
// commitMain, which takes it even when new). Resolves undefined when HEAD already holds text; a
// refused commit puts the file and the index back as they were.
async function commitManifest(workspace, file, text, { target, message }) {
  const { commitMain } = await import("./team-checkout.js")
  const { runGit } = await import("./team-worktree.js")
  const absolute = path.join(workspace, file)
  const before = await readFile(absolute, "utf8").catch((error) => error.code === "ENOENT" ? undefined : Promise.reject(error))
  const committed = await runGit(workspace, ["show", `HEAD:${file}`]).then((bytes) => bytes.toString("utf8"), () => undefined)
  // HEAD already plans this: the checkout's file is put back to it, and there is nothing to commit.
  if (committed === text) return before === text ? undefined : writeFile(absolute, text).then(() => undefined)
  const tracked = (await runGit(workspace, ["--literal-pathspecs", "ls-files", "-z", "--", file])).length > 0
  // Every folder on the way that exists, by its real path, is in the project, and the file is no link:
  // one that leads elsewhere would take the write (and the folders made for it) outside it.
  const root = await realpath(workspace)
  const folders = path.relative(workspace, path.dirname(absolute)).split(path.sep).filter(Boolean).map((_, index, parts) => path.join(workspace, ...parts.slice(0, index + 1)))
  const reached = await Promise.all(folders.map((folder) => realpath(folder).catch(() => undefined)))
  if (reached.some((real) => real && real !== root && !real.startsWith(`${root}${path.sep}`)) || await lstat(absolute).then((info) => info.isSymbolicLink(), () => false))
    throw new Error(`The asset plan was not written: ${file} leads outside the project through a link`)
  await mkdir(path.dirname(absolute), { recursive: true })
  const temporary = `${absolute}.${randomUUID()}.tmp`
  await writeFile(temporary, text, { flag: "wx" }).then(() => rename(temporary, absolute)).catch(async (error) => { await rm(temporary, { force: true }); throw error })
  return commitMain(workspace, { files: [file], message, target, adding: tracked ? [] : [file] }).catch(async (error) => {
    if (!tracked) await runGit(workspace, ["--literal-pathspecs", "rm", "--cached", "-q", "--ignore-unmatch", "--", file])
    await (before === undefined ? rm(absolute, { force: true }) : writeFile(absolute, before))
    throw new Error(`The asset plan was not committed, so ${file} is as it was: ${error.message}`)
  })
}

function manifestProblem(read) {
  return {
    outside: "its path leads out of the checkout", "not-a-file": "it is not a file", "too-large": `it is ${read.bytes} bytes, over ${ASSET_MANIFEST_BYTES}`,
    "not-json": `it is not JSON (${read.detail})`, invalid: `it is invalid:\n${read.errors?.join("\n")}`,
  }[read.status] ?? read.status
}

function plain(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function between(value, low, high) {
  return Number.isFinite(value) && value > low && value <= high
}

function shown(value) {
  if (value === undefined) return "nothing"
  const text = JSON.stringify(value) ?? String(value)
  return text.length > 60 ? `${text.slice(0, 59)}…` : text
}

function round(value) {
  return Math.round(value * 1000) / 1000
}

function count(value) {
  return value.toLocaleString("en-US")
}

function meters(value) {
  return String(Math.round(value * 100) / 100)
}

function megabytes(value) {
  return value < 1 ? value.toFixed(2) : value.toFixed(1)
}

function plural(value, noun) {
  return `${count(value)} ${noun}${value === 1 ? "" : "s"}`
}
