// Who speaks in a video take, for the continuity supervisor (src/continuity.js). Video models make
// speech and picture together from the prompt: a line not quoted comes out as made-up words, and
// speech not given to one person comes from whichever mouths the model animates, often everyone's
// at once (a rally car's driver and co-driver both reading the pace notes). Tested on fasth3
// (2026-11-12): a quoted line with who says it and the others "silent, lips pressed together" came
// out word for word from the one mouth, two seeds of two.
//
// Measured, then seen: the clip analysis's sound tags say when speech is heard; the vision model
// then looks at frames from those stretches one at a time and says, per face, whether its lips are
// apart, and which of them the prompt gives the speech to. Faces are told apart by where they are in
// the picture (left, centre, right), which holds in a shot whose people stay in their places (a car's
// cabin, a table, a stage). The findings are decided from those reads, not left to judgement.

// A sound tag counts as speech heard at this score or more (the analysis's raw scores; crowd shouts
// can score as speech too, so speech described nowhere is only a minor finding).
const HEARD = 0.3
// A face talks when its lips are apart in at least this many of the frames looked at, and in at
// least half of those where it was seen.
const TALKS = 2
const SURE = 3
// Words that put a quotation in someone's mouth when they come shortly before it.
const SAYS = /\b(say|says|said|saying|speak|speaks|speaking|talk|talks|talking|reads? (?:aloud|out)|reading (?:aloud|out)|shout|shouts|shouting|yell|yells|call|calls|calling|whisper|whispers|ask|asks|answer|answers|repl(?:y|ies)|announce|announces|sing|sings|mutter|mutters|tell|tells|voice|line|dialogue|pace notes?)\b[^"“‘]{0,60}$/i
const SPOKEN_WORDS = /\b(speak|speaks|speaking|speech|talk|talks|talking|says|saying|voice|voices|dialogue|conversation|pace notes|reads? aloud|narrat\w*|shouts?|whispers?)\b/i

/** Stretches of the take where the clip analysis heard speech: [{ start, end }] in seconds. */
export function speechHeard(facts = []) {
  return facts.filter((fact) => fact.predicate === "audio_tags" && ["observed", "inferred"].includes(fact.state) && Array.isArray(fact.value?.top5)
    && fact.value.top5.some(([tag, score]) => /^speech$/i.test(tag) && Number(score) >= HEARD))
    .map((fact) => ({ start: Number(fact.interval?.start_s), end: Number(fact.interval?.end_s) })).filter((item) => Number.isFinite(item.start) && Number.isFinite(item.end))
}

/** The lines a take's prompt puts in someone's mouth: quotations a speaking word comes shortly before. */
export function spokenLines(text = "") {
  const words = String(text)
  // Double quotes, curly or straight; single ones only where they open after a space or a colon and
  // close before a space or a mark, so an apostrophe (the co-driver's notes) is not one.
  const quoted = [...words.matchAll(/["“]([^"”\n]{2,300})["”]|‘([^’\n]{2,300})’|(?<=^|[\s:(])'([^'\n]{2,300})'(?=$|[\s.,;:!?)])/g)]
  return quoted.filter((match) => SAYS.test(words.slice(Math.max(0, match.index - 80), match.index))).map((match) => (match[1] ?? match[2] ?? match[3]).trim())
}

// Up to six moments spread over the stretches where speech is heard.
function speechTimes(heard) {
  const seconds = heard.flatMap((item) => [item.start + (item.end - item.start) * 0.3, item.start + (item.end - item.start) * 0.7])
  const step = Math.max(1, Math.ceil(seconds.length / 6))
  return seconds.filter((_, index) => index % step === 0).slice(0, 6).map((time) => Math.round(time * 100) / 100)
}

/** Reads one answer: { faces: [{ place, who, mouth }], speaker }. */
export function readMouths(text) {
  const faces = [...String(text).matchAll(/MOUTH\W+(left|centre|center|middle|right)\b\s*([^:\n]*):\s*\**\s*(open|closed|hidden)/gi)]
    .map((match) => ({ place: placeOf(match[1]), who: match[2].replace(/[*_]/g, "").trim(), mouth: match[3].toLowerCase() }))
  const speaker = /SPEAKER\W+(left|centre|center|middle|right|none)\b/i.exec(String(text))?.[1]?.toLowerCase()
  return { faces, speaker: speaker && speaker !== "none" ? placeOf(speaker) : undefined }
}

const placeOf = (word) => ["centre", "center", "middle"].includes(word.toLowerCase()) ? "centre" : word.toLowerCase()

/**
 * Speech findings of a take ([]: none, or nothing to look at). shot: { prompt, sound? }; facts: the
 * clip analysis's facts; reader and frames as the heading check has them (src/continuity.js).
 * - speech heard that the prompt gives no quoted line: minor, how to control it;
 * - a face that talks while the prompt gives the speech to another: major when its lips are apart
 *   in three frames or more, else minor;
 * - two faces or more talking where the prompt describes no speech: minor.
 */
export async function speechCheck({ shot, facts, reader, frames }) {
  const heard = speechHeard(facts)
  if (!heard.length) return []
  const asked = `${shot?.prompt ?? ""} ${shot?.sound ?? ""}`
  const lines = spokenLines(asked)
  const described = lines.length > 0 || SPOKEN_WORDS.test(asked)
  const when = heard.length === 1 ? `${heard[0].start}-${heard[0].end} s` : `${heard[0].start}-${heard.at(-1).end} s`
  const findings = lines.length ? [] : [{ severity: "minor", at: heard[0].start, kind: "speech", what: `Speech is heard (${when}, the clip analysis's sound tags) but the prompt quotes no line, so the model made up the words and may give them to any mouth in the picture. To control it, quote the exact words, say who says them, and that the others stay silent with lips closed${described ? "" : "; for no speech, leave voices out of the sound"}.` }]
  if (!reader || !frames) return findings
  const times = speechTimes(heard)
  const files = await frames(times).catch(() => [])
  if (!files.length || files.length !== times.length) return findings
  const speech = described ? (lines.length ? lines.map((line) => `"${line}"`).join(" ") : asked.slice(0, 600)) : "nothing: no speech is described"
  const question = `This is a frame of a video. What its prompt says about speech: ${speech}\nLook at each person whose face you can see. For each, one line: "MOUTH <left|centre|right> <who, in a few words>: open|closed|hidden" (where they are in the picture; open: lips apart as in talking or shouting; hidden: covered, turned away or too small to see). Then one line "SPEAKER: <left|centre|right|none>": the person the prompt gives the speech to. Nothing else.`
  const reads = (await Promise.all(files.map((file) => reader.ask(question, [file], undefined, undefined, { brief: true }).catch(() => "")))).map(readMouths)
  const places = new Map()
  for (const read of reads) for (const face of read.faces) {
    const seen = places.get(face.place) ?? { place: face.place, who: face.who, open: 0, seen: 0, at: [] }
    if (face.mouth !== "hidden") seen.seen++
    if (face.mouth === "open") { seen.open++; seen.at.push(times[reads.indexOf(read)]) }
    places.set(face.place, seen)
  }
  const votes = reads.map((read) => read.speaker).filter(Boolean)
  const counted = [...new Set(votes)].map((place) => [place, votes.filter((vote) => vote === place).length]).toSorted((a, b) => b[1] - a[1])
  const speaker = described && counted.length && counted[0][1] * 2 > votes.length ? counted[0][0] : undefined
  const talking = [...places.values()].filter((item) => item.open >= TALKS && item.open * 2 >= item.seen)
  const name = (item) => `${item.who || "person"} (${item.place} of the picture)`
  if (speaker) {
    const given = places.get(speaker)
    for (const other of talking.filter((item) => item.place !== speaker)) {
      findings.push({ severity: other.open >= SURE ? "major" : "minor", at: other.at[0], kind: "speech", what: `The ${name(other)} talks too: lips apart in ${other.open} of ${times.length} frames during speech (at ${other.at.join(", ")} s, seen frame by frame), while the prompt gives the speech to the ${given ? name(given) : `person at the ${speaker}`}. Make it again with the line quoted, who says it named, and the others silent with lips closed.` })
    }
  } else if (talking.length > 1) {
    findings.push({ severity: "minor", at: talking[0].at[0], kind: "speech", what: `${talking.map(name).join(" and ")} all talk (lips apart in ${talking.map((item) => item.open).join(", ")} of ${times.length} frames during speech, seen frame by frame)${described ? ", and the prompt does not say who speaks" : " where the prompt describes no speech"}.` })
  }
  return findings
}
