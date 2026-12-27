// What the gateway's clip analysis measured about a video take (POST /v1/videos/{id}/analysis on a
// Nurel Connect gateway, schema va-facts/0.1), for the continuity supervisor (src/continuity.js):
// subjects detected and lost, camera motion, candidate view jumps, text read, answers to yes/no
// questions and sound tags, each with a state (observed, inferred, unknown, conflicting,
// not_evaluated). Unknown and not evaluated say nothing: never a pass. A fact NurelCode acts on
// directly is one the analysis observed or inferred; the rest reach the models as context.

// The schemas whose layout this reads. Another one is not guessed at.
// Connect v2 separates the fact list from its measurement report. Keep the
// original series by reference so reviewing a long take needs no second copy.
export function measurementReport(result) {
  if (result?.status && result.status !== "completed") return
  if (result?.response_version === 2) {
    if (result.schema_version !== "va-facts/0.1" || result.report?.schema_version !== result.schema_version || !Array.isArray(result.facts)) return
    return { ...result.report, facts: result.facts }
  }
  if (result?.facts?.schema_version === "va-facts/0.1") return result.facts
}

const KNOWN = ["observed", "inferred"]
const LIMITS = { subjects: 8, questions: 16, text: 8 }

/**
 * The analysis to ask for a take: the bible's subjects (else none: the default facts still come), a
 * question per subject whether it moves rear first, and the text the prompt quotes (what the take
 * must show exactly). { subjects?, questions?, expected_text? }
 */
export function analysisQuery({ shot, bible }) {
  const subjects = (bible?.subjects ?? []).map((subject) => String(subject.name).slice(0, 120)).filter(Boolean).slice(0, LIMITS.subjects)
  const questions = subjects.slice(0, 3).map((subject, index) => ({ id: `reverses-${index + 1}`, text: `Does the ${subject} move rear first (backwards) at any point?`, type: "yes_no" }))
  const quoted = [...String(shot?.prompt ?? "").matchAll(/["“]([^"”\n]{2,60})["”]/g)].map((match) => match[1].trim()).filter((text) => /[A-Za-z0-9]/.test(text))
  const expected = [...new Set(quoted)].slice(0, LIMITS.text)
  return { ...(subjects.length ? { subjects } : {}), ...(questions.length ? { questions } : {}), ...(expected.length ? { expected_text: expected } : {}) }
}

/** The facts of an analysis result, or undefined when its schema is not one this reads. */
export function readFacts(result) {
  const facts = measurementReport(result)?.facts
  return Array.isArray(facts) ? facts.filter((fact) => fact && typeof fact.predicate === "string") : undefined
}

// The time a fact names: the first of the fields it may carry it in, else where its interval starts.
function timeOf(fact) {
  const value = fact.value && typeof fact.value === "object" ? fact.value : {}
  const times = [value.at, value.at_s, value.time_s, value.lost_at_s, value.start_s, ...(Array.isArray(value.times) ? value.times : []), ...(Array.isArray(value.at_times) ? value.at_times : [])]
  const found = times.map(Number).find((time) => Number.isFinite(time))
  return Math.round((found ?? Number(fact.interval?.start_s ?? NaN)) * 100) / 100
}

/**
 * What an analysis says about a take ({ shot, facts }): findings NurelCode records itself (a camera
 * that moves where the plan keeps it still; quoted text drawn wrong),
 * candidate view jumps (their times: the direction checks do not read across one, and the vision
 * model is asked to confirm them), and lines for the models' prompts. { findings, jumps, lines }
 */
export function analysisReport({ shot, facts }) {
  const findings = []
  const jumps = []
  const lines = []
  const known = (fact) => KNOWN.includes(fact.state)
  for (const fact of facts) {
    const at = timeOf(fact)
    const when = Number.isFinite(at) ? ` at ${at} s` : ""
    if (fact.predicate === "track_lost" && fact.subject) {
      // Lost means its mask shrank under a tenth of its first size: a subject driving away or turning
      // edge-on does that too, so it is something to look at there, not a finding.
      if (known(fact) && fact.value?.lost === true) lines.push(`${fact.subject}: the tracker lost it${when} (it may have left, been hidden or vanished, or only shrunk with distance): look there.`)
      else if (known(fact)) lines.push(`${fact.subject}: tracked from first sight to the end.`)
      else lines.push(`${fact.subject}: not tracked (${fact.state}).`)
    }
    if (fact.predicate === "subject_detected" && fact.subject && known(fact) && fact.value !== "detected") lines.push(`${fact.subject}: not detected (${JSON.stringify(fact.value).slice(0, 60)}).`)
    if (fact.predicate === "scene_discontinuity") {
      const value = fact.value
      const flagged = value === true || value?.detected === true || value?.jump === true || (Array.isArray(value?.times) && value.times.length > 0)
      if (known(fact) && flagged) {
        const times = Array.isArray(value?.times) ? value.times.map(Number).filter(Number.isFinite) : Number.isFinite(at) ? [at] : []
        jumps.push(...times.map((time) => Math.round(time * 100) / 100))
        lines.push(`Possible view jump (a cut inside the take)${times.length ? ` at ${times.join(", ")} s` : ""}: unconfirmed, measured from the picture's flow.`)
      } else if (known(fact)) lines.push("No view jump between the sampled frames.")
    }
    if (fact.predicate === "camera_motion" && known(fact) && fact.value && typeof fact.value === "object") {
      const value = fact.value
      const moving = value.label === "moving"
      lines.push(`Camera: ${value.label ?? "unknown"}${moving && Number.isFinite(value.moving_share) ? ` in ${Math.round(value.moving_share * 100)}% of the sampled moments, up to ${Math.round(value.max_pair_speed_px_s ?? 0)} px/s` : ""}.`)
      if (moving && /\b(static|still|locked|tripod|fixed)\b/i.test(shot?.plan?.camera ?? "") && (value.moving_share ?? 1) >= 0.25) {
        findings.push({ severity: "minor", at: null, kind: "camera", what: `The camera moves (in ${Math.round((value.moving_share ?? 1) * 100)}% of the sampled moments, up to ${Math.round(value.max_pair_speed_px_s ?? 0)} px/s, measured by the clip analysis) where the plan keeps it ${shot.plan.camera}.` })
      }
    }
    if (fact.predicate === "text_matches_expected") {
      const value = fact.value && typeof fact.value === "object" ? fact.value : { matches: fact.value }
      const expected = value.expected ?? fact.subject
      const read = value.read ?? value.text
      if (known(fact) && (value.matches === false || value.match === false)) {
        findings.push({ severity: "major", at: Number.isFinite(at) ? at : null, kind: "text", what: `The text "${String(expected ?? "asked for").slice(0, 80)}" is not drawn right${read ? `: it reads "${String(read).slice(0, 80)}"` : ""} (read by the clip analysis). Put exact text in through a first frame, or composite it after.` })
      } else if (!known(fact)) lines.push(`Text "${String(expected ?? "").slice(0, 80)}": not checked (${fact.state}).`)
      else lines.push(`Text "${String(expected ?? "").slice(0, 80)}": drawn as asked.`)
    }
    if (fact.predicate === "text_read" && known(fact) && fact.value?.letters_or_digits) lines.push(`Text read in the picture: "${String(fact.value.text ?? "").slice(0, 120)}".`)
    if (fact.predicate === "decision" && known(fact) && fact.value?.top) {
      const scores = Object.entries(fact.value.scores ?? {}).map(([option, score]) => `${option} ${Number(score).toFixed(2)}`).join(", ")
      lines.push(`A classifier's answer to "${fact.subject}": ${fact.value.top} (raw scores, not calibrated: ${scores}).`)
    }
  }
  const sound = facts.filter((fact) => fact.predicate === "audio_tags" && known(fact) && Array.isArray(fact.value?.top5))
    .map((fact) => `${fact.interval?.start_s ?? "?"}-${fact.interval?.end_s ?? "?"} s: ${fact.value.top5.slice(0, 2).map(([tag]) => tag).join(", ")}`)
  if (sound.length) lines.push(`Sound heard (tags): ${sound.join("; ")}.`)
  return { findings, jumps: [...new Set(jumps)].toSorted((a, b) => a - b), lines }
}

// Sideways travel that counts: at least this share of the frame's width per second, against the
// background, sustained over two half-second windows in a row.
const TRAVEL = { window: 0.5, share: 8 }

/**
 * Where each subject travels across the picture against the background, from an analysis's series:
 * its box's movement (the edge that stays in frame when one is cut off) minus the background's flow
 * (the subject is masked out of that), per half second. Only sustained travel counts. The fastest
 * stretch each way per subject: { [subject]: [{ at, side, speed }] } (speed: % of the frame's width per
 * second), empty for a subject not tracked well enough.
 */
export function subjectTravel(result) {
  const facts = measurementReport(result)
  const width = Number(facts?.input?.width)
  const tracks = facts?.series?.tracks
  const flow = Array.isArray(facts?.series?.flow) ? facts.series.flow : []
  if (!readFacts(result) || !(width > 0) || !tracks || typeof tracks !== "object") return {}
  const background = (from, to) => {
    const values = flow.filter((pair) => pair.t0 >= from - 0.01 && pair.t1 <= to + 0.01).map((pair) => Number(pair.dx_px_s)).filter(Number.isFinite).toSorted((a, b) => a - b)
    return values.length ? values[Math.floor(values.length / 2)] : undefined
  }
  return Object.fromEntries(Object.entries(tracks).map(([subject, points]) => {
    const at = (time) => (Array.isArray(points) ? points : []).find((point) => Math.abs(Number(point.t) - time) < 0.01 && Array.isArray(point.bbox) && !point.lost)
    // Never past the take's own length (or 600 s when it gives none): a point the gateway timed far
    // beyond it would otherwise be stepped to half a second at a time.
    const length = Number(facts.input?.duration_s)
    const last = Math.min(Number.isFinite(length) && length > 0 ? length : 600, 600, Math.max(0, ...(Array.isArray(points) ? points : []).map((point) => Number(point.t)).filter(Number.isFinite)))
    const rows = []
    for (let from = 0; from + TRAVEL.window <= last + 0.01; from += TRAVEL.window) {
      const [a, b] = [at(from), at(from + TRAVEL.window)]
      const bg = background(from, from + TRAVEL.window)
      if (!a || !b || bg === undefined) { rows.push(undefined); continue }
      const cut = (point, side) => side === "left" ? point.bbox[0] <= 1 : point.bbox[2] >= width - 2
      const left = cut(a, "left") || cut(b, "left"), right = cut(a, "right") || cut(b, "right")
      if (left && right) { rows.push(undefined); continue }
      const x = (point) => left ? point.bbox[2] : right ? point.bbox[0] : (point.bbox[0] + point.bbox[2]) / 2
      const speed = Math.round(((x(b) - x(a)) / TRAVEL.window - bg) / width * 100)
      rows.push({ at: Math.round((from + TRAVEL.window / 2) * 100) / 100, side: speed > 0 ? "right" : "left", speed: Math.abs(speed) })
    }
    const sustained = rows.filter((row, index) => row && row.speed >= TRAVEL.share && [rows[index - 1], rows[index + 1]].some((next) => next && next.side === row.side && next.speed >= TRAVEL.share))
    return [subject, ["left", "right"].map((side) => sustained.filter((row) => row.side === side).toSorted((a, b) => b.speed - a.speed)[0]).filter(Boolean)]
  }))
}

/**
 * Asks the gateway to analyse its own job id and waits for the result (it answers 202 while it
 * runs; the same request again is served from the saved result once done): the result, or
 * undefined when the gateway cannot (no analysis, not its job, gone) or takes longer than waitMs.
 */
export async function analyseJob({ provider, id, query, agent = "video", env = process.env, transport = fetch, waitMs = 120000, pollMs = 3000, signal }) {
  const { json, request } = await import("./endpoints.js")
  const started = Date.now()
  for (;;) {
    const response = await request(provider, `videos/${encodeURIComponent(id)}/analysis`, query, env, Math.max(1, Math.min(60000, waitMs - (Date.now() - started))), transport, agent, signal).catch(() => undefined)
    if (!response) return undefined
    if (response.status !== 202) return json(response).catch(() => undefined)
    await response.body?.cancel()
    if (Date.now() - started + pollMs > waitMs) return undefined
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
}
