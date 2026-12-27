import { catalogueHome, entryKey, isStale, moverNode, rankEntries, readCatalogue, syncedAgo } from "./asset-catalogue.js"
import { catalogueCoveredKind } from "./asset-find-gate.js"
import { isDeformableCharacter, isPlayableSkinnedMember, motionsMatch, playableClips, requestedMotions } from "./asset-motion.js"
import { pluginState } from "./plugins/catalog.js"

// Plan-time readiness report for workflow_asset_plan (L40 #2, S61, S62, S66, S72, S73, L44):
// reports the four asset capabilities on this machine (catalogue, image, image-to-3D, vision) with
// one actionable sentence per missing capability, notes any planned asset whose kind is not
// recognised by the catalogue (fail-open, never silent), and gives each animated role (character,
// animal, or anything with movers) a bounded readiness answer distinguishing verified requested
// motion, rig/clips found, unexpanded kit (motion unverified), and "can only be a static model here".
// A library, not a plugin.

const PROVIDERS = { kenney: "Kenney", quaternius: "Quaternius", polyhaven: "Poly Haven", folder: "your folders" }

/**
 * Multi-line readiness section appended to workflow_asset_plan's output.
 * Never makes network calls: plugin states and gateway vision fallback are judged from stored state.
 */
export async function assetReadinessReport({ workspace, entries = [], targets = {}, registry, home = catalogueHome(), env = process.env, now = Date.now(), rigging = false }) {
  const [catalogue, image, mesh, vision] = await Promise.all([
    readCatalogue(home).catch(() => ({ entries: [], sources: {} })),
    pluginState("image", { registry, env, cached: true }).catch((error) => ({ state: "broken", detail: error.message })),
    pluginState("mesh", { registry, env, cached: true }).catch((error) => ({ state: "broken", detail: error.message })),
    visionReadiness({ registry, workspace, env }),
  ])
  const lines = [
    "Readiness:",
    `- catalogue: ${catalogueLine(catalogue, now)}`,
    `- image: ${capabilityLine(image, "add an image helper (`nurelcode plugin add image`) or expose `@image` on Nurel Connect")}`,
    `- image-to-3D: ${capabilityLine(mesh, "expose `@mesh` on a Nurel Connect gateway to generate 3D models from images")}`,
    `- vision: ${vision}`,
  ]
  const assetNotes = entries.flatMap((entry) => {
    const target = targets[entry.id]
    if (!target) return []
    const notes = []
    const kind = catalogueCoveredKind(target, entry.file)
    if (!kind) notes.push(`- ${entry.id}: not checked against the catalogue: kind not recognised (role ${entry.role}).`)
    if (isAnimatedAsset(entry, target)) notes.push(`- ${entry.id}: ${animatedLine(catalogue.entries, entry, target, { rigging })}`)
    return notes
  })
  if (entries.some((entry) => isDeformableCharacter(entry, entry.file) && requestedMotions(entry, undefined, entry.file).length)) {
    assetNotes.push("- For animated characters, reuse one approved body and material set. Prefer a textured rig with matching clips. For separate motions, check joint hierarchy, rest transforms and scale before binding. Retarget mismatches. Test in-engine at gameplay distance for foot contact, loop seams, and identity through transitions.")
  }
  return [...lines, ...assetNotes].join("\n")
}

async function visionReadiness({ registry, workspace, env }) {
  const state = await pluginState("vision", { registry, workspace, env, cached: true }).catch((error) => ({ state: "broken", detail: error.message }))
  if (state.state === "ready") return `ready (${backingSummary(state)}).`
  return "not configured — add a vision helper (`nurelcode plugin add vision`) or use a vision-capable main model."
}

function catalogueLine(catalogue, now) {
  if (!catalogue.entries.length) {
    return "empty — run `nurelcode assets sync` to index Kenney, Quaternius and Poly Haven."
  }
  const entries = Object.entries(catalogue.sources)
  const parts = entries.map(([provider, source]) => `${PROVIDERS[provider] ?? provider} ${source.starter ? "starter snapshot, " : ""}synced ${syncedAgo(source.syncedAt, now)}`)
  const allStarter = entries.length > 0 && entries.every(([, source]) => source.starter)
  if (allStarter) {
    return `starter snapshot only (${catalogue.entries.length} entries; ${parts.join("; ")}) — run \`nurelcode assets sync\` to fetch current listings.`
  }
  const stale = entries.filter(([provider, source]) => provider !== "folder" && (source.starter || isStale(source.syncedAt, now)))
  if (stale.length) {
    return `synced (${catalogue.entries.length} entries; ${parts.join("; ")}) — run \`nurelcode assets sync\` to refresh stale or starter sources.`
  }
  return `ready (${catalogue.entries.length} entries; ${parts.join("; ")}).`
}

function capabilityLine(state, enable) {
  if (state.state === "ready") return `ready (${backingSummary(state)}).`
  return `not configured — ${enable}.`
}

function backingSummary(state) {
  const backing = state.backing
  if (!backing) return state.label ?? "ready"
  if (backing.role) return `${backing.role}${backing.serves ? ` (${backing.serves})` : ""}${backing.provider ? ` on ${backing.provider}` : ""}`
  if (backing.gateway) return `${backing.model}, last known from Nurel Connect gateway`
  if (backing.main) return `main model ${backing.model}`
  if (backing.model) return `${backing.specialist ?? "helper"} ${backing.model}`
  return state.label ?? "ready"
}

function isAnimatedAsset(entry, target) {
  return isDeformableCharacter(entry, entry.file) || (target.movers?.length ?? 0) > 0
}

function animatedLine(entries, entry, target, { rigging }) {
  const deformable = isDeformableCharacter(entry, entry.file)
  const queries = deformable
    ? [undefined, entry.role === "character" ? "character" : "animal"]
    : [undefined]
  const ranked = uniqueRanked(queries.flatMap((query) => rankEntries(entries, target, query)))
  const expandedKits = new Set(entries.filter((item) => item.payload?.member && item.id.includes("/")).map((item) => `${item.provider}/${item.id.slice(0, item.id.indexOf("/"))}`))
  const kits = ranked.filter((item) => item.entry.kind === "kit" && !item.entry.payload?.manual
    && !expandedKits.has(entryKey(item.entry))
    && !(item.entry.kitCheck?.revision === item.entry.revision && item.entry.kitCheck?.unusableReason))
  if (deformable) return deformableLine(ranked, kits, requestedMotions(entry, undefined, entry.file), rigging)
  return rigidMoverLine(ranked, kits, target.movers ?? [], rigging)
}

function deformableLine(ranked, kits, motions, rigging) {
  // For characters/animals, a skin alone (0 clips), a separate clip file (0 skins), rigid
  // animation (0 skins), or a clip targeting an unrelated non-joint node does not prove a playable
  // deforming character (S61/S62/S66/S80).
  const rigged = ranked.filter((item) => item.entry.kind === "model" && isPlayableSkinnedMember(item.entry.rig))
  const pair = ranked.find((item) => item.binding)
  if (pair && !rigged.some((item) => motionsMatch(playableClips(item.entry.rig), motions)))
    return `Possible clip pairing for ${entryKey(pair.entry)}. Use workflow_asset_find for the motion argument, then check the exported tracks.`
  if (motions.length) {
    const matching = rigged.find((item) => motionsMatch(playableClips(item.entry.rig), motions))
    if (matching) {
      return `requested motion verified (${motions.join(", ")}) in catalogue (${entryKey(matching.entry)} — ${rigDetails(matching.entry.rig)}).`
    }
    if (rigged.length) {
      const best = rigged[0].entry
      const kitHint = kits.length ? `; unexpanded kit candidate (${kits.slice(0, 2).map((item) => entryKey(item.entry)).join(", ")}) may hold it` : ""
      return `rig and clips found (${entryKey(best)} — ${rigDetails(best.rig)}), but requested motion (${motions.join(", ")}) is not verified${kitHint}.`
    }
  } else if (rigged.length) {
    const best = rigged[0].entry
    return `rig and clips found in catalogue (${entryKey(best)} — ${rigDetails(best.rig)}).`
  }
  if (kits.length) {
    const names = kits.slice(0, 3).map((item) => entryKey(item.entry)).join(", ")
    return `unexpanded kit candidate (${names}) — motion unverified until expanded with workflow_asset_find and workflow_asset_use; if no member has a skin and playable clip${motions.length ? ` (${motions.join(", ")})` : ""}, it will stay static here${rigging ? "" : " (no rigging tool is configured)"}.`
  }
  if (rigging) return "no rigged candidate in the catalogue, but a rigging tool is configured."
  return "can only be a static model here (no rigged candidate in the catalogue and no rigging tool is configured; tell the user before starting work)."
}

function rigidMoverLine(ranked, kits, movers, rigging) {
  // Every declared rigid mover must actually match a measured part on the candidate (S72):
  // an unrelated baked clip (e.g. blink-light) never satisfies a missing mover node (e.g. door).
  const matched = ranked
    .filter((item) => item.entry.kind === "model" && Array.isArray(item.entry.parts) && item.entry.parts.length > 0)
    .map((item) => ({
      entry: item.entry,
      pairs: movers.map((mover) => ({ mover: mover.name, node: moverNode(item.entry.parts, mover.name).node })),
    }))
    .find((item) => item.pairs.every((pair) => Boolean(pair.node)))
  if (matched) {
    const shown = matched.pairs.map((pair) => pair.node === pair.mover ? pair.node : `${pair.mover}→${pair.node}`).join(", ")
    return `verified animated candidate in catalogue (${entryKey(matched.entry)} — matched movers: ${shown}).`
  }
  if (kits.length) {
    const names = kits.slice(0, 3).map((item) => entryKey(item.entry)).join(", ")
    return `unexpanded kit candidate (${names}) — moving parts unverified until expanded with workflow_asset_find and workflow_asset_use (needs ${movers.map((mover) => mover.name).join(", ")}).`
  }
  if (rigging) return "no mover-matched candidate in the catalogue, but a rigging tool is configured."
  return "can only be a static model here (no rigged or mover-matched candidate in the catalogue and no rigging tool is configured; tell the user before starting work)."
}

function rigDetails(rig) {
  return [
    rig?.skins ? `${rig.skins} skin${rig.skins === 1 ? "" : "s"}` : undefined,
    rig?.clips?.length ? `clips: ${rig.clips.slice(0, 5).join(", ")}` : rig?.animations ? `${rig.animations} clip${rig.animations === 1 ? "" : "s"}` : undefined,
  ].filter(Boolean).join(", ")
}

function uniqueRanked(items) {
  const seen = new Set()
  return items.filter((item) => {
    const key = entryKey(item.entry)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}
