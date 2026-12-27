// Shared motion & rig classification helpers for 3D character/animal assets (L45, S61, S62, S66, S72, S79).
// Used by catalogue ranking (src/asset-catalogue.js), kit indexing (src/asset-sync.js),
// find filtering (src/asset-find.js), and plan-time readiness (src/asset-readiness.js).
// A library, not a plugin.

const DEFORMABLE_WORDS = new Set([
  "character", "avatar", "person", "human", "people", "npc", "player", "pedestrian", "pilot", "driver", "soldier",
  "knight", "wizard", "archer", "pirate", "zombie", "skeleton", "monster", "alien", "creature", "animal", "dog",
  "cat", "horse", "bird", "fish", "wolf", "bear", "deer", "dragon", "pet", "fox", "cow", "sheep", "chicken",
  "frog", "villager", "guard", "astronaut", "adventurer", "warrior", "mage", "elf", "orc", "goblin", "dwarf",
  "chef", "worker", "police", "firefighter", "doctor", "nurse", "kid", "child", "man", "woman", "boy", "girl",
  "boss", "enemy", "heroine", "civilian", "crowd", "citizen", "figure",
])

export const MOTION_WORDS = [
  ["walk", ["walk", "walking", "stroll", "gait", "march"]],
  ["run", ["run", "running", "sprint", "sprinting", "jog", "jogging"]],
  ["jump", ["jump", "jumping", "hop", "hopping", "leap"]],
  ["swim", ["swim", "swimming"]],
  ["fly", ["fly", "flying", "flap"]],
  ["attack", ["attack", "attacking", "slash", "punch", "kick", "shoot"]],
  ["dance", ["dance", "dancing"]],
  ["sit", ["sit", "sitting"]],
  ["crouch", ["crouch", "crouching", "sneak"]],
  ["crawl", ["crawl", "crawling"]],
  ["climb", ["climb", "climbing"]],
  ["wave", ["wave", "waving"]],
  ["idle", ["idle", "standing"]],
]

const MOTION_KIT_TAGS = new Set(["character", "characters", "animal", "animals", "animated", "human", "pet", "pets", "monster", "npc", "pedestrian"])

export function motionTokens(text) {
  return String(text ?? "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1)
    .flatMap((word) => word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? [word, word.slice(0, -1)] : [word])
}

/** Whether a planned entry or target is a deformable character/animal asset needing rigged animation. */
export function isDeformableCharacter(target, file) {
  if (!target || typeof target !== "object") return false
  if (target.role === "character") return true
  const words = motionTokens([target.id, file ?? "", typeof target.style === "string" && !/^IMG-/i.test(target.style) ? target.style : ""].join(" "))
  return words.some((word) => DEFORMABLE_WORDS.has(word))
}

/** Canonical motion verbs requested by an asset's id, file, style or query (e.g. ["walk"]). */
export function requestedMotions(target, query, file) {
  const words = new Set(motionTokens([target?.id, file ?? "", typeof target?.style === "string" && !/^IMG-/i.test(target.style) ? target.style : "", query ?? ""].join(" ")))
  return MOTION_WORDS.filter(([, aliases]) => aliases.some((word) => words.has(word))).map(([canonical]) => canonical)
}

/** Whether a candidate's measured clip list satisfies every requested canonical motion. */
export function motionsMatch(clips, motions) {
  if (!motions.length) return true
  const words = new Set((clips ?? []).flatMap((clip) => motionTokens(String(clip).replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").replace(/[0-9]+/g, " "))))
  return motions.every((motion) => {
    const aliases = MOTION_WORDS.find(([canonical]) => canonical === motion)?.[1] ?? [motion]
    return aliases.some((alias) => words.has(alias))
  })
}

/** Whether a catalogue kit advertises character/animal/animated content eligible for sync-time measurement. */
export function isAdvertisedMotionKit(entry) {
  if (entry?.kind !== "kit" || entry.payload?.manual || entry.payload?.member) return false
  const words = motionTokens([entry.id, entry.title, ...(entry.tags ?? [])].join(" "))
  return words.some((word) => MOTION_KIT_TAGS.has(word))
}

/**
 * Summarizes an indexed kit's measured members into a persistent kitCheck record stored on the
 * kit entry (even when members.length === 0, e.g. FBX-only packs).
 */
export function summarizeKitMembers(members, revision, sha256) {
  if (!members.length) {
    return { revision, sha256, members: 0, skinnedWithClips: 0, clips: [], unusableReason: "no supported .glb models (e.g. FBX-only)" }
  }
  const playable = members.filter((member) => isPlayableSkinnedMember(member.rig))
  const clips = [...new Set(playable.flatMap((member) => playableClips(member.rig)))].slice(0, 32)
  const textured = playable.filter((member) => (member.stats?.textures ?? 0) > 0 || (member.stats?.texture ?? 0) > 0).length
  if (playable.length) return { revision, sha256, members: members.length, skinnedWithClips: playable.length, textured, clips }
  const hasSkinOnly = members.some((member) => (member.rig?.skins ?? 0) > 0 && playableClips(member.rig).length === 0)
  const hasClipOnly = members.some((member) => (member.rig?.skins ?? 0) === 0 && (member.rig?.animations ?? 0) > 0)
  const unusableReason = hasSkinOnly && hasClipOnly ? "skin without skeletal clips and separate clip files without a skin"
    : hasSkinOnly ? "skin without skeletal clips"
      : hasClipOnly ? "clips without a skin"
        : "no skinned meshes or skeletal animation clips"
  return { revision, sha256, members: members.length, skinnedWithClips: 0, clips: [], unusableReason }
}

/** Skeletal clips targeting drawn skin joints when measured, else raw clips for older entries. */
export function playableClips(rig) {
  if (!rig) return []
  if (Array.isArray(rig.skeletalClips)) return rig.skeletalClips
  return rig.clips ?? []
}

/** Whether a model's measured rig has a drawn skin AND at least one skeletal clip moving its joints. */
export function isPlayableSkinnedMember(rig) {
  if (!rig) return false
  const hasSkin = (rig.skins ?? 0) > 0 && rig.skinnedMeshes !== 0
  if (!hasSkin) return false
  if (Array.isArray(rig.skeletalClips)) return rig.skeletalClips.length > 0
  return (rig.animations ?? 0) > 0
}

/**
 * Classifies one catalogue entry for a deformable character target (L45):
 *   tier 0: measured skinned model with the requested motion clip (or any clip when none requested)
 *   tier 1: measured skinned model with other animation clips
 *   tier 2: unmeasured non-manual kit (members not yet inspected)
 *   tier 3: unusable here (excluded from A-H candidates, shown last with reason)
 */
export function classifyMotionEntry(entry, motions, expandedKits) {
  if (entry.kind === "kit" && !entry.payload?.member) {
    const key = `${entry.provider}/${entry.id}`
    const check = entry.kitCheck?.revision === entry.revision ? entry.kitCheck : undefined
    if (check?.unusableReason) return { tier: 3, status: "unusable", unusableReason: check.unusableReason }
    if (expandedKits?.has(key)) {
      return { tier: 3, status: "expanded", unusableReason: check?.skinnedWithClips ? "kit already expanded — pick one of its measured members instead" : "expanded kit has no skinned member with playable clips" }
    }
    if (entry.payload?.manual) return { tier: 2, status: "manual-kit" }
    return { tier: 2, status: "unmeasured-kit" }
  }
  const rig = entry.rig
  const skins = rig?.skins ?? 0
  const skinnedMeshes = rig?.skinnedMeshes
  const animations = rig?.animations ?? 0
  const clips = playableClips(rig)
  const hasSkin = skins > 0 && skinnedMeshes !== 0
  const hasSkeletalClips = isPlayableSkinnedMember(rig)
  if (hasSkeletalClips) {
    if (!motions.length || motionsMatch(clips, motions)) {
      return { tier: 0, status: "verified", visualRank: motionVisualRank(entry), matchedClips: motions.length ? motions : clips.slice(0, 4) }
    }
    return { tier: 1, status: "rigged-other-clip" }
  }
  if (hasSkin && animations > 0) return { tier: 3, status: "unusable", unusableReason: "clips do not target skin joints with measurable motion" }
  if (hasSkin) return { tier: 3, status: "unusable", unusableReason: "skin without clips" }
  if (animations > 0) return { tier: 3, status: "unusable", unusableReason: "clips without a skin" }
  if (rig) return { tier: 3, status: "unusable", unusableReason: "static model (no skin or clips)" }
  return { tier: 3, status: "unusable", unusableReason: "unrigged model (no skin or clips)" }
}

// Among moving rigs, distinguish textured, unknown and untextured. Preview availability
// breaks ties only after the model's actual fit to the request has been compared.
function motionVisualRank(entry) {
  if (entry.stats?.textures > 0 || entry.stats?.texture > 0 || entry.stats?.textured === true) return 0
  if (entry.stats?.textures === 0 || entry.stats?.textured === false) return 2
  return 1
}
