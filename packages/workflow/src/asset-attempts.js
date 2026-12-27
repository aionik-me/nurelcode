import { frozenAssetFiles, variantFile, variantFiles } from "./asset-tools.js"
import { ENDED } from "./task-states.js"

// The bounded search before a build (design/asset-council/FINAL.md §1.3, §5): at most two finds and
// two imports (workflow_asset_find, workflow_asset_use) per asset per phase, across every task and
// session of the project, after which the coder builds the asset and says why nothing fit. The
// ledger is a team record per asset and phase (asset-attempts/<asset>.<phase>.json), spent at a
// coder's tool admission under the store lock (src/team-tools.js), after every other check passed and
// before the work starts: concurrent calls, resumed sessions and restarts all spend the same two, and
// a refused call spends nothing. Main's own planning finds are not counted. Main is the one decision
// point for more: a new phase starts a fresh ledger, and workflow_asset_plan retry gives an asset one
// more round with a reason. It bounds resources only: a fidelity already authorized stays authorized.
// A library, not a plugin.

const ATTEMPTS = 2
const KINDS = { workflow_asset_find: "finds", workflow_asset_use: "imports" }

/**
 * Within tx (a store transaction, under the store lock): spends one attempt of the asset tool's kind
 * (a find or an import) on args.asset as task froze it, or refuses with the way on once the asset's
 * phase has used them. Kit listings spend 0 import attempts, and further distinct members of a kit
 * already imported for this asset onto distinct planned variant paths spend 0 import attempts up to
 * the asset's variants/instances cap (at most 8). Other tools spend nothing. Resolves nothing.
 */
export async function spendAssetAttempt(tx, task, tool, args, { workspace, context, home } = {}) {
  const kind = KINDS[tool]
  if (!kind) return
  // Recording why no candidate from an already-completed find fits spends no find attempt.
  if (tool === "workflow_asset_find" && args?.none_fit !== undefined) return
  const targets = task.snapshot.assets?.targets
  const frozenIds = targets ? Object.keys(targets) : []
  const target = targets && Object.hasOwn(targets, args.asset) ? targets[args.asset] : undefined
  if (!target) {
    if (!frozenIds.length) throw new Error(`This task has no frozen asset ${args.asset}: ask main (workflow_message) to start the 3D work with workflow_task_start assets: [ids], or build without a target`)
    throw new Error(`This task has no frozen asset ${args.asset}; its assets: ${frozenIds.join(", ")}. A running task keeps the assets it froze; ask main with workflow_message to plan it with workflow_asset_plan and start a continuation (continue_from, assets listing every id). Do not copy a model to another name; the gate refuses it.`)
  }
  const assetFile = task.snapshot.assets?.files?.[args.asset]
  const file = ledgerFile(args.asset, target.phase)
  const ledger = checkedLedger(await tx.readRecord(file, { optional: true }), args.asset, target.phase)
  const allowedPaths = frozenAssetFiles(task.snapshot.assets, args.asset).map(normalizePath).filter(Boolean)
  const cap = Math.max(1, allowedPaths.length)
  if (tool === "workflow_asset_use") {
    const basePath = normalizePath(assetFile)
    const hasVariant = args?.variant !== undefined && args.variant !== null && String(args.variant).trim() !== ""
    const targetPath = basePath ? normalizePath(hasVariant ? variantFile(basePath, args.variant) : basePath) : undefined
    if (hasVariant && basePath && !allowedPaths.includes(targetPath)) {
      if (cap <= 1) throw new Error(`Not run: ${args.asset} is planned as a single model (${basePath}); ask main to plan variants (workflow_asset_plan) to import extra variant files.`)
      throw new Error(`Not run: variant ${JSON.stringify(args.variant)} resolves to ${targetPath}, which is not one of ${args.asset}'s ${cap} planned variant paths (${allowedPaths.join(", ")}).`)
    }
    const candidate = await resolveCandidateEntry({ candidate: args?.candidate, asset: args.asset, workspace, context, home })
    if (candidate?.kind === "kit" && !candidate.payload?.member) {
      const kitKey = `${candidate.provider}/${candidate.id}`
      const openedKits = [...new Set([...ledger.openedKits ?? [], kitKey])]
      if (openedKits.length !== (ledger.openedKits ?? []).length) await tx.writeRecord(file, { ...ledger, openedKits })
      return
    }
    const kitKey = kitKeyOf(candidate)
    if (kitKey) {
      const memberKey = `${candidate.provider}/${candidate.id}`
      const slots = { ...ledger.kitSlots?.[kitKey] }
      const slotPath = targetPath ?? basePath ?? memberKey
      const repeatedAt = Object.entries(slots).find(([existingPath, existingMember]) => existingMember === memberKey && existingPath !== slotPath)?.[0]
      if (repeatedAt) {
        throw new Error(`Not run: ${memberKey} is already used for ${repeatedAt}; choose a different member of ${kitKey} for ${slotPath} so each variant uses a distinct model.`)
      }
      const slotCount = Object.keys(slots).length
      const isNewPath = !Object.hasOwn(slots, slotPath)
      const openedKits = [...new Set([...ledger.openedKits ?? [], kitKey])]
      const nextSlots = { ...ledger.kitSlots, [kitKey]: { ...slots, [slotPath]: memberKey } }
      // Distinct measured members of a kit already imported for this asset onto distinct planned
      // paths are free up to cap, so repeating a member or overwriting one path never drains free slots.
      if (slotCount >= 1 && isNewPath && slotCount < cap) {
        await tx.writeRecord(file, { ...ledger, openedKits, kitSlots: nextSlots })
        return
      }
      if (ledger[kind] >= allowed(ledger)) throw new Error(await exhausted(ledger, kind, { target, file: assetFile, cap, workspace, home }))
      await tx.writeRecord(file, { ...ledger, [kind]: ledger[kind] + 1, openedKits, kitSlots: nextSlots })
      return
    }
  }
  if (ledger[kind] >= allowed(ledger)) throw new Error(await exhausted(ledger, kind, { target, file: assetFile, cap, workspace, home }))
  await tx.writeRecord(file, { ...ledger, [kind]: ledger[kind] + 1 })
}

/** What is left of the asset's attempts in the phase its task froze, as one line; undefined for no such asset. */
export async function assetAttemptsLeft(store, snapshot, asset) {
  const targets = snapshot?.assets?.targets
  if (!targets || !Object.hasOwn(targets, asset)) return
  const target = targets[asset]
  return leftLine(checkedLedger(await store.records("asset-attempts").read(`${asset}.${target.phase}.json`), asset, target.phase))
}

/** Each frozen asset's attempts left, as workflow_task_status shows them: { assetAttempts: { [id]: line } }, or {} without assets. */
export async function assetAttemptsStatus(store, task) {
  const ids = Object.keys(task.snapshot?.assets?.targets ?? {})
  if (!ids.length) return {}
  return { assetAttempts: Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await assetAttemptsLeft(store, task.snapshot, id)]))) }
}

/**
 * workflow_asset_plan: plan(args) (src/assets.js planAssets), then with args.retry ({ [asset id]:
 * reason }) one more round of finds and imports for each asset it names, in its planned phase. A
 * retry alone plans nothing; one naming an asset the plan will not have refuses before anything is
 * planned. Resolves the text main reads.
 */
export async function planWithRetry(store, args, plan) {
  const { readAssetManifest } = await import("./assets.js")
  if (args.retry === undefined) {
    const before = await readAssetManifest(store.workspace).catch(() => undefined)
    const planned = await plan(args)
    const after = await readAssetManifest(store.workspace).catch(() => undefined)
    const runningNotes = after?.status === "ok"
      ? await runningFrozenAssetNotes(store, before?.status === "ok" ? before.manifest.assets : [], after.manifest.assets).catch(() => [])
      : []
    return [planned, ...runningNotes].filter(Boolean).join("\n")
  }
  const before = await readAssetManifest(store.workspace)
  const ids = [...before.manifest?.assets ?? [], ...Array.isArray(args.assets) ? args.assets : []].map((entry) => entry?.id)
    .filter((id) => typeof id === "string" && !(Array.isArray(args.remove) && args.remove.includes(id)))
  requireRetry(args.retry, ids)
  const didPlan = [args.assets, args.remove, args.viewport, args.scene].some((value) => value !== undefined)
  const planned = didPlan ? await plan(args) : undefined
  const manifest = (await readAssetManifest(store.workspace)).manifest
  const granted = await store.withStoreLock(async (tx) => Promise.all(Object.entries(args.retry).map(async ([id, reason]) => {
    const phase = manifest.assets.find((entry) => entry.id === id).phase ?? "base"
    const ledger = checkedLedger(await tx.readRecord(ledgerFile(id, phase), { optional: true }), id, phase)
    const next = { ...ledger, rounds: [...ledger.rounds, { reason: reason.trim(), at: Date.now() }] }
    await tx.writeRecord(ledgerFile(id, phase), next)
    return next
  })), { operation: "asset.retry" })
  const runningNotes = didPlan
    ? await runningFrozenAssetNotes(store, before.manifest?.assets ?? [], manifest.assets).catch(() => [])
    : []
  return [planned, ...granted.map((ledger) => `Retry granted: ${leftLine(ledger)}.`), ...runningNotes].filter(Boolean).join("\n")
}

async function runningFrozenAssetNotes(store, beforeAssets, afterAssets) {
  if (typeof store?.tasks !== "function") return []
  const filesOf = (entry) => variantFiles(entry.file, Number.isSafeInteger(entry.variants) ? entry.variants : 1)
  const beforeById = new Map(beforeAssets.map((entry) => [entry.id, filesOf(entry)]))
  const addedIds = afterAssets.map((entry) => entry.id).filter((id) => !beforeById.has(id))
  const changedFileIds = new Set(afterAssets
    .filter((entry) => beforeById.has(entry.id) && JSON.stringify(beforeById.get(entry.id)) !== JSON.stringify(filesOf(entry)))
    .map((entry) => entry.id))
  if (!addedIds.length && !changedFileIds.size) return []
  const openTasks = await store.tasks({ activeOnly: true }).catch(() => [])
  return openTasks
    .filter((task) => !ENDED.has(task.state) && task.snapshot?.assets?.files && Object.keys(task.snapshot.assets.files).length > 0)
    .filter((task) => addedIds.length > 0 || Object.keys(task.snapshot.assets.files).some((id) => changedFileIds.has(id)))
    .map((task) => {
      const frozen = Object.keys(task.snapshot.assets.files)
        .map((id) => `${id} (${frozenAssetFiles(task.snapshot.assets, id).join(", ")})`)
        .join("; ")
      return `Running task ${task.id} (${task.agent}) keeps the assets it froze (${frozen}); it will not see this plan change. To give it the updated assets: have ${task.agent} commit, cancel ${task.id}, and start again with continue_from: "${task.id}" and assets listing every id it needs.`
    })
}

function requireRetry(retry, ids) {
  const uniqueIds = [...new Set(ids)]
  const example = uniqueIds.length
    ? `{${JSON.stringify(uniqueIds[0])}: "<why>"}`
    : '{"<asset id>": "<why>"}'
  const entries = retry && typeof retry === "object" && !Array.isArray(retry) ? Object.entries(retry) : []
  if (!entries.length || entries.some(([, reason]) => typeof reason !== "string" || !reason.trim() || reason.length > 500))
    throw new Error(`Nothing was planned: retry maps each asset id to why it gets another round of finds and imports, in at most 500 characters, using the shape ${example}`)
  const missing = entries.map(([id]) => id).filter((id) => !uniqueIds.includes(id))
  if (missing.length) {
    const shapeKeys = missing.filter((key) => ["id", "why", "asset", "reason"].includes(key))
    const hint = shapeKeys.length
      ? ` Do not pass ${shapeKeys.join("/")} as keys; use the planned asset id itself as the key, e.g. ${example}.`
      : uniqueIds.length
        ? ` Use the shape ${example}.`
        : ""
    throw new Error(`Nothing was planned: retry names ${missing.join(", ")}, which the asset plan does not have; it plans ${uniqueIds.join(", ") || "none"}.${hint}`)
  }
}

const ledgerFile = (asset, phase) => `asset-attempts/${asset}.${phase}.json`
const allowed = (ledger) => ATTEMPTS * (1 + ledger.rounds.length)
const normalizePath = (file) => typeof file === "string" && file.trim() ? file.trim().replaceAll("\\", "/").replace(/^\.\//, "") : undefined

// The ledger as recorded, or a fresh one; a damaged record refuses, naming its file.
function checkedLedger(record, asset, phase) {
  if (record === undefined) return { version: 1, asset, phase, finds: 0, imports: 0, rounds: [] }
  if (record?.version !== 1 || record.asset !== asset || record.phase !== phase || !["finds", "imports"].every((key) => Number.isSafeInteger(record[key]) && record[key] >= 0)
    || !Array.isArray(record.rounds) || record.rounds.some((round) => typeof round?.reason !== "string")
    || record.openedKits !== undefined && (!Array.isArray(record.openedKits) || record.openedKits.some((item) => typeof item !== "string"))
    || record.kitSlots !== undefined && !validKitSlots(record.kitSlots))
    throw new Error(`The asset attempt ledger ${ledgerFile(asset, phase)} is damaged: ask main (workflow_message) to have the user remove that record`)
  return record
}

function validKitSlots(kitSlots) {
  if (!kitSlots || typeof kitSlots !== "object" || Array.isArray(kitSlots)) return false
  return Object.values(kitSlots).every((slots) => slots && typeof slots === "object" && !Array.isArray(slots)
    && Object.values(slots).every((member) => typeof member === "string"))
}

function leftLine(ledger) {
  const limit = allowed(ledger)
  return `${ledger.asset}, ${ledger.phase} phase: ${Math.max(0, limit - ledger.finds)} of ${limit} finds and ${Math.max(0, limit - ledger.imports)} of ${limit} imports left${ledger.rounds.length ? ` (${ledger.rounds.length} more round${ledger.rounds.length === 1 ? "" : "s"} from main: ${ledger.rounds.at(-1).reason})` : ""}`
}

async function exhausted(ledger, kind, { target, file, cap = 1, workspace, home } = {}) {
  const limit = allowed(ledger)
  const { catalogueCoveredKind, readAssetDecision } = await import("./asset-find-gate.js")
  const covered = target ? catalogueCoveredKind(target, file) : null
  if (covered) {
    const hasOpenKitSlot = Object.values(ledger.kitSlots ?? {}).some((slots) => Object.keys(slots).length < cap)
      || (ledger.openedKits ?? []).length > 0 && kind === "finds"
    const kitMembers = await openedKitMembers(ledger, target, home)
    if (kitMembers.length && (kind === "finds" || hasOpenKitSlot)) {
      return `Not run: ${ledger.asset} has used its ${limit} ${kind} in the ${ledger.phase} phase. Use another member of the kit you already opened (${kitMembers.join(", ")}), or ask main (workflow_message) to raise the phase or grant another round (workflow_asset_plan retry). ${leftLine(ledger)}.`
    }
    const decision = workspace ? await readAssetDecision(workspace, ledger.asset).catch(() => undefined) : undefined
    const fitting = (decision?.find?.candidates ?? []).filter((item) => item.verdict !== "no").map((item) => item.key).slice(0, 3)
    if (fitting.length) {
      return `Not run: ${ledger.asset} has used its ${limit} ${kind} in the ${ledger.phase} phase. Fitting catalogue candidates exist (${fitting.join(", ")}); ${kind === "finds" ? "import one with workflow_asset_use or " : ""}ask main (workflow_message) to raise the phase or grant another round (workflow_asset_plan retry). ${leftLine(ledger)}.`
    }
    if ((ledger.openedKits ?? []).length || Object.keys(ledger.kitSlots ?? {}).length) {
      return `Not run: ${ledger.asset} has used its ${limit} ${kind} in the ${ledger.phase} phase. Ask main (workflow_message) to raise the phase, add variants, or grant another round (workflow_asset_plan retry). ${leftLine(ledger)}.`
    }
  }
  return `Not run: ${ledger.asset} has used its ${limit} ${kind} in the ${ledger.phase} phase. Build it with workflow_blender (state why no ${ledger.phase} fit), or ask main (workflow_message) to raise the phase or re-plan the asset (workflow_asset_plan retry gives one more round). ${leftLine(ledger)}.`
}

function kitKeyOf(entry) {
  if (!entry?.payload?.member || typeof entry.id !== "string") return undefined
  const slash = entry.id.indexOf("/")
  return slash > 0 ? `${entry.provider}/${entry.id.slice(0, slash)}` : undefined
}

async function resolveCandidateEntry({ candidate, asset, workspace, context, home }) {
  const raw = typeof candidate === "string" ? candidate.trim() : ""
  if (!raw) return undefined
  const { catalogueHome, entryKey, readCatalogue } = await import("./asset-catalogue.js")
  const catalogue = await readCatalogue(home ?? catalogueHome()).catch(() => ({ entries: [] }))
  if (!catalogue.entries.length) return undefined
  if (!/^[A-H]$/i.test(raw)) return catalogue.entries.find((item) => entryKey(item) === raw)
  if (!workspace || !context) return undefined
  const { findLetter } = await import("./asset-find.js")
  const found = await findLetter(workspace, context, asset, raw).catch(() => undefined)
  return found ? catalogue.entries.find((item) => entryKey(item) === found.key) : undefined
}

async function openedKitMembers(ledger, target, home) {
  const kits = [...new Set([...ledger.openedKits ?? [], ...Object.keys(ledger.kitSlots ?? {})])]
  if (!kits.length) return []
  const used = new Set(Object.values(ledger.kitSlots ?? {}).flatMap((slots) => Object.values(slots)))
  const { catalogueHome, entryKey, rankEntries, readCatalogue } = await import("./asset-catalogue.js")
  const catalogue = await readCatalogue(home ?? catalogueHome()).catch(() => ({ entries: [] }))
  const pool = catalogue.entries.filter((entry) => entry.kind === "model" && entry.payload?.member && kits.includes(kitKeyOf(entry)) && !used.has(entryKey(entry)))
  if (!pool.length) return []
  if (!target) return pool.map((entry) => entryKey(entry)).slice(0, 3)
  return rankEntries(pool, target)
    .filter((item) => item.motion?.tier !== 3)
    .map((item) => entryKey(item.entry))
    .slice(0, 3)
}
