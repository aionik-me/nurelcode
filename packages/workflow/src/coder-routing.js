import { modelStrengths, resolveModel } from "./registry.js"
import { ASSIGNMENTS, rosterDigest, teamRoster, validateSpecialties } from "./team-config.js"
import { modelIdentity } from "./model-identity.js"
import { laneRoom, modelRoute, placements } from "./team-placement.js"
import { MIN_SAMPLES, readLearned } from "./team-outcomes.js"

// Only infer tags the team actually advertises. A brief can mention other teams'
// responsibilities or exclusions, so use the title and owned paths, never the whole brief.
const ui = /\b(hud|layout|menus?|toolbar|interface|css|tsx|jsx|widgets?|dialogs?|cta|buttons?|overlays?|modals?|dashboards?|typography|minimap|title screen|results screen|user interface)\b/
const ux = /\b(usability|accessibility|onboarding|navigation|user experience|user flow|interaction design)\b/
const related = {
  ui, ux,
  creative: { test: (text) => related["ui-ux"].test(text) || related["visual-design"].test(text) || related.animation.test(text) || related.frontend.test(text) || /\bfrontend\b/.test(text) },
  "visual-design": /\b(visual design|art direction|color palette|typography|visual polish|style guide)\b/,
  "ui-ux": { test: (text) => /\b(ui|ux)\b/.test(text) || ui.test(text) || ux.test(text) },
  graphics: /\b(shaders?|render(?:ing|er)?|textures?|materials?|lighting|glsl|wgsl|gdshader|vfx)\b/,
  gaming: /\b(games?|gameplay|godot|unity|levels?|gamepad)\b/,
  "3d": /\b(blender|meshes|mesh|gltf|glb|rigging|modeling|modelling)\b/,
  animation: /\b(animate|animated|animations?|motion graphics|transitions?|keyframes?|tween|rigging)\b/,
  physics: /\b(collisions?|rigidbody|gravity|kinematics|dynamics)\b/,
  frontend: /\b(front end|css|html|tsx|jsx|vue|svelte|react)\b/,
  backend: /\b(back end|api|database|server|sql)\b/,
  testing: /\b(tests?|spec|playwright|regressions?)\b/,
}

function inferredTags(tags, task) {
  const text = ` ${[task.title, ...(task.paths ?? []), task.assets?.length ? "3d" : ""].join(" ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").toLowerCase().replace(/[^a-z0-9]+/g, " ")} `
  return [...new Set(tags)].filter((tag) => text.includes(` ${tag.replaceAll("-", " ")} `) || related[tag === "game" ? "gaming" : tag]?.test?.(text)).slice(0, 8)
}

// Keep permission equivalence, slot overflow and the existing ranking as the final
// tie-break. All constraints apply before the broker can spend a slot or create work.
export async function coderPlacements(registry, options, task, store) {
  if (task.specialties !== undefined) validateSpecialties(task.specialties)
  if (task.assignment !== undefined && !ASSIGNMENTS.includes(task.assignment)) throw new Error("Use auto, prefer or require for assignment")
  if (task.needs_vision !== undefined && typeof task.needs_vision !== "boolean") throw new Error("needs_vision must be a boolean")
  if (task.minimum_context !== undefined && (!Number.isSafeInteger(task.minimum_context) || task.minimum_context < 1))
    throw new Error("minimum_context must be a positive number of tokens")
  const agents = (options.coders ?? options.agents).map((id) => registry.specialists[id])
  const declared = agents.flatMap((agent) => [...(agent.specialties ?? []), ...modelStrengths(resolveModel(registry, agent.model, false))])
  const specialties = task.specialties ?? inferredTags(declared, task)
  const ranked = placements(registry, options)
  const strict = task.assignment === "require"
  if (strict && !options.preferred && !task.specialties?.length) throw new Error("Require needs a named coder or explicit specialties")
  if (!specialties.length && !strict && !task.needs_vision && !task.minimum_context) {
    // Keep ordinary placement order within each group. A full lane may wait,
    // but an offline route cannot take a task, even one with no specialty.
    const available = ranked.flatMap((choice) => {
      const route = modelRoute(registry, choice.reference, options.env ?? process.env)
      const model = resolveModel(registry, choice.reference, false).model
      if (route.ready === false || !model.tools) return []
      return [{ choice, creative: choice.agent !== options.preferred && model.gateway?.role === "creative",
        busy: route.busy === true || laneRoom(registry, choice.reference, options.load ?? new Map()) <= 0 }]
    })
    if (ranked.length && !available.length) throw new Error("No eligible coder route is serving with tools. Check the gateway or choose another coder.")
    return available.filter((item) => !options.freeOnly || !item.busy).sort((a, b) => Number(a.busy) - Number(b.busy) || Number(a.creative) - Number(b.creative)).map((item) => item.choice)
  }
  const locked = specialties.filter((tag) => agents.some((agent) => agent.assignment === "require" && agent.specialties?.includes(tag)))
  const history = ranked.length > 1 && specialties.length && agents.some((agent) => agent.learning !== false) && store
    ? await readLearned(store) ?? [] : []
  const roster = rosterDigest(teamRoster(registry))
  const available = ranked.flatMap((choice) => {
    const agent = registry.specialists[choice.agent]
    if (strict && options.preferred && choice.agent !== options.preferred) return []
    if (locked.some((tag) => agent.assignment !== "require" || !agent.specialties?.includes(tag))) return []
    const selected = resolveModel(registry, choice.reference, false)
    const model = selected.model
    const route = modelRoute(registry, choice.reference, options.env ?? process.env)
    if (route.ready === false || !model.tools) return []
    if (task.needs_vision && (!model.vision || route.vision === false)) return []
    if (task.minimum_context && !(Math.min(model.context ?? 0, route.window ?? Infinity) >= task.minimum_context)) return []
    const strengths = [...modelStrengths(selected), ...choice.reference !== agent.model ? modelStrengths(resolveModel(registry, agent.model, false)) : []]
    const matched = specialties.filter((tag) => agent.specialties?.includes(tag) || strengths.includes(tag))
    if (strict && task.specialties?.length && matched.length !== specialties.length) return []
    const preferred = task.assignment !== "auto" && agent.assignment !== "auto" && matched.some((tag) => agent.specialties?.includes(tag))
    const free = !route.busy && laneRoom(registry, choice.reference, options.load ?? new Map()) > 0
    if (options.freeOnly && !free) return []
    const identity = agent.learning === false ? undefined : route.gateway ? route.engine : modelIdentity(selected.provider, model)
    const learned = specialtyHistory(history, identity, specialties)
    return [{ choice, free, preferred, matched, learned, identity, engine: route.engine }]
  })
  if (!available.length) {
    const need = [strict && options.preferred, ...specialties, task.needs_vision && "vision", task.minimum_context && `${task.minimum_context} context`].filter(Boolean)
    throw new Error(`No free, eligible coder for ${need.join(", ")}. Check specialties, capabilities and availability, or wait for the assigned coder.`)
  }
  // A coordinator often fills in a coder name even for a new task. Keep the
  // equivalent-agent boundary, but reserve hard pins for Require.
  const named = available.find((item) => item.choice.agent === options.preferred)
  const nameOrder = (a, b) => Number(b === named) - Number(a === named)
  return available.sort((a, b) => Number(b.free) - Number(a.free)
    || (options.continuation && nameOrder(a, b))
    || b.matched.length - a.matched.length || Number(b.preferred) - Number(a.preferred)
    || nameOrder(a, b) || b.learned.score - a.learned.score).map((item) => {
    const better = named && (item.matched.length > named.matched.length || item.matched.length === named.matched.length && item.preferred && !named.preferred)
    const placement = options.preferred && item !== named && specialties.length
      ? named?.free && better ? `better specialty match than ${options.preferred}` : `${options.preferred} unavailable or out of capacity`
      : item.choice.note
    const reason = [placement, item.matched.length ? `${item.choice.agent} matched ${item.matched.join(", ")}`
      : specialties.length ? `${item.choice.agent} covering ${specialties.join(", ")} (fallback)` : item.choice.agent,
      strict || locked.length ? "required" : "", task.needs_vision ? "vision" : "", task.minimum_context ? `${task.minimum_context}+ context` : "",
      item.free ? "capacity available" : "waiting for capacity", item.learned.note].filter(Boolean).join(" · ")
    const routing = { specialties, reason, roster, ...(item.identity ? { identity: item.identity } : {}), ...(item.engine ? { engine: item.engine } : {}),
      ...(task.needs_vision ? { needs_vision: true } : {}), ...(task.minimum_context ? { minimum_context: task.minimum_context } : {}),
      ...(strict ? { assignment: "require", ...(options.preferred ? { pinned: options.preferred } : {}) } : {}) }
    return { ...item.choice, note: reason, routing }
  })
}

// One bounded project read per placement. A task counts once even if several
// tags match. Quality dominates speed. No ranking change on a handful of examples.
function specialtyHistory(history, identity, tags) {
  if (!identity || !tags.length) return { score: 0 }
  const sample = history.filter((item) => item?.specialtyModel === identity && typeof item.success === "boolean"
    && Array.isArray(item.specialties) && item.specialties.some((tag) => tags.includes(tag))).slice(0, 20)
  if (sample.length < MIN_SAMPLES) return { score: 0 }
  const wins = sample.filter((item) => item.success)
  const first = wins.filter((item) => item.firstPass === true).length
  const fraction = (value, scale) => Number.isFinite(value) && value >= 0 ? Math.min(1, value / scale) : 0.5
  const cost = wins.reduce((sum, item) => sum + fraction(item.minutes, 60) + fraction(item.output, 100000), 0)
  // A new model starts level with 80% success. One first-pass merge adds a tenth
  // of a merge, and resource use only separates otherwise similar records.
  return { score: (wins.length * 10 + first - cost * 0.1) / sample.length - 8,
    note: `${wins.length}/${sample.length} similar tasks merged · ${first} first-pass` }
}
