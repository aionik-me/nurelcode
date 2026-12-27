// Only the requested cast belongs in a shot. Starting positions are a boundary,
// never an instruction to reset moving subjects at every continuation.
export function sceneOf(board, shot) {
  const cast = board.cast.filter((member) => shot.cast.includes(member.name))
  return {
    look: board.style,
    subjects: cast.map((member) => `${member.name}: ${member.look}`).join(". "),
    layout: shot.layout,
    start: shot.start,
    end: shot.end,
  }
}

export function direction(args, span, { beats = [], conditioned, guided, scene, format, change } = {}) {
  const active = beats.findLast((beat) => beat.at <= span.start)
  const final = span.end === args.seconds
  const changes = beats.filter((beat) => beat.at > span.start && (beat.at < span.end || beat.at === span.end && final))
  const prose = format === "continuous_prose"
  const camera = args.shot?.camera
  const end = args.shot?.ends_on || scene?.end
  const parts = [
    scene?.look, scene?.subjects, scene?.layout, args.shot?.scene,
    span.start === 0 && scene?.start,
    (!conditioned || guided || span.start === 0) && args.prompt,
    conditioned && "Use the first frame as the starting pose. Preserve identity, scale and camera continuity in one uninterrupted shot.",
    camera && (prose ? camera === "static" ? "The camera stays fixed." : `The camera follows this move: ${camera}.` : `Camera: ${camera}.`),
    active?.action || conditioned && !guided && span.start > 0 && "Maintain the established action, direction and speed relative to the background.",
    ...changes.map((beat) => `At ${Number((beat.at - span.start).toFixed(3))} s: ${beat.action}`),
    change && `For this interval change only the following: ${change.trim()}`,
    final && end && `End on ${end}`,
  ].filter(Boolean).map((part) => part.trim())
  const prompt = [...new Set(parts)].map((part) => prose && !/[.!?]$/.test(part) ? part + "." : part).join(" ")
  if (prompt.length > 32000) throw new Error("Shorten the brief or revision so the complete shot direction fits in 32000 characters")
  return prompt
}
