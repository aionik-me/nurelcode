// Only a direct request to produce a concrete deliverable selects the build
// budget. A discussion, quote, plan or attached note is insufficient.
export function buildBrief(text) {
  const first = text.slice(0, 500).split(/\r?\n/, 1)[0].replace(/[ \t]+/g, " ")
  const directive = first.replace(/^(?:(?:can|could|would) you |i (?:want|need) you to )?(?:please )?/i, "")
  const request = /^((?:continue|start) (?:building|making|creating|developing)|build|create|make|develop|implement|rebuild|refactor|fix|design and build) (?:me )?(?:a |an |the |my |our |this )?(.+)/i.exec(directive)
  if (!request || /\b(?:without|no|don['’]t|do not) (?:editing|changing|writing|code|changes|edit|change|write|implement|build|coding|implementation)\b|\b(?:read[- ]only|dry[- ]run|plan only|only (?:plan|discuss|review))\b/i.test(text.slice(0, 1000))) return
  // Only classify the requested deliverable. A later feature such as
  // "plan routes" or "review inventory" doesn't make the game a proposal.
  const target = request[2].replace(/^(?:"[^"]+"|“[^”]+”|'[^']+'|[\w-]+(?: [\w-]+){0,5}(?=\s*[,—:]\s*(?:a|an|the) ))\s*[,—:]\s*(?:a |an |the )?/i, "")
  const subject = target.split(/[.!?;]|\s+(?:with|where|including|featuring)\s+/i, 1)[0]
  if (/\b(?:plan|proposal|ideas?|list|report|review|status|comparison|mockup|design doc(?:ument)?|specification|tutorial|guide|outline|prompt|logs?|explain|instructions|estimate|analysis)\b/i.test(subject)
    || /^(?:sure|sense|up|it clear|note|time|room|case for|summary|checklist|breakdown|strategy|roadmap)\b/i.test(target)) return
  // Recognize genre names and long art briefs, without mistaking performance
  // counters or game-related tools for a playable deliverable.
  const deliverable = subject.split(/\s+(?:for|about|using|in|on|that|to|called|named|titled|(?:set|taking place) (?:on|in|at|aboard|around|inside))\s+/i, 1)[0].trim()
  if (/\b(?:game|video game|(?:first|third)[- ]person shooter|shooter|platformer|roguelike|kart racer|racing sim|flight sim|action[- ]adventure(?: mission)?|fps)($|,)/i.test(deliverable)
    && !/\b(?:counter|plugin|tool|website|app|benchmark|tracker|dashboard|editor|engine)\b/i.test(deliverable)) return "game"
  // A game studio website or game editor needs interface checks, not a gameplay replay.
  const surface = /\b(website|site|dashboard|editor|app|application)$/i.exec(deliverable)
  if (surface) return surface[1].toLowerCase()
  const product = /^(?:[\w-]+ ){0,7}?(game|app|application|website|site|dashboard|editor|plugin|platform|api|service|tool|simulator|simulation|animation|video|prototype)\b/i.exec(target)
  if (product) return product[1].toLowerCase()
  if (/^(?:build|create) (?:me )?(?:a|an|the|my|our|this) /i.test(directive)
    || /^(?:implement|develop|rebuild|refactor|fix|design and build|(?:start|continue) (?:building|developing))$/i.test(request[1])
    || /\b(?:fully (?:working|functional)|end[- ]to[- ]end|production[- ]ready|from scratch|working (?:version|copy|prototype)|with tests)\b/i.test(target)) return "implementation"
}

// Deliver visual direction once with the brief. Reuse this for the goal
// criteria request and explicit team builds without modifying task budgets.
export function buildGuidance(text, build = buildBrief(text)) {
  if (build === "game") return GAME_GUIDANCE
  if (["website", "site", "dashboard", "editor"].includes(build)
    || ["app", "application", "implementation"].includes(build) && /\b(?:ui|ux|user interface|landing page|web app|responsive layout)\b/i.test(text.slice(0, 300))) return INTERFACE_GUIDANCE
  if (build === "implementation" && /\b(?:blender (?:asset|model|scene)|3d (?:asset|model|character|vehicle|prop))\b/i.test(text.slice(0, 300))) return MODEL_GUIDANCE
}

export function goalGuidance(goal) {
  const direction = !goal.relentless?.research && buildGuidance(goal.statement)
  return direction ? "\n" + direction : ""
}

const GAME_GUIDANCE = [
  "Respect the requested platform and existing engine. Aim for a playable loop early. Sign a short plan and start work.",
  "Keep coupled gameplay, input and rendering together. Parallelize independent art and tests. Own integration.",
  "Keep every branch runnable. Commit working defaults before splitting files. Wire a new dependency into the entry point only when available in that checkout. Keep .nurel out of commits.",
  "For realistic figures use finished assets or image generation. Check anatomy, identity, light and framing in play. Reject stand-ins.",
  "Set an art direction with a signature silhouette, contrast, material response and motion timing. Check it in the busiest scene with the HUD visible.",
  "When the candidate runs independently with vision, give the key visual an Acceptance bullet like '- View(play): The moving character stays distinct against the backlit scene.' For a complete Blender asset use View(render). See workflow_team_guide checking.",
  "For touch controls require View(touch) with the visible result of a phone tap. Use tap actions in the integrated journey too.",
  "For 3D, plan asset IDs before modeling. Inspect one playable scene at player distance and close up before expanding. Check contact, occlusion, weapon handling or vehicle motion across frames. Repair weak details in play.",
  "Exercise each mechanic, win, loss, pause and restart with real controls under normal rules. Seed randomness for repeatability. Never remove enemies, fake outcomes or add test-only shortcuts. Write browser test/journey.json early (nurelcode help testing).",
  "Try a shortcut that skips the core challenge on a fresh attempt, then play the intended route. When a mechanic is required, check its effect on the winning attempt and use expect.forbid for unintended success. Preserve legitimate alternate routes.",
  "Check both directions with expect.travel or expect.screen and full route clearance with expect.clearance where relevant. Run nurelcode testing play on the integrated build and inspect target screen sizes before calling it playable.",
].join(" ")
const INTERFACE_GUIDANCE = [
  "Build around the primary action and real content. Choose a distinctive composition, type scale and focal image specific to the brief. Preserve existing visual language. Check visual hierarchy before and after interaction.",
  "Check the main flow at target widths, including long text, keyboard focus, touch reach and recovery from failure. With a runnable candidate and vision, use Acceptance bullets like '- View(phone): The totals and purchase action stay readable.' View(desktop) checks wide layouts, View(change) checks a visible input result and View(touch) requires a visible response to a phone tap.",
].join(" ")
const MODEL_GUIDANCE = "Build to the intended viewing distance and reference. Block out the silhouette first, then check proportions, joints, material response and texture detail on the exported asset. With full Blender inspection and vision available, use an Acceptance bullet like '- View(render): The brass hinges meet the frame cleanly.' Check final lighting and scale in the target scene."
