import path from "node:path"

// Tool schemas and admission lookups stay small: registering tools does not load acquisition,
// catalogue or model-measurement code. Execution imports those modules only after a target is valid.

const VARIANT_NAME = /^[a-z0-9][a-z0-9_-]{0,23}$/i
export const VARIANT_SUFFIXES = ["", "b", "c", "d", "e", "f", "g", "h"]
const MAX_VARIANTS = VARIANT_SUFFIXES.length

/**
 * Resolves a sibling variant model path beside baseFile (e.g. models/pedestrian.glb + "b" ->
 * models/pedestrian_b.glb; models/pedestrian_a.glb + "b" -> models/pedestrian_b.glb). Refuses
 * path separators or traversal so a variant can never escape baseFile's folder or extension.
 */
export function variantFile(baseFile, variant) {
  if (variant === undefined || variant === null || variant === "") return baseFile
  const suffix = String(variant).trim()
  if (!VARIANT_NAME.test(suffix)) throw new Error(`variant must be 1-24 letters, digits, - or _ (got ${JSON.stringify(variant)})`)
  const normalized = baseFile.replaceAll("\\", "/")
  const ext = path.posix.extname(normalized)
  const dir = path.posix.dirname(normalized)
  const stem = path.posix.basename(normalized, ext)
  const baseStem = /_(?:a|1)$/i.test(stem) ? stem.slice(0, -2) : stem
  const next = `${baseStem}_${suffix}${ext}`
  return dir === "." ? next : `${dir}/${next}`
}

/** Deterministic list of planned variant paths for baseFile (count 1..8). */
export function variantFiles(baseFile, count = 1) {
  const n = Math.min(MAX_VARIANTS, Math.max(1, Number.isSafeInteger(count) ? count : 1))
  const normalized = baseFile.replaceAll("\\", "/")
  return VARIANT_SUFFIXES.slice(0, n).map((suffix) => suffix ? variantFile(normalized, suffix) : normalized)
}

/** Maximum distinct variant files allowed for target (explicit variants only, capped at 8; instances share one model). */
export function assetVariantCap(target) {
  const raw = target?.variants ?? 1
  return Math.min(MAX_VARIANTS, Math.max(1, Number.isSafeInteger(raw) ? raw : 1))
}

// Legacy snapshots frozen before taskAssets always wrote variantFiles retain implicit instance slots.
export function legacyAssetVariantCap(target) {
  const raw = target?.variants ?? target?.instances ?? 1
  return Math.min(MAX_VARIANTS, Math.max(1, Number.isSafeInteger(raw) ? raw : 1))
}

/**
 * The frozen allowed model paths for asset id in a task's snapshot.assets. Newly frozen tasks
 * always record variantFiles (length 1 for a single-model target, even with instances > 1); legacy
 * snapshots that omitted variantFiles keep their implicit instance slots.
 */
export function frozenAssetFiles(assets, id) {
  const baseFile = assets?.files?.[id]
  if (typeof baseFile !== "string") return []
  const explicit = assets?.variantFiles?.[id]
  if (Array.isArray(explicit) && explicit.length) return explicit.map((item) => item.replaceAll("\\", "/"))
  return variantFiles(baseFile, legacyAssetVariantCap(assets?.targets?.[id]))
}

/** workflow_asset_find's description and arguments. */
export function assetFindTool(z) {
  return {
    description: 'Rank models A-H for a planned asset. To decline after searching, send only asset and none_fit.',
    args: {
      asset: z.string().max(64),
      query: z.string().max(200).optional(),
      limit: z.number().int().min(1).max(8).optional(),
      none_fit: z.string().max(500).describe("Why none fit").optional(),
    },
  }
}

/** workflow_asset_use's description and arguments. */
export function assetUseTool(z) {
  return {
    description: "Import a find. Bind GLB clips to matching joints or parts.",
    args: {
      asset: z.string().max(64),
      candidate: z.string().max(300).describe("Find letter or key"),
      motion: z.object({
        source: z.string().min(1).max(300).describe("Local GLB catalogue key"),
        clips: z.array(z.string().min(1).max(80)).min(1).max(16),
        travel_node: z.string().min(1).max(128).optional(),
        in_place: z.array(z.string().min(1).max(80)).max(16).optional(),
      }).optional(),
      variant: z.string().max(24).describe("b..h").optional(),
      movers: z.record(z.string(), z.union([z.string(), z.number().int().min(1)])).describe("Mover to node or piece").optional(),
    },
  }
}

/** The environment for a task's frozen assets; kept light because every coder command imports it. */
export function assetEnv(snapshot) {
  const assets = snapshot?.assets
  if (!assets) return {}
  const entries = Object.entries(assets.files).flatMap(([id, file]) => {
    const target = assets.targets[id]
    const paths = assets.variantFiles?.[id]?.length > 1
      ? assets.variantFiles[id]
      : target?.variants > 1 ? variantFiles(file, target.variants) : [file]
    return paths.map((variantPath) => [variantPath, target])
  })
  return { NURELCODE_ASSET: JSON.stringify(Object.fromEntries(entries)) }
}

/**
 * The asset's frozen Target and file in a coder's task snapshot (snapshot.assets, set by
 * workflow_task_start assets): { target, file }, refused with the task's assets named.
 */
export function frozenAsset(snapshot, asset) {
  const frozen = snapshot?.assets
  if (!frozen?.targets) throw new Error("This task has no frozen assets: ask main (workflow_message) to start the 3D work with workflow_task_start assets: [ids], or build without a target.")
  const target = frozen.targets[asset]
  if (!target) throw new Error(`This task has no asset ${asset}; its assets: ${Object.keys(frozen.targets).join(", ")}`)
  return { target, file: frozen.files?.[asset] }
}

/**
 * Main's view of an asset: its Target and repo-relative file as the project's asset manifest
 * computes them now (src/assets.js, the targets a task would freeze), its style included.
 */
export async function plannedAssetEntry(workspace, asset) {
  const { assetTargets, readAssetManifest } = await import("./assets.js")
  const read = await readAssetManifest(workspace)
  if (read.status !== "ok") throw new Error(read.status === "absent" ? "There is no asset plan yet: plan the assets with workflow_asset_plan, then search for one by its id."
    : `The asset manifest ${read.file} cannot be used (${read.status}): plan again with workflow_asset_plan.`)
  const entry = read.manifest.assets.find((item) => item.id === asset)
  if (!entry) throw new Error(`The asset plan has no ${asset}; it plans ${read.manifest.assets.map((item) => item.id).join(", ") || "none"}`)
  return { target: assetTargets(read.manifest.assets, read.manifest).targets[asset], file: entry.file }
}

/**
 * Main's view of an asset: its Target as the project's asset manifest computes it now (src/assets.js,
 * the targets a task would freeze), its style included, which a search ranks by.
 */
export async function plannedAsset(workspace, asset) {
  return (await plannedAssetEntry(workspace, asset)).target
}
