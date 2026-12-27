import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { entryKey } from "./asset-catalogue.js"
import { assetVariantCap, frozenAssetFiles, legacyAssetVariantCap, variantFiles } from "./asset-tools.js"
import { escapeRegExp } from "./escape-regexp.js"
import { withLock } from "./lock.js"

// Project-level outcome record for workflow_asset_find (separate from coder attempt accounting in
// src/asset-attempts.js), keyed to an asset's id and its frozen/planned target hash. Enforces
// find-before-build on both coordinator and coder paths for catalogue-covered asset kinds
// (characters, vehicles, props, buildings, nature) before Blender writes inline code or runs, and
// before mesh generation dispatches a job. A library, not a plugin.

const MODEL_TYPES = new Set([".glb", ".gltf"])
const EXPORT_CALL = /\b(?:export_glb|export_scene\.gltf)\s*\(/g
const EXPORT_ARG_LITERAL = /["']([^"'\r\n]+?\.(?:glb|gltf))["']/gi
const EXPORT_VAR_ASSIGN = /\b(?:out|output|dest|target|export|glb|gltf)[a-z0-9_]*\s*=\s*["']([^"'\r\n]+?\.(?:glb|gltf))["']/gi
const SCRIPT_DEF_NAME = /\b(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)\b/g
const SCRIPT_OBJECT_NAME = /(?:\.name\s*=\s*|\.(?:new|create)\(\s*|\bname\s*=\s*)["']([^"'\r\n]{1,80})["']/g
const SCRIPT_NOISE_WORDS = new Set([
  "camera", "light", "lamp", "sun", "plane", "cone", "box", "cube", "sphere", "cylinder", "torus", "empty",
  "world", "scene", "collection", "material", "mesh", "object", "driver", "key", "keyframe", "log", "console",
  "terminal", "tool", "window", "flag", "monitor", "watch", "table", "branch", "leaf", "tree", "sign",
])
const BRIEF_NOISE_WORDS = new Set([
  "camera", "window", "tool", "console", "terminal", "monitor", "watch", "key", "flag", "driver", "worker",
  "table", "log", "branch", "tree", "leaf", "plane", "box", "cone", "sign",
])
const AMBIGUOUS_BESPOKE = new Set(["plane"])
const PLANE_SURFACE_CONTEXT = new Set([
  "water", "shader", "ground", "floor", "flat", "quad", "surface", "terrain", "backdrop", "sky",
  "ocean", "sea", "river", "lake", "decal", "grid", "sheet", "mesh", "horizon", "road", "sidewalk",
])
const AIRCRAFT_CONTEXT = new Set(["biplane", "airplane", "aeroplane", "seaplane", "fighter", "jet", "wing", "wings", "propeller", "aircraft", "cockpit", "fuselage"])
const NEGATED_CLAUSE = /\b(?:do\s+not|don't|never|avoid|without|no\s+new|must\s+not|cannot|can't)\b[^.\n;!?]*/gi
const DECISION_VERSION = 1
const MIN_REASON = 5
const MAX_REASON = 500
const OUTCOMES = new Set(["no-match", "candidates-awaiting-decision", "check-unavailable"])
const LETTERS = "ABCDEFGH"

const KIND_WORDS = [
  ["character", new Set([
    "character", "avatar", "person", "human", "people", "npc", "player", "pedestrian", "pilot", "driver", "soldier",
    "knight", "wizard", "archer", "pirate", "zombie", "skeleton", "monster", "robot", "android", "mech", "alien",
    "creature", "animal", "dog", "cat", "horse", "bird", "fish", "wolf", "bear", "deer", "dragon", "pet", "fox",
    "cow", "sheep", "chicken", "frog", "villager", "guard", "astronaut", "adventurer", "warrior", "mage", "elf",
    "orc", "goblin", "dwarf", "chef", "worker", "police", "firefighter", "doctor", "nurse", "kid", "child", "man",
    "woman", "boy", "girl", "boss", "enemy", "heroine", "civilian", "crowd", "citizen", "figure",
  ])],
  ["vehicle", new Set([
    "vehicle", "car", "truck", "van", "bus", "taxi", "ambulance", "firetruck", "cruiser", "suv", "sedan", "coupe",
    "jeep", "buggy", "kart", "tractor", "tank", "bike", "bicycle", "motorcycle", "scooter", "skateboard", "train",
    "tram", "trolley", "locomotive", "plane", "airplane", "aeroplane", "biplane", "jet", "fighter", "bomber",
    "glider", "helicopter", "chopper", "drone", "airship", "blimp", "ship", "boat", "yacht", "sailboat", "canoe",
    "kayak", "raft", "submarine", "spacecraft", "spaceship", "rocket", "shuttle", "rover", "ufo", "hovercraft",
    "carriage", "wagon", "cart", "sled", "racecar", "airliner", "seaplane", "hoverbike",
  ])],
  ["building", new Set([
    "building", "house", "cabin", "cottage", "hut", "tent", "shack", "barn", "farmhouse", "villa", "mansion",
    "apartment", "skyscraper", "tower", "lighthouse", "windmill", "castle", "fort", "fortress", "citadel", "palace",
    "church", "cathedral", "temple", "shrine", "chapel", "shop", "store", "market", "cafe", "bakery", "restaurant",
    "tavern", "inn", "hotel", "hospital", "school", "library", "museum", "station", "garage", "hangar", "warehouse",
    "factory", "mill", "office", "bank", "cinema", "stadium", "bridge", "gate", "archway", "ruin", "gazebo",
    "kiosk", "booth", "shed", "silo", "greenhouse", "dock", "pier", "jetty", "storefront", "townhouse", "bungalow",
    "conservatory", "pavilion", "observatory", "rotunda", "atrium",
  ])],
  ["nature", new Set([
    "tree", "pine", "oak", "palm", "birch", "spruce", "willow", "cypress", "bush", "shrub", "hedge", "grass", "fern",
    "flower", "plant", "cactus", "mushroom", "vine", "moss", "leaf", "foliage", "forest", "rock", "boulder", "stone",
    "pebble", "cliff", "stalagmite", "log", "stump", "branch", "coral", "seaweed", "lilypad", "reed", "bamboo",
    "pumpkin", "crop", "wheat", "corn", "ivy", "sapling", "evergreen", "conifer", "redwood",
  ])],
  ["prop", new Set([
    "prop", "crate", "barrel", "box", "chest", "table", "chair", "stool", "bench", "desk", "sofa", "couch", "bed",
    "shelf", "bookcase", "cabinet", "cupboard", "dresser", "wardrobe", "lamp", "lantern", "torch", "candle",
    "chandelier", "streetlight", "lamppost", "sign", "signpost", "billboard", "fence", "railing", "bollard", "cone",
    "barrier", "hydrant", "mailbox", "trash", "bin", "dumpster", "fountain", "statue", "monument", "tomb",
    "tombstone", "grave", "altar", "anvil", "forge", "cauldron", "potion", "bottle", "mug", "cup", "plate", "bowl",
    "pot", "pan", "sword", "shield", "axe", "bow", "arrow", "spear", "staff", "wand", "gun", "blaster", "rifle",
    "pistol", "cannon", "bomb", "grenade", "weapon", "tool", "hammer", "wrench", "shovel", "pickaxe", "key", "coin",
    "gem", "crystal", "gold", "treasure", "book", "scroll", "backpack", "bag", "suitcase", "luggage", "phone",
    "laptop", "computer", "monitor", "tv", "radio", "camera", "clock", "watch", "mirror", "painting", "rug",
    "carpet", "curtain", "pillow", "vase", "planter", "wheel", "tire", "ladder", "rope", "chain", "anchor", "flag",
    "banner", "trophy", "ball", "hoop", "drum", "guitar", "piano", "arcade", "vending", "pallet", "generator",
    "turbine", "antenna", "console", "terminal", "lever", "door", "window", "pillar", "column",
  ])],
]

const BESPOKE_WORDS = new Set([
  "terrain", "heightmap", "landscape", "ground", "sky", "skydome", "skybox", "backdrop", "horizon", "ocean", "water",
  "sea", "river", "lake", "cloud", "fog", "vfx", "fx", "particle", "beam", "trail", "ribbon", "ring", "aura", "halo",
  "ui", "hud", "reticle", "crosshair", "gizmo", "grid", "decal", "splat", "collider", "navmesh", "waypoint", "marker",
  "trigger", "zone", "volume", "room", "level", "map", "arena", "course", "track", "road", "path", "runway", "custom",
  "abstract", "procedural", "shader", "surface", "dome", "plane",
])

/**
 * Which catalogue-covered asset kind target belongs to ("character", "vehicle", "building",
 * "nature", or "prop"), or null for bespoke sets/backgrounds the catalogue does not supply
 * (such as terrain heightmaps, sky domes, custom tracks or water surfaces).
 */
export function catalogueCoveredKind(target, file) {
  if (!target || typeof target !== "object") return null
  if (target.role === "character") return "character"
  const words = kindTokens([target.id, file ? path.basename(file, path.extname(file)) : "", typeof target.style === "string" && !/^IMG-/i.test(target.style) ? target.style : ""].join(" "))
  const matched = KIND_WORDS.find(([, set]) => words.some((word) => set.has(word)))
  if (matched) return matched[0]
  if (target.role === "prop" || target.role === "pickup") return "prop"
  if (target.role === "hero") return words.some((word) => BESPOKE_WORDS.has(word)) ? null : "prop"
  return null
}

/** Deterministic SHA-256 of an asset target's frozen/planned specification. */
export function assetTargetHash(target) {
  const canonical = {
    id: target.id,
    role: target.role,
    phase: target.phase ?? "base",
    size_m: target.size_m,
    distance_m: target.distance_m,
    instances: target.instances ?? 1,
    ...(target.variants > 1 ? { variants: target.variants } : {}),
    tris: target.tris,
    prims: target.prims,
    decodedMB: target.decodedMB,
    ceiling: target.ceiling ?? null,
    movers: (target.movers ?? []).map((mover) => ({ name: mover.name, pivot: mover.pivot, axis: mover.axis })),
    style: target.style ?? null,
    limitsOverride: target.limitsOverride ?? null,
  }
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex")
}

/** Reads and validates an asset's project-level find decision, or returns undefined if absent/damaged. */
export async function readAssetDecision(workspace, asset) {
  const raw = await readFile(decisionFile(workspace, asset), "utf8").then(JSON.parse).catch(() => undefined)
  return validDecision(raw, asset) ? raw : undefined
}

/**
 * Persists a completed workflow_asset_find outcome for target in workspace. Called only after the
 * find finished without aborting. Preserves an unresolved candidate decision if a follow-up query
 * returns zero matches, so a bogus search cannot downgrade real candidates into a silent unlock.
 */
export async function recordFindOutcome({ workspace, target, file, query, sheet, look, ranked, thumbnails = [], context }) {
  const targetHash = assetTargetHash(target)
  const normalizedFile = normalizeFile(file)
  const thumbHashes = await Promise.all(thumbnails.map((thumb) => thumb ? readFile(thumb).then((bytes) => createHash("sha256").update(bytes).digest("hex")).catch(() => null) : null))
  const candidates = ranked.map((item, index) => {
    const rawVerdict = look?.verdicts?.[LETTERS[index]]
    const parsed = parseVerdict(rawVerdict, look?.unchecked)
    return {
      letter: LETTERS[index],
      key: entryKey(item.entry),
      revision: item.entry.revision ?? null,
      title: item.entry.title,
      verdict: parsed.verdict,
      ...parsed.reason ? { reason: parsed.reason } : {},
      ...thumbnails[index] ? { thumbnail: thumbnails[index] } : {},
      ...thumbHashes[index] ? { thumbnailSha256: thumbHashes[index] } : {},
      ...item.gaps?.length ? { gaps: item.gaps } : {},
    }
  })
  const outcome = classifyOutcome(candidates, look)
  const checkStatus = !candidates.length ? "not-needed" : look?.unchecked ? "unavailable" : "checked"
  const next = {
    version: DECISION_VERSION,
    asset: target.id,
    targetHash,
    file: normalizedFile,
    outcome,
    find: {
      at: new Date().toISOString(),
      by: actorOf(context) ?? null,
      query: query?.trim() || null,
      sheet: sheet ?? null,
      checkStatus,
      checkNote: look?.note ?? null,
      candidates,
    },
    resolution: null,
  }
  return writeDecision(workspace, target.id, (existing) => {
    const same = Boolean(existing && sameTarget(existing, targetHash, normalizedFile))
    if (same && !existing.resolution
      && ["candidates-awaiting-decision", "check-unavailable"].includes(existing.outcome)
      && existing.find.candidates.length > 0 && candidates.length === 0) {
      return existing
    }
    const priorDecline = same
      ? (existing.resolution?.kind === "rejected" ? existing.resolution : existing.lastDecline)
      : undefined
    const preservedUsed = same && existing.resolution?.kind === "used" ? existing.resolution : null
    const preservedVariants = same && existing.variants ? existing.variants : undefined
    return {
      ...next,
      outcome: preservedUsed && next.outcome === "no-match" ? existing.outcome : next.outcome,
      resolution: preservedUsed,
      ...(preservedVariants ? { variants: preservedVariants } : {}),
      ...(priorDecline && !preservedUsed ? { lastDecline: priorDecline } : {}),
    }
  })
}

/**
 * Records an explicit agent decision that no candidate from the completed find fits target,
 * unlocking building for this exact target. Refuses if no completed find exists for the target.
 */
export async function recordAssetRejection({ workspace, target, file, reason, context }) {
  const trimmed = typeof reason === "string" ? reason.trim() : ""
  if (trimmed.length < MIN_REASON || trimmed.length > MAX_REASON) {
    throw new Error(`none_fit must explain why no candidate fits (${MIN_REASON}-${MAX_REASON} characters)`)
  }
  const targetHash = assetTargetHash(target)
  const normalizedFile = normalizeFile(file)
  return writeDecision(workspace, target.id, (existing) => {
    if (!existing || !sameTarget(existing, targetHash, normalizedFile)) {
      throw new Error(`Cannot record none_fit for ${target.id}: no completed workflow_asset_find exists for its current target yet. Run workflow_asset_find({ asset: "${target.id}" }) first.`)
    }
    const candidates = existing.find.candidates.map((candidate, index) => ({ ...candidate, letter: candidate.letter ?? LETTERS[index] }))
    const fitting = candidates.filter((candidate) => candidate.verdict === "fits")
    if (fitting.length) requireFittingCritique(trimmed, fitting)
    const declinedCandidates = (fitting.length ? fitting : candidates.slice(0, 4)).map((candidate) => ({
      letter: candidate.letter,
      key: candidate.key,
      revision: candidate.revision ?? null,
      verdict: candidate.verdict,
      ...candidate.thumbnail ? { thumbnail: candidate.thumbnail } : {},
      ...candidate.thumbnailSha256 ? { thumbnailSha256: candidate.thumbnailSha256 } : {},
    }))
    const resolution = { kind: "rejected", reason: trimmed, declinedCandidates, at: new Date().toISOString(), by: actorOf(context) ?? null }
    return {
      ...existing,
      file: normalizedFile ?? existing.file,
      resolution,
      lastDecline: resolution,
    }
  })
}

/**
 * One-line summary of each frozen asset whose catalogue candidates were declined via none_fit,
 * carried into task submissions, review tables, and coordinator wakes (L44 #1b).
 */
export async function declinedAssetsLines(workspace, snapshot) {
  const targets = snapshot?.assets?.targets
  if (!workspace || !targets) return []
  const files = snapshot.assets.files ?? {}
  const lines = await Promise.all(Object.entries(targets).map(async ([id, target]) => {
    const reason = await declinedAssetReason(workspace, target, files[id])
    return reason ? `${id}: built from scratch; catalogue candidates declined because ${reason}` : undefined
  }))
  return lines.filter(Boolean)
}

/** The declined reason recorded via none_fit for target's current hash, or undefined. */
export async function declinedAssetReason(workspace, target, file) {
  const record = await declinedAssetRecord(workspace, target, file)
  return record?.reason
}

/** The full declined record (reason + pinned candidate keys/revisions/thumbnail hashes) for target, or undefined. */
export async function declinedAssetRecord(workspace, target, file) {
  if (!workspace || !target?.id) return undefined
  const decision = await readAssetDecision(workspace, target.id)
  if (!decision || !sameTarget(decision, assetTargetHash(target), normalizeFile(file))) return undefined
  if (decision.resolution?.kind === "used") return undefined
  if (decision.resolution?.kind === "rejected") return decision.resolution
  return decision.lastDecline?.kind === "rejected" ? decision.lastDecline : undefined
}

function requireFittingCritique(reason, fitting) {
  const names = fitting.map((item) => `${item.letter} (${item.key})`).join(", ")
  const matched = fitting.find((item) => mentionsCandidate(reason, item))
  if (!matched) {
    throw new Error(`none_fit refused: vision rated ${names} as fitting. Name the fitting candidate (${fitting[0].letter}: …, candidate ${fitting[0].letter}, or ${fitting[0].key}) and explain specifically what is wrong with it.`)
  }
  const remainder = stripCandidateMention(reason, matched)
  if (remainder.length < 10) {
    throw new Error(`none_fit refused: naming ${matched.letter} (${matched.key}) is not enough — explain specifically what is wrong with it (at least 10 characters of concrete defect).`)
  }
}

// Requires an unambiguous candidate reference (full key, "candidate A", "A:", "(A)", "[A]", "A -"):
// an ordinary English indefinite article ("A rally car...") never satisfies this (S74).
function mentionsCandidate(text, candidate) {
  const lower = text.toLowerCase()
  if (lower.includes(candidate.key.toLowerCase())) return true
  if (!candidate.letter) return false
  if (new RegExp(`\\b(?:candidate|option)\\s+${escapeRegExp(candidate.letter)}\\b`, "i").test(text)) return true
  if (new RegExp(`(?:^|[\\s(\\[,"'])${escapeRegExp(candidate.letter)}(?::|\\s*[-–—]|[)\\]])`).test(text)) return true
  return false
}

function stripCandidateMention(text, candidate) {
  return text
    .replace(new RegExp(escapeRegExp(candidate.key), "gi"), " ")
    .replace(candidate.letter ? new RegExp(`\\b(?:candidate|option)\\s+${escapeRegExp(candidate.letter)}\\b`, "gi") : /(?!)/, " ")
    .replace(candidate.letter ? new RegExp(`(?:^|[\\s(\\[,"'])${escapeRegExp(candidate.letter)}(?::|\\s*[-–—]|[)\\]])`, "g") : /(?!)/, " ")
    .replace(/[\s():,;.\-–—]+/g, " ")
    .trim()
}

/**
 * Records that a real catalogue model (not a kit listing) was imported for target via
 * workflow_asset_use, tied to the imported file's SHA-256. Each variant path keeps its own
 * independent digest and candidate record under decision.variants so importing pedestrian_b.glb
 * never overwrites pedestrian.glb's authoritative digest (S200).
 */
export async function recordAssetUsed({ workspace, target, file, outputFile = file, candidate, kit, modelSha256, moverNodes, context }) {
  const targetHash = assetTargetHash(target)
  const normalizedPrimary = normalizeFile(file)
  const normalizedOutput = normalizeFile(outputFile) ?? normalizedPrimary
  const at = new Date().toISOString()
  const by = actorOf(context) ?? null
  const cleanMovers = normalizeMoverNodes(moverNodes)
  const variantRecord = { candidate, ...(kit ? { kit } : {}), modelSha256, ...(cleanMovers ? { moverNodes: cleanMovers } : {}), at, by }
  const primaryResolution = { kind: "used", candidate, file: normalizedPrimary, modelSha256, ...(cleanMovers ? { moverNodes: cleanMovers } : {}), at, by }
  return writeDecision(workspace, target.id, (existing) => {
    if (existing && sameTarget(existing, targetHash, normalizedPrimary)) {
      const { lastDecline, ...rest } = existing
      const priorMovers = normalizeMoverNodes(existing.resolution?.moverNodes)
      const priorVariants = {
        ...(existing.resolution?.kind === "used" && existing.resolution.file && !existing.variants?.[existing.resolution.file]
          ? { [existing.resolution.file]: { candidate: existing.resolution.candidate, modelSha256: existing.resolution.modelSha256, ...(priorMovers ? { moverNodes: priorMovers } : {}), at: existing.resolution.at, by: existing.resolution.by } }
          : {}),
        ...existing.variants,
      }
      const nextVariants = { ...priorVariants, [normalizedOutput]: variantRecord }
      const nextResolution = normalizedOutput === normalizedPrimary ? primaryResolution : existing.resolution
      return {
        ...rest,
        file: normalizedPrimary ?? existing.file,
        resolution: nextResolution,
        variants: nextVariants,
        ...(nextResolution?.kind !== "used" && lastDecline ? { lastDecline } : {}),
      }
    }
    return {
      version: DECISION_VERSION,
      asset: target.id,
      targetHash,
      file: normalizedPrimary,
      outcome: "candidates-awaiting-decision",
      find: { at, by, query: null, sheet: null, checkStatus: "not-needed", checkNote: null, candidates: [] },
      resolution: normalizedOutput === normalizedPrimary ? primaryResolution : null,
      variants: { [normalizedOutput]: variantRecord },
    }
  })
}

/**
 * Returns normalized extra variant paths (excluding the primary file) recorded under target's
 * current authoritative decision and within target's allowed variant slots. Legacy snapshots
 * without an explicit frozen variantFiles list keep their implicit instance slots.
 */
export async function recordedVariantFiles(options) {
  const { workspace, target, file, legacy = false } = options
  if (!workspace || !target?.id || !file) return []
  const normalizedPrimary = normalizeFile(file)
  const decision = Object.hasOwn(options, "decision") ? options.decision : await readAssetDecision(workspace, target.id)
  if (!decision || !sameTarget(decision, assetTargetHash(target), normalizedPrimary)) return []
  const cap = legacy ? legacyAssetVariantCap(target) : assetVariantCap(target)
  const allowed = new Set(variantFiles(normalizedPrimary, cap))
  return Object.keys(decision.variants ?? {}).filter((variantPath) => variantPath !== normalizedPrimary && allowed.has(variantPath))
}

/**
 * Classifies an unplanned .glb/.gltf model from its output path(s), script path/names, mesh prompt
 * or reference image, and task title/brief using KIND_WORDS. Returns { kind, name, from } for a
 * catalogue-covered kind, or null for bespoke/unrecognised kinds.
 */
export function classifyUnplannedModel({ files = [], scriptPath, source = "", brief = "", prompt = "", image } = {}) {
  const modelFiles = files.filter((file) => typeof file === "string" && MODEL_TYPES.has(path.extname(file).toLowerCase()))
  const scriptStem = scriptPath ? path.basename(scriptPath, path.extname(scriptPath)) : ""
  const names = scriptOwnNames(source)
  const contextTokens = new Set(kindTokens([brief, prompt, scriptStem, ...names].join(" ")))
  for (const file of modelFiles) {
    const stem = path.basename(file, path.extname(file))
    const tokens = kindTokens(stem)
    const hit = matchKind(tokens)
    if (hit && !(isSurfacePlane(hit, tokens, contextTokens))) return { kind: hit.kind, name: stem || hit.token, from: "output" }
  }
  const scriptTokens = [...kindTokens(scriptStem), ...names.flatMap((name) => kindTokens(name))]
  const scriptHit = matchKind(scriptTokens, SCRIPT_NOISE_WORDS)
  // A module title naming the single output describes the whole asset. Helper names
  // often describe only parts (a column in a conservatory, a wheel on a vehicle).
  if (scriptHit && modelFiles.length === 1) {
    const stem = path.basename(modelFiles[0], path.extname(modelFiles[0]))
    const title = source.match(/^\s*(?:"""|''')\s*([^"'\r\n]{1,120})/)?.[1]
    const subject = title?.match(new RegExp(`^${escapeRegExp(stem)}\\s+([a-z]+)\\b`, "i"))?.[1]
    const hit = subject && matchKind(kindTokens(subject), SCRIPT_NOISE_WORDS)
    if (hit) return { kind: hit.kind, name: stem, from: "script" }
  }
  if (scriptHit) return { kind: scriptHit.kind, name: scriptHit.token, from: "script" }
  if (image) {
    const stem = path.basename(String(image), path.extname(String(image)))
    const imageHit = matchKind(kindTokens(stem))
    if (imageHit) return { kind: imageHit.kind, name: stem || imageHit.token, from: "image" }
  }
  if (prompt) {
    const promptHit = matchKind(kindTokens(prompt))
    if (promptHit) return { kind: promptHit.kind, name: promptHit.token, from: "prompt" }
  }
  // Explicitly bespoke output filenames (terrain, heightmap, road, skybox, gizmo, ...) stay bespoke
  // even if the task's brief mentions cars or pedestrians as surrounding scene context.
  if (modelFiles.length && modelFiles.every((file) => bespokeOutput(file, brief))) return null
  if (brief) {
    const briefHit = matchKind(kindTokens(brief), BRIEF_NOISE_WORDS)
    if (briefHit) return { kind: briefHit.kind, name: briefHit.token, from: "brief" }
  }
  return null
}

/**
 * Refuses workflow_task_start when the Blender plugin is enabled, no planned asset IDs are
 * attached, and the task's title, brief, or paths ask a coder to model a catalogue-covered 3D kind.
 * Tasks that only audit, inspect, verify, or place existing models, read-only plan tasks, and
 * bespoke geometry (terrain, skybox, road) are never refused.
 */
export function checkTaskStartAssetGate({ title = "", prompt = "", paths = [], assets = [], kind = "implement", blenderEnabled = false } = {}) {
  if (!blenderEnabled || kind === "plan" || assets?.length) return
  if (!asksToModel3D({ title, prompt, paths })) return
  const modelFiles = mentionedModelFiles({ title, prompt, paths })
  const fromFiles = collectCoveredFileHits(modelFiles)
  if (modelFiles.length && !fromFiles.length && modelFiles.every((file) => bespokeOutput(file, `${title} ${prompt}`))) return
  const hits = fromFiles.length ? fromFiles : collectCoveredTextHits(title, prompt)
  if (!hits.length) return
  const summary = hits.map((hit) => `${hit.name} (${hit.kind})`).join(", ")
  throw new Error(`Not started: this task asks a coder to model unplanned 3D asset${hits.length === 1 ? "" : "s"} (${summary}) with no planned asset IDs attached: plan it with workflow_asset_plan, then workflow_asset_find, and attach the asset IDs in workflow_task_start({ assets: [...] }).`)
}

/**
 * Refuses workflow_task_start before launching a writer only on structured write paths: when a
 * declared `paths` entry names a `.glb`/`.gltf` model file outside the task's frozen file list
 * (either an alternate/sibling path of a frozen asset or an unplanned catalogue-covered model).
 * Brief prose is never parsed for start refusal.
 */
export function checkFrozenAssetScope({ paths = [], assets } = {}) {
  if (!assets?.targets || !assets?.files) return
  const frozenById = new Map(Object.keys(assets.files).map((id) => [id, frozenAssetFiles(assets, id).map(normalizeFile).filter(Boolean)]))
  const allFrozenPaths = new Set([...frozenById.values()].flat())
  const declaredPaths = [...new Set((paths ?? [])
    .filter((item) => typeof item === "string" && MODEL_TYPES.has(path.extname(item).toLowerCase()))
    .map(normalizeFile)
    .filter(Boolean))]
  const outside = declaredPaths.filter((file) => !allFrozenPaths.has(file))
  if (!outside.length) return
  const matchedOutside = new Set()
  const problems = []
  for (const [id, target] of Object.entries(assets.targets)) {
    const frozenList = frozenById.get(id) ?? []
    const baseFile = frozenList[0]
    if (!baseFile) continue
    const alternates = outside.filter((file) => isAlternateAssetPath(baseFile, id, file))
    if (!alternates.length) continue
    alternates.forEach((file) => matchedOutside.add(file))
    const suggestedVariants = Math.min(8, Math.max(2, alternates.length, frozenList.length + 1))
    const expectedList = variantFiles(baseFile, suggestedVariants)
    const instancesNote = suggestedVariants > (target.instances ?? 1) ? `, instances: ${suggestedVariants}` : ""
    problems.push(`${id}: declared write path${alternates.length === 1 ? "" : "s"} (${alternates.slice(0, 4).join(", ")}) lie outside its frozen manifest path${frozenList.length === 1 ? "" : "s"} (${frozenList.join(", ")}). Re-plan ${id} with workflow_asset_plan (set variants: ${suggestedVariants}${instancesNote} to freeze ${expectedList.join(", ")}, or update file) or update paths to the frozen path${frozenList.length === 1 ? "" : "s"}, then start the task again.`)
  }
  const extraCovered = outside.filter((file) => !matchedOutside.has(file))
    .map((file) => ({ file, hit: classifyUnplannedModel({ files: [file] }) }))
    .filter((item) => item.hit)
  if (extraCovered.length) {
    const list = extraCovered.slice(0, 4).map((item) => `${item.file} (${item.hit.kind})`).join(", ")
    problems.push(`declared write path${extraCovered.length === 1 ? "" : "s"} ${list} ${extraCovered.length === 1 ? "is" : "are"} outside this task's frozen assets: plan with workflow_asset_plan, then workflow_asset_find, and attach the asset id in workflow_task_start({ assets: [...] }).`)
  }
  if (problems.length) throw new Error(`Not started: frozen asset path mismatch — ${problems.join(" | ")}`)
}

/**
 * Enforces find-before-build for a workflow_blender call before inline code is saved or Blender runs.
 * Pure inspection or re-rendering calls (no model export output and no export call in the script)
 * and calls on an already-imported file with a valid provenance sidecar are never refused.
 */
export async function checkBlenderFindGate({ workspace, root, plan, env, requester = env?.NURELCODE_ASSET ? "coder" : "main", brief = "" }) {
  if (!workspace) return
  const entries = await plannedTargetsForRoot({ workspace, root, env })
  const byResolved = new Map(entries.map((entry) => [entry.resolved, entry]))
  const modelOutputs = (plan.outputs ?? []).filter((file) => MODEL_TYPES.has(path.extname(file).toLowerCase()))
  const source = plan.inline ?? (plan.path ? await readFile(plan.path, "utf8").catch(() => "") : "")
  const exportsModel = hasExportCall(source)
  const matched = new Map()
  const unmatchedByResolved = new Map()
  const addUnmatched = (resolved, display) => { if (!unmatchedByResolved.has(resolved)) unmatchedByResolved.set(resolved, display) }
  for (const outputFile of modelOutputs) {
    const resolved = await canonicalPath(outputFile)
    const entry = byResolved.get(resolved)
    if (entry) matched.set(entry.target.id, { ...entry, resolvedFile: resolved })
    if (!entry) addUnmatched(resolved, displayPath(root, outputFile))
  }
  if (exportsModel) {
    // Only treat CLI args as export outputs when the caller did not declare outputs explicitly,
    // so passing a reference GLB as an input arg alongside outputs: ["models/terrain.glb"] is not misclassified.
    if (!modelOutputs.length) {
      for (const arg of plan.args ?? []) {
        if (!MODEL_TYPES.has(path.extname(arg).toLowerCase())) continue
        const resolved = await canonicalPath(path.resolve(root, arg))
        const entry = byResolved.get(resolved)
        if (entry && !matched.has(entry.target.id)) matched.set(entry.target.id, { ...entry, resolvedFile: resolved })
        if (!entry) addUnmatched(resolved, arg)
      }
    }
    for (const literal of exportModelLiterals(source)) {
      const resolved = await canonicalPath(path.resolve(root, literal))
      const entry = byResolved.get(resolved)
      if (entry && !matched.has(entry.target.id)) matched.set(entry.target.id, { ...entry, resolvedFile: resolved })
      if (!entry) addUnmatched(resolved, literal)
    }
    for (const entry of entries) {
      if (matched.has(entry.target.id)) continue
      if (sourceMentionsFile(source, entry.file)) matched.set(entry.target.id, { ...entry, resolvedFile: entry.resolved })
    }
  }
  for (const item of matched.values()) {
    const kind = catalogueCoveredKind(item.target, item.baseFile ?? item.file)
    if (!kind) continue
    // Looking at or re-rendering an already-imported file is never refused.
    if (!exportsModel && await hasValidImportSidecar(item.resolvedFile, item.target.id)) continue
    if (item.isVariant) {
      await requireSiblingBuildUnlocked({ workspace, entry: { ...item, file: item.baseFile, kind }, requester })
    }
    if (!item.isVariant) {
      await requireFindUnlocked({ workspace, target: item.target, file: item.file, kind, requester })
    }
    const { checkConfirmationBudget } = await import("./asset-confirm.js")
    await checkConfirmationBudget({ workspace, target: item.target, file: item.file, method: "blender" })
  }
  const unmatched = [...unmatchedByResolved.entries()]
  const producesUnmappedModel = unmatched.length > 0 || (exportsModel && matched.size === 0)
  if (!producesUnmappedModel) return
  // Re-rendering an already-imported catalogue model without an export call is never refused.
  if (!exportsModel && unmatched.length && (await Promise.all(unmatched.map(([resolved]) => hasValidImportSidecar(resolved)))).every(Boolean)) return
  const staging = entries.length
    ? await checkStagingTarget({ workspace, entries, files: unmatched.map(([resolved]) => resolved), hasFrozen: Boolean(env?.NURELCODE_ASSET), requester, method: "blender" })
    : { unclaimed: unmatched.map(([resolved]) => resolved) }
  const unclaimedSet = new Set(staging.unclaimed)
  const unclaimedDisplays = unmatched.filter(([resolved]) => unclaimedSet.has(resolved)).map(([, display]) => display)
  if (unmatched.length && !unclaimedDisplays.length) return
  // When every planned entry is already unlocked and no unclaimed path exists (e.g. generic export
  // with frozen targets), do not misclassify the task's own planned brief as an unplanned model.
  const checkBrief = entries.length && !unclaimedDisplays.length ? "" : brief
  const hit = classifyUnplannedModel({ files: unclaimedDisplays, scriptPath: plan.path, source, brief: checkBrief })
  const label = unclaimedDisplays[0] ?? (plan.path ? displayPath(root, plan.path) : "this Blender export")
  if (hit) refuseUnplannedModel({ label, hit, requester })
  if (unclaimedDisplays.length) {
    return { note: `Unplanned model ${unclaimedDisplays.join(", ")} was not checked against the catalogue: kind not recognised.` }
  }
}

/**
 * Enforces find-before-build for a workflow_mesh call before reading the image or dispatching a job.
 */
export async function checkMeshFindGate({ workspace, directory, output, args, env, requester = env?.NURELCODE_ASSET ? "coder" : "main", brief = "" }) {
  if (!workspace) return
  const root = await realpath(directory)
  const entries = await plannedTargetsForRoot({ workspace, root, env })
  const resolvedOut = await canonicalPath(output.file)
  const exact = entries.find((entry) => entry.resolved === resolvedOut)
  if (exact) {
    const kind = catalogueCoveredKind(exact.target, exact.baseFile ?? exact.file)
    if (!kind) return
    if (await hasValidImportSidecar(resolvedOut, exact.target.id)) return
    if (exact.isVariant) {
      await requireSiblingBuildUnlocked({ workspace, entry: { ...exact, file: exact.baseFile, kind }, requester })
    }
    if (!exact.isVariant) {
      await requireFindUnlocked({ workspace, target: exact.target, file: exact.file, kind, requester })
    }
    const { checkConfirmationBudget } = await import("./asset-confirm.js")
    await checkConfirmationBudget({ workspace, target: exact.target, file: exact.file, method: "mesh" })
    return
  }
  const explicitFiles = args?.output ? [resolvedOut] : []
  const staging = entries.length
    ? await checkStagingTarget({ workspace, entries, files: explicitFiles, hasFrozen: Boolean(env?.NURELCODE_ASSET), requester, method: "mesh" })
    : { unclaimed: explicitFiles }
  if (explicitFiles.length && !staging.unclaimed.length) return
  const checkBrief = entries.length && !explicitFiles.length ? "" : brief
  const hit = classifyUnplannedModel({ files: args?.output ? [output.relative] : [], prompt: args?.prompt, image: args?.image, brief: checkBrief })
  if (hit) refuseUnplannedModel({ label: output.relative, hit, requester })
  return { note: `Unplanned model ${output.relative} was not checked against the catalogue: kind not recognised.` }
}

async function checkStagingTarget({ workspace, entries, files, hasFrozen, requester, method = "blender" }) {
  const primary = entries.filter((entry) => !entry.isVariant)
  const covered = (primary.length ? primary : entries).map((entry) => ({ ...entry, kind: catalogueCoveredKind(entry.target, entry.file) })).filter((entry) => entry.kind)
  if (!covered.length) return { unclaimed: files }
  const { checkConfirmationBudget } = await import("./asset-confirm.js")
  const claimedEntries = new Map()
  const unclaimed = []
  for (const file of files) {
    const outTokens = kindTokens(path.basename(file, path.extname(file)))
    const outSet = new Set(outTokens)
    const fileKind = matchKind(outTokens)?.kind ?? null
    const named = outSet.size ? covered.filter((entry) => {
      if (fileKind && entry.kind !== fileKind) return false
      const names = new Set([...kindTokens(entry.target.id), ...kindTokens(path.basename(entry.file, path.extname(entry.file)))])
      const shared = [...names].filter((token) => outSet.has(token))
      if (!shared.length) return false
      if (!fileKind) return true
      const kindSet = KIND_WORDS.find(([kind]) => kind === entry.kind)?.[1]
      const normalizedId = entry.target.id.toLowerCase()
      return shared.some((token) => token === normalizedId || kindSet?.has(token))
    }) : []
    if (!named.length) {
      unclaimed.push(file)
      continue
    }
    for (const entry of named) claimedEntries.set(entry.target.id, entry)
  }
  if (claimedEntries.size) {
    for (const entry of claimedEntries.values()) {
      await requireSiblingBuildUnlocked({ workspace, entry, requester })
      await checkConfirmationBudget({ workspace, target: entry.target, file: entry.file, method })
    }
    return { unclaimed }
  }
  if (!hasFrozen) return { unclaimed }
  // A coder task with frozen catalogue-covered assets cannot bypass the find gate or confirmation budget via an unnamed preview/staging path or omitted output.
  for (const entry of covered) {
    if (!await isUnlocked(workspace, entry)) {
      await requireFindUnlocked({ workspace, target: entry.target, file: entry.file, kind: entry.kind, requester })
    }
    await checkConfirmationBudget({ workspace, target: entry.target, file: entry.file, method })
  }
  return { unclaimed }
}

async function requireSiblingBuildUnlocked({ workspace, entry, requester }) {
  const decision = await readAssetDecision(workspace, entry.target.id)
  const matches = Boolean(decision && sameTarget(decision, assetTargetHash(entry.target), entry.file))
  if (matches && decision.resolution?.kind === "used") {
    if (assetVariantCap(entry.target) <= 1) {
      throw new Error(`Not run: ${entry.target.id} is planned as a single model (${entry.file}) and already uses catalogue model ${decision.resolution.candidate}; do not build a sibling variant from scratch. Ask main to plan distinct variants with workflow_asset_plan (set variants: N) and start a fresh task, or record why none fit with workflow_asset_find({ asset: "${entry.target.id}", none_fit: "<why>" }).`)
    }
    throw new Error(`Not run: ${entry.target.id} already uses catalogue model ${decision.resolution.candidate}; do not build a sibling variant from scratch. Import another distinct member of the kit with workflow_asset_use({ asset: "${entry.target.id}", candidate: "<kit/member>", variant: "b" }), or record why none fit with workflow_asset_find({ asset: "${entry.target.id}", none_fit: "<why>" }).`)
  }
  if (matches && (decision.outcome === "no-match" || decision.resolution?.kind === "rejected")) return
  await requireFindUnlocked({ workspace, target: entry.target, file: entry.file, kind: entry.kind, requester })
}

async function isUnlocked(workspace, entry) {
  if (await hasValidImportSidecar(entry.resolved, entry.target.id)) return true
  const decision = await readAssetDecision(workspace, entry.target.id)
  if (!decision || !sameTarget(decision, assetTargetHash(entry.target), entry.file)) return false
  return decision.outcome === "no-match" || decision.resolution?.kind === "rejected" || decision.resolution?.kind === "used"
}

async function requireFindUnlocked({ workspace, target, file, kind, requester = "coder" }) {
  const decision = await readAssetDecision(workspace, target.id)
  const hash = assetTargetHash(target)
  const useStep = (key) => requester === "main"
    ? `pass the full candidate key "${key}" to the owning coder so it imports with workflow_asset_use({ asset: "${target.id}", candidate: "${key}" }) without repeating the search`
    : `import one with workflow_asset_use({ asset: "${target.id}", candidate: "${key}" })`
  if (!decision || !sameTarget(decision, hash, file)) {
    const afterFind = requester === "main"
      ? `then pass a fitting candidate's full key to the owning coder for workflow_asset_use`
      : `then import a fitting candidate with workflow_asset_use`
    throw new Error(`Not run: ${target.id} (${file}) is a planned ${kind} asset, and no completed workflow_asset_find exists for its current target. Run workflow_asset_find({ asset: "${target.id}" }) first, ${afterFind} or record why none fit with workflow_asset_find({ asset: "${target.id}", none_fit: "<why>" }).`)
  }
  if (decision.outcome === "no-match" || decision.resolution?.kind === "rejected" || decision.resolution?.kind === "used") return
  const candidates = decision.find.candidates
  const firstKey = candidates[0]?.key ?? "<provider/id>"
  const topKeys = candidates.slice(0, 4).map((item) => item.key).join(", ")
  const sheetNote = decision.find.sheet ? ` (contact sheet ${decision.find.sheet})` : ""
  if (decision.outcome === "check-unavailable") {
    throw new Error(`Not run: ${target.id} (${file}) found ${candidates.length} catalogue candidate${candidates.length === 1 ? "" : "s"}${sheetNote}, and the vision check was unavailable — review ${sheetNote ? "the sheet and candidates" : "the catalogue facts or sync previews"} instead of building first. ${useStep(firstKey)} (candidates: ${topKeys}), or record why none fit with workflow_asset_find({ asset: "${target.id}", none_fit: "<why>" }).`)
  }
  throw new Error(`Not run: ${target.id} (${file}) has ${candidates.length} catalogue candidate${candidates.length === 1 ? "" : "s"} awaiting a decision${sheetNote}. ${useStep(firstKey)} (candidates: ${topKeys}), or record why none fit with workflow_asset_find({ asset: "${target.id}", none_fit: "<why>" }).`)
}

async function plannedTargetsForRoot({ workspace, root, env }) {
  const fromEnv = parseEnvTargets(env?.NURELCODE_ASSET)
  if (fromEnv.length) {
    const baseById = new Map()
    return Promise.all(fromEnv.map(async ([file, target]) => {
      const normalized = normalizeFile(file)
      if (!baseById.has(target.id)) baseById.set(target.id, normalized)
      const baseFile = baseById.get(target.id)
      return { file: normalized, baseFile, isVariant: normalized !== baseFile, resolved: await canonicalPath(path.resolve(root, file)), target }
    }))
  }
  const { assetTargets, readAssetManifest } = await import("./assets.js")
  const read = await readAssetManifest(workspace).catch(() => ({ status: "absent" }))
  if (read.status !== "ok" || !read.manifest.assets.length) return []
  const planned = assetTargets(read.manifest.assets, read.manifest)
  const expanded = read.manifest.assets.flatMap((entry) => {
    const baseFile = normalizeFile(entry.file)
    const target = planned.targets[entry.id]
    return variantFiles(baseFile, assetVariantCap(target)).map((variantPath, index) => ({
      file: variantPath,
      baseFile,
      isVariant: index > 0,
      target,
    }))
  })
  return Promise.all(expanded.map(async (item) => ({
    ...item,
    resolved: await canonicalPath(path.resolve(root, item.file)),
  })))
}

function parseEnvTargets(raw) {
  if (typeof raw !== "string" || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return []
    return Object.entries(parsed).filter(([file, target]) => typeof file === "string" && target && typeof target === "object" && typeof target.id === "string")
  } catch { return [] }
}

/**
 * Verifies the catalogue decision and disposition for a frozen asset on a submitted candidate
 * checkout at directory (L54 / S167 / S175). Covered kinds must have either a verified catalogue
 * import (matching candidate bytes via .asset.json sidecar or recorded resolution.modelSha256),
 * an explicit none_fit rejection, or a completed no-match find for the frozen target hash.
 */
/**
 * Returns the authoritative mover mapping and its canonical provenance entry for a specific output
 * file from a single decision read. Mover nodes are returned only when candidate bytes match the
 * recorded modelSha256; never reads the candidate worktree's .asset.json sidecar.
 */
export async function recordedMoverState(options) {
  const { workspace, target, file, outputFile = file, bytes, legacy = false } = options
  if (!workspace || !target) return { moverNodes: undefined, mappingEntry: null }
  const normalizedPrimary = normalizeFile(file)
  const normalizedOutput = normalizeFile(outputFile) ?? normalizedPrimary
  const isVariant = normalizedOutput !== normalizedPrimary
  const decision = Object.hasOwn(options, "decision") ? options.decision : await readAssetDecision(workspace, target.id)
  const mappingEntry = outputMappingEntry(decision, target, file, outputFile, { legacy })
  if (!bytes || !decision || !sameTarget(decision, assetTargetHash(target), normalizedPrimary)) return { moverNodes: undefined, mappingEntry }
  const recorded = decision.variants?.[normalizedOutput] ?? (!isVariant && decision.resolution?.kind === "used" ? decision.resolution : undefined)
  if (!recorded || typeof recorded.modelSha256 !== "string") return { moverNodes: undefined, mappingEntry }
  const actualSha = createHash("sha256").update(bytes).digest("hex")
  if (actualSha !== recorded.modelSha256) return { moverNodes: undefined, mappingEntry }
  return { moverNodes: normalizeMoverNodes(recorded.moverNodes), mappingEntry }
}

/**
 * Canonical semantic provenance tuple for one measured output file:
 * [assetId, primaryFile, outputFile, decisionFile, targetHash, outcome, resolutionKind,
 *  resolutionReason, candidate, modelSha256, sortedMoverNodes, duplicateCandidate, legacyVariants].
 * Omits timestamps and non-conflicting sibling variants (except legacy targets whose variant list
 * is discovered dynamically from decision.variants) so neither invalidates cached evidence.
 */
export async function readOutputMappingEntry({ workspace, target, file, outputFile = file, legacy = false }) {
  if (!workspace || !target) return null
  const decision = await readAssetDecision(workspace, target.id).catch(() => undefined)
  return outputMappingEntry(decision, target, file, outputFile, { legacy })
}

function outputMappingEntry(decision, target, file, outputFile, { legacy = false } = {}) {
  const normalizedPrimary = normalizeFile(file)
  const normalizedOutput = normalizeFile(outputFile) ?? normalizedPrimary
  const isVariant = normalizedOutput !== normalizedPrimary
  const matchesTarget = Boolean(decision && sameTarget(decision, assetTargetHash(target), normalizedPrimary))
  const recorded = matchesTarget
    ? (decision.variants?.[normalizedOutput] ?? (!isVariant && decision.resolution?.kind === "used" ? decision.resolution : undefined))
    : undefined
  const movers = normalizeMoverNodes(recorded?.moverNodes)
  const sortedMovers = movers ? Object.entries(movers).sort(([a], [b]) => a.localeCompare(b)) : null
  const duplicateCandidate = Boolean(recorded?.candidate && Object.entries(decision?.variants ?? {})
    .some(([otherFile, entry]) => otherFile !== normalizedOutput && entry?.candidate === recorded.candidate))
  const legacyVariants = legacy && matchesTarget ? Object.keys(decision?.variants ?? {}).sort() : null
  return [
    target.id,
    normalizedPrimary,
    normalizedOutput,
    decision?.file ?? null,
    matchesTarget ? (decision.targetHash ?? null) : null,
    matchesTarget ? (decision.outcome ?? null) : null,
    matchesTarget ? (decision.resolution?.kind ?? null) : null,
    matchesTarget ? (decision.resolution?.reason ?? null) : null,
    recorded?.candidate ?? null,
    recorded?.modelSha256 ?? null,
    sortedMovers,
    duplicateCandidate,
    legacyVariants,
  ]
}

function normalizeMoverNodes(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const pairs = Object.entries(raw)
    .filter(([mover, node]) => typeof mover === "string" && mover.trim() && (node === null || (typeof node === "string" && node.trim())))
    .map(([mover, node]) => [mover, node])
  return pairs.length ? Object.fromEntries(pairs) : undefined
}

export async function checkCandidateAssetDecision(options) {
  const { workspace, directory, target, file, outputFile = file, bytes, legacy = false } = options
  const kind = catalogueCoveredKind(target, file)
  if (!kind) return { covered: false, kind: null, disposition: "unrecognised" }
  const normalizedPrimary = normalizeFile(file)
  const normalizedOutput = normalizeFile(outputFile) ?? normalizedPrimary
  const isVariant = normalizedOutput !== normalizedPrimary
  // When the caller already enforced size/byte budgets and supplies bytes (or null when unreadable),
  // reuse that single bounded buffer rather than reading the model again.
  const loaded = bytes !== undefined ? bytes : await readFile(path.join(directory, outputFile)).catch(() => undefined)
  const actualSha = loaded ? createHash("sha256").update(loaded).digest("hex") : undefined
  // Candidate-written .asset.json sidecars are untrusted at the merge gate: require the workspace's
  // authoritative .nurel/asset-decisions record written by workflow_asset_find / workflow_asset_use.
  const decision = Object.hasOwn(options, "decision") ? options.decision : workspace ? await readAssetDecision(workspace, target.id) : undefined
  const mappingEntry = workspace ? outputMappingEntry(decision, target, file, outputFile, { legacy }) : null
  const matchesTarget = Boolean(decision && sameTarget(decision, assetTargetHash(target), normalizedPrimary))
  const recorded = matchesTarget
    ? (decision.variants?.[normalizedOutput] ?? (!isVariant && decision.resolution?.kind === "used" ? decision.resolution : undefined))
    : undefined
  if (recorded) {
    const duplicate = Object.entries(decision.variants ?? {})
      .find(([otherFile, entry]) => otherFile !== normalizedOutput && entry.candidate === recorded.candidate)
    if (duplicate) {
      return {
        covered: true,
        kind,
        disposition: "undecided",
        ...(mappingEntry ? { mappingEntry } : {}),
        failure: `variant ${outputFile} for ${target.id} repeats candidate ${recorded.candidate} already used at ${duplicate[0]}: import a distinct kit member with workflow_asset_use({ asset: "${target.id}", candidate: "<kit/member>", variant: "..." }).`,
      }
    }
    if (actualSha && typeof recorded.modelSha256 === "string" && actualSha === recorded.modelSha256) {
      const moverNodes = normalizeMoverNodes(recorded.moverNodes)
      return {
        covered: true,
        kind,
        disposition: "used",
        ...(typeof recorded.candidate === "string" ? { candidate: recorded.candidate } : {}),
        ...(moverNodes ? { moverNodes } : {}),
        ...(mappingEntry ? { mappingEntry } : {}),
      }
    }
    if (decision.resolution?.kind === "rejected") {
      return { covered: true, kind, disposition: "declined", declined: decision.resolution.reason, ...(mappingEntry ? { mappingEntry } : {}) }
    }
    if (!actualSha) {
      return {
        covered: true,
        kind,
        disposition: "undecided",
        ...(typeof recorded.candidate === "string" ? { candidate: recorded.candidate } : {}),
        ...(mappingEntry ? { mappingEntry } : {}),
      }
    }
    return {
      covered: true,
      kind,
      disposition: "undecided",
      ...(mappingEntry ? { mappingEntry } : {}),
      failure: `delivered bytes for ${target.id} (${outputFile}) do not match the imported catalogue model (${recorded.candidate ?? "used"}): re-import ${outputFile} with workflow_asset_use({ asset: "${target.id}", candidate: "${recorded.candidate ?? "<provider/id>"}"${variantSuffixArg(file, outputFile)} }) to restore exact bytes (or record workflow_asset_find({ asset: "${target.id}", none_fit: "<why>" }) if replacing it from scratch).`,
    }
  }
  if (matchesTarget && decision.resolution?.kind === "rejected") {
    return { covered: true, kind, disposition: "declined", declined: decision.resolution.reason, ...(mappingEntry ? { mappingEntry } : {}) }
  }
  const hasUsedImport = matchesTarget && (decision.resolution?.kind === "used" || Object.keys(decision.variants ?? {}).length > 0)
  if (matchesTarget && decision.outcome === "no-match" && !hasUsedImport) {
    return { covered: true, kind, disposition: "no-match", ...(mappingEntry ? { mappingEntry } : {}) }
  }
  if (isVariant) {
    return {
      covered: true,
      kind,
      disposition: "undecided",
      ...(mappingEntry ? { mappingEntry } : {}),
      failure: `manifest expects variant ${outputFile} for ${target.id}, with no recorded catalogue import: import a distinct kit member with workflow_asset_use({ asset: "${target.id}", candidate: "<kit/member>"${variantSuffixArg(file, outputFile)} }) (or record workflow_asset_find({ asset: "${target.id}", none_fit: "<why>" })).`,
    }
  }
  // L59 #5: when a decision exists for target.id but disagrees with the current manifest path or
  // target spec (e.g. manifest was re-planned after import), state the exact reconciling action.
  if (decision && !matchesTarget) {
    const priorCandidate = decision.resolution?.candidate ?? decision.find?.candidates?.[0]?.key ?? "<provider/id>"
    if (decision.file && normalizedPrimary && decision.file !== normalizedPrimary) {
      return {
        covered: true,
        kind,
        disposition: "undecided",
        ...(mappingEntry ? { mappingEntry } : {}),
        failure: `manifest path for ${target.id} (${file}) disagrees with the recorded catalogue decision (${decision.file}): re-import ${target.id} at ${file} with workflow_asset_use({ asset: "${target.id}", candidate: "${priorCandidate}" }), or have main restore file "${decision.file}" in workflow_asset_plan and start a fresh task.`,
      }
    }
    return {
      covered: true,
      kind,
      disposition: "undecided",
      ...(mappingEntry ? { mappingEntry } : {}),
      failure: `manifest target for ${target.id} (${file}) changed after its catalogue decision was recorded: run workflow_asset_find({ asset: "${target.id}" }) and re-import with workflow_asset_use({ asset: "${target.id}", candidate: "${priorCandidate}" }) against the current frozen target.`,
    }
  }
  if (matchesTarget && ["candidates-awaiting-decision", "check-unavailable"].includes(decision.outcome)) {
    const firstKey = decision.find.candidates[0]?.key ?? "<provider/id>"
    return {
      covered: true,
      kind,
      disposition: "undecided",
      ...(mappingEntry ? { mappingEntry } : {}),
      failure: `catalogue candidates for ${target.id} (${file}) are awaiting a decision: import a fitting candidate with workflow_asset_use({ asset: "${target.id}", candidate: "${firstKey}" }) or record why none fit with workflow_asset_find({ asset: "${target.id}", none_fit: "<why>" }).`,
    }
  }
  return {
    covered: true,
    kind,
    disposition: "undecided",
    ...(mappingEntry ? { mappingEntry } : {}),
    failure: `no completed workflow_asset_find decision for ${target.id} (${file}, ${kind}): plan it with workflow_asset_plan, then workflow_asset_find({ asset: "${target.id}" }), and either import with workflow_asset_use or record why none fit with none_fit.`,
  }
}

function variantSuffixArg(baseFile, outputFile) {
  const base = normalizeFile(baseFile)
  const out = normalizeFile(outputFile)
  if (!base || !out || base === out) return ""
  const ext = path.posix.extname(out)
  const match = /_([a-z0-9][a-z0-9_-]{0,23})$/i.exec(path.posix.basename(out, ext))
  return match ? `, variant: "${match[1]}"` : ""
}

async function readValidImportSidecar(file, assetId, actualSha) {
  const [bytes, sidecar] = await Promise.all([
    actualSha ? Promise.resolve(undefined) : readFile(file).catch(() => undefined),
    readFile(`${file}.asset.json`, "utf8").then(JSON.parse).catch(() => undefined),
  ])
  if (!sidecar || sidecar.route !== "find") return undefined
  if (assetId !== undefined && sidecar.id !== assetId) return undefined
  if (typeof sidecar.model?.sha256 !== "string") return undefined
  const sha = actualSha ?? (bytes ? createHash("sha256").update(bytes).digest("hex") : undefined)
  return sha && sha === sidecar.model.sha256 ? sidecar : undefined
}

async function hasValidImportSidecar(file, assetId) {
  return Boolean(await readValidImportSidecar(file, assetId))
}

function refuseUnplannedModel({ label, hit, requester }) {
  if (requester === "coder") {
    throw new Error(`Not run: ${label} looks like an unplanned ${hit.kind} asset (${hit.name}), not in this task's planned assets. Stop building and ask the coordinator to plan ${hit.name} and find candidates (workflow_asset_plan, then workflow_asset_find).`)
  }
  throw new Error(`Not run: ${label} looks like an unplanned ${hit.kind} asset (${hit.name}): plan it with workflow_asset_plan, then workflow_asset_find before building or generating it.`)
}

function matchKind(tokens, ignore = new Set()) {
  const hasBespoke = tokens.some((word) => BESPOKE_WORDS.has(word) && !AMBIGUOUS_BESPOKE.has(word))
  for (const [kind, set] of KIND_WORDS) {
    const token = tokens.find((word) => !ignore.has(word) && set.has(word) && !(hasBespoke && AMBIGUOUS_BESPOKE.has(word)))
    if (token) return { kind, token }
  }
  return null
}

function bespokeOutput(file, brief) {
  const stem = path.basename(file, path.extname(file))
  if (kindTokens(stem).some((word) => BESPOKE_WORDS.has(word))) return true
  // An isolated coordinate-system calibration mesh can share a task with a
  // playable placeholder. Real model filenames and script names still win.
  return /^(?:(?:axis|scale|orientation)[_-])?probe$/i.test(stem) && /\b(?:axis|scale|orientation|calibration)[ -]probe\b/i.test(brief)
    && /\b(?:placeholder|primitives?)\b/i.test(brief)
    && /\b(?:probe only|only (?:an? )?(?:(?:axis|scale|orientation|calibration) )?probe|no (?:real |other )?models)\b/i.test(brief)
}

function isSurfacePlane(hit, fileTokens, contextTokens) {
  if (!AMBIGUOUS_BESPOKE.has(hit.token)) return false
  if (fileTokens.some((word) => AIRCRAFT_CONTEXT.has(word)) || [...contextTokens].some((word) => AIRCRAFT_CONTEXT.has(word))) return false
  return fileTokens.some((word) => PLANE_SURFACE_CONTEXT.has(word)) || [...contextTokens].some((word) => PLANE_SURFACE_CONTEXT.has(word))
}

function stripNegatedClauses(text) {
  return String(text ?? "").replace(NEGATED_CLAUSE, " ")
}

function hasExportCall(source) {
  if (!source) return false
  EXPORT_CALL.lastIndex = 0
  return EXPORT_CALL.test(source)
}

function exportModelLiterals(source) {
  if (!source) return []
  const found = []
  for (const argsText of exportCallArgs(source)) {
    for (const match of argsText.matchAll(EXPORT_ARG_LITERAL)) {
      const literal = match[1].trim()
      if (literal) found.push(literal)
    }
  }
  if (found.length) return [...new Set(found)]
  // Fallback for scripts that assign out = "models/car.glb" and then call export_glb(out).
  return [...new Set([...source.matchAll(EXPORT_VAR_ASSIGN)].map((match) => match[1].trim()).filter(Boolean))]
}

function exportCallArgs(source) {
  const results = []
  EXPORT_CALL.lastIndex = 0
  for (const match of source.matchAll(EXPORT_CALL)) {
    let depth = 1
    let quote = null
    let cursor = match.index + match[0].length
    const start = cursor
    while (cursor < source.length && depth > 0) {
      const ch = source[cursor]
      if (quote) {
        if (ch === "\\" && cursor + 1 < source.length) { cursor += 2; continue }
        if (ch === quote) quote = null
        cursor += 1
        continue
      }
      if (ch === "'" || ch === "\"") { quote = ch; cursor += 1; continue }
      if (ch === "(") depth += 1
      if (ch === ")") depth -= 1
      cursor += 1
    }
    results.push(source.slice(start, Math.max(start, cursor - 1)))
  }
  return results
}

function scriptOwnNames(source) {
  if (!source) return []
  const defs = [...source.matchAll(SCRIPT_DEF_NAME)].map((match) => match[1])
  const objs = [...source.matchAll(SCRIPT_OBJECT_NAME)].map((match) => match[1])
  return [...defs, ...objs]
}

function displayPath(root, file) {
  const relative = path.relative(root, file)
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative.replaceAll("\\", "/") : file
}

function asksToModel3D({ title, prompt, paths }) {
  const titleText = stripNegatedClauses(title)
  const promptText = stripNegatedClauses(prompt)
  const fullText = `${titleText}\n${promptText}`
  // Creation verbs excluding the noun "model" (e.g. "existing pedestrian model"); "model" as a verb
  // is matched explicitly below in clause-initial or infinitive/imperative position.
  const creationVerb = /\b(?:create|build|make|generate|author|produce|craft|sculpt|rigging|export(?:ed|ing)?|remodel|rebuild)\b/i
  const modelAsVerb = /(?:^|[\n:;,.!?-]\s*|\b(?:to|and|then|please|should|must|will)\s+)model\s+(?:a|an|the|two|three|\d+|new|custom|low[- ]?poly|high[- ]?poly|rigged|walking|parked|retro|3d|[a-z]+(?:\s+[a-z]+){0,3})\b/i
  const creates = creationVerb.test(fullText) || modelAsVerb.test(fullText)
  if (/\bworkflow_mesh\b/i.test(fullText)) return true
  if (/\bworkflow_blender\b/i.test(fullText) && creates) return true
  if (/\b(?:exported?\s+(?:as|to)\s+gl(?:b|tf)|export(?:ing)?\s+(?:[\w./-]+\s+){0,4}(?:as\s+|to\s+)?(?:gl(?:b|tf)|[\w./-]+\.(?:glb|gltf))|export_glb|export_scene\.gltf)\b/i.test(fullText)) return true
  if (/\bblender\s+assets?\b/i.test(fullText)) return true
  if (/\b(?:in|using|with|from)\s+blender\b/i.test(fullText) && creates) return true
  if (modelAsVerb.test(fullText)) return true
  if ((paths ?? []).some((item) => MODEL_TYPES.has(path.extname(String(item ?? "")).toLowerCase()))
    && (creates || !/\b(?:audit|inspect|verify|place|load|import|existing)\b/i.test(fullText))) {
    return true
  }
  const buildModelPhrase = /\b(?:create|build|make|generate|author|produce|craft|sculpt|rig|remodel|rebuild)\s+(?:a|an|the|two|three|\d+|new|custom|low[- ]?poly|high[- ]?poly|rigged|walking|parked|retro|3d|[\w-]+(?:\s+[\w-]+){0,3})\s+(?:3d\s+)?(?:models?|assets?|mesh(?:es)?|characters?|vehicles?|props?|buildings?|gl(?:b|tf)|[\w./-]+\.(?:glb|gltf))\b/i
  if (buildModelPhrase.test(fullText) && /\b(?:blender|3d|gl(?:b|tf)|\.glb|\.gltf|low[- ]?poly|high[- ]?poly|mesh|rigged|sculpt)\b/i.test(fullText)) return true
  const direct3DAsset = /\b(?:create|build|make|generate|author|produce|craft|sculpt|remodel|rebuild)\s+(?:a|an|the|two|three|\d+|new)?\s*(?:low[- ]?poly|high[- ]?poly|rigged|3d)\s+[a-z0-9_-]+/i
  return direct3DAsset.test(fullText)
}

function mentionedModelFiles({ title, prompt, paths }) {
  const fromPaths = (paths ?? []).filter((item) => typeof item === "string" && MODEL_TYPES.has(path.extname(item).toLowerCase()))
  const fromText = [...`${title ?? ""}\n${prompt ?? ""}`.matchAll(/(?:^|[\s"'`([,])([\w./-]+\.(?:glb|gltf))\b/gi)].map((match) => match[1])
  return [...new Set([...fromPaths, ...fromText])]
}

function isAlternateAssetPath(baseFile, id, candidatePath) {
  const baseExt = path.posix.extname(baseFile).toLowerCase()
  const candExt = path.posix.extname(candidatePath).toLowerCase()
  if (!MODEL_TYPES.has(candExt)) return false
  const baseDir = path.posix.dirname(baseFile)
  const candDir = path.posix.dirname(candidatePath)
  const rawStem = path.posix.basename(baseFile, baseExt)
  const baseStem = /_(?:a|1)$/i.test(rawStem) ? rawStem.slice(0, -2) : rawStem
  const candStem = path.posix.basename(candidatePath, candExt)
  const stems = [...new Set([baseStem, id].filter((value) => typeof value === "string" && value.length >= 2))]
  const siblingMatch = stems.some((stem) => new RegExp(`^${escapeRegExp(stem)}(?:_[a-z0-9][a-z0-9_-]{0,23}|-[a-z0-9][a-z0-9_-]{0,23}|\\d+)$`, "i").test(candStem))
  const exactStemMatch = candStem.toLowerCase() === rawStem.toLowerCase()
  if (candDir === baseDir || candDir === "." || baseDir === ".") return siblingMatch
  return exactStemMatch || siblingMatch
}

function collectCoveredFileHits(files) {
  const hits = []
  const seen = new Set()
  for (const file of files) {
    const stem = path.basename(file, path.extname(file))
    const hit = matchKind(kindTokens(stem))
    if (!hit) continue
    const key = `${hit.kind}:${stem || hit.token}`
    if (seen.has(key)) continue
    seen.add(key)
    hits.push({ kind: hit.kind, name: stem || hit.token })
  }
  return hits
}

function collectCoveredTextHits(title, prompt) {
  const collect = (text) => {
    const tokens = kindTokens(text)
    const hits = []
    const seen = new Set()
    const hasBespoke = tokens.some((word) => BESPOKE_WORDS.has(word) && !AMBIGUOUS_BESPOKE.has(word))
    for (const [kind, set] of KIND_WORDS) {
      const token = tokens.find((word) => !BRIEF_NOISE_WORDS.has(word) && set.has(word) && !(hasBespoke && AMBIGUOUS_BESPOKE.has(word)))
      if (!token || seen.has(`${kind}:${token}`)) continue
      seen.add(`${kind}:${token}`)
      hits.push({ kind, name: token })
    }
    return hits
  }
  const fromTitle = collect(title)
  return fromTitle.length ? fromTitle : collect(prompt)
}

async function writeDecision(workspace, asset, compute) {
  const file = decisionFile(workspace, asset)
  await mkdir(path.dirname(file), { recursive: true })
  return withLock(`${file}.lock`, async () => {
    const existing = await readAssetDecision(workspace, asset)
    const next = compute(existing)
    const temporary = `${file}.${randomUUID().slice(0, 8)}.tmp`
    await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`)
    await rename(temporary, file).catch(async (error) => { await rm(temporary, { force: true }); throw error })
    return next
  }, { timeoutMs: 30000, operation: "asset.decision" })
}

function classifyOutcome(candidates, look) {
  if (!candidates.length) return "no-match"
  if (look?.unchecked) return "check-unavailable"
  if (candidates.every((candidate) => candidate.verdict === "no")) return "no-match"
  return "candidates-awaiting-decision"
}

function parseVerdict(raw, unchecked) {
  if (typeof raw !== "string" || !raw.trim()) return { verdict: unchecked ? "unchecked" : "unclear" }
  const match = /^(fits|partly|no picture|no)(?:\s*—\s*([\s\S]*))?$/i.exec(raw.trim())
  if (!match) return { verdict: "unclear", reason: raw.trim().slice(0, 300) }
  return { verdict: match[1].toLowerCase(), reason: match[2]?.trim().slice(0, 300) || undefined }
}

function validDecision(record, asset) {
  if (!record || typeof record !== "object" || record.version !== DECISION_VERSION || record.asset !== asset) return false
  if (typeof record.targetHash !== "string" || !/^[0-9a-f]{64}$/.test(record.targetHash)) return false
  if (!OUTCOMES.has(record.outcome)) return false
  if (!record.find || typeof record.find !== "object" || !Array.isArray(record.find.candidates)) return false
  if (record.variants !== undefined && (!record.variants || typeof record.variants !== "object" || Array.isArray(record.variants)
    || Object.values(record.variants).some((item) => !item || typeof item !== "object" || typeof item.candidate !== "string" || typeof item.modelSha256 !== "string"))) return false
  return true
}

function sameTarget(decision, targetHash, file) {
  if (decision.targetHash !== targetHash) return false
  if (decision.file && file && decision.file !== file) return false
  return true
}

function sourceMentionsFile(source, relativeFile) {
  if (!source || !relativeFile) return false
  return source.includes(relativeFile) || source.includes(relativeFile.replaceAll("/", "\\"))
}

async function canonicalPath(file) {
  return realpath(file).catch(async () => {
    const parent = await realpath(path.dirname(file)).catch(() => path.dirname(file))
    return path.join(parent, path.basename(file))
  })
}

function normalizeFile(file) {
  return typeof file === "string" && file.trim() ? file.trim().replaceAll("\\", "/").replace(/^\.\//, "") : null
}

function kindTokens(text) {
  return String(text ?? "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1)
    .flatMap((word) => word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? [word, word.slice(0, -1)] : [word])
}

const actorOf = (context) => context?.sessionID ? `session ${context.sessionID}` : context?.agent ? `agent ${context.agent}` : undefined
const decisionFile = (workspace, asset) => path.join(workspace, ".nurel", "asset-decisions", `${createHash("sha256").update(asset).digest("hex").slice(0, 24)}.json`)
